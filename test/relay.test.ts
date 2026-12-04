import { afterEach, describe, expect, it } from "vitest";
import nodemailer from "nodemailer";
import { Api, type FetchLike } from "../src/api";
import { startRelay, type Relay } from "../src/relay";

const INBOX = { id: "inb_1", email: "qa7k2@mx-inbox.dev" };
const BASE = "https://mxf.test";

interface Call {
  method: string;
  path: string;
  tag: string | null;
  headers: Headers;
  body: string;
}

type Reply = { status: number; body?: unknown; raw?: BodyInit; headers?: Record<string, string> } | Error;

/** Answers ingest posts from `replies` (the last one repeats); records each request. `raw` is sent as is. */
function mockFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({
      method: init?.method ?? "GET",
      path: u.pathname,
      tag: u.searchParams.get("tag"),
      headers: new Headers(init?.headers),
      body: Buffer.from(init?.body as Uint8Array).toString("utf8"),
    });
    const reply = replies.length > 1 ? replies.shift()! : replies[0];
    if (reply instanceof Error) throw reply;
    return new Response(reply.raw ?? (reply.body === undefined ? null : JSON.stringify(reply.body)), {
      status: reply.status,
      headers: { "Content-Type": "application/json", ...reply.headers },
    });
  };
  return { fetch, calls };
}

const relays: Relay[] = [];
afterEach(async () => {
  await Promise.all(relays.splice(0).map((r) => r.close()));
});

async function relay(fetch: FetchLike, opts: { tag?: string; maxBytes?: number; apiKey?: string } = {}) {
  const lines: string[] = [];
  const { apiKey = "mxf_key", ...rest } = opts;
  const r = await startRelay({
    api: new Api({ baseUrl: BASE, apiKey, fetch }),
    inbox: INBOX,
    port: 0,
    log: (l) => lines.push(l),
    ...rest,
  });
  relays.push(r);
  const transport = nodemailer.createTransport({ host: r.host, port: r.port, secure: false });
  return { lines, transport, port: r.port };
}

const mail = (to: string | string[], extra: Record<string, unknown> = {}) => ({
  from: "app@example.com",
  to,
  subject: "Verify your email",
  text: "Your code is 482913",
  ...extra,
});

async function smtpError(p: Promise<unknown>): Promise<{ responseCode?: number; response?: string; code?: string }> {
  try {
    await p;
  } catch (err) {
    return err as { responseCode?: number; response?: string };
  }
  throw new Error("expected the SMTP send to fail");
}

describe("SMTP relay", () => {
  it("posts the raw message to ingest without auth and answers 250 with the email id", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JEMAIL" } });
    const { transport, lines } = await relay(fetch);

    const info = await transport.sendMail(mail("someone@example.com"));

    expect(info.response).toMatch(/^250 .*01JEMAIL/);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/api/addresses/inb_1/messages");
    expect(call.tag).toBeNull();
    expect(call.headers.get("authorization")).toBe("Bearer mxf_key");
    expect(call.headers.get("content-type")).toBe("message/rfc822");
    expect(call.body).toMatch(/^Subject: Verify your email$/m);
    expect(call.body).toMatch(/^From: app@example.com$/m);
    expect(call.body).toContain("Your code is 482913");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ 250 from=<app@example.com> to=<someone@example.com> tag=- size=\d+ email_id=01JEMAIL$/);
  });

  it("accepts any AUTH credentials", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JAUTH" } });
    const r = await relay(fetch);
    const transport = nodemailer.createTransport({ host: "127.0.0.1", port: r.port, secure: false, auth: { user: "whoever", pass: "anything" } });

    const info = await transport.sendMail(mail("someone@example.com"));

    expect(info.response).toMatch(/^250 /);
    expect(calls).toHaveLength(1);
  });

  it("takes the tag from a +tag recipient on the inbox's own address", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JTAG" } });
    const { transport, lines } = await relay(fetch);

    await transport.sendMail(mail("QA7K2+Signup-1@MX-Inbox.dev"));
    await transport.sendMail(mail("qa7k2@mx-inbox.dev"));
    await transport.sendMail(mail("other+x@mx-inbox.dev"));

    expect(calls.map((c) => c.tag)).toEqual(["signup-1", null, null]);
    expect(lines[0]).toContain(" tag=signup-1 ");
  });

  it("ingests once per distinct tag", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JA" } }, { status: 202, body: { email_id: "01JB" } });
    const { transport } = await relay(fetch);

    const info = await transport.sendMail(mail(["qa7k2+a@mx-inbox.dev", "qa7k2+b@mx-inbox.dev", "qa7k2+a@mx-inbox.dev", "bob@example.com"]));

    expect(calls.map((c) => c.tag)).toEqual(["a", "b"]);
    expect(info.response).toContain("01JA,01JB");
  });

  it("--tag wins over the recipient's +tag", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JF" } });
    const { transport } = await relay(fetch, { tag: "ci-run" });

    await transport.sendMail(mail(["qa7k2+signup@mx-inbox.dev", "Qa7k2+NOT VALID@mx-inbox.dev"]));

    expect(calls.map((c) => c.tag)).toEqual(["ci-run"]);
  });

  it("refuses a recipient with an invalid +tag on the inbox's address", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01J" } });
    const { transport, lines } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail("qa7k2+bad!tag@mx-inbox.dev")));

    expect(err.responseCode).toBe(553);
    expect(err.response).toContain('Invalid tag "bad!tag"');
    expect(calls).toHaveLength(0);
    expect(lines).toEqual([expect.stringMatching(/ 553 from=<app@example.com> to=<qa7k2\+bad!tag@mx-inbox.dev> refused: invalid tag$/)]);
  });

  it("ingests an untagged copy too when the inbox's plain address is also a recipient", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JA" } }, { status: 202, body: { email_id: "01JB" } });
    const { transport } = await relay(fetch);

    const info = await transport.sendMail(mail(["qa7k2@mx-inbox.dev", "qa7k2+x@mx-inbox.dev"]));

    expect(calls.map((c) => c.tag)).toEqual([null, "x"]);
    expect(info.response).toContain("01JA,01JB");
  });

  it.each<[string, Reply]>([
    ["HTML 200", { status: 200, raw: "<html><body>Sign in to the Wi-Fi</body></html>", headers: { "Content-Type": "text/html" } }],
    ["200 with an email_id", { status: 200, body: { email_id: "01J" } }],
    ["202 without an email_id", { status: 202, body: { ok: true } }],
    ["202 with an empty email_id", { status: 202, body: { email_id: "" } }],
    [
      "202 with an unreadable body",
      {
        status: 202,
        raw: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"email_'));
            c.error(new Error("connection reset"));
          },
        }),
      },
    ],
  ])("%s → 451, never 250", async (_name, reply) => {
    const { fetch } = mockFetch(reply);
    const { transport, lines } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(451);
    expect(err.response).toContain("Unexpected answer from MX Forwarder");
    expect(lines[0]).toMatch(/ 451 .* HTTP 20\d: Unexpected 20\d response/);
  });

  const unreadable = () =>
    new ReadableStream({
      start(c) {
        c.error(new Error("connection reset"));
      },
    });

  it.each([400, 403])("unreadable %i body → 451, not a permanent refusal", async (status) => {
    const { fetch } = mockFetch({ status, raw: unreadable() });
    const { transport, lines } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(451);
    expect(lines[0]).toMatch(new RegExp(` 451 .* HTTP ${status}: Unexpected ${status} response \\(body unreadable`));
  });

  it.each<[string, unknown]>([
    ["the key", "mxf_SECRET_9f8e7d"],
    ["a string containing the key", "id-mxf_SECRET_9f8e7d"],
    ["a non-id string", "01J <script>"],
    ["an over-long id", "x".repeat(65)],
  ])("an email_id that is %s → 451, never echoed", async (_name, emailId) => {
    const { fetch } = mockFetch({ status: 202, body: { email_id: emailId } });
    const { transport, lines } = await relay(fetch, { apiKey: "mxf_SECRET_9f8e7d" });

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(451);
    for (const text of [...lines, err.response]) {
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain(String(emailId));
    }
  });

  it("redacts the key from an echoed error code", async () => {
    const key = "mxf_SECRET_9f8e7d";
    const { fetch } = mockFetch({ status: 403, body: { error: "Forbidden", code: `bad_key_${key}` } });
    const { transport, lines } = await relay(fetch, { apiKey: key });

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(550);
    expect(lines[0]).toContain("HTTP 403 bad_key_[redacted]");
    for (const text of [...lines, err.response]) expect(text).not.toContain("SECRET");
  });

  it("never puts the API key in logs or SMTP replies", async () => {
    const key = "mxf_SECRET_9f8e7d";
    // Node's own wording when a header value is invalid, plus a server body echoing the header.
    const { fetch } = mockFetch(
      new TypeError(`Headers.append: "Bearer ${key}" is an invalid header value.`),
      { status: 500, body: { error: `bad header Authorization: Bearer ${key}\r\nX: y` } }
    );
    const { transport, lines } = await relay(fetch, { apiKey: key });

    const errs = [await smtpError(transport.sendMail(mail("someone@example.com"))), await smtpError(transport.sendMail(mail("someone@example.com")))];

    expect(errs.map((e) => e.responseCode)).toEqual([451, 451]);
    expect(lines).toHaveLength(2);
    for (const text of [...lines, ...errs.map((e) => e.response)]) {
      expect(text).not.toContain("SECRET");
      expect(text).toContain("Bearer [redacted]");
    }
  });

  it("413 → 552, so the sender does not retry", async () => {
    const { fetch } = mockFetch({ status: 413, body: { error: "Message too large", code: "too_large" } });
    const { transport, lines } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(552);
    expect(lines[0]).toMatch(/ 552 .* HTTP 413 too_large: Message too large$/);
  });

  it("429 → 451 with Retry-After, so the sender retries", async () => {
    const { fetch } = mockFetch({ status: 429, body: { error: "Too many messages", code: "inbound_throttled" }, headers: { "Retry-After": "60" } });
    const { transport } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(451);
    expect(err.response).toContain("Try again in 60 s");
  });

  it.each<[string, Reply, number]>([
    ["5xx", { status: 503, body: { error: "Unavailable" } }, 451],
    ["network error", new TypeError("fetch failed"), 451],
    ["monthly limit", { status: 403, body: { error: "Monthly test email limit reached", code: "monthly_limit" } }, 552],
    ["storage full", { status: 403, body: { error: "Storage full", code: "storage_full" } }, 552],
    ["insufficient role", { status: 403, body: { error: "Forbidden", code: "forbidden" } }, 550],
    ["unknown inbox", { status: 404, body: { error: "Not found" } }, 550],
    ["no From header", { status: 400, body: { error: "The message needs a From header with an email address" } }, 554],
  ])("%s → %i", async (_name, reply, code) => {
    const { fetch } = mockFetch(reply);
    const { transport } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail("someone@example.com")));

    expect(err.responseCode).toBe(code);
  });

  it("stops at the first failed tag and logs the ones already ingested", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01JA" } }, { status: 500, body: { error: "Internal server error" } });
    const { transport, lines } = await relay(fetch);

    const err = await smtpError(transport.sendMail(mail(["qa7k2+a@mx-inbox.dev", "qa7k2+b@mx-inbox.dev"])));

    expect(err.responseCode).toBe(451);
    expect(calls).toHaveLength(2);
    expect(lines[0]).toContain("(already ingested: 01JA)");
  });

  it("refuses a message over the size limit without calling the API", async () => {
    const { fetch, calls } = mockFetch({ status: 202, body: { email_id: "01J" } });
    const { transport, lines } = await relay(fetch, { maxBytes: 2_000 });

    const err = await smtpError(transport.sendMail(mail("someone@example.com", { text: "x".repeat(5_000) })));

    expect(err.responseCode).toBe(552);
    expect(calls).toHaveLength(0);
    expect(lines[0]).toMatch(/ 552 .* tag=- size=\d+ refused: over 2000 bytes$/);
  });

  it("listens on 127.0.0.1 by default", async () => {
    const { fetch } = mockFetch({ status: 202, body: { email_id: "01J" } });
    const r = await startRelay({ api: new Api({ baseUrl: BASE, apiKey: "mxf_test_key", fetch }), inbox: INBOX, port: 0, log: () => {} });
    relays.push(r);
    expect(r.host).toBe("127.0.0.1");
  });
});

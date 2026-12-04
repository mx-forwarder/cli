import { describe, expect, it } from "vitest";
import { Api, withoutCredentials, type FetchLike } from "../src/api";
import { isLoopback, parseCommand } from "../src/args";
import { TAG_PATTERN, inboxRecipient, ingestTags } from "../src/tags";

const TEST_DOMAIN = "mx-inbox.dev";

describe("parseCommand", () => {
  const env = { MXF_API_KEY: "mxf_env" };

  it("defaults: port 1025 on 127.0.0.1, key and base URL from the environment", () => {
    expect(parseCommand(["smtp", "--inbox", "inb_1"], env)).toEqual({
      kind: "smtp",
      options: { inbox: "inb_1", port: 1025, host: "127.0.0.1", tag: null, apiKey: "mxf_env", baseUrl: "https://mx-forwarder.com" },
    });
    const c = parseCommand(["smtp"], { ...env, MXF_INBOX_ID: "inb_2", MXF_BASE_URL: "http://localhost:3000/" });
    expect(c).toMatchObject({ kind: "smtp", options: { inbox: "inb_2", baseUrl: "http://localhost:3000" } });
  });

  it("flags win over the environment", () => {
    const c = parseCommand(
      ["smtp", "--inbox=inb_1", "--port", "2525", "--host", "0.0.0.0", "--tag", "ci", "--api-key", "mxf_flag", "--base-url", "https://staging.example"],
      { ...env, MXF_BASE_URL: "https://ignored.example" }
    );
    expect(c).toEqual({
      kind: "smtp",
      options: { inbox: "inb_1", port: 2525, host: "0.0.0.0", tag: "ci", apiKey: "mxf_flag", baseUrl: "https://staging.example" },
    });
  });

  it.each([
    [["smtp", "--inbox", "i"], {}, /API key/],
    [["smtp"], env, /--inbox/],
    [["smtp", "--inbox", "i", "--port", "99999"], env, /--port/],
    [["smtp", "--inbox", "i", "--tag", "Bad Tag"], env, /--tag/],
    [["smtp", "--inbox", "i", "--base-url", "ftp://x"], env, /base URL/],
    [["pop3"], env, /Unknown command/],
    [["smtp", "--nope"], env, /nope/],
  ])("%j is a usage error", (argv, e, message) => {
    const c = parseCommand(argv, e);
    expect(c.kind).toBe("error");
    expect(c.kind === "error" && c.message).toMatch(message);
  });

  it.each(["mxf_AAAA\nBBBB", "mxf_AAAA BBBB", "mxf_AAAA\tBBBB", "mxf_AAAAéBBBB", "mxf_AAAA\x7fBBBB"])("rejects key %j without echoing it", (key) => {
    for (const c of [parseCommand(["smtp", "--inbox", "i"], { MXF_API_KEY: key }), parseCommand(["smtp", "--inbox", "i", "--api-key", key], {})]) {
      expect(c.kind).toBe("error");
      const message = c.kind === "error" ? c.message : "";
      expect(message).toMatch(/API key contains/);
      expect(message).not.toMatch(/AAAA|BBBB/);
    }
    expect(() => new Api({ apiKey: key })).toThrow(/API key contains/);
    expect(() => new Api({ apiKey: key })).not.toThrow(/AAAA|BBBB/);
  });

  it("help and version", () => {
    expect(parseCommand([], env).kind).toBe("help");
    expect(parseCommand(["smtp", "-h"], env).kind).toBe("help");
    expect(parseCommand(["--version"], env).kind).toBe("version");
  });

  it("rejects an empty or non-numeric port, an empty host and a base URL with a query", () => {
    for (const port of ["", " ", "1e3", "-1", "65536"]) expect(parseCommand(["smtp", "--inbox", "i", "--port", port], env).kind, port).toBe("error");
    expect(parseCommand(["smtp", "--inbox", "i", "--host", ""], env).kind).toBe("error");
    for (const inbox of [".", "..", "a/b"]) expect(parseCommand(["smtp", "--inbox", inbox], env).kind, inbox).toBe("error");
    for (const url of ["https://mxf.test?x=1", "https://mxf.test/?", "https://mxf.test/#", "https://mxf.test ", "https://mxf.test/\t", "https://u:p@mxf.test"]) expect(parseCommand(["smtp", "--inbox", "i", "--base-url", url], env).kind, url).toBe("error");
    const bad = parseCommand(["smtp", "--inbox", "i", "--base-url", "https://mxf.test/?k=mf_live_SECRET"], env);
    expect(bad.kind === "error" && bad.message).not.toContain("SECRET");
  });

  it("an empty MXF_BASE_URL means the default", () => {
    const cmd = parseCommand(["smtp", "--inbox", "i"], { ...env, MXF_BASE_URL: "" });
    expect(cmd.kind === "smtp" && cmd.options.baseUrl).toBe("https://mx-forwarder.com");
  });

  it("isLoopback", () => {
    expect(["127.0.0.1", "127.1.2.3", "::1", "localhost"].every(isLoopback)).toBe(true);
    expect(["0.0.0.0", "::", "192.168.1.5"].some(isLoopback)).toBe(false);
  });
});

describe("Api.getInbox", () => {
  const api = (status: number, body?: unknown): Api =>
    new Api({ baseUrl: "https://mxf.test/", apiKey: "mxf_test_key", fetch: (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as FetchLike });

  it("returns the inbox's address", async () => {
    const inbox = await api(200, { address: { id: "inb_1", kind: "test", local_part: "QA7k2", domain: TEST_DOMAIN } }).getInbox("inb_1");
    expect(inbox).toEqual({ id: "inb_1", email: `qa7k2@${TEST_DOMAIN}` });
  });

  it.each([
    [401, { error: "Unauthorized" }, /API key was rejected/],
    [404, { error: "Not found" }, /not found/],
    [500, { error: "Database error" }, /500: Database error/],
    [200, { address: { id: "inb_1", kind: "forward", local_part: "x", domain: "d" } }, /forwarding address/],
    [200, {}, /not an address/],
    [200, "<html>login</html>", /not an address/],
    [204, undefined, /not an address/],
  ])("%i fails fast", async (status, body, message) => {
    await expect(api(status, body).getInbox("inb_1")).rejects.toThrow(message);
  });

  it("network error fails fast", async () => {
    const down = new Api({ baseUrl: "https://mxf.test", apiKey: "mxf_test_key", fetch: async () => Promise.reject(new TypeError("fetch failed")) });
    await expect(down.getInbox("inb_1")).rejects.toThrow("Can't reach https://mxf.test: fetch failed");
  });

  it("errors carry neither the key nor base URL credentials", async () => {
    const key = "mxf_SECRET_1a2b";
    const down = new Api({
      baseUrl: "https://user:hunter2@mxf.test",
      apiKey: key,
      fetch: async (url) => Promise.reject(new TypeError(`Headers.append: "Bearer ${key}" is an invalid header value. ${url}`)),
    });
    const message = await down.getInbox("inb_1").then(
      () => "",
      (err: Error) => err.message
    );
    expect(message).toMatch(/^Can't reach https:\/\/mxf.test: .*Bearer \[redacted\]/);
    expect(message).not.toMatch(/SECRET|hunter2|user/);
  });

  it("drops an inbox address that echoes the key", async () => {
    const echo = new Api({
      baseUrl: "https://mxf.test",
      apiKey: "mxf_secret_1a2b",
      fetch: async () => new Response(JSON.stringify({ address: { id: "inb_1", kind: "test", local_part: "mxf_secret_1a2b", domain: "d.test" } }), { status: 200 }),
    });
    expect(await echo.getInbox("inb_1")).toEqual({ id: "inb_1", email: null });
  });

  it("drops an address echoing a key with upper-case letters", async () => {
    const echo = new Api({
      baseUrl: "https://mxf.test",
      apiKey: "mf_live_AbCd123",
      fetch: async () => new Response(JSON.stringify({ address: { id: "inb_1", kind: "test", local_part: "mf_live_AbCd123", domain: "d.test" } }), { status: 200 }),
    });
    expect(await echo.getInbox("inb_1")).toEqual({ id: "inb_1", email: null });
  });

  it("a 404 for an id that contains the key does not print the key", async () => {
    const api = new Api({ baseUrl: "https://mxf.test", apiKey: "mf_live_SECRET", fetch: async () => new Response("{}", { status: 404 }) });
    const message = await api.getInbox("mf_live_SECRET").then(() => "", (e: Error) => e.message);
    expect(message).toMatch(/not found/);
    expect(message).not.toContain("SECRET");
  });

  it("uses address.email when local_part and domain are missing", async () => {
    const api = new Api({ baseUrl: "https://mxf.test", apiKey: "k1", fetch: async () => new Response(JSON.stringify({ address: { id: "inb_1", kind: "test", email: "QA@mx-inbox.dev" } })) });
    expect(await api.getInbox("inb_1")).toEqual({ id: "inb_1", email: "qa@mx-inbox.dev" });
  });

  it("drops an address that echoes the key in another case", async () => {
    const echo = new Api({
      baseUrl: "https://mxf.test",
      apiKey: "mf_live_abc",
      fetch: async () => new Response(JSON.stringify({ address: { id: "inb_1", kind: "test", local_part: "MF_LIVE_ABC", domain: "d.test" } })),
    });
    expect(await echo.getInbox("inb_1")).toEqual({ id: "inb_1", email: null });
  });

  it("an address for another id, or an array, is not the inbox", async () => {
    for (const address of [{ id: "other", kind: "test" }, [], {}]) {
      const api = new Api({ baseUrl: "https://mxf.test", apiKey: "k1", fetch: async () => new Response(JSON.stringify({ address })) });
      await expect(api.getInbox("inb_1")).rejects.toThrow(/not an address/);
    }
  });

  it("does not follow redirects", async () => {
    let init: RequestInit | undefined;
    const api = new Api({ baseUrl: "https://mxf.test", apiKey: "k", fetch: async (_u, i) => ((init = i), new Response(JSON.stringify({ address: { id: "inb_1", kind: "test" } }))) });
    await api.getInbox("inb_1");
    expect(init?.redirect).toBe("error");
  });

  it("names the inner errors of an AggregateError cause", async () => {
    const cause = new AggregateError([Object.assign(new Error(""), { code: "ECONNREFUSED" })], "");
    const down = new Api({ baseUrl: "http://localhost:3000", apiKey: "k", fetch: async () => Promise.reject(new TypeError("fetch failed", { cause })) });
    await expect(down.getInbox("inb_1")).rejects.toThrow("fetch failed (ECONNREFUSED)");
  });

  it("an unreadable 200 body fails fast", async () => {
    const body = new ReadableStream({
      start(c) {
        c.error(new Error("connection reset"));
      },
    });
    const broken = new Api({ baseUrl: "https://mxf.test", apiKey: "mxf_test_key", fetch: async () => new Response(body, { status: 200 }) });
    await expect(broken.getInbox("inb_1")).rejects.toThrow(/couldn't read the response: connection reset/);
  });

  it("withoutCredentials", () => {
    expect(withoutCredentials("https://u:p@mxf.test:8443/x")).toBe("https://mxf.test:8443/x");
    expect(withoutCredentials("http://localhost:3000")).toBe("http://localhost:3000");
  });
});

describe("tags", () => {
  it("TAG_PATTERN is the server's rule", () => {
    expect(TAG_PATTERN.source).toBe("^[a-z0-9._-]{1,64}$");
    expect(TAG_PATTERN.flags).toBe("");
  });

  it("reads the inbox's own recipients like the server does", () => {
    const inbox = `qa7k2@${TEST_DOMAIN}`;
    // What the server's recipient parser answers for each.
    const cases: [string, { tag: string | null } | "invalid"][] = [
      [`qa7k2@${TEST_DOMAIN}`, { tag: null }],
      [`QA7K2+Run.1@${TEST_DOMAIN.toUpperCase()}`, { tag: "run.1" }],
      [`qa7k2+a+b@${TEST_DOMAIN}`, "invalid"],
      [`qa7k2+@${TEST_DOMAIN}`, "invalid"],
      [`qa7k2+${"x".repeat(65)}@${TEST_DOMAIN}`, "invalid"],
    ];
    for (const [rcpt, want] of cases) {
      const ours = inboxRecipient(rcpt, inbox);
      if (want === "invalid") expect(ours, rcpt).toHaveProperty("invalidTag");
      else expect(ours, rcpt).toEqual(want);
    }
    expect(inboxRecipient(`other+x@${TEST_DOMAIN}`, inbox)).toBeUndefined();
    expect(inboxRecipient("qa7k2+x@example.com", inbox)).toBeUndefined();
    expect(inboxRecipient(`qa7k2+x@${TEST_DOMAIN}`, null)).toBeUndefined();
  });

  it("ingestTags: distinct tags of the inbox's recipients (plain address untagged), else one untagged", () => {
    const inbox = `qa7k2@${TEST_DOMAIN}`;
    expect(ingestTags(["a@example.com", "b@example.com"], inbox)).toEqual([null]);
    expect(ingestTags([`qa7k2+x@${TEST_DOMAIN}`, "a@example.com", `qa7k2+y@${TEST_DOMAIN}`, `qa7k2+x@${TEST_DOMAIN}`], inbox)).toEqual(["x", "y"]);
    expect(ingestTags([`qa7k2@${TEST_DOMAIN}`], inbox)).toEqual([null]);
    expect(ingestTags([`qa7k2+x@${TEST_DOMAIN}`, `qa7k2@${TEST_DOMAIN}`, `QA7K2@${TEST_DOMAIN}`], inbox)).toEqual(["x", null]);
  });
});

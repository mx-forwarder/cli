export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_BASE_URL = "https://mx-forwarder.com";

export interface InboxInfo {
  id: string;
  /** local@domain, or null when the API didn't say (then only --tag sets a tag). */
  email: string | null;
}

export type IngestResult =
  | { ok: true; emailId: string }
  /**
   * status 0: no HTTP answer (network error or timeout).
   * malformed: a 2xx other than the route's 202 {email_id}, or an unreadable body.
   */
  | { ok: false; status: number; code?: string; message: string; retryAfter?: number; malformed?: true };

export const INVALID_API_KEY = "The API key contains a space, line break, control or non-ASCII character. Check MXF_API_KEY or --api-key.";

/** Visible ASCII only: Node's error for an invalid header value quotes the whole `Bearer …`. */
export function isValidApiKey(key: string): boolean {
  return /^[\x21-\x7e]+$/.test(key);
}

const EMAIL_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function withoutCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
}

export interface ApiOptions {
  baseUrl?: string;
  apiKey: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  userAgent?: string;
}

export class Api {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #userAgent: string;

  constructor(opts: ApiOptions) {
    if (!isValidApiKey(opts.apiKey)) throw new Error(INVALID_API_KEY);
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#userAgent = opts.userAgent ?? "mx-forwarder-cli";
  }

  /** Checks the key and the inbox before the relay listens. Throws with a message for the user. */
  async getInbox(id: string): Promise<InboxInfo> {
    let res: Response;
    try {
      res = await this.#request("GET", `/api/addresses/${encodeURIComponent(id)}`);
    } catch (err) {
      throw new Error(this.#redact(`Can't reach ${withoutCredentials(this.baseUrl)}: ${errorMessage(err)}`));
    }
    const read = await readBody(res);
    const body = read.ok ? read.body : undefined;
    if (res.status === 401) throw new Error("The API key was rejected (401). Check MXF_API_KEY or --api-key.");
    if (res.status === 404) throw new Error(this.#redact(`Inbox ${id} not found for this API key's account.`));
    if (!res.ok) throw new Error(this.#redact(`GET /api/addresses/${id} → ${res.status}: ${bodyError(body) ?? res.statusText}`));
    if (!read.ok) throw new Error(this.#redact(`GET /api/addresses/${id}: couldn't read the response: ${read.error}`));
    const address = (body as { address?: unknown } | undefined)?.address;
    // A 200 from a proxy or a wrong path would otherwise pass and silently drop +tag handling.
    if (res.status !== 200 || !address || typeof address !== "object" || Array.isArray(address) || (address as { id?: unknown }).id !== id) {
      throw new Error(this.#redact(`GET /api/addresses/${id}: unexpected ${res.status} response, not an address. Check --base-url.`));
    }
    const row = address as Record<string, unknown>;
    if (row.kind !== undefined && row.kind !== "test") {
      throw new Error(`Address ${id} is a forwarding address. The relay only delivers to test inboxes.`);
    }
    const local = typeof row.local_part === "string" ? row.local_part : null;
    const domain = typeof row.domain === "string" ? row.domain : null;
    const raw = local && domain ? `${local}@${domain}` : typeof row.email === "string" && row.email.includes("@") ? row.email : null;
    // Printed at startup and in logs, so never one carrying the key; checked before lowercasing.
    const email = raw?.toLowerCase() ?? null;
    return { id, email: raw && email && this.#redact(raw) === raw && this.#redact(email) === email ? email : null };
  }

  async ingest(id: string, raw: Uint8Array, tag: string | null): Promise<IngestResult> {
    const query = tag ? `?tag=${encodeURIComponent(tag)}` : "";
    let res: Response;
    try {
      // 30 s plus 10 ms per KiB: a 25 MiB message on a slow uplink still gets ~5 minutes.
      res = await this.#request("POST", `/api/addresses/${encodeURIComponent(id)}/messages${query}`, raw, this.#timeoutMs + Math.ceil(raw.length / 1024) * 10);
    } catch (err) {
      return { ok: false, status: 0, message: this.#redact(errorMessage(err)) };
    }
    const read = await readBody(res);
    // Without a body there's no telling what the server did, whatever the status: let the sender retry.
    if (!read.ok) {
      return { ok: false, status: res.status, malformed: true, message: this.#redact(`Unexpected ${res.status} response (body unreadable: ${read.error})`) };
    }
    const body = read.body;
    // The route answers exactly 202 {email_id}; any other 2xx (a proxy's HTML page, say) is not a delivery.
    if (res.ok) {
      const emailId = (body as { email_id?: unknown } | undefined)?.email_id;
      // Shape-checked and key-free: it goes into logs and the 250 reply.
      if (res.status === 202 && typeof emailId === "string" && EMAIL_ID.test(emailId) && this.#redact(emailId) === emailId) {
        return { ok: true, emailId };
      }
      const why = `expected 202 with an email_id, got ${res.headers.get("content-type") || "no content type"}`;
      return { ok: false, status: res.status, malformed: true, message: this.#redact(`Unexpected ${res.status} response (${why})`) };
    }
    const code = (body as { code?: unknown } | undefined)?.code;
    const retryHeader = res.headers.get("retry-after")?.trim();
    const seconds = retryHeader && /^[0-9]+$/.test(retryHeader) ? Number(retryHeader) : NaN;
    const retryAfter = Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    return {
      ok: false,
      status: res.status,
      ...(typeof code === "string" ? { code: this.#redact(code) } : {}),
      message: this.#redact(bodyError(body) || res.statusText || `HTTP ${res.status}`),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    };
  }

  #request(method: string, path: string, body?: Uint8Array, timeoutMs = this.#timeoutMs): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: "application/json",
      "User-Agent": this.#userAgent,
    };
    if (body) headers["Content-Type"] = "message/rfc822";
    // No redirects: they would replay the key and the message to another URL.
    return this.#fetch(this.baseUrl + path, { method, headers, body: body as RequestInit["body"], redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  }

  /** For text bound for logs or SMTP replies: no key, no URL credentials, one line. */
  #redact(text: string): string {
    return text
      .split(this.#apiKey)
      .join("[redacted]")
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
      .replace(/(\/\/)[^/\s?#]*@/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
  }
}

/** body: the parsed JSON, else the first 200 characters, else undefined when empty. */
async function readBody(res: Response): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
  try {
    return { ok: true, body: text ? JSON.parse(text) : undefined };
  } catch {
    return { ok: true, body: text.slice(0, 200) };
  }
}

function bodyError(body: unknown): string | undefined {
  if (typeof body === "string" && body) return body;
  const error = (body as { error?: unknown } | undefined)?.error;
  return typeof error === "string" ? error : undefined;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return "request timed out";
    const cause = (err as { cause?: unknown }).cause;
    if (!(cause instanceof Error)) return err.message;
    // undici wraps a failed dual-stack connect in an AggregateError with an empty message.
    const inner = cause instanceof AggregateError ? cause.errors : [cause];
    const detail = inner.map((e) => (e instanceof Error ? e.message || (e as { code?: string }).code : String(e))).filter(Boolean).join("; ");
    return detail ? `${err.message} (${detail})` : err.message;
  }
  return String(err);
}

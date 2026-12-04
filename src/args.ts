import { parseArgs } from "node:util";
import { DEFAULT_BASE_URL, INVALID_API_KEY, isValidApiKey, withoutCredentials } from "./api";
import { isValidTag } from "./tags";

export const USAGE = `Usage: npx @mx-forwarder/cli smtp --inbox <id> [options]

Runs a local SMTP server and posts every message it receives to a test inbox.

Options:
  --inbox <id>       Test inbox id (default: MXF_INBOX_ID)
  --port <n>         SMTP port (default: 1025)
  --host <addr>      Address to listen on (default: 127.0.0.1)
  --tag <tag>        Tag for every message (default: the +tag of mail sent to
                     the inbox's own address, else none)
  --api-key <key>    API key, role member or higher (default: MXF_API_KEY)
  --base-url <url>   API base URL (default: MXF_BASE_URL or ${DEFAULT_BASE_URL})
  -h, --help         Show this help
  -v, --version      Show the version`;

export interface SmtpOptions {
  inbox: string;
  port: number;
  host: string;
  tag: string | null;
  apiKey: string;
  baseUrl: string;
}

export type Command = { kind: "help" } | { kind: "version" } | { kind: "smtp"; options: SmtpOptions } | { kind: "error"; message: string };

export function parseCommand(argv: string[], env: Record<string, string | undefined>): Command {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        inbox: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        tag: { type: "string" },
        "api-key": { type: "string" },
        "base-url": { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
  const { values, positionals } = parsed;
  if (values.version) return { kind: "version" };
  if (values.help || positionals.length === 0) return { kind: "help" };
  if (positionals[0] !== "smtp") return { kind: "error", message: `Unknown command "${positionals[0]}"` };
  if (positionals.length > 1) return { kind: "error", message: `Unexpected argument "${positionals[1]}"` };

  const inbox = values.inbox ?? env.MXF_INBOX_ID;
  if (!inbox) return { kind: "error", message: "Missing --inbox <id> (or MXF_INBOX_ID)" };
  // URL parsing would resolve "." and ".." as path segments.
  if (inbox === "." || inbox === ".." || inbox.includes("/")) return { kind: "error", message: "Invalid --inbox: an inbox id has no '/' and is not '.' or '..'" };

  const apiKey = values["api-key"] ?? env.MXF_API_KEY;
  if (!apiKey) return { kind: "error", message: "Missing API key: set MXF_API_KEY or pass --api-key" };
  if (!isValidApiKey(apiKey)) return { kind: "error", message: INVALID_API_KEY };

  const port = values.port === undefined ? 1025 : /^[0-9]+$/.test(values.port) ? Number(values.port) : NaN;
  if (!Number.isInteger(port) || port > 65535) return { kind: "error", message: `Invalid --port "${values.port}"` };
  if (values.host !== undefined && !values.host.trim()) return { kind: "error", message: "Invalid --host: empty" };

  const tag = values.tag ?? null;
  if (tag !== null && !isValidTag(tag)) {
    return { kind: "error", message: `Invalid --tag "${tag}": 1-64 characters of a-z, 0-9, '.', '_' and '-'` };
  }

  const rawBaseUrl = values["base-url"] ?? (env.MXF_BASE_URL || DEFAULT_BASE_URL);
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");
  try {
    const url = new URL(baseUrl);
    // fetch refuses URLs with credentials, and its error would print them.
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || /[?#\s\x00-\x1f]/.test(rawBaseUrl)) throw new Error();
  } catch {
    // Not echoed: a pasted URL can carry a key.
    return { kind: "error", message: "Invalid base URL: it must be an http(s) URL without credentials, query or fragment" };
  }

  return { kind: "smtp", options: { inbox, port, host: values.host ?? "127.0.0.1", tag, apiKey, baseUrl } };
}

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

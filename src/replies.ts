import type { IngestResult } from "./api";

export interface SmtpReply {
  code: number;
  message: string;
}

const LIMIT_CODES = new Set(["storage_full", "daily_limit", "monthly_limit"]);

/**
 * 4xx when retrying can succeed (network, 429, 5xx), so the sender queues the message;
 * 5xx when the same message would be refused again.
 */
export function smtpReply(result: Exclude<IngestResult, { ok: true }>): SmtpReply {
  const { status, code, message } = result;
  if (status === 0) return { code: 451, message: `MX Forwarder unreachable: ${message}. Try again later` };
  if (result.malformed) return { code: 451, message: `Unexpected answer from MX Forwarder: ${message}. Try again later` };
  if (status === 429) {
    const wait = result.retryAfter !== undefined ? ` in ${result.retryAfter} s` : " later";
    return { code: 451, message: `Rate limited by MX Forwarder: ${message}. Try again${wait}` };
  }
  if (status >= 500 || status === 408) return { code: 451, message: `MX Forwarder error ${status}: ${message}. Try again later` };
  if (status === 413) return { code: 552, message: `Message too large for this plan: ${message}` };
  if (status === 403 && code && LIMIT_CODES.has(code)) return { code: 552, message: `Limit reached (${code}): ${message}` };
  if (status === 401) return { code: 550, message: "The relay's API key was rejected by MX Forwarder" };
  if (status === 403) return { code: 550, message: `Refused by MX Forwarder: ${message}` };
  if (status === 404) return { code: 550, message: `Inbox not found: ${message}` };
  if (status === 409) return { code: 550, message: `Inbox unavailable: ${message}` };
  return { code: 554, message: `Message refused by MX Forwarder (${status}): ${message}` };
}

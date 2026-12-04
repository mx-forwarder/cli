/** The server's tag rule: 1-64 characters of a-z, 0-9, '.', '_' and '-'. */
export const TAG_PATTERN = /^[a-z0-9._-]{1,64}$/;

export function isValidTag(tag: unknown): tag is string {
  return typeof tag === "string" && TAG_PATTERN.test(tag);
}

export type InboxRecipient = { tag: string | null } | { invalidTag: string };

/**
 * How the server reads `rcpt` when it is the inbox's own address: lowercased, split on the
 * first '+'. undefined when `rcpt` is any other address.
 */
export function inboxRecipient(rcpt: string, inboxEmail: string | null): InboxRecipient | undefined {
  if (!inboxEmail) return undefined;
  const addr = rcpt.toLowerCase();
  const at = addr.lastIndexOf("@");
  const inboxAt = inboxEmail.lastIndexOf("@");
  if (at < 0 || addr.slice(at + 1) !== inboxEmail.slice(inboxAt + 1).toLowerCase()) return undefined;
  const local = addr.slice(0, at);
  const plus = local.indexOf("+");
  if ((plus < 0 ? local : local.slice(0, plus)) !== inboxEmail.slice(0, inboxAt).toLowerCase()) return undefined;
  if (plus < 0) return { tag: null };
  const tag = local.slice(plus + 1);
  return isValidTag(tag) ? { tag } : { invalidTag: tag };
}

/**
 * One ingest per distinct recipient of the inbox's own (plain address untagged, each +tag), as
 * MX would deliver them. Mail to any other address (the usual case in local dev) goes in untagged.
 */
export function ingestTags(rcpts: string[], inboxEmail: string | null): (string | null)[] {
  const tags = new Set<string | null>();
  for (const rcpt of rcpts) {
    const r = inboxRecipient(rcpt, inboxEmail);
    if (r && "tag" in r) tags.add(r.tag);
  }
  return tags.size ? [...tags] : [null];
}

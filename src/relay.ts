import type { AddressInfo } from "node:net";
import { SMTPServer, type SMTPServerAddress, type SMTPServerSession } from "smtp-server";
import type { Api, InboxInfo } from "./api";
import { smtpReply } from "./replies";
import { inboxRecipient, ingestTags } from "./tags";

/** The server's per-message limit, 25 MiB; a plan's smaller limit comes back as 413 → 552. */
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

export interface RelayOptions {
  api: Pick<Api, "ingest">;
  inbox: InboxInfo;
  /** Every message gets this tag; otherwise the +tag of the inbox's own recipients. */
  tag?: string | null;
  port?: number;
  host?: string;
  maxBytes?: number;
  log?: (line: string) => void;
}

export interface Relay {
  host: string;
  port: number;
  close(): Promise<void>;
}

export async function startRelay(opts: RelayOptions): Promise<Relay> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const maxBytes = opts.maxBytes ?? MAX_MESSAGE_BYTES;

  const server = new SMTPServer({
    banner: "MX Forwarder local relay",
    authOptional: true,
    // Plain TCP on a local port: any credentials are accepted, so there is nothing to protect.
    allowInsecureAuth: true,
    // With STARTTLS advertised, clients upgrade and then reject the built-in self-signed cert.
    disabledCommands: ["STARTTLS"],
    size: maxBytes,
    logger: false,
    disableReverseLookup: true,
    // close() waits this long for open sessions (default 30 s), then answers them 421; docker stop allows 10 s.
    closeTimeout: 5_000,

    onAuth(auth, _session, cb) {
      cb(null, { user: auth.username || "relay" });
    },

    onRcptTo(address: SMTPServerAddress, session: SMTPServerSession, cb) {
      const r = opts.tag ? undefined : inboxRecipient(address.address, opts.inbox.email);
      if (r && "invalidTag" in r) {
        const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
        log(`${new Date().toISOString()} 553 from=<${from}> to=<${address.address}> refused: invalid tag`);
        return cb(smtpError(553, `Invalid tag "${r.invalidTag}": 1-64 characters of a-z, 0-9, '.', '_' and '-'`));
      }
      cb();
    },

    onData(stream, session, done) {
      let answered = false;
      const cb: typeof done = (err, message) => {
        if (answered) return;
        answered = true;
        done(err, message);
      };
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        if (!stream.sizeExceeded) chunks.push(chunk);
      });
      stream.on("error", (err) => {
        log(`${new Date().toISOString()} 451 read error: ${err.message}`);
        cb(smtpError(451, `Read error: ${err.message}`));
      });
      stream.on("end", () => {
        if (answered) return;
        const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
        const rcpts = session.envelope.rcptTo.map((r) => r.address);
        const tags = opts.tag ? [opts.tag] : ingestTags(rcpts, opts.inbox.email);
        const line = (code: number, detail: string) =>
          log(
            `${new Date().toISOString()} ${code} from=<${from}> to=${rcpts.map((r) => `<${r}>`).join(",")} tag=${tags.map((t) => t ?? "-").join(",")} size=${stream.byteLength} ${detail}`
          );

        if (stream.sizeExceeded) {
          line(552, `refused: over ${maxBytes} bytes`);
          return cb(smtpError(552, `Message exceeds ${maxBytes} bytes`));
        }

        const raw = Buffer.concat(chunks);
        deliver(opts.api, opts.inbox.id, raw, tags).then(
          (r) => {
            if (r.ok) {
              line(250, `email_id=${r.emailIds.join(",")}`);
              return cb(null, `OK: queued as ${r.emailIds.join(",")}`);
            }
            const reply = smtpReply(r.error);
            const http = r.error.status ? `HTTP ${r.error.status}${r.error.code ? ` ${r.error.code}` : ""}` : "network";
            const partial = r.emailIds.length ? ` (already ingested: ${r.emailIds.join(",")})` : "";
            line(reply.code, `${http}: ${r.error.message}${partial}`);
            cb(smtpError(reply.code, reply.message));
          },
          (err: unknown) => {
            line(451, `error: ${err instanceof Error ? err.message : String(err)}`);
            cb(smtpError(451, "Relay error. Try again later"));
          }
        );
      });
    },
  });

  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(opts.port ?? 1025, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  server.on("error", (err: Error) => log(`${new Date().toISOString()} server error: ${err.message}`));

  return {
    host,
    port: (server.server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

type Delivery =
  | { ok: true; emailIds: string[] }
  | { ok: false; emailIds: string[]; error: Extract<Awaited<ReturnType<Api["ingest"]>>, { ok: false }> };

async function deliver(api: RelayOptions["api"], id: string, raw: Uint8Array, tags: (string | null)[]): Promise<Delivery> {
  const emailIds: string[] = [];
  for (const tag of tags) {
    const r = await api.ingest(id, raw, tag);
    if (!r.ok) return { ok: false, emailIds, error: r };
    emailIds.push(r.emailId);
  }
  return { ok: true, emailIds };
}

function smtpError(code: number, message: string): Error {
  return Object.assign(new Error(message), { responseCode: code });
}

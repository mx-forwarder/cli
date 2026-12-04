#!/usr/bin/env node
import { createRequire } from "node:module";
import { Api, withoutCredentials } from "./api";
import { USAGE, isLoopback, parseCommand } from "./args";
import { startRelay } from "./relay";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

/** An exit code, or undefined while the relay runs. */
async function main(): Promise<number | undefined> {
  const command = parseCommand(process.argv.slice(2), process.env);
  switch (command.kind) {
    case "help":
      console.log(USAGE);
      return 0;
    case "version":
      console.log(version);
      return 0;
    case "error":
      console.error(`mxf: ${command.message}\n\n${USAGE}`);
      return 2;
  }

  const { options } = command;
  const api = new Api({ baseUrl: options.baseUrl, apiKey: options.apiKey, userAgent: `mx-forwarder-cli/${version}` });
  const inbox = await api.getInbox(options.inbox);
  const relay = await startRelay({ api, inbox, tag: options.tag, port: options.port, host: options.host });

  const target = inbox.email ? `${inbox.id} (${inbox.email})` : inbox.id;
  console.log(`SMTP relay listening on ${relay.host}:${relay.port} → test inbox ${target} at ${withoutCredentials(options.baseUrl)}`);
  const wildcard = relay.host === "0.0.0.0" || relay.host === "::";
  console.log(`Point your app at ${wildcard ? "this host" : `host ${relay.host}`}, port ${relay.port}, no TLS, any or no credentials. Ctrl+C to stop.`);
  if (!isLoopback(relay.host)) {
    console.warn(`Warning: listening on ${relay.host}. Anyone who can reach this port can put mail in the inbox.`);
  }

  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("Stopping: open SMTP sessions get up to 5 s to finish.");
    relay.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return undefined;
}

main().then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`mxf: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
);

// npm pack, then run the packed bin against a fake API and send it one message over SMTP.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";

const pkgDir = fileURLToPath(new URL("..", import.meta.url));
const rootModules = fileURLToPath(new URL("../node_modules", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "mxf-cli-pack-"));

const REQUIRED = ["package.json", "README.md", "LICENSE", "dist/cli.js"];
const EXPECTED_DEPS = ["smtp-server"];

function fail(msg) {
  console.error(`pack-smoke: ${msg}`);
  process.exitCode = 1;
}

function withTimeout(promise, ms, what) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref())]);
}

let child;
let api;
try {
  // Built first so the prepack build's log can't mix into npm's JSON.
  execFileSync("npm", ["run", "build", "--silent"], { cwd: pkgDir, stdio: ["ignore", "ignore", "inherit"] });
  const out = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: pkgDir, encoding: "utf8" });
  const [packed] = JSON.parse(out);
  const files = packed.files.map((f) => f.path);
  for (const f of REQUIRED) if (!files.includes(f)) fail(`missing ${f} in the tarball`);
  for (const f of files) if (/^(src|test|scripts)\//.test(f) || /^(tsup|vitest)\.config|^Dockerfile|^tsconfig/.test(f)) fail(`${f} should not be published`);

  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  if (manifest.private) fail("package is private");
  if (manifest.publishConfig?.access !== "public") fail("publishConfig.access must be public (scoped package)");
  if (JSON.stringify(Object.keys(manifest.dependencies ?? {})) !== JSON.stringify(EXPECTED_DEPS)) fail(`runtime dependencies should be ${EXPECTED_DEPS}`);
  if (!manifest.engines?.node) fail("engines.node missing");

  execFileSync("tar", ["-xzf", join(work, packed.filename), "-C", work]);
  // Stands in for the install npx does: the packed bin resolves smtp-server from here.
  symlinkSync(rootModules, join(work, "node_modules"), "dir");
  const bin = join(work, "package", manifest.bin.mxf);
  if (!readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n")) fail("bin has no node shebang");

  const version = execFileSync(process.execPath, [bin, "--version"], { encoding: "utf8" }).trim();
  if (version !== manifest.version) fail(`--version printed ${version}`);

  const posts = [];
  api = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && url.pathname === "/api/addresses/inb_smoke") {
        return res.end(JSON.stringify({ address: { id: "inb_smoke", kind: "test", local_part: "smoke", domain: "mx-inbox.dev" } }));
      }
      if (req.method === "POST" && url.pathname === "/api/addresses/inb_smoke/messages") {
        posts.push({ tag: url.searchParams.get("tag"), auth: req.headers.authorization, type: req.headers["content-type"], body: Buffer.concat(chunks).toString() });
        res.statusCode = 202;
        return res.end(JSON.stringify({ email_id: "01JSMOKE" }));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

  child = spawn(process.execPath, [bin, "smtp", "--inbox", "inb_smoke", "--port", "0", "--base-url", `http://127.0.0.1:${api.address().port}`], {
    env: { ...process.env, MXF_API_KEY: "mxf_smoke" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  const port = await withTimeout(
    new Promise((resolve, reject) => {
      child.stdout.on("data", () => {
        const m = /listening on 127\.0\.0\.1:(\d+)/.exec(stdout);
        if (m) resolve(Number(m[1]));
      });
      child.on("exit", (code) => reject(new Error(`relay exited with ${code}: ${stdout}`)));
    }),
    10_000,
    "relay start"
  );

  const transport = nodemailer.createTransport({ host: "127.0.0.1", port, secure: false });
  const info = await withTimeout(transport.sendMail({ from: "app@example.com", to: "smoke+pack@mx-inbox.dev", subject: "Pack smoke", text: "Code 482913" }), 10_000, "send");
  if (!/^250 .*01JSMOKE/.test(info.response)) fail(`unexpected SMTP reply ${info.response}`);
  const [post] = posts;
  if (posts.length !== 1) fail(`expected 1 ingest post, got ${posts.length}`);
  else if (post.tag !== "pack" || post.auth !== "Bearer mxf_smoke" || post.type !== "message/rfc822" || !post.body.includes("Subject: Pack smoke")) {
    fail(`unexpected ingest post ${JSON.stringify(post)}`);
  }
  if (!/ 250 from=<app@example.com> to=<smoke\+pack@mx-inbox.dev> tag=pack /.test(stdout)) fail(`no log line for the message:\n${stdout}`);

  const exit = new Promise((resolve) => child.on("exit", resolve));
  child.kill("SIGTERM");
  const code = await withTimeout(exit, 10_000, "relay stop");
  if (code !== 0) fail(`relay exited with ${code} on SIGTERM`);
  child = undefined;

  if (!process.exitCode) console.log(`pack-smoke: ok (${packed.filename}, ${files.length} files, ${packed.size} bytes)`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  child?.kill("SIGKILL");
  api?.close();
  rmSync(work, { recursive: true, force: true });
}

# @mx-forwarder/cli

[![CI](https://github.com/mx-forwarder/cli/actions/workflows/ci.yml/badge.svg)](https://github.com/mx-forwarder/cli/actions/workflows/ci.yml)

A local SMTP relay for [MX Forwarder](https://mx-forwarder.com/docs/testing) test inboxes. Point your app's SMTP settings at it, and every message it sends lands in a test inbox, where your tests can wait for it and read its OTP code or magic link.

Each message goes through HTTP ingest (`POST /api/addresses/{id}/messages`), the same pipeline and limits as mail received over MX.

## Quick start

```bash
export MXF_API_KEY=mf_live_…   # Dashboard > API keys, role member or higher
npx @mx-forwarder/cli smtp --inbox <inbox-id>
# SMTP relay listening on 127.0.0.1:1025 → test inbox <inbox-id> (qa7k2@mx-inbox.dev)
```

Then send mail to `127.0.0.1:1025`: no TLS, any credentials or none. Node.js 20 or later.

## Options

| Option | Default | |
|---|---|---|
| `--inbox <id>` | `MXF_INBOX_ID` | Test inbox id. |
| `--port <n>` | `1025` | SMTP port. |
| `--host <addr>` | `127.0.0.1` | Listen address. Only use `0.0.0.0` inside a container or a private network: anyone who can reach the port can put mail in the inbox. |
| `--tag <tag>` | | Tag every message. |
| `--api-key <key>` | `MXF_API_KEY` | Prefer the variable: flags show up in `ps`. |
| `--base-url <url>` | `MXF_BASE_URL` or `https://mx-forwarder.com` | |

## Tags

Without `--tag`, a message sent to the inbox's own address with a tag (`qa7k2+signup-42@mx-inbox.dev`) is ingested with that tag, as it would be over MX. A message to several tags of the inbox is ingested once per tag, plus once untagged if the plain address (`qa7k2@mx-inbox.dev`) is also a recipient. Mail to any other address (`alice@example.com`) is ingested untagged, so the relay works with the fake addresses of a dev database.

Each copy is a separate ingest. If one fails with a `451`, the copies already ingested stay, and the sender's retry ingests them again: a multi-tag message can show up twice under the tags that went through the first time. The log line lists them (`already ingested: …`).

## SMTP replies

One log line per message: time, reply code, envelope, tag, size, and the email id or the API error.

| Ingest answer | SMTP reply |
|---|---|
| 202 with an `email_id` | `250 OK: queued as <email_id>` |
| network error, timeout, 408, 429, 5xx, any other 2xx, unreadable body | `451`: the sender keeps the message and retries |
| 413 (over the plan's message size) | `552` |
| 403 `storage_full` / `daily_limit` / `monthly_limit` | `552` |
| 401, 403, 404, 409 | `550` |
| other 4xx (for example no `From:` header) | `554` |

Without `--tag`, a recipient on the inbox's own address with an invalid `+tag` is refused with `553` at `RCPT TO`, with its own log line.

Logs and replies never include the API key. A key with a space, line break or other character not allowed in an HTTP header is refused at startup.

## Your app's SMTP settings

Nodemailer:

```js
const transport = nodemailer.createTransport({ host: "127.0.0.1", port: 1025, secure: false });
```

Django (`settings.py`):

```python
EMAIL_BACKEND = "django.core.mail.backends.smtp.EmailBackend"
EMAIL_HOST = "127.0.0.1"
EMAIL_PORT = 1025
EMAIL_USE_TLS = False
EMAIL_USE_SSL = False
```

Rails (`config/environments/test.rb` or `development.rb`):

```ruby
config.action_mailer.delivery_method = :smtp
config.action_mailer.smtp_settings = { address: "127.0.0.1", port: 1025, enable_starttls_auto: false }
```

## Docker

The image listens on `0.0.0.0:1025` as a non-root user. Build it from a packed tarball, in this repository:

```bash
npm ci && npm pack
docker build -t mxf-smtp .
docker run --rm -p 127.0.0.1:1025:1025 -e MXF_API_KEY -e MXF_INBOX_ID=<inbox-id> mxf-smtp
```

Or from npm once published: `docker build --build-arg CLI_VERSION=0.1.0 -t mxf-smtp .`.

Extra arguments go to `mxf smtp`, for example `docker run … mxf-smtp --tag ci`. In Docker Compose, point the app at the service name:

```yaml
services:
  smtp:
    image: mxf-smtp
    environment: [MXF_API_KEY, MXF_INBOX_ID]
  app:
    environment:
      SMTP_HOST: smtp
      SMTP_PORT: "1025"
```

## Development

```sh
npm ci
npm run typecheck
npm test
npm run pack:smoke   # packs the tarball and runs the packed `mxf` against a fake API
```

`npm publish` fails unless `MXF_PUBLISH=1` is set, a guard against accidental publishes.

See also the SDKs for [TypeScript](https://github.com/mx-forwarder/typescript-sdk), [Python](https://github.com/mx-forwarder/python-sdk) and [Go](https://github.com/mx-forwarder/go-sdk).

## License

[MIT](LICENSE)

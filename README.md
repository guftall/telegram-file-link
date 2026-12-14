# Telegram File Link

A Cloudflare Worker Telegram bot that turns any forwarded file into a public
download link. Files are copied to any S3-compatible bucket; the bot replies
with a permanent URL that needs no authentication.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## How it works

```text
Telegram user ──forward file──▶ Bot (Cloudflare Worker)
                                    │
                      small files   │   files over 20 MB
                     (Bot API)      │   (MTProto, chunked)
                                    ▼
                          Durable Object queue
                                    │
                                    ▼
                        S3-compatible bucket
                                    │
                                    ▼
                    https://<worker>/f/<uuid>  ◀── public link
```

- Files up to 20 MiB are downloaded from Telegram's hosted Bot API and written
  straight to S3.
- Larger files go through a single Durable Object queue. It signs in as the
  same bot over MTProto, reads 512 KiB chunks, assembles them into 8 MiB S3
  multipart parts, and checkpoints every completed part in SQLite. Interrupted
  transfers resume instead of restarting.
- Telegram's 20 MB Bot API download limit is what forces the split. MTProto has
  no such limit, so 3 GB files work as long as Telegram itself accepts them.
- The bot edits one status message with live progress, then replaces it with
  the download link.

## Features

- No server to manage: deploy as a Cloudflare Worker.
- Configure everything from Telegram; only the bot token is needed at deploy
  time.
- Works with any S3-compatible storage (AWS S3, Cloudflare R2, Arvan, MinIO,
  Backblaze B2, …).
- Resumable multipart uploads with a progress percentage.
- Multiple admins; uploads can be open to everyone or restricted to admins.
- Public links support HTTP range requests, so downloads resume in the browser.
- No secrets in the repository and no secrets echoed back in chat.

## Requirements

- A Cloudflare account with Workers and Durable Objects enabled.
- Node.js 22 or newer.
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- A Telegram account username to become the bot admin.
- An S3-compatible bucket, its endpoint, region, access key ID and secret key.
- A Telegram API ID and API hash from <https://my.telegram.org/apps> (needed
  only for files over 20 MB; the setup wizard asks for them).

## Quick start

### 1. Install and deploy

```bash
git clone https://github.com/guftall/telegram-file-link.git
cd telegram-file-link
npm ci
npx wrangler login
npm run deploy
```

Copy the `https://telegram-file-link.<subdomain>.workers.dev` URL printed by
Wrangler. If the worker name is taken in your account, change `name` in
`wrangler.jsonc` first.

### 2. Connect the bot

```bash
pbpaste | npm run connect -- https://telegram-file-link.<subdomain>.workers.dev @your_username
```

The bot token is read from stdin, so it never appears in your shell history.
On macOS `pbpaste` works if the token is on the clipboard; otherwise use
`npm run connect -- <url> @your_username < token.txt`. The command:

- uploads `BOT_TOKEN`, `WEBHOOK_SECRET` and `ADMIN_USERNAME` as Worker secrets,
- registers the webhook with Telegram,
- installs the command menu.

### 3. Configure in Telegram

Open the bot, send `/start`, then `/setup`. The wizard asks for:

1. Telegram API ID
2. Telegram API hash
3. S3 endpoint
4. S3 region
5. S3 bucket
6. S3 access key ID
7. S3 secret key (your message is deleted immediately)
8. Key prefix inside the bucket (`skip` for `telegram`)
9. A live PUT/HEAD/DELETE test against the bucket

The configuration is stored in the Durable Object's SQLite storage, which is
encrypted at rest and not reachable from the internet. Forward a file to the
bot to verify the whole flow.

## Bot commands

| Command | Who | Description |
| --- | --- | --- |
| `/start`, `/help` | everyone | Usage information |
| `/setup` | admin | Full configuration wizard |
| `/s3` | admin | Change S3 settings only |
| `/telegram` | admin | Change Telegram app credentials only |
| `/status` | admin | Queue, session and configuration summary |
| `/test` | admin | Run the S3 PUT/HEAD/DELETE test |
| `/public on\|off` | admin | Allow everyone or only admins to upload |
| `/admin add\|remove\|list <id>` | admin | Manage admins by numeric user ID |
| `/cancel` | admin | Stop the current wizard |

The first message from the username passed to `connect` claims admin and pins
the numeric user ID. Later username changes do not affect access.

## S3 setup

Create a private bucket and grant the bot key these actions under its prefix:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": "arn:aws:s3:::YOUR_BUCKET/telegram/*"
    }
  ]
}
```

- Use the bucket's regional endpoint. Some providers expose a generic endpoint
  that redirects to the regional one, and signed S3 requests do not follow
  redirects.
- The region must match the bucket's signing region, or requests fail with
  `SignatureDoesNotMatch`.
- Both path-style (`https://host/bucket`) and virtual-host
  (`https://bucket.host`) endpoints are supported.
- The bucket stays private. The Worker proxies downloads, so links work without
  making objects public.

## Limits and costs

- Files up to 20 MiB use the Telegram Bot API; larger files require a valid
  API ID and API hash and use MTProto.
- The largest accepted file is bounded by Telegram's own per-file limit and by
  your S3 provider.
- Large transfers run one at a time in a Durable Object. Progress updates are
  throttled to roughly one edit every five seconds to stay well inside
  Telegram's rate limits.
- You pay for Cloudflare Workers/DO usage and for S3 storage and operations.
  Serving a download moves bytes from S3 through the Worker, so check your
  storage provider's egress pricing. Cloudflare does not charge Workers egress.

## Security model

- Anyone who has a link can download the file. There is no authentication or
  expiry; delete the object to revoke a link.
- Links are random UUIDs and are not listed anywhere, but they are public by
  design.
- The bot token is a Worker secret. The webhook rejects requests without the
  secret header.
- S3 credentials are stored in Durable Object storage and never echoed in chat.
  The setup wizard deletes the message containing the secret key.
- This bot is meant for private chats. Messages from groups and channels are
  ignored.

### Environment fallback

For existing deployments, `S3_BUCKET_URL`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`, `API_ID` and `API_HASH` are still read from Worker
secrets/vars when no in-bot configuration exists. New installations should use
`/setup` instead.

## Development

```bash
npm test                  # unit tests for URL building, masking, validators
npx wrangler dev          # local Worker
npx wrangler deploy --dry-run
```

`wrangler dev` needs `BOT_TOKEN` and `WEBHOOK_SECRET`, for example in an
uncommitted `.dev.vars` file. Durable Object state does not carry over from
production.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Storage test fails with HTTP 301/302 | Global S3 endpoint; use the regional endpoint |
| Storage test fails with `SignatureDoesNotMatch` | Wrong region |
| Storage test fails with `AccessDenied` | Key lacks one of the actions above |
| Bot does not answer | Webhook secret mismatch; re-run `npm run connect` |
| Large file fails immediately | Missing or invalid `API_ID`/`API_HASH`; run `/telegram` |
| `/setup` says "for the bot admin" | Make sure your Telegram username matches `ADMIN_USERNAME` |

## License

MIT. See [LICENSE](LICENSE).

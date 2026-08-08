# ReplayVault Backend — Deploy Guide

This folder is the complete server side of ReplayVault: a single Cloudflare Worker
(`worker.js`) that stores Minecraft ReplayMod recordings (`.mcpr` files) in R2 object
storage and their metadata in a D1 database. There is nothing to build and no
dependencies to install — you deploy the one file as-is.

You do **not** need a server, Docker, or any hosting experience. Everything runs on
Cloudflare's free tier.

## What's in this folder

| File | Purpose |
| --- | --- |
| `worker.js` | The whole API (auth, uploads, validation, public endpoints) |
| `schema.sql` | The database tables — applied once with a single command |
| `wrangler.jsonc` | Deployment config — you fill in one placeholder |
| `test/validate.test.mjs` | Unit tests for the replay-file validation (`node test/validate.test.mjs`) |

## One-time setup

### 1. Create a Cloudflare account

Sign up at <https://dash.cloudflare.com/sign-up> — the **free plan is fine**. You do
not need a domain or a credit card.

Note: creating an R2 bucket requires enabling R2 in the dashboard once
(Dashboard → R2 → "Get started"). It asks for a billing method for overages, but the
free allowance (10 GB) costs nothing.

### 2. Install Node.js and Wrangler

Install Node.js LTS from <https://nodejs.org> if you don't have it, then install
Cloudflare's CLI:

```
npm install -g wrangler
```

### 3. Log in

```
wrangler login
```

A browser window opens; approve the access request.

### 4. Create the database

From this `backend/` folder:

```
wrangler d1 create replayvault-db
```

The output includes a `database_id` (a long UUID). Open `wrangler.jsonc` and paste it
over the `00000000-...` placeholder marked `FILL-ME-IN`.

Then create the tables:

```
wrangler d1 execute replayvault-db --remote --file=schema.sql
```

### 5. Create the storage bucket

```
wrangler r2 bucket create replayvault-replays
```

(If you pick another name, change `bucket_name` in `wrangler.jsonc` to match.)

### 6. Set the signing secret

The Worker signs upload tokens with a secret only it knows. Generate a long random
string — for example:

- PowerShell: `-join ((1..64) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })`
- macOS/Linux: `openssl rand -hex 32`

Then run:

```
wrangler secret put AUTH_SECRET
```

and paste the string when prompted. Keep it private; if it ever leaks, just run the
command again with a new value (outstanding upload tokens expire within an hour).

### 7. Deploy

```
wrangler deploy
```

The output ends with your API's URL, something like:

```
https://replayvault-api.<your-account>.workers.dev
```

That URL is your `API_BASE`. Put it in:

- the mod's config (`apiBaseUrl`), and
- the website's `config.js` (`API_BASE`).

Redeploying after a change is the same single `wrangler deploy` command.

## Verify it works

Handshake (should return HTTP 200 with a 40-character `serverId`):

```
curl -s -X POST "https://replayvault-api.<your-account>.workers.dev/api/v1/auth/handshake" -H "Content-Type: application/json" -d "{\"uuid\":\"069a79f4-44e9-4726-a5be-fca90e38aaf5\",\"username\":\"Notch\"}"
```

Expected shape: `{"serverId":"<40 hex chars>","expiresInSeconds":300}`

Recent replays (should return HTTP 200 with an empty list on a fresh deploy):

```
curl -s "https://replayvault-api.<your-account>.workers.dev/api/v1/recent"
```

Expected: `{"replays":[]}`

If both respond like that, the Worker, database, and routing all work. Real uploads
additionally exercise R2 and the Mojang session check, which only the mod can do
(it requires a logged-in Minecraft client).

You can also run the local unit tests any time:

```
node test/validate.test.mjs
```

## Costs and limits (free tier)

For a small community this fits comfortably in Cloudflare's free tier:

- **Workers**: 100,000 requests/day free.
- **R2**: 10 GB storage free (a typical 10-minute replay is 2–10 MB, so roughly
  1,000–5,000 replays), plus generous free read/write operations. Downloads from R2
  via the Worker have **no egress fees**.
- **D1**: 5 GB storage and 5 million rows read/day free — metadata rows are tiny, so
  this is effectively unlimited here.

If the community outgrows 10 GB, R2 storage beyond that is about $0.015/GB-month.

Built-in protections: uploads are capped at 150 MB per file (configurable via
`MAX_UPLOAD_BYTES` in `wrangler.jsonc`), 30 uploads per player per day, and every
upload requires a Mojang-verified Minecraft account, so strangers cannot fill your
bucket anonymously.

## Custom domain (optional, later)

The `workers.dev` URL works forever, but if you own a domain on Cloudflare you can
serve the API from e.g. `api.yourdomain.com`:

1. Dashboard → Workers & Pages → `replayvault-api` → Settings → **Domains & Routes**
   → Add → Custom domain.
2. Enter `api.yourdomain.com` — Cloudflare creates the DNS record and certificate
   automatically.
3. Update `apiBaseUrl` in the mod config and `API_BASE` in the website config to the
   new URL. Nothing in the Worker needs to change.

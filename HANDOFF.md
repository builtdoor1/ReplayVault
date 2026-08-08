# ReplayVault — Handoff for the website owner

You're getting three things, all in this folder: a **website** (`docs/`), a **backend** (`backend/`), and the **mod** players install. You only need to deal with the first two. Total setup is ~20 minutes and runs on free tiers.

## Step 1 — Put the website up (5 minutes, GitHub Pages)

1. Create a GitHub repository (or use the one this folder is pushed to).
2. Make sure the `docs/` folder is in it, on the `main` branch.
3. On GitHub: **Settings → Pages → Build and deployment → Source: "Deploy from a branch" → Branch: `main`, folder: `/docs` → Save.**
4. A minute later your site is live at `https://<your-username>.github.io/<repo-name>/`.

That's it — the site immediately works in **demo mode** (fake players and replays) so you can see everything before touching a backend.

## Step 2 — Stand up the backend (15 minutes, Cloudflare free tier)

The backend is one file that stores replays and powers search. Follow **[`backend/README.md`](backend/README.md)** — it assumes you've never used Cloudflare and walks through every command. Short version:

```bash
npm install -g wrangler
wrangler login
cd backend
wrangler d1 create replayvault-db        # paste the printed id into wrangler.jsonc
wrangler d1 execute replayvault-db --remote --file=schema.sql
wrangler r2 bucket create replayvault-replays
wrangler secret put AUTH_SECRET          # paste any long random string
wrangler deploy
```

`wrangler deploy` prints your API URL, e.g. `https://replayvault-api.<your-account>.workers.dev`. Keep it.

## Step 3 — Connect the two (2 minutes)

1. Edit `docs/config.js`: set `API_BASE` to your API URL (in quotes). Commit + push. The demo banner disappears and the site now shows real uploads.
2. Give the API URL to whoever distributes the mod: players paste it into **Mod Menu → ReplayVault → API base URL** (and optionally the site URL for share links). If you control the mod build, those defaults can be baked in before release.

## What you are running (know this before going live)

- **Everything uploaded is public.** Players are told this in-game every time they hit record, and nothing uploads unless they explicitly recorded a clip — but you are the host, so takedowns are yours. To remove a replay:
  ```bash
  wrangler d1 execute replayvault-db --remote --command "DELETE FROM replays WHERE id='<replay-id>'"
  wrangler r2 object delete replayvault-replays/replays/<uploader-uuid>/<replay-id>.mcpr
  ```
  (The replay id and uploader UUID are both shown on the replay's page.)
- Uploaders are **cryptographically verified** Minecraft accounts (the same handshake real servers use), so a name on a profile really is that account.
- **Costs**: free until you're big. Cloudflare's free tier covers 10 GB of storage, 100k API requests/day, and R2 has no download-bandwidth fees. GitHub Pages is free. Note: since v0.2.0 players can attach an **MP4 screen recording** to each clip — videos are ~20–100× larger than replay files (a 5-minute 720p clip is roughly 50–100 MB), so the 10 GB fills after roughly 100–200 videos; watch usage in the Cloudflare dashboard (R2 → replayvault-replays) and consider the paid tier ($0.015/GB-month) if the community grows.
- Limits you can tune in `backend/wrangler.jsonc`: max upload size (default 150 MB), max replay duration (default 2 h).

## Optional later

- **Custom domain**: point one at GitHub Pages (site) and add a Worker route (API) — see the last section of `backend/README.md`.
- The mod's chat share-links use whatever site URL players set in their config; announce yours so links point at your domain.

## If something doesn't work

- Site shows demo banner → `API_BASE` in `docs/config.js` is still empty or misspelled (must start with `https://`, no trailing slash).
- Upload fails in-game → run the curl checks in `backend/README.md`'s "verify it works" section; 90% of issues are a missed `wrangler d1 execute … schema.sql` or missing `AUTH_SECRET`.
- Search finds nobody → nothing has been uploaded yet; profiles appear on first verified upload.

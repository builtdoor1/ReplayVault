# ReplayVault API Contract (v1)

Single source of truth for the mod (client), the Cloudflare Worker (backend), and the website (frontend). All three are versioned together; breaking changes bump `/api/v1` → `/api/v2`.

Base URL: configurable everywhere (mod config `apiBaseUrl`, site `config.js` `API_BASE`). Example: `https://replayvault-api.<account>.workers.dev`.

All request/response bodies are JSON unless stated. Errors: HTTP status + `{"error": "<human readable>"}`.
CORS: all `GET` endpoints send `Access-Control-Allow-Origin: *`. Upload/auth endpoints are called by the mod (not a browser) and need no CORS.

## Identity model

- **UUID is the permanent identifier.** Usernames are display-only and refreshed on every verified upload.
- Client-supplied UUID/username are **never trusted**. They are verified with an **offline cryptographic proof** — Mojang's APIs WAF-block all requests from Cloudflare Workers (verified 2026-08-08: 403 block page from sessionserver.mojang.com, api.mojang.com, and api.minecraftservices.com), so the classic joinServer/hasJoined handshake cannot run server-side. Instead:

```
1. mod  → POST /api/v1/auth/handshake        {"uuid": "<dashed-uuid>", "username": "<claimed>"}
        ← 200 {"serverId": "<40 lowercase hex chars>", "expiresInSeconds": 300}
2. mod  → POST /api/v1/auth/verify {
             "uuid": "<dashed-uuid>", "serverId": "<from step 1>",
             "certPublicKey":  "<b64 X.509 DER of the player's Mojang-issued profile key>",
             "certExpiresAtMs": <epoch ms>,
             "certSignature":  "<b64 — Mojang's SHA1withRSA signature over [uuid_msb i64][uuid_lsb i64][expiresAtMs i64][DER]>",
             "nonceSignature": "<b64 — player's SHA256withRSA signature over the ASCII serverId>",
             "skinPropertyValue": "<the profile's base64 textures property>",
             "skinPropertySignature": "<b64 — Mojang's SHA1withRSA signature over the value string>"
           }
        ← backend verifies, entirely offline, against Mojang's published signing keys
          (playerCertificateKeys / profilePropertyKeys from api.minecraftservices.com/publickeys,
          embedded in the worker; env MOJANG_KEYS_JSON overrides if Mojang ever rotates):
          (a) the certificate is Mojang-signed for exactly this uuid and unexpired,
          (b) the nonce signature proves possession of the certificate's private key,
          (c) the textures property is Mojang-signed and its profileId == uuid; its
              profileName becomes the canonical username.
        ← 200 {"token": "<opaque>", "expiresInSeconds": 3600, "username": "<canonical name>"}
```

- The mod obtains the certificate via `Minecraft.getProfileKeyPairManager().prepareKeyPair()` and the signed property via `sessionService.fetchProfile(uuid, true)` — both client-side calls Mojang permits. The mod's session access token is never sent to the backend.
- `serverId` is a server-generated single-use nonce, TTL 300 s, bound to the claimed uuid+username.
- `token` is an opaque HMAC-SHA256-signed blob `{u: uuid, n: canonicalName, e: unixExpiry}`; the backend alone can mint/verify it. Lifetime 1 h.

## Upload

```
PUT /api/v1/replays
  Authorization: Bearer <token>
  Content-Type:  application/octet-stream
  Content-Length: <bytes>                    (required)
  X-Replay-Title: <optional, ≤100 chars>    (display title; sanitized server-side)
Body: raw .mcpr bytes
→ 201 {"id": "<replayId>", "downloadUrl": "/api/v1/replays/<id>/download"}
→ 400 invalid file / failed validation      → 401 bad token      → 409 duplicate (same sha256 + uuid)
→ 413 too large                             → 429 rate limited
```

Server-side validation (no Minecraft involved — .mcpr is a plain zip):
- `Content-Length` ≤ `MAX_UPLOAD_BYTES` (env, default 157286400 = 150 MB).
- Valid zip; must contain entries `recording.tmcpr` and `metaData.json` (located via End-Of-Central-Directory + central directory parsing, using R2 range reads — never buffer the whole file).
- `metaData.json` must parse, with `fileFormat == "MCPR"`, `fileFormatVersion` ≥ 9, integer `duration` in `(0, MAX_DURATION_MS]` (env, default 7 200 000 = 2 h), `date` within `[1420070400000, now + 24h]`.
- Object keys are **always server-generated**: `replays/<uploader-uuid>/<replayId>.mcpr`. Client never influences storage paths (no path traversal surface).
- `replayId`: server-generated, 16 lowercase base32/hex chars.
- Metadata recorded in D1: uploader uuid, canonical username (from token), title, size, sha256, duration_ms, recorded_at (= metaData.date), uploaded_at, mc_version (metaData.mcversion), protocol, server_name (metaData.serverName), players_json (metaData.players).

Optional thumbnail (client-captured screenshot):
```
PUT /api/v1/replays/<id>/thumbnail     Authorization: Bearer <token>, Content-Type: image/jpeg, ≤ 512 KB
→ 204        (only the replay's own uploader may attach; stored at thumbs/<replayId>.jpg)
```

## Public read endpoints (website)

```
GET /api/v1/players?q=<prefix>                 → {"players":[{"uuid","username","replayCount","lastUploadAt"}]}   (≤20, prefix ≥ 2 chars, case-insensitive)
GET /api/v1/players/<uuid>                     → {"uuid","username","replayCount","totalDurationMs","firstSeenAt","lastUploadAt"}
GET /api/v1/players/<uuid>/replays?offset&limit→ {"total": n, "replays":[ReplaySummary]}      (limit ≤ 50, newest first)
GET /api/v1/replays/<id>                       → ReplayDetail
GET /api/v1/replays/<id>/download              → .mcpr stream, Content-Disposition: attachment; filename="<username>-<id>.mcpr"
GET /api/v1/replays/<id>/thumbnail.jpg         → image/jpeg or 404
GET /api/v1/recent?limit                       → {"replays":[ReplaySummary]}                   (site landing page)
```

`ReplaySummary`: `{id, uploaderUuid, uploaderName, title, durationMs, recordedAt, uploadedAt, sizeBytes, mcVersion, serverName, hasThumbnail}`
`ReplayDetail`: summary + `{protocol, players: [uuid...], sha256}`

Player head avatars on the site come straight from a public skin CDN (`https://crafthead.net/avatar/<uuid>`), not from this API.

## Rate limits (backend-enforced)

- `POST /auth/handshake`: 10/min per IP.
- `PUT /replays`: 30 per uuid per UTC day; 5 concurrent-ish per minute per uuid.
- On limit: `429` + `{"error": ...}`; mod backs off and retries later.

## Storage split (decided)

- **Object storage (R2)**: the `.mcpr` blobs and thumbnails. Large binary, immutable, served by streaming.
- **Database (D1/SQLite)**: metadata rows, players, nonces, rate counters. **No file bytes in the database, ever.**
- The website is fully static (GitHub Pages) and talks to the API with `fetch`.

## Publicness

Everything uploaded is public by design: profile pages, search, downloads need no auth. The mod uploads only replays the player explicitly recorded via the ReplayVault record button, and says so in-game when recording starts.

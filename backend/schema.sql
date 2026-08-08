-- ReplayVault D1 schema. Apply with:
--   wrangler d1 execute replayvault-db --remote --file=schema.sql
-- All timestamps are Unix milliseconds.

CREATE TABLE IF NOT EXISTS players (
  uuid           TEXT PRIMARY KEY,   -- dashed lowercase UUID
  username       TEXT NOT NULL,      -- canonical name from Mojang, refreshed on upload
  username_lower TEXT NOT NULL,
  first_seen_at  INTEGER NOT NULL,
  last_upload_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_players_username_lower ON players (username_lower);

CREATE TABLE IF NOT EXISTS replays (
  id            TEXT PRIMARY KEY,    -- 16 lowercase hex chars, server-generated
  player_uuid   TEXT NOT NULL,
  uploader_name TEXT NOT NULL,       -- canonical username at upload time
  title         TEXT,                -- sanitized X-Replay-Title, nullable
  size_bytes    INTEGER NOT NULL,
  sha256        TEXT NOT NULL,       -- lowercase hex of the full file
  duration_ms   INTEGER NOT NULL,
  recorded_at   INTEGER NOT NULL,    -- metaData.date
  uploaded_at   INTEGER NOT NULL,
  mc_version    TEXT,
  protocol      INTEGER,
  server_name   TEXT,
  players_json  TEXT,                -- JSON array of UUID strings from metaData.players
  has_thumbnail INTEGER NOT NULL DEFAULT 0,
  has_video INTEGER NOT NULL DEFAULT 0
);

-- Duplicate guard: one copy of a given file per uploader.
CREATE UNIQUE INDEX IF NOT EXISTS idx_replays_uuid_sha256 ON replays (player_uuid, sha256);
-- Player profile pages: newest first per player.
CREATE INDEX IF NOT EXISTS idx_replays_player_uploaded ON replays (player_uuid, uploaded_at DESC);
-- Landing page: newest overall.
CREATE INDEX IF NOT EXISTS idx_replays_uploaded ON replays (uploaded_at DESC);

CREATE TABLE IF NOT EXISTS nonces (
  nonce      TEXT PRIMARY KEY,       -- 40 lowercase hex chars (the serverId)
  uuid       TEXT NOT NULL,          -- claimed uuid the nonce is bound to
  username   TEXT NOT NULL,          -- claimed username the nonce is bound to
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nonces_expires ON nonces (expires_at);

CREATE TABLE IF NOT EXISTS rate_counters (
  key        TEXT PRIMARY KEY,       -- e.g. "hs:<ip>:<minute>", "upd:<uuid>:<utc-date>"
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_counters_expires ON rate_counters (expires_at);

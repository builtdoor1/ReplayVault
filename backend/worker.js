// ReplayVault API — single-file Cloudflare Worker (ES module, zero dependencies).
//
// Bindings (wrangler.jsonc): DB (D1), BUCKET (R2), secret AUTH_SECRET,
// optional vars MAX_UPLOAD_BYTES (default 150 MB), MAX_DURATION_MS (default 2 h).
//
// Implements API_CONTRACT.md v1 exactly. The .mcpr (zip) parsing/validation
// functions are pure — they operate on Uint8Array slices delivered by an async
// `rangeReader(offset, length)` callback — and are exported for unit testing.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MAX_UPLOAD_BYTES = 157286400; // 150 MB
const DEFAULT_MAX_DURATION_MS = 7200000; // 2 h
const NONCE_TTL_MS = 300000; // 5 min
const TOKEN_TTL_SEC = 3600; // 1 h
const MAX_THUMB_BYTES = 524288; // 512 KB
const MIN_RECORD_DATE_MS = 1420070400000; // 2015-01-01, pre-dates every ReplayMod release
const MAX_META_ENTRY_BYTES = 1048576; // metaData.json sanity cap (real files are ~300 bytes)
const MAX_CD_BYTES = 4194304; // central directory sanity cap
// EOCD record is 22 bytes plus a comment of up to 65535 bytes -> 65557 max span.
const EOCD_TAIL_BYTES = 66560;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const UUID_PATH = "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})";
const REPLAY_ID_PATH = "([a-z0-9]{16})";

// ---------------------------------------------------------------------------
// Pure .mcpr validation (exported, unit-tested in test/validate.test.mjs)
// ---------------------------------------------------------------------------

class ValidationError extends Error {}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Locate the End Of Central Directory record in the file's tail bytes.
// `tail` must end exactly at EOF. Scans backwards so a trailing zip comment
// (up to 65535 bytes) is tolerated; a candidate is only accepted when its
// declared comment length runs exactly to EOF.
function findEocd(tail, fileSize) {
  const tailStart = fileSize - tail.length;
  const dv = view(tail);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) !== 0x06054b50) continue;
    if (i + 22 + dv.getUint16(i + 20, true) !== tail.length) continue;
    const diskNum = dv.getUint16(i + 4, true);
    const cdDisk = dv.getUint16(i + 6, true);
    const entryCount = dv.getUint16(i + 10, true);
    const cdSize = dv.getUint32(i + 12, true);
    const cdOffset = dv.getUint32(i + 16, true);
    if (diskNum !== 0 || cdDisk !== 0) {
      throw new ValidationError("multi-disk zip archives are not supported");
    }
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new ValidationError("zip64 archives are not supported");
    }
    if (entryCount === 0) throw new ValidationError("zip archive has no entries");
    if (cdOffset + cdSize > tailStart + i) {
      throw new ValidationError("central directory extends past its end marker");
    }
    return { cdOffset, cdSize, entryCount };
  }
  throw new ValidationError("not a zip file (no End of Central Directory record)");
}

// Parse `entryCount` central directory records (signature 0x02014b50) out of
// the central directory bytes.
function parseCentralDirectory(cd, entryCount) {
  const dv = view(cd);
  const decoder = new TextDecoder();
  const entries = [];
  let pos = 0;
  for (let n = 0; n < entryCount; n++) {
    if (pos + 46 > cd.length) throw new ValidationError("central directory truncated");
    if (dv.getUint32(pos, true) !== 0x02014b50) {
      throw new ValidationError("bad central directory entry signature");
    }
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    if (pos + 46 + nameLen > cd.length) throw new ValidationError("central directory truncated");
    entries.push({
      name: decoder.decode(cd.subarray(pos + 46, pos + 46 + nameLen)),
      flags: dv.getUint16(pos + 8, true),
      method: dv.getUint16(pos + 10, true),
      compressedSize: dv.getUint32(pos + 20, true),
      uncompressedSize: dv.getUint32(pos + 24, true),
      localHeaderOffset: dv.getUint32(pos + 42, true),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// Compute where an entry's data starts. The local header's own name/extra
// lengths are authoritative here — streaming writers routinely store a
// different extra field locally than in the central directory copy.
function localEntryDataOffset(localHeader, localHeaderOffset) {
  if (localHeader.length < 30) throw new ValidationError("local file header truncated");
  const dv = view(localHeader);
  if (dv.getUint32(0, true) !== 0x04034b50) {
    throw new ValidationError("bad local file header signature");
  }
  return localHeaderOffset + 30 + dv.getUint16(26, true) + dv.getUint16(28, true);
}

// Inflate with an incremental output bound. The declared uncompressedSize is attacker-controlled,
// so the cap must be enforced while decompressing — a ~1MB deflate stream of zeros expands
// ~1000x and would otherwise OOM the isolate before any post-hoc size check runs.
async function inflateRaw(bytes, maxBytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ValidationError("decompressed data exceeds limit");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// Read and decompress one entry's data via range reads.
async function readEntryData(rangeReader, entry, maxBytes = MAX_META_ENTRY_BYTES) {
  if ((entry.flags & 0x1) !== 0) throw new ValidationError(`${entry.name} is encrypted`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new ValidationError(`${entry.name} uses unsupported compression method ${entry.method}`);
  }
  if (entry.compressedSize > maxBytes || entry.uncompressedSize > maxBytes) {
    throw new ValidationError(`${entry.name} is unreasonably large`);
  }
  const header = await rangeReader(entry.localHeaderOffset, 30);
  const dataOffset = localEntryDataOffset(header, entry.localHeaderOffset);
  const raw = await rangeReader(dataOffset, entry.compressedSize);
  if (raw.length !== entry.compressedSize) throw new ValidationError(`${entry.name} data truncated`);
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new ValidationError(`${entry.name} stored entry size mismatch`);
    }
    return raw;
  }
  let inflated;
  try {
    inflated = await inflateRaw(raw, maxBytes);
  } catch (e) {
    if (e instanceof ValidationError) throw e;
    throw new ValidationError(`${entry.name} deflate data is corrupt`);
  }
  if (inflated.length !== entry.uncompressedSize) {
    throw new ValidationError(`${entry.name} inflated size mismatch`);
  }
  return inflated;
}

// Contract checks on a parsed metaData.json object. Returns the fields the
// database stores; throws ValidationError with a specific message otherwise.
function validateMetaData(meta, { maxDurationMs = DEFAULT_MAX_DURATION_MS, now = Date.now() } = {}) {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    throw new ValidationError("metaData.json must be a JSON object");
  }
  if (meta.fileFormat !== "MCPR") throw new ValidationError('metaData fileFormat must be "MCPR"');
  if (!Number.isInteger(meta.fileFormatVersion) || meta.fileFormatVersion < 9) {
    throw new ValidationError("metaData fileFormatVersion must be an integer >= 9");
  }
  if (!Number.isInteger(meta.duration) || meta.duration <= 0 || meta.duration > maxDurationMs) {
    throw new ValidationError(`metaData duration must be an integer between 1 and ${maxDurationMs} ms`);
  }
  if (!Number.isInteger(meta.date) || meta.date < MIN_RECORD_DATE_MS || meta.date > now + 86400000) {
    throw new ValidationError("metaData date is outside the accepted range");
  }
  if (meta.protocol !== undefined && meta.protocol !== null && !Number.isInteger(meta.protocol)) {
    throw new ValidationError("metaData protocol must be an integer");
  }
  if (meta.players !== undefined && !Array.isArray(meta.players)) {
    throw new ValidationError("metaData players must be an array");
  }
  return {
    durationMs: meta.duration,
    recordedAt: meta.date,
    mcVersion: typeof meta.mcversion === "string" ? meta.mcversion.slice(0, 32) : null,
    protocol: Number.isInteger(meta.protocol) ? meta.protocol : null,
    serverName: typeof meta.serverName === "string" ? meta.serverName.slice(0, 128) : null,
    players: (meta.players ?? []).filter((p) => typeof p === "string").slice(0, 200),
  };
}

// Full .mcpr validation over a rangeReader — never reads more than the tail,
// the central directory, and the metaData.json entry.
async function validateMcpr(rangeReader, fileSize, opts = {}) {
  if (!Number.isInteger(fileSize) || fileSize < 22) {
    throw new ValidationError("file is too small to be a zip archive");
  }
  const tailLen = Math.min(fileSize, EOCD_TAIL_BYTES);
  const tail = await rangeReader(fileSize - tailLen, tailLen);
  if (tail.length !== tailLen) throw new ValidationError("could not read end of file");
  const { cdOffset, cdSize, entryCount } = findEocd(tail, fileSize);
  if (cdSize > MAX_CD_BYTES) throw new ValidationError("central directory is unreasonably large");
  const cd = await rangeReader(cdOffset, cdSize);
  if (cd.length !== cdSize) throw new ValidationError("could not read central directory");
  const entries = parseCentralDirectory(cd, entryCount);
  const byName = new Map(entries.map((e) => [e.name, e]));
  if (!byName.has("recording.tmcpr")) {
    throw new ValidationError("not a replay file: missing recording.tmcpr");
  }
  const metaEntry = byName.get("metaData.json");
  if (!metaEntry) throw new ValidationError("not a replay file: missing metaData.json");
  const metaBytes = await readEntryData(rangeReader, metaEntry);
  let meta;
  try {
    meta = JSON.parse(new TextDecoder().decode(metaBytes));
  } catch {
    throw new ValidationError("metaData.json is not valid JSON");
  }
  return { ...validateMetaData(meta, opts), entryNames: entries.map((e) => e.name) };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function intEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function err(status, message) {
  return json(status, { error: message });
}

function withCors(resp) {
  const headers = new Headers(resp.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(resp.body, { status: resp.status, headers });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function normalizeUuid(v) {
  return typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : null;
}

function randomHex(nBytes) {
  const bytes = crypto.getRandomValues(new Uint8Array(nBytes));
  return hex(bytes);
}

function hex(bytes) {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function utf8(str) {
  return new TextEncoder().encode(str);
}

function b64urlEncode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  try {
    const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function sanitizeTitle(raw) {
  if (typeof raw !== "string") return null;
  const t = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 100);
  return t.length > 0 ? t : null;
}

function clampInt(value, min, max, fallback) {
  if (value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseContentLength(request) {
  const raw = request.headers.get("Content-Length");
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}

async function safeDelete(env, key) {
  try {
    await env.BUCKET.delete(key);
  } catch {
    // Best effort — an orphaned object is preferable to masking the real error.
  }
}

// ---------------------------------------------------------------------------
// Auth: HMAC tokens + Mojang session-server handshake
// ---------------------------------------------------------------------------

let cachedKey = null;
let cachedSecret = null;

async function hmacKey(env) {
  if (typeof env.AUTH_SECRET !== "string" || env.AUTH_SECRET.length === 0) {
    throw new Error("AUTH_SECRET secret is not configured");
  }
  if (cachedKey === null || cachedSecret !== env.AUTH_SECRET) {
    cachedSecret = env.AUTH_SECRET;
    cachedKey = await crypto.subtle.importKey(
      "raw",
      utf8(env.AUTH_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }
  return cachedKey;
}

async function mintToken(env, uuid, username) {
  const payload = b64urlEncode(
    utf8(JSON.stringify({ u: uuid, n: username, e: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC })),
  );
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), utf8(payload));
  return `${payload}.${b64urlEncode(new Uint8Array(sig))}`;
}

// Returns {u, n} or null. crypto.subtle.verify performs the constant-time
// signature comparison.
async function verifyToken(env, token) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const sig = b64urlDecode(sigB64);
  if (sig === null || sig.length !== 32) return null;
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(env), sig, utf8(payloadB64));
  if (!valid) return null;
  const payloadBytes = b64urlDecode(payloadB64);
  if (payloadBytes === null) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return null;
  }
  const uuid = normalizeUuid(payload?.u);
  if (uuid === null || typeof payload.n !== "string") return null;
  if (!Number.isInteger(payload.e) || payload.e <= Math.floor(Date.now() / 1000)) return null;
  return { u: uuid, n: payload.n };
}

async function requireAuth(request, env) {
  const m = /^Bearer\s+(\S+)$/.exec(request.headers.get("Authorization") ?? "");
  return m ? verifyToken(env, m[1]) : null;
}

// ---------------------------------------------------------------------------
// Rate limiting (D1 counters)
// ---------------------------------------------------------------------------

async function underLimit(env, key, limit, ttlMs) {
  const row = await env.DB.prepare(
    "INSERT INTO rate_counters (key, count, expires_at) VALUES (?1, 1, ?2) " +
      "ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(key, Date.now() + ttlMs)
    .first();
  return row.count <= limit;
}

// ---------------------------------------------------------------------------
// Handlers: auth
// ---------------------------------------------------------------------------

async function handleHandshake(request, env) {
  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await underLimit(env, `hs:${ip}:${Math.floor(now / 60000)}`, 10, 120000))) {
    return err(429, "too many handshake requests, try again in a minute");
  }
  const body = await readJson(request);
  if (body === null) return err(400, "request body must be a JSON object");
  const uuid = normalizeUuid(body.uuid);
  if (uuid === null) return err(400, "uuid must be a dashed UUID");
  if (typeof body.username !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(body.username)) {
    return err(400, "username must be 1-16 letters, digits, or underscores");
  }
  const serverId = randomHex(20); // 40 lowercase hex chars
  await env.DB.batch([
    // Piggybacked cleanup of expired nonces and rate counters.
    env.DB.prepare("DELETE FROM nonces WHERE expires_at < ?1").bind(now),
    env.DB.prepare("DELETE FROM rate_counters WHERE expires_at < ?1").bind(now),
    env.DB.prepare("INSERT INTO nonces (nonce, uuid, username, expires_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(serverId, uuid, body.username, now + NONCE_TTL_MS),
  ]);
  return json(200, { serverId, expiresInSeconds: NONCE_TTL_MS / 1000 });
}

async function handleVerify(request, env) {
  const body = await readJson(request);
  if (body === null) return err(400, "request body must be a JSON object");
  const uuid = normalizeUuid(body.uuid);
  if (uuid === null) return err(400, "uuid must be a dashed UUID");
  if (typeof body.serverId !== "string" || !/^[0-9a-f]{40}$/.test(body.serverId)) {
    return err(400, "serverId must be 40 lowercase hex characters");
  }
  const row = await env.DB.prepare("SELECT uuid, username, expires_at FROM nonces WHERE nonce = ?1")
    .bind(body.serverId)
    .first();
  if (row === null) return err(401, "unknown or expired serverId");
  // Single use: consume the nonce before any further checks.
  await env.DB.prepare("DELETE FROM nonces WHERE nonce = ?1").bind(body.serverId).run();
  if (row.expires_at < Date.now()) return err(401, "serverId expired");
  if (row.uuid !== uuid) return err(401, "serverId was not issued for this uuid");

  // Offline cryptographic verification. Mojang's WAF blocks ALL its API hosts from
  // Cloudflare Workers egress (verified 2026-08-08: 403 block page on sessionserver,
  // api.mojang.com, and api.minecraftservices.com), so hasJoined is unusable here.
  // Instead the client proves account ownership with its Mojang-issued player
  // certificate: Mojang signs (uuid | expiry | pubkey) with the well-known
  // playerCertificateKeys, and the client signs our nonce with the certificate's
  // private key. The canonical username comes from the player's Mojang-signed
  // textures property (profilePropertyKeys). No network calls needed.
  const result = await verifyIdentityProof(body, uuid, env);
  if (!result.ok) return err(401, result.error);
  const token = await mintToken(env, uuid, result.username);
  return json(200, { token, expiresInSeconds: TOKEN_TTL_SEC, username: result.username });
}

// Mojang services public keys (https://api.minecraftservices.com/publickeys,
// fetched 2026-08-08). They rotate rarely; override via env.MOJANG_KEYS_JSON
// (same JSON shape as the endpoint) without a code change if they ever do.
const MOJANG_KEYS = {
  playerCertificateKeys: [
    "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAylB4B6m5lz7jwrcFz6Fd/fnfUhcvlxsTSn5kIK/2aGG1C3kMy4VjhwlxF6BFUSnfxhNswPjh3ZitkBxEAFY25uzkJFRwHwVA9mdwjashXILtR6OqdLXXFVyUPIURLOSWqGNBtb08EN5fMnG8iFLgEJIBMxs9BvF3s3/FhuHyPKiVTZmXY0WY4ZyYqvoKR+XjaTRPPvBsDa4WI2u1zxXMeHlodT3lnCzVvyOYBLXL6CJgByuOxccJ8hnXfF9yY4F0aeL080Jz/3+EBNG8RO4ByhtBf4Ny8NQ6stWsjfeUIvH7bU/4zCYcYOq4WrInXHqS8qruDmIl7P5XXGcabuzQstPf/h2CRAUpP/PlHXcMlvewjmGU6MfDK+lifScNYwjPxRo4nKTGFZf/0aqHCh/EAsQyLKrOIYRE0lDG3bzBh8ogIMLAugsAfBb6M3mqCqKaTMAf/VAjh5FFJnjS+7bE+bZEV0qwax1CEoPPJL1fIQjOS8zj086gjpGRCtSy9+bTPTfTR/SJ+VUB5G2IeCItkNHpJX2ygojFZ9n5Fnj7R9ZnOM+L8nyIjPu3aePvtcrXlyLhH/hvOfIOjPxOlqW+O5QwSFP4OEcyLAUgDdUgyW36Z5mB285uKW/ighzZsOTevVUG2QwDItObIV6i8RCxFbN2oDHyPaO5j1tTaBNyVt8CAwEAAQ==",
    "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAt4t9NPuu7cktclnaH7eZj0omkLcJHeLz5MKsyJEntHZ0INtuBjSSul3Pp3pBeJN8k3ADdcdBLUN90bcAi7WsQqTx3Ft363q3W7TbM8j2iTEdp/0uVspoRt/DP1tkaWFs/w2WwUv9jbVoBUzfUc4pSTIxRwdjmqjZQfvjwKNDbOx3IhP2H0WXodbISejPi1wBZqNW4m1rnZAXp/EpUguxA8mobCa4vUCBkyFDyXdl69/wUSJHyCPmgcMJ364OlAhIqtwVPShBZObvrK/f0BYk6ShJD3N7TFDatSYsIIdcTKRknaIm91s+EsMrdB9U4Yw+ZJ/pyCB4S3vk8zfDCnb0DWIxYH3/EMzaxl77djmTmMzi/JDITup5z3jfWtRZmrAhU2/+W5IO5hEpo3/bCS9PXIY5xb41Lmp2ZO8dXKtyD66Chchy0W129n8vPl2GIruOdrxsjZAHnneyAb9jm0uaGaphwnEnuecX/qgHY6ZMtayvLLsPst8PO6R1vufMy8WqjK+j7LnC1krL7CPDg0NEhyQTmw5l+NCNjSlvB1juM9V4PARg0bYCOkGXm7ydRCjSSH8CJXZpwnd5cBB5WKAX3KPzutRgMi/LFwNSMZzFuUyXaYOZPpD259yqph1LmGqegEdDriACVU+dVEONFMm8eIuBofe7ljmsAFKW9BINwK0CAwEAAQ==",
  ],
  profilePropertyKeys: [
    "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAylB4B6m5lz7jwrcFz6Fd/fnfUhcvlxsTSn5kIK/2aGG1C3kMy4VjhwlxF6BFUSnfxhNswPjh3ZitkBxEAFY25uzkJFRwHwVA9mdwjashXILtR6OqdLXXFVyUPIURLOSWqGNBtb08EN5fMnG8iFLgEJIBMxs9BvF3s3/FhuHyPKiVTZmXY0WY4ZyYqvoKR+XjaTRPPvBsDa4WI2u1zxXMeHlodT3lnCzVvyOYBLXL6CJgByuOxccJ8hnXfF9yY4F0aeL080Jz/3+EBNG8RO4ByhtBf4Ny8NQ6stWsjfeUIvH7bU/4zCYcYOq4WrInXHqS8qruDmIl7P5XXGcabuzQstPf/h2CRAUpP/PlHXcMlvewjmGU6MfDK+lifScNYwjPxRo4nKTGFZf/0aqHCh/EAsQyLKrOIYRE0lDG3bzBh8ogIMLAugsAfBb6M3mqCqKaTMAf/VAjh5FFJnjS+7bE+bZEV0qwax1CEoPPJL1fIQjOS8zj086gjpGRCtSy9+bTPTfTR/SJ+VUB5G2IeCItkNHpJX2ygojFZ9n5Fnj7R9ZnOM+L8nyIjPu3aePvtcrXlyLhH/hvOfIOjPxOlqW+O5QwSFP4OEcyLAUgDdUgyW36Z5mB285uKW/ighzZsOTevVUG2QwDItObIV6i8RCxFbN2oDHyPaO5j1tTaBNyVt8CAwEAAQ==",
    "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAra4Y2wu3rWEW7cDTDRRd4IvUD140Y12SaG3k4V3UwT/pDnnX5itOcYiZA0qf4VCpJDp2PifOL+Pr/ph/G9/6ZoIxkBeGENo+S7i9BqizJy9cmZocpyx+RkZaw9+frCGNLuYLrxziNWiXFACJSg2mHACR7+6NkGN8d/16/3PxMnvGSyLT7JKGUgqj1Q3oW7k+NLXR9sw6oRELOcnUvZVa2bcglv8vlcyPqqnBhydLfHI85Z5WnIYZviZ3Bb4dv5Fme726BGOtEY7kz40RfiwjT3xYKYKPJUS3/crPX6eugmWyrWdddKaePrW88bp17Z5NIStlJ5KJJk4coha8O+P7onDqmbHwLqPTeR51njkgZ+DJWT6fz8ku9OWQn6I/FxqN14iYIghDJijmKvEwsI7FJ5X2ttPXEvBYLmpj2j0lQQcUIqH7hkiZ+mCW0GYawJgbAeNAraM9sP+76MyAGITtAsXv1IQmah+7OeDJOToG2Kb1Dl0Va+HiP9MPpcnO7kbn6dqAyhNvRNmHnsUOiEcLhW9Rk7xz87IBV/cGKbUDgxu8cYY0P512DWt5+Jmr8W10FDFdLmkJt1taWxNxApM2CiFPCimk02koyLZDW9nqpWNw6qS/TOYPdz438qEuamtYUJ+u6WhBjK8xAJEAt5k3gDKX+nlTiG3N6se09D62fS8CAwEAAQ==",
  ],
};

function mojangKeys(env) {
  if (env?.MOJANG_KEYS_JSON) {
    try {
      const parsed = JSON.parse(env.MOJANG_KEYS_JSON);
      return {
        playerCertificateKeys: (parsed.playerCertificateKeys ?? []).map((k) => k.publicKey ?? k),
        profilePropertyKeys: (parsed.profilePropertyKeys ?? []).map((k) => k.publicKey ?? k),
      };
    } catch {
      // fall through to the baked-in keys
    }
  }
  return MOJANG_KEYS;
}

async function rsaVerify(spkiBytes, hash, sigBytes, dataBytes) {
  let key;
  try {
    key = await crypto.subtle.importKey("spki", spkiBytes, { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
  } catch {
    return false;
  }
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, dataBytes);
}

async function rsaVerifyAny(spkiB64List, hash, sigBytes, dataBytes) {
  for (const b64 of spkiB64List) {
    const spki = b64urlDecode(b64);
    if (spki !== null && (await rsaVerify(spki, hash, sigBytes, dataBytes))) return true;
  }
  return false;
}

/**
 * Verifies the client's identity proof entirely offline. Exported for tests
 * (pass `keysOverride` to use synthetic keys instead of Mojang's).
 *
 * The certificate's signed payload layout is byte-for-byte what Minecraft's own
 * ProfilePublicKey.Data.signedPayload builds (verified against decompiled 1.21.11):
 * [uuid msb int64 BE][uuid lsb int64 BE][expiresAt epoch-ms int64 BE][X.509 DER pubkey],
 * signed by Mojang with SHA1withRSA. The textures property is SHA1withRSA over the
 * raw base64 string. The nonce is signed by the player with SHA256withRSA — the
 * same algorithm Minecraft itself uses for player-key signatures.
 */
async function verifyIdentityProof(body, uuid, env, keysOverride = null) {
  const keys = keysOverride ?? mojangKeys(env);
  const fields = {
    certPublicKey: 3000,
    certSignature: 3000,
    nonceSignature: 3000,
    skinPropertyValue: 16384,
    skinPropertySignature: 3000,
  };
  for (const [name, max] of Object.entries(fields)) {
    if (typeof body[name] !== "string" || body[name].length === 0 || body[name].length > max) {
      return { ok: false, error: `${name} missing or invalid` };
    }
  }
  if (!Number.isFinite(body.certExpiresAtMs)) return { ok: false, error: "certExpiresAtMs missing" };
  if (body.certExpiresAtMs <= Date.now()) return { ok: false, error: "player certificate has expired — restart the game to refresh it" };

  const der = b64urlDecode(body.certPublicKey);
  const certSig = b64urlDecode(body.certSignature);
  const nonceSig = b64urlDecode(body.nonceSignature);
  const propSig = b64urlDecode(body.skinPropertySignature);
  if (der === null || certSig === null || nonceSig === null || propSig === null) {
    return { ok: false, error: "malformed base64 in identity proof" };
  }

  // 1. Mojang vouches for (uuid, expiry, public key).
  const undashed = uuid.replaceAll("-", "");
  const payload = new Uint8Array(24 + der.length);
  const dv = new DataView(payload.buffer);
  for (let i = 0; i < 16; i++) payload[i] = parseInt(undashed.slice(i * 2, i * 2 + 2), 16);
  dv.setBigUint64(16, BigInt(Math.floor(body.certExpiresAtMs)));
  payload.set(der, 24);
  if (!(await rsaVerifyAny(keys.playerCertificateKeys, "SHA-1", certSig, payload))) {
    return { ok: false, error: "player certificate is not signed by Mojang for this uuid" };
  }

  // 2. The client holds the certificate's private key (fresh nonce, no replay).
  if (!(await rsaVerify(der, "SHA-256", nonceSig, utf8(body.serverId)))) {
    return { ok: false, error: "nonce signature does not match the certified key" };
  }

  // 3. Mojang vouches for the canonical profile name (signed textures property).
  if (!(await rsaVerifyAny(keys.profilePropertyKeys, "SHA-1", propSig, utf8(body.skinPropertyValue)))) {
    return { ok: false, error: "profile property is not signed by Mojang" };
  }
  let textures;
  try {
    textures = JSON.parse(new TextDecoder().decode(b64urlDecode(body.skinPropertyValue)));
  } catch {
    return { ok: false, error: "profile property is not valid JSON" };
  }
  if (typeof textures?.profileId !== "string" || textures.profileId.toLowerCase() !== undashed) {
    return { ok: false, error: "profile property belongs to a different uuid" };
  }
  if (typeof textures.profileName !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(textures.profileName)) {
    return { ok: false, error: "profile property has no valid profile name" };
  }
  return { ok: true, username: textures.profileName };
}

// ---------------------------------------------------------------------------
// Handlers: upload
// ---------------------------------------------------------------------------

async function handleUpload(request, env) {
  const auth = await requireAuth(request, env);
  if (auth === null) return err(401, "missing or invalid token");

  // Reject on the declared size before touching the body.
  const size = parseContentLength(request);
  if (size === null) return err(400, "Content-Length header is required");
  const maxBytes = intEnv(env.MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES);
  if (size > maxBytes) return err(413, `file exceeds the ${maxBytes} byte limit`);
  if (size < 22) return err(400, "file is too small to be a replay");
  if (request.body === null) return err(400, "request body is required");

  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (!(await underLimit(env, `upd:${auth.u}:${day}`, 30, 90000000))) {
    return err(429, "daily upload limit reached (30 per day)");
  }
  if (!(await underLimit(env, `upm:${auth.u}:${Math.floor(now / 60000)}`, 5, 120000))) {
    return err(429, "too many uploads this minute, slow down");
  }

  const replayId = randomHex(8); // 16 lowercase hex chars, matches ^[a-z0-9]{16}$
  const key = `replays/${auth.u}/${replayId}.mcpr`;

  // Stream to R2 while hashing — never buffer the file. FixedLengthStream
  // gives R2 the length it needs to accept a stream, and fails the upload if
  // the actual body size differs from Content-Length.
  const [toBucket, toHash] = request.body.tee();
  const fixed = new FixedLengthStream(size);
  const digester = new crypto.DigestStream("SHA-256");
  let object;
  try {
    [object] = await Promise.all([
      env.BUCKET.put(key, fixed.readable, {
        httpMetadata: { contentType: "application/octet-stream" },
      }),
      toBucket.pipeTo(fixed.writable),
      toHash.pipeTo(digester),
    ]);
  } catch {
    await safeDelete(env, key);
    return err(400, "request body did not match Content-Length");
  }
  if (!object || object.size !== size) {
    await safeDelete(env, key);
    return err(400, "stored object size does not match Content-Length");
  }
  const sha256 = hex(new Uint8Array(await digester.digest));

  const dup = await env.DB.prepare("SELECT id FROM replays WHERE player_uuid = ?1 AND sha256 = ?2")
    .bind(auth.u, sha256)
    .first();
  if (dup !== null) {
    await safeDelete(env, key);
    return err(409, "duplicate: you already uploaded this exact replay");
  }

  const rangeReader = async (offset, length) => {
    const part = await env.BUCKET.get(key, { range: { offset, length } });
    if (part === null) throw new Error("stored object disappeared during validation");
    return new Uint8Array(await part.arrayBuffer());
  };
  let meta;
  try {
    meta = await validateMcpr(rangeReader, size, {
      maxDurationMs: intEnv(env.MAX_DURATION_MS, DEFAULT_MAX_DURATION_MS),
    });
  } catch (e) {
    await safeDelete(env, key);
    if (e instanceof ValidationError) return err(400, `invalid replay file: ${e.message}`);
    throw e;
  }

  const title = sanitizeTitle(request.headers.get("X-Replay-Title"));
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO replays (id, player_uuid, uploader_name, title, size_bytes, sha256, " +
          "duration_ms, recorded_at, uploaded_at, mc_version, protocol, server_name, players_json, has_thumbnail) " +
          "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0)",
      ).bind(
        replayId, auth.u, auth.n, title, size, sha256,
        meta.durationMs, meta.recordedAt, now, meta.mcVersion, meta.protocol, meta.serverName,
        JSON.stringify(meta.players),
      ),
      env.DB.prepare(
        "INSERT INTO players (uuid, username, username_lower, first_seen_at, last_upload_at) " +
          "VALUES (?1, ?2, ?3, ?4, ?4) " +
          "ON CONFLICT(uuid) DO UPDATE SET username = ?2, username_lower = ?3, last_upload_at = ?4",
      ).bind(auth.u, auth.n, auth.n.toLowerCase(), now),
    ]);
  } catch (e) {
    await safeDelete(env, key);
    if (String(e?.message).includes("UNIQUE")) {
      return err(409, "duplicate: you already uploaded this exact replay");
    }
    throw e;
  }
  return json(201, { id: replayId, downloadUrl: `/api/v1/replays/${replayId}/download` });
}

async function handleThumbnailUpload(request, env, replayId) {
  const auth = await requireAuth(request, env);
  if (auth === null) return err(401, "missing or invalid token");
  const row = await env.DB.prepare("SELECT player_uuid FROM replays WHERE id = ?1")
    .bind(replayId)
    .first();
  if (row === null) return err(404, "replay not found");
  if (row.player_uuid !== auth.u) return err(403, "only the uploader may attach a thumbnail");
  const contentType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "image/jpeg") return err(400, "Content-Type must be image/jpeg");
  const size = parseContentLength(request);
  if (size === null || size === 0) return err(400, "Content-Length header is required");
  if (size > MAX_THUMB_BYTES) return err(413, `thumbnail exceeds the ${MAX_THUMB_BYTES} byte limit`);
  if (request.body === null) return err(400, "request body is required");
  const fixed = new FixedLengthStream(size);
  const key = `thumbs/${replayId}.jpg`;
  try {
    await Promise.all([
      env.BUCKET.put(key, fixed.readable, { httpMetadata: { contentType: "image/jpeg" } }),
      request.body.pipeTo(fixed.writable),
    ]);
  } catch {
    await safeDelete(env, key);
    return err(400, "request body did not match Content-Length");
  }
  await env.DB.prepare("UPDATE replays SET has_thumbnail = 1 WHERE id = ?1").bind(replayId).run();
  return new Response(null, { status: 204 });
}

// Client-recorded MP4 of the clip (screen capture). Attached like a thumbnail:
// only after the .mcpr row exists, only by its verified uploader.
async function handleVideoUpload(request, env, replayId) {
  const auth = await requireAuth(request, env);
  if (auth === null) return err(401, "missing or invalid token");
  const row = await env.DB.prepare("SELECT player_uuid FROM replays WHERE id = ?1")
    .bind(replayId)
    .first();
  if (row === null) return err(404, "replay not found");
  if (row.player_uuid !== auth.u) return err(403, "only the uploader may attach a video");
  const contentType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "video/mp4") return err(400, "Content-Type must be video/mp4");
  const size = parseContentLength(request);
  if (size === null || size === 0) return err(400, "Content-Length header is required");
  const maxVideo = Number(env.MAX_VIDEO_BYTES ?? 209715200);
  if (size > maxVideo) return err(413, `video exceeds the ${maxVideo} byte limit`);
  if (request.body === null) return err(400, "request body is required");
  const fixed = new FixedLengthStream(size);
  const key = `videos/${replayId}.mp4`;
  try {
    await Promise.all([
      env.BUCKET.put(key, fixed.readable, { httpMetadata: { contentType: "video/mp4" } }),
      request.body.pipeTo(fixed.writable),
    ]);
  } catch {
    await safeDelete(env, key);
    return err(400, "request body did not match Content-Length");
  }
  // Sanity: an MP4 starts with a box whose type at offset 4 is "ftyp".
  const head = await env.BUCKET.get(key, { range: { offset: 4, length: 4 } });
  const magic = head ? new Uint8Array(await head.arrayBuffer()) : null;
  if (!magic || String.fromCharCode(...magic) !== "ftyp") {
    await safeDelete(env, key);
    return err(400, "file is not an MP4");
  }
  await env.DB.prepare("UPDATE replays SET has_video = 1 WHERE id = ?1").bind(replayId).run();
  return new Response(null, { status: 204 });
}

// Streams the video with HTTP Range support — required for <video> seeking.
async function handleVideoGet(request, env, replayId) {
  const key = `videos/${replayId}.mp4`;
  const rangeHeader = request.headers.get("Range");
  let object;
  try {
    object = await env.BUCKET.get(key, rangeHeader ? { range: request.headers } : undefined);
  } catch {
    return err(416, "invalid range");
  }
  if (object === null) return err(404, "no video for this replay");
  const headers = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
  };
  if (object.range) {
    const { offset, length } = object.range;
    headers["Content-Range"] = `bytes ${offset}-${offset + length - 1}/${object.size}`;
    headers["Content-Length"] = String(length);
    return new Response(object.body, { status: 206, headers });
  }
  headers["Content-Length"] = String(object.size);
  return new Response(object.body, { status: 200, headers });
}

// ---------------------------------------------------------------------------
// Handlers: public reads
// ---------------------------------------------------------------------------

const SUMMARY_COLS =
  "id, player_uuid, uploader_name, title, duration_ms, recorded_at, uploaded_at, " +
  "size_bytes, mc_version, server_name, has_thumbnail, has_video";

function toSummary(r) {
  return {
    id: r.id,
    uploaderUuid: r.player_uuid,
    uploaderName: r.uploader_name,
    title: r.title,
    durationMs: r.duration_ms,
    recordedAt: r.recorded_at,
    uploadedAt: r.uploaded_at,
    sizeBytes: r.size_bytes,
    mcVersion: r.mc_version,
    serverName: r.server_name,
    hasThumbnail: r.has_thumbnail === 1,
    hasVideo: r.has_video === 1,
  };
}

async function handlePlayerSearch(request, env, url) {
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length < 2) return err(400, "q must be at least 2 characters");
  const prefix = q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`);
  const { results } = await env.DB.prepare(
    "SELECT p.uuid, p.username, p.last_upload_at, " +
      "(SELECT COUNT(*) FROM replays r WHERE r.player_uuid = p.uuid) AS replay_count " +
      "FROM players p WHERE p.username_lower LIKE ?1 || '%' ESCAPE '\\' " +
      "ORDER BY p.last_upload_at DESC LIMIT 20",
  )
    .bind(prefix)
    .all();
  return json(200, {
    players: results.map((r) => ({
      uuid: r.uuid,
      username: r.username,
      replayCount: r.replay_count,
      lastUploadAt: r.last_upload_at,
    })),
  });
}

async function handlePlayerDetail(request, env, uuid) {
  const player = await env.DB.prepare(
    "SELECT uuid, username, first_seen_at, last_upload_at FROM players WHERE uuid = ?1",
  )
    .bind(uuid)
    .first();
  if (player === null) return err(404, "player not found");
  const agg = await env.DB.prepare(
    "SELECT COUNT(*) AS c, COALESCE(SUM(duration_ms), 0) AS d FROM replays WHERE player_uuid = ?1",
  )
    .bind(uuid)
    .first();
  return json(200, {
    uuid: player.uuid,
    username: player.username,
    replayCount: agg.c,
    totalDurationMs: agg.d,
    firstSeenAt: player.first_seen_at,
    lastUploadAt: player.last_upload_at,
  });
}

async function handlePlayerReplays(request, env, uuid, url) {
  const limit = clampInt(url.searchParams.get("limit"), 1, 50, 50);
  const offset = clampInt(url.searchParams.get("offset"), 0, 1000000000, 0);
  const [countRes, listRes] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS c FROM replays WHERE player_uuid = ?1").bind(uuid),
    env.DB.prepare(
      `SELECT ${SUMMARY_COLS} FROM replays WHERE player_uuid = ?1 ` +
        "ORDER BY uploaded_at DESC LIMIT ?2 OFFSET ?3",
    ).bind(uuid, limit, offset),
  ]);
  return json(200, {
    total: countRes.results[0].c,
    replays: listRes.results.map(toSummary),
  });
}

async function handleReplayDetail(request, env, replayId) {
  const r = await env.DB.prepare(
    `SELECT ${SUMMARY_COLS}, protocol, players_json, sha256 FROM replays WHERE id = ?1`,
  )
    .bind(replayId)
    .first();
  if (r === null) return err(404, "replay not found");
  let players;
  try {
    players = JSON.parse(r.players_json ?? "[]");
  } catch {
    players = [];
  }
  return json(200, { ...toSummary(r), protocol: r.protocol, players, sha256: r.sha256 });
}

async function handleDownload(request, env, replayId) {
  const r = await env.DB.prepare("SELECT player_uuid, uploader_name FROM replays WHERE id = ?1")
    .bind(replayId)
    .first();
  if (r === null) return err(404, "replay not found");
  const object = await env.BUCKET.get(`replays/${r.player_uuid}/${replayId}.mcpr`);
  if (object === null) return err(404, "replay object not found");
  const safeName = (r.uploader_name ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "player";
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      "Content-Disposition": `attachment; filename="${safeName}-${replayId}.mcpr"`,
    },
  });
}

async function handleThumbnailGet(request, env, replayId) {
  const object = await env.BUCKET.get(`thumbs/${replayId}.jpg`);
  if (object === null) return err(404, "thumbnail not found");
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(object.size),
      "Cache-Control": "public, max-age=86400",
    },
  });
}

async function handleRecent(request, env, url) {
  const limit = clampInt(url.searchParams.get("limit"), 1, 50, 20);
  const { results } = await env.DB.prepare(
    `SELECT ${SUMMARY_COLS} FROM replays ORDER BY uploaded_at DESC LIMIT ?1`,
  )
    .bind(limit)
    .all();
  return json(200, { replays: results.map(toSummary) });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

// Path params are validated by the route patterns themselves
// (replayId ^[a-z0-9]{16}$, uuid = dashed UUID); anything else falls to 404.
const ROUTES = [
  ["POST", /^\/api\/v1\/auth\/handshake$/, (rq, env) => handleHandshake(rq, env)],
  ["POST", /^\/api\/v1\/auth\/verify$/, (rq, env) => handleVerify(rq, env)],
  ["PUT", /^\/api\/v1\/replays$/, (rq, env) => handleUpload(rq, env)],
  ["PUT", new RegExp(`^/api/v1/replays/${REPLAY_ID_PATH}/thumbnail$`),
    (rq, env, m) => handleThumbnailUpload(rq, env, m[1])],
  ["PUT", new RegExp(`^/api/v1/replays/${REPLAY_ID_PATH}/video$`),
    (rq, env, m) => handleVideoUpload(rq, env, m[1])],
  ["GET", new RegExp(`^/api/v1/replays/${REPLAY_ID_PATH}/video$`),
    (rq, env, m) => handleVideoGet(rq, env, m[1])],
  ["GET", /^\/api\/v1\/players$/, (rq, env, m, url) => handlePlayerSearch(rq, env, url)],
  ["GET", new RegExp(`^/api/v1/players/${UUID_PATH}$`),
    (rq, env, m) => handlePlayerDetail(rq, env, m[1].toLowerCase())],
  ["GET", new RegExp(`^/api/v1/players/${UUID_PATH}/replays$`),
    (rq, env, m, url) => handlePlayerReplays(rq, env, m[1].toLowerCase(), url)],
  ["GET", new RegExp(`^/api/v1/replays/${REPLAY_ID_PATH}$`),
    (rq, env, m) => handleReplayDetail(rq, env, m[1])],
  ["GET", new RegExp(`^/api/v1/replays/${REPLAY_ID_PATH}/download$`),
    (rq, env, m) => handleDownload(rq, env, m[1])],
  ["GET", new RegExp(`^/api/v1/replays/${REPLAY_ID_PATH}/thumbnail\\.jpg$`),
    (rq, env, m) => handleThumbnailGet(rq, env, m[1])],
  ["GET", /^\/api\/v1\/recent$/, (rq, env, m, url) => handleRecent(rq, env, url)],
];

async function route(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return err(404, "not found");
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Replay-Title",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  for (const [method, pattern, handler] of ROUTES) {
    if (request.method !== method) continue;
    const m = pattern.exec(url.pathname);
    if (m !== null) return handler(request, env, m, url);
  }
  return err(404, "not found");
}

export default {
  async fetch(request, env) {
    let resp;
    try {
      resp = await route(request, env);
    } catch (e) {
      console.error("unhandled error:", e);
      resp = err(500, "internal error");
    }
    return withCors(resp);
  },
};

export {
  ValidationError,
  verifyIdentityProof,
  findEocd,
  parseCentralDirectory,
  localEntryDataOffset,
  inflateRaw,
  readEntryData,
  validateMetaData,
  validateMcpr,
};

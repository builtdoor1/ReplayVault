// Unit tests for the pure .mcpr zip/metaData validation functions in worker.js.
// Run with: node test/validate.test.mjs   (no test framework, exit code 1 on failure)

import { deflateRawSync } from "node:zlib";
import { validateMcpr, validateMetaData, findEocd, ValidationError } from "../worker.js";

// ---------------------------------------------------------------------------
// Synthetic zip builder: correct local headers + central directory + EOCD.
// ---------------------------------------------------------------------------

function u16(v) {
  return Buffer.from([v & 0xff, (v >>> 8) & 0xff]);
}

function u32(v) {
  return Buffer.from([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}

// entries: [{ name, data: Buffer|string, method: 0|8, localExtra?: Buffer }]
// opts: { comment?: string, corruptEocd?: boolean }
function buildZip(entries, opts = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, "utf8");
    const plain = Buffer.from(e.data);
    const stored = e.method === 8 ? deflateRawSync(plain) : plain;
    const extra = e.localExtra ?? Buffer.alloc(0);
    const localHeader = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]), // local file header signature
      u16(20), // version needed
      u16(0), // flags
      u16(e.method),
      u16(0), u16(0), // mod time/date
      u32(0), // crc32 (not checked by the parser)
      u32(stored.length),
      u32(plain.length),
      u16(nameBytes.length),
      u16(extra.length),
      nameBytes,
      extra,
    ]);
    chunks.push(localHeader, stored);
    central.push({ nameBytes, method: e.method, csize: stored.length, usize: plain.length, lho: offset });
    offset += localHeader.length + stored.length;
  }

  const cdStart = offset;
  for (const c of central) {
    const record = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x01, 0x02]), // central directory signature
      u16(20), u16(20), // version made by / needed
      u16(0), // flags
      u16(c.method),
      u16(0), u16(0), // mod time/date
      u32(0), // crc32
      u32(c.csize),
      u32(c.usize),
      u16(c.nameBytes.length),
      u16(0), // extra len (central copy intentionally empty — local may differ)
      u16(0), // comment len
      u16(0), // disk start
      u16(0), // internal attrs
      u32(0), // external attrs
      u32(c.lho),
      c.nameBytes,
    ]);
    chunks.push(record);
    offset += record.length;
  }

  const comment = Buffer.from(opts.comment ?? "", "utf8");
  chunks.push(
    Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x05, 0x06]), // EOCD signature
      u16(0), u16(0), // disk numbers
      u16(central.length), u16(central.length),
      u32(offset - cdStart), // central directory size
      u32(cdStart), // central directory offset
      u16(comment.length),
      comment,
    ]),
  );

  const zip = Buffer.concat(chunks);
  if (opts.corruptEocd) zip[zip.length - comment.length - 22] = 0x00; // clobber EOCD signature
  return new Uint8Array(zip);
}

const readerFor = (bytes) => async (offset, length) => bytes.subarray(offset, offset + length);

const NOW = Date.now();
const OPTS = { maxDurationMs: 7200000, now: NOW };

function validMeta(overrides = {}) {
  return JSON.stringify({
    singleplayer: false,
    serverName: "mc.example.com",
    duration: 60000,
    date: 1720000000000,
    mcversion: "1.21.11",
    fileFormat: "MCPR",
    fileFormatVersion: 14,
    protocol: 774,
    generator: "ReplayMod v2.6.27",
    players: ["069a79f4-44e9-4726-a5be-fca90e38aaf5"],
    ...overrides,
  });
}

function replayZip({ meta = validMeta(), metaMethod = 8, extraEntries = [], omitRecording = false, zipOpts = {}, localExtra } = {}) {
  const entries = [];
  if (!omitRecording) {
    entries.push({ name: "recording.tmcpr", data: Buffer.from([0, 0, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4]), method: 8 });
  }
  entries.push({ name: "metaData.json", data: meta, method: metaMethod, localExtra });
  entries.push(...extraEntries);
  return buildZip(entries, zipOpts);
}

// ---------------------------------------------------------------------------
// Tiny harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

function ok(name, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.error(`* FAIL  ${name}  ${detail}`);
  }
}

async function expectRejects(name, promise, messageRe) {
  try {
    await promise;
    ok(name, false, "expected a ValidationError, but it resolved");
  } catch (e) {
    ok(
      name,
      e instanceof ValidationError && messageRe.test(e.message),
      `got ${e.constructor.name}: ${e.message}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// 1. Valid zip with deflated (method 8) metaData.json passes and extracts fields.
{
  const zip = replayZip({ extraEntries: [{ name: "markers.json", data: "[]", method: 8 }] });
  const result = await validateMcpr(readerFor(zip), zip.length, OPTS);
  ok("valid zip (deflated metaData) passes", true);
  ok("durationMs extracted", result.durationMs === 60000, `got ${result.durationMs}`);
  ok("recordedAt extracted", result.recordedAt === 1720000000000, `got ${result.recordedAt}`);
  ok("protocol extracted", result.protocol === 774, `got ${result.protocol}`);
  ok("mcVersion extracted", result.mcVersion === "1.21.11", `got ${result.mcVersion}`);
  ok("serverName extracted", result.serverName === "mc.example.com", `got ${result.serverName}`);
  ok("players extracted", result.players.length === 1 && result.players[0] === "069a79f4-44e9-4726-a5be-fca90e38aaf5");
  ok(
    "entry names enumerated",
    result.entryNames.join(",") === "recording.tmcpr,metaData.json,markers.json",
    result.entryNames.join(","),
  );
}

// 2. Stored (method 0) metaData.json parses too.
{
  const zip = replayZip({ metaMethod: 0 });
  const result = await validateMcpr(readerFor(zip), zip.length, OPTS);
  ok("stored (method 0) metaData passes", result.durationMs === 60000);
}

// 3. Local header carries an extra field absent from the central directory —
//    the data offset must come from the LOCAL header's lengths.
{
  const zip = replayZip({ metaMethod: 0, localExtra: Buffer.from([0x55, 0x54, 0x05, 0x00, 0x01, 0xaa, 0xbb, 0xcc, 0xdd]) });
  const result = await validateMcpr(readerFor(zip), zip.length, OPTS);
  ok("local-header extra field handled", result.durationMs === 60000);
}

// 4. Zip comment on the EOCD: record still found by the backwards scan.
{
  const zip = replayZip({ zipOpts: { comment: "x".repeat(300) + "PK\x05\x06 decoy text" } });
  const result = await validateMcpr(readerFor(zip), zip.length, OPTS);
  ok("EOCD found despite trailing zip comment", result.durationMs === 60000);
}

// 5. Missing recording.tmcpr fails.
await expectRejects(
  "missing recording.tmcpr rejected",
  validateMcpr(readerFor(replayZip({ omitRecording: true })), replayZip({ omitRecording: true }).length, OPTS),
  /recording\.tmcpr/,
);

// 6. Missing metaData.json fails.
{
  const zip = buildZip([{ name: "recording.tmcpr", data: Buffer.from([1, 2, 3]), method: 8 }]);
  await expectRejects("missing metaData.json rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /metaData\.json/);
}

// 7. Corrupt EOCD signature fails.
{
  const zip = replayZip({ zipOpts: { corruptEocd: true } });
  await expectRejects("corrupt EOCD rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /End of Central Directory/);
}

// 8. Truncated file (EOCD cut off) fails.
{
  const zip = replayZip().subarray(0, replayZip().length - 10);
  await expectRejects("truncated file rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /End of Central Directory|truncated/);
}

// 9. Not a zip at all.
{
  const junk = new Uint8Array(4096).fill(0x41);
  await expectRejects("non-zip bytes rejected", validateMcpr(readerFor(junk), junk.length, OPTS), /End of Central Directory/);
}

// 10. Oversized duration rejected.
{
  const zip = replayZip({ meta: validMeta({ duration: 7200001 }) });
  await expectRejects("oversized duration rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /duration/);
}

// 11. Zero/negative duration rejected.
{
  const zip = replayZip({ meta: validMeta({ duration: 0 }) });
  await expectRejects("zero duration rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /duration/);
}

// 12. Wrong fileFormat rejected.
{
  const zip = replayZip({ meta: validMeta({ fileFormat: "ZIP" }) });
  await expectRejects("wrong fileFormat rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /fileFormat/);
}

// 13. fileFormatVersion below 9 rejected.
{
  const zip = replayZip({ meta: validMeta({ fileFormatVersion: 8 }) });
  await expectRejects("old fileFormatVersion rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /fileFormatVersion/);
}

// 14. Date outside the accepted range rejected (too old, and in the future).
{
  const oldZip = replayZip({ meta: validMeta({ date: 1000000 }) });
  await expectRejects("ancient date rejected", validateMcpr(readerFor(oldZip), oldZip.length, OPTS), /date/);
  const futureZip = replayZip({ meta: validMeta({ date: NOW + 90000000 }) });
  await expectRejects("future date rejected", validateMcpr(readerFor(futureZip), futureZip.length, OPTS), /date/);
}

// 15. metaData.json that is not JSON rejected.
{
  const zip = replayZip({ meta: "this is not json{{{" });
  await expectRejects("non-JSON metaData rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /not valid JSON/);
}

// 16. Corrupt deflate stream in metaData rejected.
{
  const zip = replayZip();
  // Find the metaData.json local header and stomp on its compressed bytes.
  const marker = Buffer.from("metaData.json");
  const idx = Buffer.from(zip).indexOf(marker); // first hit = local header name field
  const dataStart = idx + marker.length;
  zip.set([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], dataStart);
  await expectRejects("corrupt deflate data rejected", validateMcpr(readerFor(zip), zip.length, OPTS), /corrupt|size mismatch/);
}

// 17. Large file: the EOCD tail window is a partial slice of the file, so the
//     absolute offset math (tailStart) is exercised for real.
{
  const big = Buffer.alloc(200000);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  const zip = buildZip([
    { name: "recording.tmcpr", data: big, method: 0 },
    { name: "metaData.json", data: validMeta(), method: 8 },
  ]);
  ok("big-file precondition: file larger than tail window", zip.length > 66560, `zip is ${zip.length} bytes`);
  const result = await validateMcpr(readerFor(zip), zip.length, OPTS);
  ok("big file with partial tail window passes", result.durationMs === 60000);
}

// 18. findEocd direct: comment length must run exactly to EOF (a fake EOCD
//     embedded mid-comment is skipped, the real earlier one is found).
{
  const zip = replayZip({ zipOpts: { comment: "ab" } });
  const eocd = findEocd(zip.subarray(Math.max(0, zip.length - 66560)), zip.length);
  ok("findEocd returns sane central directory bounds", eocd.cdOffset + eocd.cdSize < zip.length && eocd.entryCount === 2);
}

// 19. validateMetaData direct: protocol optional, players optional.
{
  const fields = validateMetaData(
    JSON.parse(validMeta({ protocol: undefined, players: undefined, serverName: undefined, mcversion: undefined })),
    OPTS,
  );
  ok("optional metaData fields default correctly",
    fields.protocol === null && fields.players.length === 0 && fields.serverName === null && fields.mcVersion === null);
  let threw = false;
  try {
    validateMetaData(JSON.parse(validMeta({ protocol: "774" })), OPTS);
  } catch (e) {
    threw = e instanceof ValidationError && /protocol/.test(e.message);
  }
  ok("non-integer protocol rejected", threw);
}

// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

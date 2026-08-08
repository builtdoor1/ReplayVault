// Tests for the offline certificate-based identity verification.
// Run: node test/auth.test.mjs
import { generateKeyPairSync, createSign } from "node:crypto";
import { verifyIdentityProof } from "../worker.js";

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log("  PASS ", name); }
  else { failed++; console.log("  FAIL ", name); }
}

function b64(buf) { return Buffer.from(buf).toString("base64"); }

// Synthetic "Mojang" signing keys and a synthetic player certificate key.
const mojangCert = generateKeyPairSync("rsa", { modulusLength: 2048 });
const mojangProp = generateKeyPairSync("rsa", { modulusLength: 2048 });
const player = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherPlayer = generateKeyPairSync("rsa", { modulusLength: 2048 });

const KEYS = {
  playerCertificateKeys: [b64(mojangCert.publicKey.export({ type: "spki", format: "der" }))],
  profilePropertyKeys: [b64(mojangProp.publicKey.export({ type: "spki", format: "der" }))],
};

const UUID = "8722d086-6558-43b3-a59c-9b60cd7adcb6";
const UNDASHED = UUID.replaceAll("-", "");
const SERVER_ID = "4cee49983c9f8b47e6a940669da2a0dfe5966870";

function signedPayload(undashed, expiresAtMs, der) {
  const buf = Buffer.alloc(24 + der.length);
  Buffer.from(undashed, "hex").copy(buf, 0);
  buf.writeBigUInt64BE(BigInt(expiresAtMs), 16);
  der.copy(buf, 24);
  return buf;
}

function makeProof({
  uuid = UUID,
  serverId = SERVER_ID,
  expiresAtMs = Date.now() + 86400000,
  playerKey = player,
  certSigner = mojangCert,
  propSigner = mojangProp,
  profileId = UNDASHED,
  profileName = "builtdoor",
  tamperProperty = false,
} = {}) {
  const der = playerKey.publicKey.export({ type: "spki", format: "der" });
  const certSig = createSign("RSA-SHA1").update(signedPayload(uuid.replaceAll("-", ""), expiresAtMs, der)).sign(certSigner.privateKey);
  const nonceSig = createSign("RSA-SHA256").update(Buffer.from(serverId, "ascii")).sign(playerKey.privateKey);
  let value = b64(Buffer.from(JSON.stringify({
    timestamp: Date.now(), profileId, profileName, textures: {},
  })));
  const propSig = createSign("RSA-SHA1").update(Buffer.from(value, "ascii")).sign(propSigner.privateKey);
  if (tamperProperty) {
    value = b64(Buffer.from(JSON.stringify({ timestamp: 1, profileId, profileName: "Hacker", textures: {} })));
  }
  return {
    serverId,
    certPublicKey: b64(der),
    certExpiresAtMs: expiresAtMs,
    certSignature: b64(certSig),
    nonceSignature: b64(nonceSig),
    skinPropertyValue: value,
    skinPropertySignature: b64(propSig),
  };
}

const ok = await verifyIdentityProof(makeProof(), UUID, null, KEYS);
check("valid proof accepted", ok.ok === true);
check("canonical username extracted", ok.username === "builtdoor");

const wrongUuid = await verifyIdentityProof(makeProof(), "853c80ef-3c37-49fd-aa49-938b674adae6", null, KEYS);
check("cert for another uuid rejected", wrongUuid.ok === false);

const expired = await verifyIdentityProof(makeProof({ expiresAtMs: Date.now() - 1000 }), UUID, null, KEYS);
check("expired certificate rejected", expired.ok === false && /expired/.test(expired.error));

const forgedCert = await verifyIdentityProof(makeProof({ certSigner: player }), UUID, null, KEYS);
check("certificate not signed by Mojang rejected", forgedCert.ok === false);

const wrongKeyNonce = await verifyIdentityProof(makeProof({ playerKey: { publicKey: player.publicKey, privateKey: otherPlayer.privateKey } }), UUID, null, KEYS);
check("nonce signed by a different key rejected", wrongKeyNonce.ok === false && /nonce/.test(wrongKeyNonce.error));

const replayNonce = await verifyIdentityProof({ ...makeProof(), serverId: "aaaa49983c9f8b47e6a940669da2a0dfe5966870" }, UUID, null, KEYS);
check("signature over a different nonce rejected", replayNonce.ok === false);

const forgedProp = await verifyIdentityProof(makeProof({ propSigner: player }), UUID, null, KEYS);
check("property not signed by Mojang rejected", forgedProp.ok === false && /property/.test(forgedProp.error));

const tampered = await verifyIdentityProof(makeProof({ tamperProperty: true }), UUID, null, KEYS);
check("tampered property value rejected", tampered.ok === false);

const mismatchProfile = await verifyIdentityProof(makeProof({ profileId: "853c80ef3c3749fdaa49938b674adae6" }), UUID, null, KEYS);
check("property for a different uuid rejected", mismatchProfile.ok === false && /different uuid/.test(mismatchProfile.error));

const badName = await verifyIdentityProof(makeProof({ profileName: "not a name!!" }), UUID, null, KEYS);
check("invalid profile name rejected", badName.ok === false);

const missing = await verifyIdentityProof({ serverId: SERVER_ID }, UUID, null, KEYS);
check("missing fields rejected", missing.ok === false);

const oversize = await verifyIdentityProof({ ...makeProof(), skinPropertyValue: "A".repeat(20000) }, UUID, null, KEYS);
check("oversized property rejected", oversize.ok === false);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

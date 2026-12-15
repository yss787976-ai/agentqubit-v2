import test from "node:test";
import assert from "node:assert/strict";
import {
  generatePqIdentity,
  signPayloadPq,
  verifyPayloadPq,
  encryptSignalPq,
  decryptSignalPq,
} from "../src/pq.mjs";

test("1. ML-DSA-65 (NIST FIPS 204): signs, verifies against on-chain 32B hash, and rejects tampering", () => {
  const id = generatePqIdentity();
  assert.equal(id.dsaPublicKey.length, 1952);
  assert.equal(id.pqPubKeyHash.length, 66); // 0x + 64 hex chars (32 bytes)

  const signal = { pair: "WETH/USDC", dir: "LONG", targetBps: 150, ts: 1765800000 };
  const sig = signPayloadPq(signal, id.dsaSecretKey);
  assert.equal(sig.sigBytes, 3309);

  // Valid signature + matching on-chain hash
  const ok = verifyPayloadPq(signal, sig.signatureHex, id.dsaPublicKeyHex, id.pqPubKeyHash);
  assert.equal(ok.valid, true);
  assert.equal(ok.reason, "VERIFIED_QUANTUM_SAFE");

  // Tampered payload must fail
  const tampered = { ...signal, targetBps: 9999 };
  const badSig = verifyPayloadPq(tampered, sig.signatureHex, id.dsaPublicKeyHex, id.pqPubKeyHash);
  assert.equal(badSig.valid, false);
  assert.equal(badSig.reason, "INVALID_ML_DSA_65_SIGNATURE");

  // Wrong on-chain registry hash must fail before trusting key
  const wrongHash = "0x" + "11".repeat(32);
  const badHash = verifyPayloadPq(signal, sig.signatureHex, id.dsaPublicKeyHex, wrongHash);
  assert.equal(badHash.valid, false);
  assert.equal(badHash.reason, "PQ_PUBKEY_HASH_MISMATCH_WITH_REGISTRY");
});

test("2. ML-KEM-768 (NIST FIPS 203) + AES-256-GCM: encrypts Alpha for buyer & blocks eavesdropper", () => {
  const buyer = generatePqIdentity();
  const attacker = generatePqIdentity();

  const secretAlpha = { pair: "WETH/USDC", entry: 3120.5, tp: 3167.3, sl: 3089.2, edge: "+150bps" };
  const envelope = encryptSignalPq(secretAlpha, buyer.kemPublicKeyHex);
  assert.equal(envelope.alg, "ML-KEM-768+AES-256-GCM");

  const recovered = decryptSignalPq(envelope, buyer.kemSecretKey);
  assert.deepEqual(recovered, secretAlpha);

  // Third-party attacker cannot decrypt even with a quantum computer
  assert.throws(() => decryptSignalPq(envelope, attacker.kemSecretKey));
});

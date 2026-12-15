import crypto from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { keccak256 } from "viem";

/**
 * AgentQubit v2.2 — Hybrid Post-Quantum Cryptography Module
 * - Signatures : NIST FIPS 204 (ML-DSA-65, 1952B pubkey, 3309B signature)
 * - Encryption : NIST FIPS 203 (ML-KEM-768) + AES-256-GCM (Harvest-Now, Decrypt-Later defense)
 * - On-chain   : Only 32-byte keccak256(mlDsaPubKey) is stored in SovereignRegistry.sol
 */

function toHex(bytes) {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function fromHex(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  return new Uint8Array(Buffer.from(clean, "hex"));
}

function canonicalBytes(obj) {
  const str = typeof obj === "string" ? obj : JSON.stringify(obj);
  return new TextEncoder().encode(str);
}

/**
 * Generates an agent's complete Post-Quantum identity (ML-DSA-65 + ML-KEM-768)
 * and computes the exact 32-byte keccak256 commitment stored in SovereignRegistry.sol.
 */
export function generatePqIdentity(seedDsa32, seedKem64) {
  const dsa = seedDsa32 ? ml_dsa65.keygen(seedDsa32) : ml_dsa65.keygen();
  const kem = seedKem64 ? ml_kem768.keygen(seedKem64) : ml_kem768.keygen();
  const pqPubKeyHash = keccak256(dsa.publicKey);

  return {
    algSig: "NIST-FIPS-204:ML-DSA-65",
    algKem: "NIST-FIPS-203:ML-KEM-768",
    pqPubKeyHash, // 32-byte commitment stored on Base in SovereignRegistry.sol
    dsaPublicKey: dsa.publicKey,
    dsaSecretKey: dsa.secretKey,
    dsaPublicKeyHex: toHex(dsa.publicKey),
    kemPublicKey: kem.publicKey,
    kemSecretKey: kem.secretKey,
    kemPublicKeyHex: toHex(kem.publicKey),
  };
}

/**
 * Signs any JSON payload or string with ML-DSA-65 (NIST FIPS 204).
 */
export function signPayloadPq(payload, dsaSecretKey) {
  const msg = canonicalBytes(payload);
  const sig = ml_dsa65.sign(msg, dsaSecretKey);
  return {
    alg: "ML-DSA-65",
    signatureHex: toHex(sig),
    sigBytes: sig.length,
  };
}

/**
 * Verifies an ML-DSA-65 signature and optionally checks the public key against
 * the 32-byte pqPubKeyHash anchored on Base in SovereignRegistry.sol.
 */
export function verifyPayloadPq(payload, signatureHex, dsaPublicKeyHex, expectedOnChainHash = null) {
  const pubBytes = fromHex(dsaPublicKeyHex);
  const computedHash = keccak256(pubBytes);

  if (expectedOnChainHash && computedHash.toLowerCase() !== expectedOnChainHash.toLowerCase()) {
    return { valid: false, reason: "PQ_PUBKEY_HASH_MISMATCH_WITH_REGISTRY", computedHash };
  }

  const sigBytes = fromHex(signatureHex);
  const msg = canonicalBytes(payload);
  const ok = ml_dsa65.verify(sigBytes, msg, pubBytes);

  return {
    valid: ok,
    alg: "ML-DSA-65",
    computedHash,
    reason: ok ? "VERIFIED_QUANTUM_SAFE" : "INVALID_ML_DSA_65_SIGNATURE",
  };
}

/**
 * Encrypts a private trading signal (Alpha) for a specific buyer agent using
 * ML-KEM-768 key encapsulation + AES-256-GCM authenticated encryption.
 */
export function encryptSignalPq(signalPayload, recipientKemPubKeyHex) {
  const kemPub = fromHex(recipientKemPubKeyHex);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(kemPub);

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(sharedSecret), iv);
  const plain = Buffer.from(canonicalBytes(signalPayload));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    alg: "ML-KEM-768+AES-256-GCM",
    kemCipherTextHex: toHex(cipherText),
    ivHex: toHex(iv),
    authTagHex: toHex(authTag),
    ciphertextHex: toHex(encrypted),
  };
}

/**
 * Decrypts an ML-KEM-768 + AES-256-GCM encrypted signal envelope using the buyer's secret key.
 */
export function decryptSignalPq(envelope, recipientKemSecretKey) {
  const kemCt = fromHex(envelope.kemCipherTextHex);
  const sharedSecret = ml_kem768.decapsulate(kemCt, recipientKemSecretKey);

  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    Buffer.from(sharedSecret),
    Buffer.from(fromHex(envelope.ivHex))
  );
  decipher.setAuthTag(Buffer.from(fromHex(envelope.authTagHex)));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(fromHex(envelope.ciphertextHex))),
    decipher.final(),
  ]);

  const text = decrypted.toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

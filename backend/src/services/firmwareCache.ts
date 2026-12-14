import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DATA_DIR, FIRMWARE_DIR, ensureDirectories } from '../config/paths';
import { verifyEcdsaP256Signature } from '../config/safetyWords';

const OTA_SIGNING_KEY_PATH = path.join(DATA_DIR, 'ota-signing-key.pem');

// Async Firmware SHA-256 Cache keyed by { mtimeMs, size }
let cachedFwSha: { binPath: string; mtimeMs: number; size: number; sha256: string } | null = null;
let cachedOtaKeyInfo: { privateKeyPem: string; publicKeyBase64: string; fingerprintSha256: string } | null = null;

/**
 * Loads or generates the persistent ECDSA P-256 OTA firmware signing keypair.
 */
export function ensureOtaSigningKeypair(): {
  privateKeyPem: string;
  publicKeyBase64: string;
  fingerprintSha256: string;
} {
  if (cachedOtaKeyInfo) {
    return cachedOtaKeyInfo;
  }

  ensureDirectories();
  let privateKeyPem = '';
  let privateKeyObj: crypto.KeyObject;
  let publicKeyObj: crypto.KeyObject;

  if (fs.existsSync(OTA_SIGNING_KEY_PATH)) {
    privateKeyPem = fs.readFileSync(OTA_SIGNING_KEY_PATH, 'utf8');
    privateKeyObj = crypto.createPrivateKey(privateKeyPem);
    publicKeyObj = crypto.createPublicKey(privateKeyObj);
  } else {
    const pair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    privateKeyPem = pair.privateKey;
    fs.writeFileSync(OTA_SIGNING_KEY_PATH, privateKeyPem, { mode: 0o600 });
    privateKeyObj = crypto.createPrivateKey(privateKeyPem);
    publicKeyObj = crypto.createPublicKey(pair.publicKey);
  }

  const spkiDer = publicKeyObj.export({ type: 'spki', format: 'der' }) as Buffer;
  const pub65 = spkiDer.subarray(spkiDer.length - 65);
  const publicKeyBase64 = pub65.toString('base64');
  const fingerprintSha256 = crypto
    .createHash('sha256')
    .update(pub65)
    .digest('hex')
    .toUpperCase()
    .match(/.{1,4}/g)!
    .slice(0, 4)
    .join('-');

  cachedOtaKeyInfo = { privateKeyPem, publicKeyBase64, fingerprintSha256 };
  return cachedOtaKeyInfo;
}

export function normalizeFirmwareVersion(version: string): string {
  return String(version || '').trim().replace(/^v/i, '').trim();
}

export function buildOtaSigningMessage(version: string, sha256Hex: string): string {
  return `decatone-ota-v1:${normalizeFirmwareVersion(version)}:${String(sha256Hex || '').trim().toLowerCase()}`;
}

/** Signs an OTA version + SHA-256 digest with the server's P-256 OTA key (64B IEEE-P1363 Base64). */
export function signFirmwareDigest(version: string, sha256Hex: string): string {
  const { privateKeyPem } = ensureOtaSigningKeypair();
  const msg = Buffer.from(buildOtaSigningMessage(version, sha256Hex), 'utf8');
  const sig = crypto.sign('sha256', msg, {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363'
  });
  return sig.toString('base64');
}

export function verifyFirmwareSignature(
  version: string,
  sha256Hex: string,
  signatureBase64: string,
  publicKeyBase64?: string
): boolean {
  const pubB64 = publicKeyBase64 || ensureOtaSigningKeypair().publicKeyBase64;
  return verifyEcdsaP256Signature(buildOtaSigningMessage(version, sha256Hex), pubB64, signatureBase64);
}

export function getEffectiveFirmwareSignature(
  version: string,
  sha256Hex: string,
  storedSig?: string | null
): string {
  const cleanVer = normalizeFirmwareVersion(version);
  const trimmed = String(storedSig || '').trim();
  if (trimmed) {
    try {
      const buf = Buffer.from(trimmed, 'base64');
      if (buf.length === 64 && verifyFirmwareSignature(cleanVer, sha256Hex, trimmed)) {
        return trimmed;
      }
    } catch {}
  }
  return signFirmwareDigest(cleanVer, sha256Hex);
}

/** Compute and cache SHA-256 digest of a firmware binary based on file stats. */
export async function getCachedFirmwareSha256(
  binPath = path.join(FIRMWARE_DIR, 'firmware_latest.bin')
): Promise<string | null> {
  try {
    const st = await fs.promises.stat(binPath);
    if (!st.isFile()) return null;
    if (cachedFwSha && cachedFwSha.binPath === binPath && cachedFwSha.mtimeMs === st.mtimeMs && cachedFwSha.size === st.size) {
      return cachedFwSha.sha256;
    }
    const sha256 = await new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(binPath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
    cachedFwSha = { binPath, mtimeMs: st.mtimeMs, size: st.size, sha256 };
    return sha256;
  } catch {
    return null;
  }
}

/** Clear cached firmware binary SHA-256 digest after uploads or resets. */
export function invalidateFirmwareShaCache(): void {
  cachedFwSha = null;
}

/** Clear cached ECDSA P-256 OTA signing keypair after backup restores or resets. */
export function invalidateOtaSigningKeypairCache(): void {
  cachedOtaKeyInfo = null;
}


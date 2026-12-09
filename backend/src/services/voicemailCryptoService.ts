import crypto from 'crypto';
import fs from 'fs';

export interface EncryptedPayload {
  ciphertext: Buffer;
  iv: string;
  tag: string;
  envelopeKey: string;
}

export interface SealedVoicemailPayload {
  ciphertext: Buffer;
  iv: string;
  tag: string;
  ephemeralPublicKey: string;
}

export interface UserKeyBundle {
  encryptionPublicKey: string;
  encryptedPrivateKey: string;
  keySalt: string;
}

export interface WrappedDeviceVmKey {
  ephemeralPublicKey: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

function pbkdf2Async(password: string | Buffer, salt: Buffer, iterations: number, keylen: number, digest: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, iterations, keylen, digest, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey);
    });
  });
}

function padTo32Bytes(buf: Buffer): Buffer {
  if (buf.length === 32) return Buffer.from(buf);
  const out = Buffer.alloc(32);
  if (buf.length > 32) {
    buf.subarray(buf.length - 32).copy(out);
  } else {
    buf.copy(out, 32 - buf.length);
  }
  return out;
}

export class VoicemailCryptoService {
  public static readonly PBKDF2_ITERATIONS = 150000;
  public static readonly VM_ECIES_SALT = 'decatone-vm-ecies-v1';
  public static readonly VM_ECIES_INFO = 'voicemail-aes256gcm';
  public static readonly VM_ECIES_V2_SALT = 'decatone-vm-ecies-v2';
  public static readonly VM_ECIES_V2_INFO = 'voicemail-chunked-aes256gcm';
  public static readonly VM_CHUNKED_MAGIC = Buffer.from('DTVM2', 'ascii');
  public static readonly VM_CHUNKED_HEADER_BYTES = 16;
  public static readonly VM_CHUNKED_DEFAULT_CHUNK_SIZE = 16384;
  public static readonly DEV_WRAP_SALT = 'decatone-dev-wrap-v1';
  public static readonly DEV_WRAP_INFO = 'device-vm-key';

  /**
   * Asynchronously generates a fresh P-256 keypair and wraps the 96-byte [d(32B)||X(32B)||Y(32B)]
   * private bundle using PBKDF2-SHA256 (150,000 iterations) + AES-256-GCM.
   * Immediately zeroes all sensitive key material in RAM.
   */
  public static async generateUserKeyBundle(password: string): Promise<UserKeyBundle> {
    const ecdh = crypto.createECDH('prime256v1');
    const pub65 = ecdh.generateKeys(); // 65 bytes: 0x04 || X(32B) || Y(32B)
    const rawPriv = ecdh.getPrivateKey();
    const d32 = padTo32Bytes(rawPriv);
    rawPriv.fill(0);

    const bundle96 = Buffer.alloc(96);
    d32.copy(bundle96, 0);
    pub65.subarray(1, 65).copy(bundle96, 32);
    d32.fill(0);

    const saltBuf = crypto.randomBytes(16);
    const keySalt = saltBuf.toString('hex');

    const wrapKey = await pbkdf2Async(
      Buffer.from(password, 'utf8'),
      saltBuf,
      this.PBKDF2_ITERATIONS,
      32,
      'sha256'
    );

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
    const ciphertext = Buffer.concat([cipher.update(bundle96), cipher.final()]);
    const tag = cipher.getAuthTag();

    bundle96.fill(0);
    wrapKey.fill(0);

    // Wire format: Base64 of [iv(12B) || tag(16B) || ciphertext(96B)]
    const packed = Buffer.concat([iv, tag, ciphertext]);

    return {
      encryptionPublicKey: pub65.toString('base64'),
      encryptedPrivateKey: packed.toString('base64'),
      keySalt
    };
  }

  /**
   * Unwraps a password-protected user private key bundle (used for client-compatible verification/tests).
   */
  public static async unwrapUserKeyBundle(
    encryptedPrivateKeyBase64: string,
    keySaltHex: string,
    password: string
  ): Promise<{ d: Buffer; publicKey: Buffer; bundle96: Buffer }> {
    const packed = Buffer.from(encryptedPrivateKeyBase64, 'base64');
    if (packed.length < 12 + 16 + 32) {
      throw new Error('Invalid encrypted private key bundle length');
    }

    const iv = packed.subarray(0, 12);
    const tag = packed.subarray(12, 28);
    const ciphertext = packed.subarray(28);

    const wrapKey = await pbkdf2Async(
      Buffer.from(password, 'utf8'),
      Buffer.from(keySaltHex, 'hex'),
      this.PBKDF2_ITERATIONS,
      32,
      'sha256'
    );

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, iv);
      decipher.setAuthTag(tag);
      const bundle96 = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const d = Buffer.from(bundle96.subarray(0, 32));
      const publicKey = Buffer.concat([Buffer.from([0x04]), bundle96.subarray(32, 96)]);
      return { d, publicKey, bundle96 };
    } finally {
      wrapKey.fill(0);
    }
  }

  /**
   * Zero-Access Voicemail ECIES Sealing:
   * Seals a WAV buffer to the recipient's P-256 public key using ephemeral ECDH + HKDF-SHA256 + AES-256-GCM.
   * Zeroes sharedSecret, derived AES key, and input wavBuffer immediately in RAM.
   */
  public static sealAudioForRecipient(wavBuffer: Buffer, recipientPublicKeyBase64: string): SealedVoicemailPayload {
    const recipientPub = Buffer.from(recipientPublicKeyBase64, 'base64');
    if (recipientPub.length !== 65 || recipientPub[0] !== 0x04) {
      throw new Error('Invalid recipient P-256 uncompressed public key');
    }

    const eph = crypto.createECDH('prime256v1');
    const ephPub65 = eph.generateKeys();
    const rawSecret = eph.computeSecret(recipientPub);
    const sharedSecret = padTo32Bytes(rawSecret);
    rawSecret.fill(0);

    const derivedAb = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(this.VM_ECIES_SALT, 'utf8'),
      Buffer.from(this.VM_ECIES_INFO, 'utf8'),
      32
    );
    const aesKey = Buffer.from(derivedAb);

    const iv12 = crypto.randomBytes(12);
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv12);
      const ciphertext = Buffer.concat([cipher.update(wavBuffer), cipher.final()]);
      const tag16 = cipher.getAuthTag();

      // Zero ephemeral private scalar if accessible
      try {
        const ephPriv = eph.getPrivateKey();
        ephPriv.fill(0);
      } catch {}

      return {
        ciphertext,
        iv: iv12.toString('hex'),
        tag: tag16.toString('hex'),
        ephemeralPublicKey: ephPub65.toString('base64')
      };
    } finally {
      sharedSecret.fill(0);
      aesKey.fill(0);
      wavBuffer.fill(0);
    }
  }

  public static deriveChunkIv12(baseIv12: Buffer, chunkIndex: number): Buffer {
    const out = Buffer.from(baseIv12);
    const prev = out.readUInt32BE(8);
    out.writeUInt32BE((prev ^ (chunkIndex >>> 0)) >>> 0, 8);
    return out;
  }

  public static buildChunkAad5(chunkIndex: number, isLast: boolean): Buffer {
    const aad = Buffer.allocUnsafe(5);
    aad.writeUInt32BE(chunkIndex >>> 0, 0);
    aad[4] = isLast ? 1 : 0;
    return aad;
  }

  public static isChunkedVoicemailBuffer(buf: Buffer): boolean {
    return !!buf && buf.length >= this.VM_CHUNKED_HEADER_BYTES && buf.subarray(0, 5).equals(this.VM_CHUNKED_MAGIC);
  }

  public static parseChunkedHeader(hdr16: Buffer): {
    flags: number;
    chunkSize: number;
    totalChunks: number;
    totalPlainBytes: number;
  } | null {
    if (!this.isChunkedVoicemailBuffer(hdr16)) return null;
    const flags = hdr16[5];
    const chunkSize = hdr16.readUInt16BE(6);
    const totalChunks = hdr16.readUInt32BE(8);
    const totalPlainBytes = hdr16.readUInt32BE(12);
    if (chunkSize === 0 || totalChunks === 0) return null;
    return { flags, chunkSize, totalChunks, totalPlainBytes };
  }

  /**
   * Chunked Zero-Access Voicemail ECIES Sealing (DTVM2):
   * Encrypts wavBuffer in independent 16 KB chunks using a single ECDH P-256 + HKDF-SHA256
   * master key, per-chunk XORed IV, and 5-byte AAD [chunkIdx(4B) || isLast(1B)] to prevent
   * reordering, truncation, or replay. Zeroes plaintext wavBuffer and secrets in RAM immediately.
   */
  public static sealAudioChunkedForRecipient(
    wavBuffer: Buffer,
    recipientPublicKeyBase64: string,
    chunkSize = this.VM_CHUNKED_DEFAULT_CHUNK_SIZE
  ): SealedVoicemailPayload & { format: 'chunked-v2'; totalChunks: number; chunkSize: number } {
    const recipientPub = Buffer.from(recipientPublicKeyBase64, 'base64');
    if (recipientPub.length !== 65 || recipientPub[0] !== 0x04) {
      throw new Error('Invalid recipient P-256 uncompressed public key');
    }
    if (!wavBuffer || wavBuffer.length === 0) {
      throw new Error('Cannot seal empty voicemail audio buffer');
    }

    const effectiveChunkSize = Math.max(1024, Math.min(65535, Math.floor(chunkSize)));
    const eph = crypto.createECDH('prime256v1');
    const ephPub65 = eph.generateKeys();
    const rawSecret = eph.computeSecret(recipientPub);
    const sharedSecret = padTo32Bytes(rawSecret);
    rawSecret.fill(0);

    const derivedAb = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(this.VM_ECIES_V2_SALT, 'utf8'),
      Buffer.from(this.VM_ECIES_V2_INFO, 'utf8'),
      32
    );
    const masterKey = Buffer.from(derivedAb);
    const baseIv12 = crypto.randomBytes(12);

    try {
      const totalPlainBytes = wavBuffer.length;
      const totalChunks = Math.ceil(totalPlainBytes / effectiveChunkSize);

      const header = Buffer.allocUnsafe(this.VM_CHUNKED_HEADER_BYTES);
      this.VM_CHUNKED_MAGIC.copy(header, 0);
      header[5] = 0x00;
      header.writeUInt16BE(effectiveChunkSize, 6);
      header.writeUInt32BE(totalChunks >>> 0, 8);
      header.writeUInt32BE(totalPlainBytes >>> 0, 12);

      const parts: Buffer[] = [header];
      for (let i = 0; i < totalChunks; i++) {
        const start = i * effectiveChunkSize;
        const end = Math.min(totalPlainBytes, start + effectiveChunkSize);
        const slice = wavBuffer.subarray(start, end);
        const isLast = i === totalChunks - 1;

        const chunkIv = this.deriveChunkIv12(baseIv12, i);
        const aad = this.buildChunkAad5(i, isLast);
        const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, chunkIv);
        cipher.setAAD(aad);
        const ct = Buffer.concat([cipher.update(slice), cipher.final()]);
        const tag16 = cipher.getAuthTag();

        const recHdr = Buffer.allocUnsafe(4);
        recHdr.writeUInt32BE(ct.length >>> 0, 0);
        parts.push(recHdr, tag16, ct);
      }

      try {
        const ephPriv = eph.getPrivateKey();
        ephPriv.fill(0);
      } catch {}

      return {
        ciphertext: Buffer.concat(parts),
        iv: baseIv12.toString('hex'),
        tag: 'chunked-v2',
        ephemeralPublicKey: ephPub65.toString('base64'),
        format: 'chunked-v2',
        totalChunks,
        chunkSize: effectiveChunkSize
      };
    } finally {
      sharedSecret.fill(0);
      masterKey.fill(0);
      wavBuffer.fill(0);
    }
  }

  /**
   * Decrypts a DTVM2 chunked ECIES voicemail payload and verifies strict chunk ordering and finalization.
   */
  public static openSealedAudioChunked(
    fileBuf: Buffer,
    baseIvHex: string,
    ephemeralPublicKeyBase64: string,
    recipientPrivateKeyOrBundle: Buffer
  ): Buffer {
    const hdr = this.parseChunkedHeader(fileBuf);
    if (!hdr) {
      throw new Error('Invalid DTVM2 chunked voicemail header');
    }

    const privScalar =
      recipientPrivateKeyOrBundle.length === 96
        ? recipientPrivateKeyOrBundle.subarray(0, 32)
        : recipientPrivateKeyOrBundle;

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privScalar);

    const ephPub = Buffer.from(ephemeralPublicKeyBase64, 'base64');
    const rawSecret = ecdh.computeSecret(ephPub);
    const sharedSecret = padTo32Bytes(rawSecret);
    rawSecret.fill(0);

    const derivedAb = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(this.VM_ECIES_V2_SALT, 'utf8'),
      Buffer.from(this.VM_ECIES_V2_INFO, 'utf8'),
      32
    );
    const masterKey = Buffer.from(derivedAb);

    try {
      const baseIv12 = Buffer.from(baseIvHex, 'hex');
      if (baseIv12.length !== 12) {
        throw new Error('Invalid base IV length');
      }

      let offset = this.VM_CHUNKED_HEADER_BYTES;
      const plainChunks: Buffer[] = [];
      let decodedTotal = 0;

      for (let i = 0; i < hdr.totalChunks; i++) {
        if (offset + 20 > fileBuf.length) {
          throw new Error(`Truncated chunk ${i} header in DTVM2 voicemail`);
        }
        const cipherLen = fileBuf.readUInt32BE(offset);
        offset += 4;
        if (cipherLen === 0 || offset + 16 + cipherLen > fileBuf.length) {
          throw new Error(`Invalid or truncated chunk ${i} payload in DTVM2 voicemail`);
        }
        const tag16 = fileBuf.subarray(offset, offset + 16);
        offset += 16;
        const ct = fileBuf.subarray(offset, offset + cipherLen);
        offset += cipherLen;

        const isLast = i === hdr.totalChunks - 1;
        const chunkIv = this.deriveChunkIv12(baseIv12, i);
        const aad = this.buildChunkAad5(i, isLast);

        const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, chunkIv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag16);
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
        decodedTotal += plain.length;
        plainChunks.push(plain);
      }

      if (offset !== fileBuf.length) {
        throw new Error('Trailing unauthenticated bytes detected in DTVM2 voicemail');
      }
      if (decodedTotal !== hdr.totalPlainBytes) {
        throw new Error('Decoded DTVM2 voicemail byte count mismatch');
      }

      return Buffer.concat(plainChunks);
    } finally {
      sharedSecret.fill(0);
      masterKey.fill(0);
    }
  }

  /**
   * Decrypts an ECIES-sealed voicemail (auto-detecting DTVM2 chunked vs legacy v1 single-blob)
   * using the recipient's 32-byte private scalar or 96-byte bundle.
   */
  public static openSealedAudio(
    ciphertext: Buffer,
    ivHex: string,
    tagHex: string,
    ephemeralPublicKeyBase64: string,
    recipientPrivateKeyOrBundle: Buffer
  ): Buffer {
    if (tagHex === 'chunked-v2' || this.isChunkedVoicemailBuffer(ciphertext)) {
      return this.openSealedAudioChunked(ciphertext, ivHex, ephemeralPublicKeyBase64, recipientPrivateKeyOrBundle);
    }

    const privScalar =
      recipientPrivateKeyOrBundle.length === 96
        ? recipientPrivateKeyOrBundle.subarray(0, 32)
        : recipientPrivateKeyOrBundle;

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privScalar);

    const ephPub = Buffer.from(ephemeralPublicKeyBase64, 'base64');
    const rawSecret = ecdh.computeSecret(ephPub);
    const sharedSecret = padTo32Bytes(rawSecret);
    rawSecret.fill(0);

    const derivedAb = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(this.VM_ECIES_SALT, 'utf8'),
      Buffer.from(this.VM_ECIES_INFO, 'utf8'),
      32
    );
    const aesKey = Buffer.from(derivedAb);

    try {
      const iv = Buffer.from(ivHex, 'hex');
      const tag = Buffer.from(tagHex, 'hex');
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } finally {
      sharedSecret.fill(0);
      aesKey.fill(0);
    }
  }

  /**
   * Wraps user voicemail private key material (96B bundle or 32B scalar) for a paired hardware device's P-256 public key.
   */
  public static wrapVmKeyForDevice(vmKeyMaterial: Buffer, devicePublicKeyBase64: string): WrappedDeviceVmKey {
    const devPub = Buffer.from(devicePublicKeyBase64, 'base64');
    if (devPub.length !== 65 || devPub[0] !== 0x04) {
      throw new Error('Invalid device P-256 public key');
    }

    const eph = crypto.createECDH('prime256v1');
    const ephPub65 = eph.generateKeys();
    const rawSecret = eph.computeSecret(devPub);
    const sharedSecret = padTo32Bytes(rawSecret);
    rawSecret.fill(0);

    const derivedAb = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(this.DEV_WRAP_SALT, 'utf8'),
      Buffer.from(this.DEV_WRAP_INFO, 'utf8'),
      32
    );
    const aesKey = Buffer.from(derivedAb);
    const iv12 = crypto.randomBytes(12);

    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv12);
      const ciphertext = Buffer.concat([cipher.update(vmKeyMaterial), cipher.final()]);
      const tag16 = cipher.getAuthTag();
      return {
        ephemeralPublicKey: ephPub65.toString('base64'),
        iv: iv12.toString('hex'),
        tag: tag16.toString('hex'),
        ciphertext: ciphertext.toString('base64')
      };
    } finally {
      sharedSecret.fill(0);
      aesKey.fill(0);
    }
  }

  /**
   * Unwraps a wrappedVmKey payload on a device using its 32-byte private key.
   */
  public static unwrapVmKeyOnDevice(wrapped: WrappedDeviceVmKey | string, devicePrivateKey32: Buffer): Buffer {
    const parsed: WrappedDeviceVmKey = typeof wrapped === 'string' ? JSON.parse(wrapped) : wrapped;
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(devicePrivateKey32);

    const ephPub = Buffer.from(parsed.ephemeralPublicKey, 'base64');
    const rawSecret = ecdh.computeSecret(ephPub);
    const sharedSecret = padTo32Bytes(rawSecret);
    rawSecret.fill(0);

    const derivedAb = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(this.DEV_WRAP_SALT, 'utf8'),
      Buffer.from(this.DEV_WRAP_INFO, 'utf8'),
      32
    );
    const aesKey = Buffer.from(derivedAb);

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(parsed.iv, 'hex'));
      decipher.setAuthTag(Buffer.from(parsed.tag, 'hex'));
      return Buffer.concat([
        decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
        decipher.final()
      ]);
    } finally {
      sharedSecret.fill(0);
      aesKey.fill(0);
    }
  }

  // Legacy key derivation fallback for pre-Migration 14 voicemails
  public static deriveUserKey(userId: number, salt: string): Buffer {
    return crypto.pbkdf2Sync(
      `decatone_user_${userId}_key`,
      salt,
      100000,
      32,
      'sha256'
    );
  }

  public static encryptAudio(audioBuffer: Buffer, userKey: Buffer): EncryptedPayload {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', userKey, iv);

    const ciphertext = Buffer.concat([
      cipher.update(audioBuffer),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag();

    return {
      ciphertext,
      iv: iv.toString('hex'),
      tag: tag.toString('hex'),
      envelopeKey: ''
    };
  }

  public static decryptAudio(
    ciphertext: Buffer,
    userKey: Buffer,
    ivHex: string,
    tagHex: string
  ): Buffer {
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', userKey, iv);
    decipher.setAuthTag(tag);

    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final()
    ]);
  }

  // Generates standard 44-byte WAV header wrapping 16kHz 16-bit Mono PCM
  public static createWavBuffer(pcmData: Buffer, sampleRate = 16000, numChannels = 1, bitsPerSample = 16): Buffer {
    const header = Buffer.alloc(44);
    const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
    const blockAlign = (numChannels * bitsPerSample) / 8;
    const dataSize = pcmData.length;
    const chunkSize = 36 + dataSize;

    header.write('RIFF', 0);
    header.writeUInt32LE(chunkSize, 4);
    header.write('WAVE', 8);

    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(numChannels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);

    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);

    return Buffer.concat([header, pcmData]);
  }

  /**
   * Validates RIFF....WAVE magic header on an uploaded audio buffer or file start.
   */
  public static isValidWavHeader(buf: Buffer): boolean {
    if (!buf || buf.length < 12) return false;
    return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
  }

  /**
   * Validates WAV greeting structure & bounded duration (<= 120s, 8–96kHz, 1–2ch) to prevent DoS during resampling.
   */
  public static async validateWavGreetingFile(filePath: string): Promise<{ valid: boolean; reason?: string }> {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size < 44) {
      return { valid: false, reason: 'File is too small to contain a valid WAV audio header' };
    }
    const maxScan = Math.min(stat.size, 65536);
    const hdrBuf = Buffer.alloc(maxScan);
    const fh = await fs.promises.open(filePath, 'r');
    try {
      await fh.read(hdrBuf, 0, maxScan, 0);
    } finally {
      await fh.close();
    }

    if (!this.isValidWavHeader(hdrBuf)) {
      return { valid: false, reason: 'Uploaded file is not a valid RIFF WAVE (.wav) audio file' };
    }

    let foundFmt = false;
    let audioFormat = 0;
    let numChannels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataSize = -1;

    let offset = 12;
    while (offset + 8 <= hdrBuf.length) {
      const chunkId = hdrBuf.toString('ascii', offset, offset + 4);
      const chunkSize = hdrBuf.readUInt32LE(offset + 4);
      const chunkStart = offset + 8;

      if (chunkId === 'fmt ') {
        if (chunkStart + 16 > hdrBuf.length) {
          return { valid: false, reason: 'Truncated WAV fmt chunk' };
        }
        audioFormat = hdrBuf.readUInt16LE(chunkStart);
        numChannels = hdrBuf.readUInt16LE(chunkStart + 2);
        sampleRate = hdrBuf.readUInt32LE(chunkStart + 4);
        bitsPerSample = hdrBuf.readUInt16LE(chunkStart + 14);
        foundFmt = true;
      } else if (chunkId === 'data') {
        dataSize = Math.min(chunkSize, Math.max(0, stat.size - chunkStart));
        break;
      }

      if (chunkSize > stat.size) break;
      const next = chunkStart + chunkSize + (chunkSize % 2);
      if (next <= offset || next >= hdrBuf.length) break;
      offset = next;
    }

    if (!foundFmt || dataSize <= 0) {
      return { valid: false, reason: 'Missing WAV fmt or non-empty audio data chunk' };
    }
    if (![1, 3].includes(audioFormat)) {
      return { valid: false, reason: 'Unsupported WAV codec (only uncompressed PCM or IEEE Float WAV is supported)' };
    }
    if (numChannels < 1 || numChannels > 2) {
      return { valid: false, reason: 'Greeting audio must be mono or stereo (1-2 channels)' };
    }
    if (![8, 16, 24, 32].includes(bitsPerSample)) {
      return { valid: false, reason: 'Unsupported WAV bit depth (expected 8, 16, 24, or 32-bit)' };
    }
    if (sampleRate < 8000 || sampleRate > 96000) {
      return { valid: false, reason: 'WAV sample rate must be between 8,000 Hz and 96,000 Hz' };
    }

    const bytesPerFrame = Math.floor(bitsPerSample / 8) * numChannels;
    const totalFrames = bytesPerFrame > 0 ? Math.floor(dataSize / bytesPerFrame) : 0;
    const durationSec = sampleRate > 0 ? totalFrames / sampleRate : 0;
    if (totalFrames <= 0 || durationSec > 120) {
      return { valid: false, reason: 'Greeting duration must be greater than 0 and at most 120 seconds' };
    }

    return { valid: true };
  }

  /**
   * Decodes any PCM / IEEE Float RIFF WAV buffer and linearly resamples to 16kHz 16-bit mono s16le PCM.
   */
  public static decodeWavTo16kMonoPcm(wavBuffer: Buffer): Buffer {
    if (!this.isValidWavHeader(wavBuffer)) {
      throw new Error('Invalid RIFF WAVE header');
    }

    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate = 16000;
    let bitsPerSample = 16;
    let dataChunk: Buffer | null = null;

    let offset = 12;
    while (offset + 8 <= wavBuffer.length) {
      const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
      const chunkSize = wavBuffer.readUInt32LE(offset + 4);
      const chunkStart = offset + 8;
      const chunkEnd = Math.min(wavBuffer.length, chunkStart + chunkSize);

      if (chunkId === 'fmt ' && chunkEnd - chunkStart >= 16) {
        audioFormat = wavBuffer.readUInt16LE(chunkStart);
        numChannels = Math.max(1, Math.min(8, wavBuffer.readUInt16LE(chunkStart + 2)));
        sampleRate = Math.max(8000, Math.min(192000, wavBuffer.readUInt32LE(chunkStart + 4)));
        bitsPerSample = wavBuffer.readUInt16LE(chunkStart + 14);
      } else if (chunkId === 'data') {
        dataChunk = wavBuffer.subarray(chunkStart, chunkEnd);
        break;
      }

      offset = chunkStart + chunkSize + (chunkSize % 2);
    }

    if (!dataChunk || dataChunk.length === 0) {
      return Buffer.alloc(0);
    }
    if (![1, 3].includes(audioFormat) || ![8, 16, 24, 32].includes(bitsPerSample)) {
      throw new Error('Unsupported WAV format or bit depth');
    }

    // Fast path: already 16kHz mono 16-bit PCM
    if (audioFormat === 1 && numChannels === 1 && sampleRate === 16000 && bitsPerSample === 16) {
      return Buffer.from(dataChunk.subarray(0, Math.min(dataChunk.length, 16000 * 360 * 2)));
    }

    const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
    const frameSize = bytesPerSample * numChannels;
    const totalFrames = Math.floor(dataChunk.length / frameSize);
    if (totalFrames <= 0) return Buffer.alloc(0);
    if (totalFrames > sampleRate * 360) {
      throw new Error('WAV audio exceeds maximum supported duration');
    }

    const monoFloats = new Float32Array(totalFrames);
    for (let f = 0; f < totalFrames; f++) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        const pos = f * frameSize + ch * bytesPerSample;
        let val = 0;
        if (audioFormat === 3 && bitsPerSample === 32 && pos + 4 <= dataChunk.length) {
          val = dataChunk.readFloatLE(pos);
          if (!Number.isFinite(val)) val = 0;
        } else if (bitsPerSample === 8) {
          val = (dataChunk.readUInt8(pos) - 128) / 128.0;
        } else if (bitsPerSample === 16 && pos + 2 <= dataChunk.length) {
          val = dataChunk.readInt16LE(pos) / 32768.0;
        } else if (bitsPerSample === 24 && pos + 3 <= dataChunk.length) {
          const b0 = dataChunk[pos];
          const b1 = dataChunk[pos + 1];
          const b2 = dataChunk[pos + 2];
          let int24 = b0 | (b1 << 8) | (b2 << 16);
          if (int24 & 0x800000) int24 |= ~0xffffff;
          val = int24 / 8388608.0;
        } else if (bitsPerSample === 32 && pos + 4 <= dataChunk.length) {
          val = dataChunk.readInt32LE(pos) / 2147483648.0;
        }
        sum += val;
      }
      monoFloats[f] = sum / numChannels;
    }

    return this.resampleFloatMonoTo16kS16le(monoFloats, sampleRate);
  }

  public static resampleS16leMono(pcmBuffer: Buffer, sourceRate: number, targetRate = 16000): Buffer {
    if (sourceRate === targetRate || pcmBuffer.length < 2) {
      return Buffer.from(pcmBuffer);
    }
    const inSamples = Math.floor(pcmBuffer.length / 2);
    const floats = new Float32Array(inSamples);
    for (let i = 0; i < inSamples; i++) {
      floats[i] = pcmBuffer.readInt16LE(i * 2) / 32768.0;
    }
    return this.resampleFloatMonoTo16kS16le(floats, sourceRate, targetRate);
  }

  public static resampleFloatMonoTo16kS16le(monoFloats: Float32Array, sourceRate: number, targetRate = 16000): Buffer {
    if (monoFloats.length === 0) return Buffer.alloc(0);
    if (sourceRate === targetRate) {
      const out = Buffer.alloc(monoFloats.length * 2);
      for (let i = 0; i < monoFloats.length; i++) {
        const raw = Number.isFinite(monoFloats[i]) ? monoFloats[i] : 0;
        const s = Math.max(-1, Math.min(1, raw));
        out.writeInt16LE(Math.round(s * 32767), i * 2);
      }
      return out;
    }

    const ratio = sourceRate / targetRate;
    const outLength = Math.min(16000 * 360, Math.max(1, Math.floor(monoFloats.length / ratio)));
    const out = Buffer.alloc(outLength * 2);

    for (let i = 0; i < outLength; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(monoFloats.length - 1, idx0 + 1);
      const frac = srcIdx - idx0;
      const sample = monoFloats[idx0] * (1 - frac) + monoFloats[idx1] * frac;
      const clamped = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
      out.writeInt16LE(Math.round(clamped * 32767), i * 2);
    }

    return out;
  }
}

// Standard IMA-ADPCM 4-bit codec with per-frame header so packets are self-contained across packet drops.
// Wire layout (132 bytes per 256 samples): [pred0_i16le(2B), stepIndex(1B), nibbleCount(1B), packedNibbles...]

const IMA_INDEX_TABLE = new Int8Array([
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8
]);

const IMA_STEP_TABLE = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
]);

export interface ImaAdpcmEncoderState {
  stepIndex: number;
}

/**
 * Encodes up to 256 signed 16-bit PCM samples into a self-contained IMA-ADPCM block.
 * Sample 0 is stored verbatim as pred0_i16le so dropped packets never desynchronize the receiver.
 */
export function encodeImaAdpcmBlock(pcm16: Int16Array, encoderState?: ImaAdpcmEncoderState): Uint8Array {
  if (!pcm16 || pcm16.length === 0) {
    return new Uint8Array(0);
  }
  const totalSamples = Math.min(256, pcm16.length);
  const nibbleCount = totalSamples - 1;
  const packedBytes = (nibbleCount + 1) >> 1;
  const out = new Uint8Array(4 + packedBytes);

  let pred = pcm16[0] | 0;
  let stepIndex = encoderState ? Math.max(0, Math.min(88, encoderState.stepIndex | 0)) : 0;

  out[0] = pred & 0xff;
  out[1] = (pred >> 8) & 0xff;
  out[2] = stepIndex & 0xff;
  out[3] = nibbleCount & 0xff;

  for (let i = 0; i < nibbleCount; i++) {
    const sample = pcm16[i + 1] | 0;
    let diff = sample - pred;
    let code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }

    let step = IMA_STEP_TABLE[stepIndex];
    let delta = step >> 3;
    if (diff >= step) {
      code |= 4;
      diff -= step;
      delta += step;
    }
    step >>= 1;
    if (diff >= step) {
      code |= 2;
      diff -= step;
      delta += step;
    }
    step >>= 1;
    if (diff >= step) {
      code |= 1;
      delta += step;
    }

    if (code & 8) {
      pred -= delta;
    } else {
      pred += delta;
    }
    if (pred > 32767) pred = 32767;
    else if (pred < -32768) pred = -32768;

    stepIndex += IMA_INDEX_TABLE[code];
    if (stepIndex < 0) stepIndex = 0;
    else if (stepIndex > 88) stepIndex = 88;

    const outIdx = 4 + (i >> 1);
    if ((i & 1) === 0) {
      out[outIdx] = code & 0x0f;
    } else {
      out[outIdx] |= (code & 0x0f) << 4;
    }
  }

  if (encoderState) {
    encoderState.stepIndex = stepIndex;
  }
  return out;
}

/** Decodes a self-contained IMA-ADPCM block back into signed 16-bit PCM samples. */
export function decodeImaAdpcmBlock(encoded: Uint8Array): Int16Array {
  if (!encoded || encoded.length < 4) {
    return new Int16Array(0);
  }
  let pred = encoded[0] | (encoded[1] << 8);
  if (pred >= 0x8000) pred -= 0x10000;
  let stepIndex = Math.max(0, Math.min(88, encoded[2]));
  const nibbleCount = encoded[3];
  const requiredBytes = 4 + ((nibbleCount + 1) >> 1);
  const actualNibbleCount = encoded.length >= requiredBytes
    ? nibbleCount
    : Math.max(0, (encoded.length - 4) * 2);

  const out = new Int16Array(1 + actualNibbleCount);
  out[0] = pred;

  for (let i = 0; i < actualNibbleCount; i++) {
    const packed = encoded[4 + (i >> 1)];
    const code = (i & 1) === 0 ? (packed & 0x0f) : ((packed >> 4) & 0x0f);

    const step = IMA_STEP_TABLE[stepIndex];
    let delta = step >> 3;
    if (code & 4) delta += step;
    if (code & 2) delta += step >> 1;
    if (code & 1) delta += step >> 2;

    if (code & 8) {
      pred -= delta;
    } else {
      pred += delta;
    }
    if (pred > 32767) pred = 32767;
    else if (pred < -32768) pred = -32768;

    stepIndex += IMA_INDEX_TABLE[code];
    if (stepIndex < 0) stepIndex = 0;
    else if (stepIndex > 88) stepIndex = 88;

    out[i + 1] = pred;
  }

  return out;
}

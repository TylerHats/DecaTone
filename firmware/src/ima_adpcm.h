// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#pragma once
#include <cstdint>
#include <cstddef>

// Bit-exact IMA-ADPCM 4-bit codec matching frontend/src/services/imaAdpcm.ts.
// Wire layout (132 bytes per 256 samples): [pred0_i16le(2B), stepIndex(1B), nibbleCount(1B), packedNibbles...]

namespace deca_adpcm {

static constexpr int8_t kIndexTable[16] = {
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8
};

static constexpr int16_t kStepTable[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
};

struct ImaAdpcmEncoderState {
  int8_t stepIndex = 0;
};

inline size_t imaAdpcmEncodeBlock(
  const int16_t* pcm,
  size_t sampleCount,
  uint8_t* outBuf,
  size_t outCap,
  ImaAdpcmEncoderState* state = nullptr
) {
  if (!pcm || sampleCount == 0 || !outBuf) return 0;
  size_t totalSamples = sampleCount > 256 ? 256 : sampleCount;
  size_t nibbleCount = totalSamples - 1;
  size_t packedBytes = (nibbleCount + 1) >> 1;
  size_t totalBytes = 4 + packedBytes;
  if (outCap < totalBytes) return 0;

  int32_t pred = pcm[0];
  int32_t stepIndex = state ? static_cast<int32_t>(state->stepIndex) : 0;
  if (stepIndex < 0) stepIndex = 0;
  if (stepIndex > 88) stepIndex = 88;

  outBuf[0] = static_cast<uint8_t>(pred & 0xff);
  outBuf[1] = static_cast<uint8_t>((pred >> 8) & 0xff);
  outBuf[2] = static_cast<uint8_t>(stepIndex & 0xff);
  outBuf[3] = static_cast<uint8_t>(nibbleCount & 0xff);

  for (size_t i = 0; i < nibbleCount; ++i) {
    int32_t sample = pcm[i + 1];
    int32_t diff = sample - pred;
    uint8_t code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }

    int32_t step = kStepTable[stepIndex];
    int32_t delta = step >> 3;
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

    stepIndex += kIndexTable[code];
    if (stepIndex < 0) stepIndex = 0;
    else if (stepIndex > 88) stepIndex = 88;

    size_t outIdx = 4 + (i >> 1);
    if ((i & 1) == 0) {
      outBuf[outIdx] = static_cast<uint8_t>(code & 0x0f);
    } else {
      outBuf[outIdx] |= static_cast<uint8_t>((code & 0x0f) << 4);
    }
  }

  if (state) {
    state->stepIndex = static_cast<int8_t>(stepIndex);
  }
  return totalBytes;
}

inline size_t imaAdpcmDecodeBlock(
  const uint8_t* encoded,
  size_t encodedLen,
  int16_t* outPcm,
  size_t outMaxSamples
) {
  if (!encoded || encodedLen < 4 || !outPcm || outMaxSamples == 0) return 0;

  int32_t pred = static_cast<int16_t>(static_cast<uint16_t>(encoded[0]) | (static_cast<uint16_t>(encoded[1]) << 8));
  int32_t stepIndex = static_cast<int32_t>(encoded[2]);
  if (stepIndex < 0) stepIndex = 0;
  if (stepIndex > 88) stepIndex = 88;

  size_t nibbleCount = encoded[3];
  size_t requiredBytes = 4 + ((nibbleCount + 1) >> 1);
  if (encodedLen < requiredBytes) {
    nibbleCount = (encodedLen - 4) * 2;
  }
  if (nibbleCount + 1 > outMaxSamples) {
    nibbleCount = outMaxSamples - 1;
  }

  outPcm[0] = static_cast<int16_t>(pred);
  for (size_t i = 0; i < nibbleCount; ++i) {
    uint8_t packed = encoded[4 + (i >> 1)];
    uint8_t code = (i & 1) == 0 ? (packed & 0x0f) : ((packed >> 4) & 0x0f);

    int32_t step = kStepTable[stepIndex];
    int32_t delta = step >> 3;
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

    stepIndex += kIndexTable[code];
    if (stepIndex < 0) stepIndex = 0;
    else if (stepIndex > 88) stepIndex = 88;

    outPcm[i + 1] = static_cast<int16_t>(pred);
  }

  return 1 + nibbleCount;
}

} // namespace deca_adpcm

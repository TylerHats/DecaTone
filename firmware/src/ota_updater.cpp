// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#include "ota_updater.h"
#include "provisioning.h"
#include "e2ee_crypto.h"
#include "bell_ringer.h"
#include "audio_manager.h"
#include <mbedtls/md.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <cstdlib>
#include <string.h>

OtaUpdaterManager OtaUpdater;

namespace {

struct OtaTaskParams {
  String url;
  String version;
  String deviceToken;
  String sha256;
  String signature;
  String expectedOrigin;
  String otaPubB64;
  String effectiveCaBundle;
};

String extractUrlOrigin(const String& rawUrl) {
  String s = rawUrl;
  s.trim();
  int schemeEnd = s.indexOf("://");
  if (schemeEnd <= 0) return "";
  String scheme = s.substring(0, schemeEnd);
  scheme.toLowerCase();
  int hostStart = schemeEnd + 3;
  int slashIdx = s.indexOf('/', hostStart);
  int queryIdx = s.indexOf('?', hostStart);
  int fragIdx = s.indexOf('#', hostStart);
  int endIdx = s.length();
  if (slashIdx != -1 && slashIdx < endIdx) endIdx = slashIdx;
  if (queryIdx != -1 && queryIdx < endIdx) endIdx = queryIdx;
  if (fragIdx != -1 && fragIdx < endIdx) endIdx = fragIdx;

  String authority = s.substring(hostStart, endIdx);
  if (authority.length() == 0 || authority.indexOf('@') != -1) return "";
  authority.toLowerCase();
  if (scheme == "https" && authority.endsWith(":443")) {
    authority = authority.substring(0, authority.length() - 4);
  } else if (scheme == "http" && authority.endsWith(":80")) {
    authority = authority.substring(0, authority.length() - 3);
  }
  if (authority.length() == 0) return "";
  return scheme + "://" + authority;
}

void parseSemverTuple(String v, int& major, int& minor, int& patch, String& prerelease) {
  v.trim();
  if (v.startsWith("v") || v.startsWith("V")) v = v.substring(1);
  prerelease = "";
  int dash = v.indexOf('-');
  if (dash != -1) {
    prerelease = v.substring(dash + 1);
    v = v.substring(0, dash);
  }
  int d1 = v.indexOf('.');
  int d2 = d1 != -1 ? v.indexOf('.', d1 + 1) : -1;
  major = (d1 != -1 ? v.substring(0, d1).toInt() : v.toInt());
  minor = (d1 != -1) ? (d2 != -1 ? v.substring(d1 + 1, d2).toInt() : v.substring(d1 + 1).toInt()) : 0;
  patch = (d2 != -1) ? v.substring(d2 + 1).toInt() : 0;
}

int compareSemver(const String& a, const String& b) {
  int ma = 0, mia = 0, pa = 0;
  int mb = 0, mib = 0, pb = 0;
  String preA, preB;
  parseSemverTuple(a, ma, mia, pa, preA);
  parseSemverTuple(b, mb, mib, pb, preB);
  if (ma != mb) return ma < mb ? -1 : 1;
  if (mia != mib) return mia < mib ? -1 : 1;
  if (pa != pb) return pa < pb ? -1 : 1;
  if (preA.length() == 0 && preB.length() == 0) return 0;
  if (preA.length() == 0) return 1;  // release > prerelease
  if (preB.length() == 0) return -1;
  int cmp = strcmp(preA.c_str(), preB.c_str());
  return (cmp == 0) ? 0 : (cmp < 0 ? -1 : 1);
}

bool isValidSha256Hex(const String& hex) {
  if (hex.length() != 64) return false;
  for (size_t i = 0; i < 64; i++) {
    char c = hex.charAt(i);
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
      return false;
    }
  }
  return true;
}

} // namespace

void OtaUpdaterManager::begin() {
  m_isUpdating.store(false, std::memory_order_release);
}

void OtaUpdaterManager::otaTaskEntry(void* arg) {
  OtaTaskParams* params = static_cast<OtaTaskParams*>(arg);
  if (params) {
    (void)OtaUpdater.runOtaUpdateInternal(
      params->url,
      params->version,
      params->deviceToken,
      params->sha256,
      params->signature,
      params->expectedOrigin,
      params->otaPubB64,
      params->effectiveCaBundle
    );
    delete params;
  }
  OtaUpdater.m_isUpdating.store(false, std::memory_order_release);
  vTaskDelete(nullptr);
}

bool OtaUpdaterManager::scheduleOtaUpdate(
  const String& fullBinaryUrl,
  const String& version,
  const String& deviceToken,
  const String& expectedSha256,
  const String& signatureB64
) {
  if (fullBinaryUrl.length() < 8) return false;
  bool expected = false;
  if (!m_isUpdating.compare_exchange_strong(expected, true, std::memory_order_acq_rel)) {
    Serial.println("[OTA] Update already in progress; ignoring duplicate schedule request.");
    return false;
  }

  DeviceConfig cfg = Provisioning.getConfigCopy();
  String expectedOrigin = extractUrlOrigin(cfg.serverBaseUrl);
  String caBundle = Provisioning.buildEffectiveCaBundle();

  OtaTaskParams* params = new OtaTaskParams{
    fullBinaryUrl,
    version,
    deviceToken,
    expectedSha256,
    signatureB64,
    expectedOrigin,
    cfg.otaSigningPubKeyB64,
    caBundle
  };
  BaseType_t ok = xTaskCreatePinnedToCore(
    OtaUpdaterManager::otaTaskEntry,
    "dt_ota",
    16384,
    params,
    1,
    nullptr,
    0
  );
  if (ok != pdPASS) {
    Serial.println("[OTA Error] Failed to allocate 16KB OTA FreeRTOS task.");
    delete params;
    m_isUpdating.store(false, std::memory_order_release);
    return false;
  }
  return true;
}

bool OtaUpdaterManager::performOtaUpdate(
  const String& fullBinaryUrl,
  const String& version,
  const String& deviceToken,
  const String& expectedSha256,
  const String& signatureB64
) {
  if (fullBinaryUrl.length() < 8) return false;
  bool expected = false;
  if (!m_isUpdating.compare_exchange_strong(expected, true, std::memory_order_acq_rel)) {
    return false;
  }
  DeviceConfig cfg = Provisioning.getConfigCopy();
  String expectedOrigin = extractUrlOrigin(cfg.serverBaseUrl);
  String caBundle = Provisioning.buildEffectiveCaBundle();
  bool ok = runOtaUpdateInternal(
    fullBinaryUrl,
    version,
    deviceToken,
    expectedSha256,
    signatureB64,
    expectedOrigin,
    cfg.otaSigningPubKeyB64,
    caBundle
  );
  m_isUpdating.store(false, std::memory_order_release);
  return ok;
}

bool OtaUpdaterManager::runOtaUpdateInternal(
  const String& fullBinaryUrl,
  const String& version,
  const String& deviceToken,
  const String& expectedSha256,
  const String& signatureB64,
  const String& expectedOrigin,
  const String& otaPubB64Snapshot,
  const String& effectiveCaBundle
) {
  // Enforce same-origin URL matching snapshotted serverBaseUrl
  String targetOrigin = extractUrlOrigin(fullBinaryUrl);
  if (expectedOrigin.length() == 0 || targetOrigin != expectedOrigin) {
    Serial.printf("[OTA Error] Aborting OTA: URL origin '%s' does not match provisioned server '%s'.\n",
      targetOrigin.c_str(), expectedOrigin.c_str());
    return false;
  }

  String cleanVersion = version;
  cleanVersion.trim();
  if (cleanVersion.length() > 0 && compareSemver(cleanVersion, FIRMWARE_VERSION) < 0) {
    Serial.printf("[OTA Error] Aborting OTA: version downgrade rejected (%s < %s).\n",
      cleanVersion.c_str(), FIRMWARE_VERSION);
    return false;
  }

  String cleanExpected = expectedSha256;
  cleanExpected.trim();
  cleanExpected.toLowerCase();
  if (!isValidSha256Hex(cleanExpected)) {
    Serial.println("[OTA Error] Aborting OTA: a valid 64-char hex SHA-256 checksum is required.");
    return false;
  }

  String lowerUrl = fullBinaryUrl;
  lowerUrl.trim();
  lowerUrl.toLowerCase();
  bool isHttps = lowerUrl.startsWith("https://");

#if OTA_ALLOW_UNSIGNED_DEV == 0
  if (!isHttps) {
    Serial.println("[OTA Error] Aborting OTA: HTTPS transport is required in production builds.");
    return false;
  }

  // Verify ECDSA-SHA256 P-256 signature BEFORE allocating or erasing flash partitions!
  String otaPubB64 = otaPubB64Snapshot;
  otaPubB64.trim();
  if (otaPubB64.length() == 0) {
    otaPubB64 = String(OTA_SIGNING_PUBKEY_B64);
    otaPubB64.trim();
  }
  String cleanSig = signatureB64;
  cleanSig.trim();

  if (otaPubB64.length() == 0 || cleanSig.length() == 0 || cleanVersion.length() == 0) {
    Serial.println("[OTA Error] Aborting unsigned OTA: OTA signing public key, version, and signature are required.");
    return false;
  }

  uint8_t otaPub65[65];
  size_t otaPubLen = 0;
  uint8_t otaSig64[64];
  size_t otaSigLen = 0;
  if (!E2eeCryptoManager::base64Decode(otaPubB64.c_str(), otaPubB64.length(), otaPub65, sizeof(otaPub65), otaPubLen) ||
      otaPubLen != 65 || otaPub65[0] != 0x04 ||
      !E2eeCryptoManager::base64Decode(cleanSig.c_str(), cleanSig.length(), otaSig64, sizeof(otaSig64), otaSigLen) ||
      otaSigLen != 64) {
    Serial.println("[OTA Error] Aborting OTA: invalid ECDSA public key or signature format.");
    return false;
  }

  String signMsg = "decatone-ota-v1:" + cleanVersion + ":" + cleanExpected;
  if (!E2eeCryptoManager::verifyEcdsaSha256Message(
        otaPub65,
        reinterpret_cast<const uint8_t*>(signMsg.c_str()),
        signMsg.length(),
        otaSig64
      )) {
    Serial.println("[OTA Error] Aborting OTA: ECDSA P-256 firmware signature verification FAILED!");
    return false;
  }
  Serial.printf("[OTA] ECDSA P-256 signature verified for v%s.\n", cleanVersion.c_str());
#else
  Serial.println("[OTA Warning] OTA_ALLOW_UNSIGNED_DEV=1; skipping ECDSA signature check.");
#endif

  Serial.printf("[OTA] Starting Over-The-Air firmware download from: %s\n", fullBinaryUrl.c_str());

  HTTPClient http;
  WiFiClient plainClient;
  WiFiClientSecure secureClient;

  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

  bool began = false;
  if (isHttps) {
    secureClient.setCACert(effectiveCaBundle.c_str());
    began = http.begin(secureClient, fullBinaryUrl);
  } else {
    began = http.begin(plainClient, fullBinaryUrl);
  }

  if (!began) {
    Serial.println("[OTA Error] Failed to initialize HTTPClient connection.");
    return false;
  }

  if (deviceToken.length() > 0) {
    http.addHeader("X-Device-Token", deviceToken);
  }

  int httpCode = http.GET();
  if (httpCode != HTTP_CODE_OK) {
    Serial.printf("[OTA Error] HTTP GET failed, status: %d\n", httpCode);
    http.end();
    return false;
  }

  int contentLength = http.getSize();
  constexpr int MAX_OTA_BYTES = 4 * 1024 * 1024;
  if (contentLength <= 0 || contentLength > MAX_OTA_BYTES) {
    Serial.printf("[OTA Error] Invalid firmware Content-Length: %d bytes.\n", contentLength);
    http.end();
    return false;
  }

  BellRinger.stopRing();
  Audio.stopTone();
  Audio.setMicStreamActive(false);

  if (!Update.begin((size_t)contentLength)) {
    Serial.println("[OTA Error] Not enough flash space to begin OTA update.");
    http.end();
    return false;
  }

  uint8_t* chunkBuf = static_cast<uint8_t*>(malloc(4096));
  if (!chunkBuf) {
    Serial.println("[OTA Error] Out of memory allocating 4KB OTA download buffer.");
    Update.abort();
    http.end();
    return false;
  }

  const mbedtls_md_info_t* mdInfo = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!mdInfo) {
    free(chunkBuf);
    Update.abort();
    http.end();
    return false;
  }

  mbedtls_md_context_t mdCtx;
  mbedtls_md_init(&mdCtx);
  if (mbedtls_md_setup(&mdCtx, mdInfo, 0) != 0 || mbedtls_md_starts(&mdCtx) != 0) {
    mbedtls_md_free(&mdCtx);
    free(chunkBuf);
    Update.abort();
    http.end();
    return false;
  }

  WiFiClient* stream = http.getStreamPtr();
  size_t totalWritten = 0;
  uint32_t lastProgressMs = millis();
  bool streamOk = true;

  while ((http.connected() || stream->available() > 0) && totalWritten < (size_t)contentLength) {
    size_t avail = stream->available();
    if (avail > 0) {
      size_t remaining = (size_t)contentLength - totalWritten;
      size_t toRead = (avail > 4096) ? 4096 : avail;
      if (toRead > remaining) toRead = remaining;
      int bytesRead = stream->readBytes(chunkBuf, toRead);
      if (bytesRead <= 0) break;

      if (mbedtls_md_update(&mdCtx, chunkBuf, (size_t)bytesRead) != 0) {
        streamOk = false;
        break;
      }

      size_t written = Update.write(chunkBuf, (size_t)bytesRead);
      if (written != (size_t)bytesRead) {
        Serial.println("[OTA Error] Flash write error during OTA stream!");
        streamOk = false;
        break;
      }
      totalWritten += written;
      lastProgressMs = millis();
      vTaskDelay(1);
    } else {
      if ((uint32_t)(millis() - lastProgressMs) > 15000) {
        Serial.println("[OTA Error] Stream timed out waiting for firmware bytes.");
        streamOk = false;
        break;
      }
      vTaskDelay(pdMS_TO_TICKS(2));
    }
  }

  free(chunkBuf);

  uint8_t shaDigest[32];
  bool shaFinishOk = (mbedtls_md_finish(&mdCtx, shaDigest) == 0);
  mbedtls_md_free(&mdCtx);

  if (!shaFinishOk || !streamOk || totalWritten != (size_t)contentLength) {
    Serial.printf("[OTA Error] Incomplete firmware download (%u/%d bytes).\n", (unsigned)totalWritten, contentLength);
    Update.abort();
    http.end();
    return false;
  }

  // Mandatory SHA-256 hex digest verification before committing flash partition
  char computedHex[65];
  for (int i = 0; i < 32; i++) {
    snprintf(computedHex + (i * 2), 3, "%02x", shaDigest[i]);
  }
  computedHex[64] = '\0';

  if (!cleanExpected.equalsIgnoreCase(computedHex)) {
    Serial.printf("[OTA Error] SHA-256 verification failed!\n  Expected: %s\n  Computed: %s\n",
      cleanExpected.c_str(), computedHex);
    Update.abort();
    http.end();
    return false;
  }
  Serial.printf("[OTA] SHA-256 verified: %s\n", computedHex);

  if (Update.end(true) && Update.isFinished()) {
    Serial.println("[OTA Success] Firmware verified & flashed! Rebooting ESP32-S3...");
    http.end();
    vTaskDelay(pdMS_TO_TICKS(800));
    ESP.restart();
    return true;
  }

  Serial.printf("[OTA Error] Update finalization failed. Error #: %d\n", Update.getError());
  http.end();
  return false;
}

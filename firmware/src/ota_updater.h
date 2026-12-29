// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#pragma once
#include <Arduino.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <Update.h>
#include <atomic>
#include "config.h"

class OtaUpdaterManager {
public:
  void begin();
  bool scheduleOtaUpdate(
    const String& fullBinaryUrl,
    const String& version,
    const String& deviceToken = "",
    const String& expectedSha256 = "",
    const String& signatureB64 = ""
  );
  bool performOtaUpdate(
    const String& fullBinaryUrl,
    const String& version,
    const String& deviceToken = "",
    const String& expectedSha256 = "",
    const String& signatureB64 = ""
  );
  bool isUpdating() const { return m_isUpdating.load(std::memory_order_acquire); }

private:
  std::atomic<bool> m_isUpdating{false};
  bool runOtaUpdateInternal(
    const String& fullBinaryUrl,
    const String& version,
    const String& deviceToken,
    const String& expectedSha256,
    const String& signatureB64,
    const String& expectedOrigin,
    const String& otaPubB64Snapshot,
    const String& effectiveCaBundle
  );
  static void otaTaskEntry(void* arg);
};

extern OtaUpdaterManager OtaUpdater;

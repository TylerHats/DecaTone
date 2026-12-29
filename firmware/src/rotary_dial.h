// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#pragma once
#include <Arduino.h>
#include <atomic>
#include "config.h"

typedef void (*DigitDialedCallback)(char digit, float pps, float breakRatio, uint32_t pulseCount);
typedef void (*HookStateCallback)(bool isOffHook);
typedef void (*HookFlashCallback)();

class RotaryDialManager {
public:
  void begin(DigitDialedCallback digitCb, HookStateCallback hookCb, HookFlashCallback flashCb = nullptr);
  void update();
  bool isOffHook() const { return m_currentOffHook.load(std::memory_order_acquire); }

  // Interrupt Service Routines for high-speed rotary mechanical contacts
  static void IRAM_ATTR handlePulseInterrupt();
  static void IRAM_ATTR handleOffNormalInterrupt();

private:
  DigitDialedCallback m_digitCallback = nullptr;
  HookStateCallback m_hookCallback = nullptr;
  HookFlashCallback m_flashCallback = nullptr;

  std::atomic<bool> m_currentOffHook{false};
  bool m_debouncedOffHook = false;
  bool m_lastRawOffHook = false;
  uint32_t m_lastHookBounceTime = 0;

  uint32_t m_hookDownStartTime = 0;
  bool m_evaluatingHookFlash = false;

  void syncIsrOffHookGate(bool allowPulses);
  void resetPulseCounters();

  // Shared ISR Pulse & Rhythm Tracking (protected by s_mux, microsecond resolution)
  static portMUX_TYPE s_mux;
  static volatile uint32_t s_pulseCount;
  static volatile int64_t s_firstPulseTimeUs;
  static volatile int64_t s_lastPulseTimeUs;
  static volatile int64_t s_totalBreakDurationUs;
  static volatile int64_t s_pulseBreakStartUs;
  static volatile int64_t s_totalMakeDurationUs;
  static volatile int64_t s_lastMakeStartUs;
  static volatile bool s_offNormalActive;
  static volatile bool s_offNormalSeen;
  static volatile int64_t s_offNormalReleaseTimeUs;
  static volatile bool s_offHookGate;
};

extern RotaryDialManager RotaryDial;

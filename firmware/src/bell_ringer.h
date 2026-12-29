// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#pragma once
#include <Arduino.h>
#include <atomic>
#include <esp_timer.h>
#include "config.h"

class BellRingerManager {
public:
  void begin();
  void update();

  void startRing(const String& style = "traditional", const String& customCadence = "2000,4000");
  void startContinuousCalibration(float freqHz);
  void stopRing();
  bool isRinging() const { return m_isRinging.load(std::memory_order_acquire); }

  void setRingFrequency(float freqHz);
  float getRingFrequency() const { return m_frequencyHz; }

private:
  std::atomic<bool> m_isRinging{false};
  bool m_continuousMode = false;
  uint32_t m_patternIndex = 0;
  uint32_t m_lastPhaseTime = 0;
  std::atomic<bool> m_bellStateOn{false};

  // Dynamic AC sub-oscillator driven by esp_timer for complementary H-bridge switching
  float m_frequencyHz = DEFAULT_BELL_FREQ_HZ;
  uint32_t m_halfPeriodUs = 25000;
  std::atomic<bool> m_oscillatorState{false};
  esp_timer_handle_t m_oscTimer = nullptr;

  // Cadence steps (durations in ms: On, Off, On, Off...)
  uint16_t m_cadenceSteps[12];
  uint8_t m_totalSteps = 0;

  void parseCadence(const String& style, const String& customCadence);
  void setBridgeIdle();
  void startOscillator();
  void stopOscillator();
  static void onOscTimer(void* arg);
};

extern BellRingerManager BellRinger;

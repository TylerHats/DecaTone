// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#include "bell_ringer.h"
#include "provisioning.h"
#include <driver/gpio.h>

BellRingerManager BellRinger;

void BellRingerManager::setBridgeIdle() {
  gpio_set_level((gpio_num_t)PIN_BELL_RINGER, 0);
  gpio_set_level((gpio_num_t)PIN_BELL_RINGER_IN2, 0);
}

void BellRingerManager::onOscTimer(void* arg) {
  auto* self = static_cast<BellRingerManager*>(arg);
  if (!self ||
      !self->m_isRinging.load(std::memory_order_acquire) ||
      !self->m_bellStateOn.load(std::memory_order_acquire)) {
    gpio_set_level((gpio_num_t)PIN_BELL_RINGER, 0);
    gpio_set_level((gpio_num_t)PIN_BELL_RINGER_IN2, 0);
    return;
  }

  bool nextState = !self->m_oscillatorState.load(std::memory_order_relaxed);
  self->m_oscillatorState.store(nextState, std::memory_order_relaxed);

  // Break-before-make pin ordering to prevent H-bridge shoot-through
  if (nextState) {
    gpio_set_level((gpio_num_t)PIN_BELL_RINGER_IN2, 0);
    gpio_set_level((gpio_num_t)PIN_BELL_RINGER, 1);
  } else {
    gpio_set_level((gpio_num_t)PIN_BELL_RINGER, 0);
    gpio_set_level((gpio_num_t)PIN_BELL_RINGER_IN2, 1);
  }
}

void BellRingerManager::startOscillator() {
  if (!m_oscTimer) return;
  (void)esp_timer_stop(m_oscTimer);
  m_oscillatorState.store(false, std::memory_order_relaxed);
  if (esp_timer_start_periodic(m_oscTimer, m_halfPeriodUs) == ESP_OK) {
    onOscTimer(this);
  }
}

void BellRingerManager::stopOscillator() {
  if (m_oscTimer) {
    (void)esp_timer_stop(m_oscTimer);
  }
  setBridgeIdle();
}

void BellRingerManager::begin() {
  pinMode(PIN_BELL_RINGER, OUTPUT);
  pinMode(PIN_BELL_RINGER_IN2, OUTPUT);
  setBridgeIdle();
  m_isRinging.store(false, std::memory_order_release);
  m_continuousMode = false;
  m_bellStateOn.store(false, std::memory_order_release);
  if (!m_oscTimer) {
    esp_timer_create_args_t args = {};
    args.callback = &BellRingerManager::onOscTimer;
    args.arg = this;
    args.name = "dt_bell";
    esp_timer_create(&args, &m_oscTimer);
  }
  setRingFrequency(Provisioning.getConfig().bellFrequencyHz);
}

void BellRingerManager::parseCadence(const String& style, const String& customCadence) {
  m_totalSteps = 0;

  if (style == "european") {
    m_cadenceSteps[0] = 400;  // Ring 1
    m_cadenceSteps[1] = 200;  // Pause
    m_cadenceSteps[2] = 400;  // Ring 2
    m_cadenceSteps[3] = 2000; // Long pause
    m_totalSteps = 4;
  } else if (style == "double_ring") {
    m_cadenceSteps[0] = 800;
    m_cadenceSteps[1] = 400;
    m_cadenceSteps[2] = 800;
    m_cadenceSteps[3] = 4000;
    m_totalSteps = 4;
  } else if (style == "short_short_long") {
    m_cadenceSteps[0] = 400;
    m_cadenceSteps[1] = 200;
    m_cadenceSteps[2] = 400;
    m_cadenceSteps[3] = 200;
    m_cadenceSteps[4] = 1200;
    m_cadenceSteps[5] = 3600;
    m_totalSteps = 6;
  } else if (style == "pulse") {
    m_cadenceSteps[0] = 200;
    m_cadenceSteps[1] = 200;
    m_cadenceSteps[2] = 200;
    m_cadenceSteps[3] = 200;
    m_cadenceSteps[4] = 200;
    m_cadenceSteps[5] = 2500;
    m_totalSteps = 6;
  } else if (style == "rapid") {
    m_cadenceSteps[0] = 300;
    m_cadenceSteps[1] = 300;
    m_totalSteps = 2;
  } else if (style == "continuous") {
    m_cadenceSteps[0] = 2000;
    m_cadenceSteps[1] = 0;
    m_totalSteps = 2;
  } else if ((style == "custom" || customCadence.indexOf(',') != -1) && customCadence.length() > 0 && style != "traditional") {
    int startIdx = 0;
    int len = (int)customCadence.length();
    while (startIdx < len && m_totalSteps < 10) {
      int commaIdx = customCadence.indexOf(',', startIdx);
      if (commaIdx == -1) commaIdx = len;
      String token = customCadence.substring(startIdx, commaIdx);
      token.trim();
      if (token.length() > 0) {
        bool validDigits = true;
        for (size_t i = 0; i < token.length(); i++) {
          if (token.charAt(i) < '0' || token.charAt(i) > '9') {
            validDigits = false;
            break;
          }
        }
        if (validDigits) {
          long val = token.toInt();
          if (val >= 50 && val <= 15000) {
            m_cadenceSteps[m_totalSteps++] = (uint16_t)val;
          }
        }
      }
      startIdx = commaIdx + 1;
    }

    // Ensure an even number of steps so ON never wraps directly into ON without silence
    if (m_totalSteps > 0 && (m_totalSteps % 2) == 1) {
      m_cadenceSteps[m_totalSteps++] = 2000;
    }
  }

  // Fallback Traditional US (2000ms Ring / 4000ms Silence)
  if (m_totalSteps == 0) {
    m_cadenceSteps[0] = 2000;
    m_cadenceSteps[1] = 4000;
    m_totalSteps = 2;
  }
}

void BellRingerManager::startRing(const String& style, const String& customCadence) {
  parseCadence(style, customCadence);
  m_continuousMode = (style == "continuous");
  m_patternIndex = 0;
  m_lastPhaseTime = millis();
  m_bellStateOn.store(true, std::memory_order_release); // Even index = ON, Odd index = OFF
  m_isRinging.store(true, std::memory_order_release);
  startOscillator();
  Serial.println("[Bell] Started H-bridge physical bell ringing sequence (esp_timer AC toggle).");
}

void BellRingerManager::startContinuousCalibration(float freqHz) {
  setRingFrequency(freqHz);
  m_continuousMode = true;
  m_bellStateOn.store(true, std::memory_order_release);
  m_isRinging.store(true, std::memory_order_release);
  startOscillator();
}

void BellRingerManager::stopRing() {
  m_isRinging.store(false, std::memory_order_release);
  m_continuousMode = false;
  m_bellStateOn.store(false, std::memory_order_release);
  stopOscillator();
  Serial.println("[Bell] Stopped bell ringing (H-bridge IN1/IN2 LOW).");
}

void BellRingerManager::setRingFrequency(float freqHz) {
  if (freqHz >= 10.0f && freqHz <= 60.0f) {
    m_frequencyHz = freqHz;
    m_halfPeriodUs = (uint32_t)(1000000.0f / (freqHz * 2.0f));
    if (m_isRinging.load(std::memory_order_acquire) && m_bellStateOn.load(std::memory_order_acquire)) {
      startOscillator();
    }
    Serial.printf("[Bell] Bell AC H-bridge frequency set to %.1f Hz (half-period: %u us)\n", m_frequencyHz, m_halfPeriodUs);
  }
}

void BellRingerManager::update() {
  if (!m_isRinging.load(std::memory_order_acquire)) return;

  if (!m_continuousMode) {
    uint32_t nowMs = millis();
    uint32_t currentPhaseDuration = m_cadenceSteps[m_patternIndex];

    // Wrap-safe cadence phase check
    if ((uint32_t)(nowMs - m_lastPhaseTime) >= currentPhaseDuration) {
      m_patternIndex = (m_patternIndex + 1) % m_totalSteps;
      bool nextOn = ((m_patternIndex % 2) == 0);
      m_bellStateOn.store(nextOn, std::memory_order_release);
      m_lastPhaseTime = nowMs;

      if (!nextOn) {
        stopOscillator();
      } else {
        startOscillator();
      }
    }
  }
}

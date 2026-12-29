// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#include "rotary_dial.h"
#include "provisioning.h"
#include <esp_timer.h>
#include <driver/gpio.h>

RotaryDialManager RotaryDial;

portMUX_TYPE RotaryDialManager::s_mux = portMUX_INITIALIZER_UNLOCKED;
volatile uint32_t RotaryDialManager::s_pulseCount = 0;
volatile int64_t RotaryDialManager::s_firstPulseTimeUs = 0;
volatile int64_t RotaryDialManager::s_lastPulseTimeUs = 0;
volatile int64_t RotaryDialManager::s_totalBreakDurationUs = 0;
volatile int64_t RotaryDialManager::s_pulseBreakStartUs = 0;
volatile int64_t RotaryDialManager::s_totalMakeDurationUs = 0;
volatile int64_t RotaryDialManager::s_lastMakeStartUs = 0;
volatile bool RotaryDialManager::s_offNormalActive = false;
volatile bool RotaryDialManager::s_offNormalSeen = false;
volatile int64_t RotaryDialManager::s_offNormalReleaseTimeUs = 0;
volatile bool RotaryDialManager::s_offHookGate = false;

void IRAM_ATTR RotaryDialManager::handlePulseInterrupt() {
  int64_t nowUs = esp_timer_get_time();
  int pinVal = gpio_get_level((gpio_num_t)PIN_DIAL_PULSE);

  portENTER_CRITICAL_ISR(&s_mux);
  if (!s_offHookGate) {
    portEXIT_CRITICAL_ISR(&s_mux);
    return;
  }

  // If phone has an off-normal shunt switch wired, require dial wheel to be off-normal
  // (or within 60ms of governor return release) to reject cradle/cord bounce.
  bool dialActiveOk = !s_offNormalSeen ||
                      s_offNormalActive ||
                      ((nowUs - s_offNormalReleaseTimeUs) <= 60000LL) ||
                      (s_pulseCount > 0 && (nowUs - s_lastPulseTimeUs) <= 220000LL);

  if (dialActiveOk) {
    if (pinVal != 0) {
      // Pulse Break Begins (Contact opens)
      if ((nowUs - s_lastPulseTimeUs) > (static_cast<int64_t>(ROTARY_DEBOUNCE_MS) * 1000LL)) {
        if (s_pulseCount == 0) {
          s_firstPulseTimeUs = nowUs;
          s_totalBreakDurationUs = 0;
          s_totalMakeDurationUs = 0;
          s_lastMakeStartUs = 0;
        } else if (s_lastMakeStartUs > 0) {
          s_totalMakeDurationUs += (nowUs - s_lastMakeStartUs);
          s_lastMakeStartUs = 0;
        }
        s_pulseBreakStartUs = nowUs;
        s_pulseCount++;
        s_lastPulseTimeUs = nowUs;
      }
    } else {
      // Pulse Make (Contact closes)
      if (s_pulseBreakStartUs > 0) {
        s_totalBreakDurationUs += (nowUs - s_pulseBreakStartUs);
        s_pulseBreakStartUs = 0;
        s_lastMakeStartUs = nowUs;
      }
    }
  }
  portEXIT_CRITICAL_ISR(&s_mux);
}

void IRAM_ATTR RotaryDialManager::handleOffNormalInterrupt() {
  bool active = (gpio_get_level((gpio_num_t)PIN_DIAL_OFF_NORMAL) == 0);
  int64_t nowUs = esp_timer_get_time();

  portENTER_CRITICAL_ISR(&s_mux);
  if (active) {
    s_offNormalSeen = true;
    s_offNormalActive = true;
  } else {
    if (s_offNormalActive) {
      s_offNormalReleaseTimeUs = nowUs;
    }
    s_offNormalActive = false;
  }
  portEXIT_CRITICAL_ISR(&s_mux);
}

void RotaryDialManager::syncIsrOffHookGate(bool allowPulses) {
  portENTER_CRITICAL(&s_mux);
  s_offHookGate = allowPulses;
  if (!allowPulses) {
    s_pulseCount = 0;
    s_firstPulseTimeUs = 0;
    s_lastPulseTimeUs = 0;
    s_totalBreakDurationUs = 0;
    s_pulseBreakStartUs = 0;
    s_totalMakeDurationUs = 0;
    s_lastMakeStartUs = 0;
  }
  portEXIT_CRITICAL(&s_mux);
}

void RotaryDialManager::resetPulseCounters() {
  portENTER_CRITICAL(&s_mux);
  s_pulseCount = 0;
  s_firstPulseTimeUs = 0;
  s_lastPulseTimeUs = 0;
  s_totalBreakDurationUs = 0;
  s_pulseBreakStartUs = 0;
  s_totalMakeDurationUs = 0;
  s_lastMakeStartUs = 0;
  portEXIT_CRITICAL(&s_mux);
}

void RotaryDialManager::begin(DigitDialedCallback digitCb, HookStateCallback hookCb, HookFlashCallback flashCb) {
  m_digitCallback = digitCb;
  m_hookCallback = hookCb;
  m_flashCallback = flashCb;

  pinMode(PIN_HOOK_SWITCH, INPUT_PULLUP);
  pinMode(PIN_DIAL_PULSE, INPUT_PULLUP);
  pinMode(PIN_DIAL_OFF_NORMAL, INPUT_PULLUP);

  bool initialOffHook = (digitalRead(PIN_HOOK_SWITCH) == LOW);
  m_currentOffHook.store(initialOffHook, std::memory_order_release);
  m_debouncedOffHook = initialOffHook;
  m_lastRawOffHook = initialOffHook;
  m_lastHookBounceTime = millis();

  bool initialOffNormal = (digitalRead(PIN_DIAL_OFF_NORMAL) == LOW);
  portENTER_CRITICAL(&s_mux);
  s_offHookGate = initialOffHook;
  s_offNormalActive = initialOffNormal;
  if (initialOffNormal) s_offNormalSeen = true;
  portEXIT_CRITICAL(&s_mux);

  attachInterrupt(digitalPinToInterrupt(PIN_DIAL_PULSE), handlePulseInterrupt, CHANGE);
  attachInterrupt(digitalPinToInterrupt(PIN_DIAL_OFF_NORMAL), handleOffNormalInterrupt, CHANGE);

  Serial.printf("[Rotary Dial] Initialized. Initial Hook State: %s\n", initialOffHook ? "OFF HOOK" : "ON HOOK");
}

void RotaryDialManager::update() {
  uint32_t now = millis();
  int64_t nowUs = esp_timer_get_time();

  // 1. Clean 30ms Stable-State Polling Hook Switch Debouncer (never drops trailing bounce edges)
  bool rawOffHook = (digitalRead(PIN_HOOK_SWITCH) == LOW);
  if (rawOffHook != m_lastRawOffHook) {
    m_lastRawOffHook = rawOffHook;
    m_lastHookBounceTime = now;
  }

  if ((uint32_t)(now - m_lastHookBounceTime) >= HOOK_DEBOUNCE_MS && rawOffHook != m_debouncedOffHook) {
    m_debouncedOffHook = rawOffHook;

    if (m_currentOffHook.load(std::memory_order_acquire) && !m_debouncedOffHook) {
      // Handset went down on cradle
      syncIsrOffHookGate(false);

      if (Provisioning.getConfig().hookFlashEnabled) {
        m_hookDownStartTime = now;
        m_evaluatingHookFlash = true;
      } else {
        m_evaluatingHookFlash = false;
        m_currentOffHook.store(false, std::memory_order_release);
        if (m_hookCallback) m_hookCallback(false);
      }
    } else if (!m_debouncedOffHook) {
      // Confirmed on-hook
      m_evaluatingHookFlash = false;
      m_currentOffHook.store(false, std::memory_order_release);
      syncIsrOffHookGate(false);
    } else {
      // Handset lifted off cradle (m_debouncedOffHook == true)
      if (m_evaluatingHookFlash) {
        uint32_t duration = (uint32_t)(now - m_hookDownStartTime);
        m_evaluatingHookFlash = false;
        syncIsrOffHookGate(true);

        if (duration >= HOOK_FLASH_MIN_MS && duration <= HOOK_FLASH_MAX_MS) {
          Serial.printf("[Rotary Dial] ⚡ Hook-Flash Detected! (%u ms)\n", duration);
          if (m_flashCallback) m_flashCallback();
        }
      } else if (!m_currentOffHook.load(std::memory_order_acquire)) {
        m_currentOffHook.store(true, std::memory_order_release);
        syncIsrOffHookGate(true);
        if (m_hookCallback) m_hookCallback(true);
      }
    }
  }

  // Evaluate Hook-Flash expiration -> confirmed hangup
  if (m_evaluatingHookFlash && (uint32_t)(now - m_hookDownStartTime) > HOOK_FLASH_MAX_MS) {
    m_evaluatingHookFlash = false;
    m_currentOffHook.store(false, std::memory_order_release);
    syncIsrOffHookGate(false);
    if (m_hookCallback) m_hookCallback(false);
  }

  // 2. Process Completed Dial Digit & Telemetry Calculation (320ms completion window)
  uint32_t pulses = 0;
  int64_t firstPulseUs = 0;
  int64_t lastPulseUs = 0;
  int64_t totalBreakUs = 0;
  int64_t totalMakeUs = 0;
  bool readyToDecode = false;

  portENTER_CRITICAL(&s_mux);
  if (s_pulseCount > 0 && !s_offNormalActive &&
      (nowUs - s_lastPulseTimeUs) > (static_cast<int64_t>(PULSE_COMPLETE_MS) * 1000LL)) {
    pulses = s_pulseCount;
    firstPulseUs = s_firstPulseTimeUs;
    lastPulseUs = s_lastPulseTimeUs;
    totalBreakUs = s_totalBreakDurationUs;
    totalMakeUs = s_totalMakeDurationUs;

    s_pulseCount = 0;
    s_firstPulseTimeUs = 0;
    s_lastPulseTimeUs = 0;
    s_totalBreakDurationUs = 0;
    s_pulseBreakStartUs = 0;
    s_totalMakeDurationUs = 0;
    s_lastMakeStartUs = 0;
    readyToDecode = true;
  }
  portEXIT_CRITICAL(&s_mux);

  if (readyToDecode) {
    if (!m_currentOffHook.load(std::memory_order_acquire) || m_evaluatingHookFlash) {
      return;
    }

    // Reject contact bounce counts > 10 instead of mis-mapping 11+ pulses to '0'
    if (pulses < 1 || pulses > 10) {
      Serial.printf("[Rotary Dial] ⚠️ Ignoring invalid contact bounce pulse count (%u pulses)\n", pulses);
      return;
    }

    int64_t totalDurationUs = (lastPulseUs > firstPulseUs) ? (lastPulseUs - firstPulseUs) : 100000LL;

    float pps = 10.0f;
    if (pulses > 1 && totalDurationUs > 0) {
      pps = ((float)(pulses - 1) / (float)totalDurationUs) * 1000000.0f;
    }

    float breakRatio = 60.0f;
    if (pulses >= 2 && totalBreakUs > 0 && totalMakeUs > 0) {
      float meanBreak = (float)totalBreakUs / (float)pulses;
      float meanMake = (float)totalMakeUs / (float)(pulses - 1);
      breakRatio = (meanBreak / (meanBreak + meanMake)) * 100.0f;
      if (breakRatio > 95.0f || breakRatio < 15.0f) breakRatio = 60.0f;
    }

    char digit = (pulses == 10) ? '0' : static_cast<char>('0' + pulses);

    Serial.printf("[Rotary Dial] 🔢 Digit '%c' decoded (%u pulses, %.1f PPS, %.0f%% Break Ratio)\n",
      digit, pulses, pps, breakRatio);

    if (m_digitCallback) {
      m_digitCallback(digit, pps, breakRatio, pulses);
    }
  }
}

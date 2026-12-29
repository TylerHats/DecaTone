// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Tyler Hatfield

#pragma once
#include <Arduino.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <atomic>
#include "config.h"
#include "e2ee_crypto.h"
#include "ima_adpcm.h"

enum CallState {
  STATE_IDLE = 0,
  STATE_DIALING,
  STATE_RINGING,
  STATE_IN_CALL,
  STATE_ON_HOLD
};

class NetworkClientManager {
public:
  void begin();
  void update();

  void sendHookState(bool isOffHook);
  void sendHookFlash();
  void sendDialDigit(char digit, float pps = 0.0f, float breakRatio = 0.0f, uint32_t pulseCount = 0);
  void sendCallAnswer();
  void sendCallHangup();
  void sendFactoryReset();
  void sendAudioPacket(const uint8_t* data, size_t len);

  bool isConnected() const { return m_isConnected; }
  CallState getCallState() const { return m_callState.load(std::memory_order_acquire); }
  void setCallState(CallState state) { m_callState.store(state, std::memory_order_release); }

private:
  WebSocketsClient m_webSocket;
  std::atomic<CallState> m_callState{STATE_IDLE};
  bool m_isConnected = false;
  bool m_wsInitialized = false;

  uint32_t m_lastHeartbeat = 0;
  uint32_t m_lastWifiRetry = 0;

  String m_serverHost;
  uint16_t m_serverPort = 4000;
  bool m_useSsl = false;
  String m_caBundleCache;

  // Call media framing & state flags
  bool m_isSystemLine = false;
  bool m_isVoicemail = false;
  bool m_isLoopback = false;
  bool m_isMicMuted = false;
  bool m_useImaAdpcm = false;
  deca_adpcm::ImaAdpcmEncoderState m_adpcmEncState;

  // E2EE peer key cache (used when promoted to Key Leader in multi-party calls)
  static constexpr size_t MAX_E2EE_PEERS = 6;
  struct E2eePeerEntry {
    bool active = false;
    String deviceId;
    String ephPubB64;
  };
  E2eePeerEntry m_e2eePeers[MAX_E2EE_PEERS];

  // Pending TOFU / out-of-order media key slots (4-slot arrays for party calls)
  static constexpr size_t MAX_PENDING_TOFU = 4;

  struct PendingTofuState {
    bool active = false;
    String callId;
    String peerDeviceId;
    String ephPubB64;
    String identityPubB64;
  };
  PendingTofuState m_pendingTofus[MAX_PENDING_TOFU];

  struct PendingMediaKeyState {
    bool active = false;
    String callId;
    String senderDeviceId;
    String senderPub;
    String iv;
    String tag;
    String wrappedKey;
  };
  PendingMediaKeyState m_pendingMediaKeys[MAX_PENDING_TOFU];

  // Off-stack scratch buffers for loopTask WebSocket TX/RX frames
  int16_t m_txMicSamples[AUDIO_BUFFER_SAMPLES] = {0};
  uint8_t m_txFrameBuf[32 + AUDIO_BUFFER_SAMPLES * sizeof(int16_t)] = {0};
  uint8_t m_txAdpcmBuf[140] = {0};
  uint8_t m_rxPayloadBuf[2048] = {0};
  int16_t m_rxPcmBuf[1024] = {0};

  // Non-blocking test ring timer
  uint32_t m_testRingStopTime = 0;
  bool m_testRingActive = false;

  // Non-blocking acoustic bell calibration step state
  bool m_calibrationActive = false;
  float m_calibrationFreqHz = 20.0f;
  uint32_t m_calibrationStopTime = 0;

  // Chunked binary [0x03] zero-access voicemail stream accumulator (DTVM2 streaming or legacy PSRAM)
  static constexpr size_t VM_PCM_RING_SAMPLES = 131072; // 256 KB ring (~8.2s @ 16kHz)
  struct VmChunkStreamState {
    bool active = false;
    bool chunkedV2 = false;
    bool streamEof = false;
    uint32_t vmId = 0;
    String ephPub;
    String iv;
    String tag;
    size_t totalBytes = 0;
    size_t receivedBytes = 0;
    uint16_t expectedSeq = 0;
    uint8_t* cipherBuf = nullptr;
    E2eeCryptoManager::VmStreamDecryptContext* decryptCtx = nullptr;
    bool headerChecked = false;
    size_t headerDiscardRem = 0;
    bool hasOddByte = false;
    uint8_t oddByte = 0;
    bool hasPendingAck = false;
    uint32_t pendingAckVmId = 0;
    uint16_t pendingAckSeq = 0;
  };
  VmChunkStreamState m_vmStream;

  // Bounded streaming PCM ring for DTVM2 + legacy full-buffer pointer
  int16_t* m_vmStreamPcmRing = nullptr;
  size_t m_vmRingWriteIdx = 0;
  size_t m_vmRingReadIdx = 0;

  int16_t* m_vmPcmBuffer = nullptr;
  size_t m_vmPcmTotalSamples = 0;
  size_t m_vmPcmCursor = 0;
  uint32_t m_activeVmPlaybackId = 0;
  uint32_t m_pendingDoneVmId = 0;
  uint32_t m_pendingDoneDeadlineMs = 0;

  void initWebSocketClient();
  void handleWebSocketEvent(WStype_t type, uint8_t* payload, size_t length);
  void handleBinaryFrame(const uint8_t* payload, size_t length);
  void handleJsonCommand(const JsonDocument& doc);
  void applySettingsFromJson(const JsonDocument& doc);
  void parseServerUrl(const String& fullUrl);
  void clearE2eePeers();
  void trackE2eePeer(const String& peerDeviceId, const String& ephPubB64);
  bool findVerifiedE2eePeer(const String& peerDeviceId, String& outEphPubB64) const;
  void removeE2eePeer(const String& peerDeviceId);
  void sendWrappedMediaKeyToPeer(const String& callId, const String& peerDeviceId, const String& peerPubB64);
  void sendVoicemailChunkAck(uint32_t vmId, uint16_t seq);
  size_t getVmStreamRingUsed() const { return m_vmRingWriteIdx - m_vmRingReadIdx; }
  size_t getVmStreamRingFree() const { return VM_PCM_RING_SAMPLES - (m_vmRingWriteIdx - m_vmRingReadIdx); }
  bool pushVmStreamPlainBytes(const uint8_t* plain, size_t len);
  static bool onVmStreamPlainChunk(const uint8_t* plain, size_t len, bool isFinalChunk, void* userCtx);
  void clearVmChunkStream();
  void sendVoicemailPlaybackDone(uint32_t vmId);
  void clearVoicemailPlayback();
  void pumpVoicemailPlayback();
  void sendRegisterPacket(const String& challengeNonce = "");
  void pumpMicrophoneTx();
};

extern NetworkClientManager NetworkClient;

# DecaTone

<div align="center">
  <img src="assets/logo.png" alt="DecaTone Logo" width="180" style="border-radius: 20px; box-shadow: 0 0 25px rgba(14, 165, 233, 0.4);" />

  <h3>End-to-End Encrypted Vintage Rotary Telephone VoIP Switch &amp; IoT System (v1.4.3)</h3>

  <p>
    <a href="https://github.com/TylerHats/DecaTone/releases/latest"><img src="https://img.shields.io/github/v/release/TylerHats/DecaTone?style=flat-square&labelColor=11161F&label=Release&color=10B981&logo=github" alt="Latest release" /></a>
    <a href="https://github.com/TylerHats/DecaTone/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/TylerHats/DecaTone/ci.yml?branch=main&style=flat-square&labelColor=11161F&label=Build&logo=github" alt="Build status" /></a>
    <a href="https://hub.docker.com/r/tylerhats/decatone"><img src="https://img.shields.io/docker/pulls/tylerhats/decatone?style=flat-square&labelColor=11161F&label=Docker%20pulls&color=2563EB&logo=docker" alt="Docker Hub pulls" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/TylerHats/DecaTone?style=flat-square&labelColor=11161F&label=License&color=F59E0B" alt="License" /></a>
    <a href="https://www.espressif.com/"><img src="https://img.shields.io/badge/Hardware-ESP32--S3-E7352C?style=flat-square&labelColor=11161F&logo=espressif" alt="ESP32-S3" /></a>
  </p>
</div>

---

> [!CAUTION]
> **IMPORTANT E911 / EMERGENCY CALLING WARNING FOR PHYSICAL TELEPHONES**
>
> Vintage telephones converted with **DecaTone** operate exclusively over a private, self-hosted IP switchboard. They are **NOT** connected to the Public Switched Telephone Network (PSTN) and **CANNOT dial 911, 999, 112, or any public emergency dispatch service**. DecaTone telephones will not operate during electrical power failures, Wi-Fi outages, or server downtime.
>
> **Always affix a clear physical notice near converted rotary telephones informing household members and guests that the telephone cannot be used for emergency calls, and maintain an independent cellular or landline telephone for emergency access.**

---

## ☎️ Overview

**DecaTone** is an open-source, self-hosted private telephony switchboard and embedded hardware platform designed to revive vintage rotary telephones (Western Electric 500/2500/302, Automatic Electric AE40/AE50, British GPO 706/746, Kellogg, and European rotary phones). Powered by a **Hosyond ESP32-S3** (8MB Octal PSRAM / 16MB Flash), DecaTone combines authentic mechanical pulse dialing and `esp_timer`-driven bipolar H-bridge twin-gong bell ringing with **ECDSA-verified End-to-End Encrypted (E2EE) voice calls** (supporting `PCM16`, `IMA-ADPCM`, and browser `Opus` with per-sender sliding Anti-Replay Windows, Spoken Safety Codes, and TOFU Key Pinning), **Zero-Access chunked DTVM2 encrypted voicemails** (supporting full 5-minute handsets beyond 2 MB PSRAM), **dual local offline neural TTS**, **5-slot dynamic party-line conference mixing**, **unified TLS (reverse proxy, ACME Let's Encrypt, and Private LAN CA)**, **ECDSA P-256 + SHA-256 signed OTA firmware updates**, and a retro-futuristic web switchboard.

---

## 🔐 End-to-End Encryption & Security Architecture

### 1. Real-Time Call E2EE (`ECDH P-256 + ECDSA + HKDF-SHA256 + AES-256-GCM`)
- **Zero Plaintext Relay**: Peer-to-peer and multi-party conference calls are encrypted end-to-end between ESP32-S3 hardware handsets (`mbedTLS`) and browser WebPhones (`WebCrypto` / `@noble/*`). The Node.js switchboard routes codec-tagged (`[0x05]` / `[0x06]`) and legacy (`[0x01]` / `[0x04]`) ciphertext frames without ever possessing call media keys.
- **ECDSA Identity Verification, Spoken Safety Words & TOFU Key Pinning**: Every session generates fresh ephemeral `secp256r1` (`P-256`) keypairs signed with each endpoint's persistent P-256 identity key (`decatone-e2ee-v1`). Both WebPhones and ESP32-S3 handsets enforce signature verification, reject `legacyUnsigned` downgrade attempts on pinned peers, withhold media keys on mismatch or unconfirmed identity key changes, pin peer identity keys across calls (`dt_tofu` LRU on NVS), and support **2-word ZRTP Safety Codes** (dial `5`) and **TOFU confirmation** (dial `9` or accept in the Web UI).
- **Bandwidth-Saving Codecs & Anti-Replay Windows**: Supports optional **IMA-ADPCM** (4x savings on ESP32-S3 + Web) and **WebCodecs Opus** (browser-to-browser) negotiated per call, protected by per-sender 64-frame sliding **Anti-Replay Windows** keyed by `(keyId, senderSalt4)`, atomic post-auth window updates, and automatic Key Leader handover (`e2ee_leader_changed`).

### 2. Zero-Access Streaming Voicemail & Explicit Fingerprint Authorization
- **Chunked DTVM2 Encrypted Storage & Binary HTTP Streaming**: Recorded voicemails are sealed to the recipient's `P-256` public key using ephemeral ECIES (`HKDF-SHA256` + `AES-256-GCM`, DTVM2 chunked format) before touching disk (`*.enc`). Web browsers stream raw ciphertext bytes cleanly via `GET /api/voicemail/:id/encrypted` (`application/octet-stream`).
- **5-Minute Handset Streaming (`Dial 0`)**: Dialing `0` streams DTVM2 `[0x03]` chunks (`flags & 0x02`) over WebSocket with `voicemail_chunk_ack` flow-control backpressure into bounded PSRAM rings so ESP32-S3 handsets can play full 5-minute voicemails well beyond the 2 MB PSRAM cap.
- **Fingerprint-Verified Device Key Sync & Recovery Keys**: Paired handsets require explicit user verification of their spoken 2-word / hex identity key fingerprint before the browser wraps and uploads Zero-Access voicemail decryption access. Users receive a Crockford Base32 **Account Recovery Key** during onboarding to preserve voicemail access across password resets.

### 3. Cookie Auth, Hardware Proof-of-Possession & Verified TLS/OTA
- **Hardened HttpOnly Auth & Non-Extractable Vaults**: REST and `/ws/phone` connections authenticate strictly via `HttpOnly` cookies (zero `localStorage` tokens), pair-gated WebSocket switchboard commands, Host-header poisoning protection, SHA-256 hashed password-reset tokens, and non-extractable WebCrypto `CryptoKey` storage in `decatone_vault_db` over HTTPS/`localhost` (with `@noble/*` RAM fallback on plain HTTP LANs).
- **Hardware PoP & Zero `setInsecure()` TLS**: Each ESP32-S3 generates a permanent `P-256` NVS identity keypair (`dev_priv` / `dev_pub`), proves possession via ECDSA `register_challenge` before registering unpaired, connects using Mozilla CA roots plus explicit **Local Root CA PEM** configured in the Setup Portal (multi-page NVS blob, no silent CA auto-pinning), and protects its captive portal with a **randomly generated, NVS-persisted 10-character WPA2 password** printed to USB Serial.
- **ECDSA P-256 Signed OTA & Safe Reset**: Production firmware updates (`OTA_ALLOW_UNSIGNED_DEV=0`) require `https://`, valid **ECDSA P-256** signatures (`ota_pub_b64` / `OTA_SIGNING_PUBKEY_B64`), same-origin verification, and 64-char SHA-256 checksums on a dedicated 16 KB FreeRTOS OTA task, plus a **5-second `BOOT` (`GPIO 0`) factory reset**.
- **API Rate Limiting**: Every authenticated, admin and static route is rate limited. Generous per-IP limits sit in front of login-protected routes (2000/min) and static content (1200/min), authenticated and admin routes get per-user limits (600/min) so households behind one NAT or proxy don't share a budget, and sensitive actions have tight caps (for example data export 10/hour, backup restore 5/hour). ESP32 phone traffic keeps its own limits. Behind a reverse proxy, trust the proxy (see [docs/reverse-proxy.md](docs/reverse-proxy.md)) so limits count real client IPs.

---

## 🌟 Key Features

### 🔌 Antique Telephone Revival, H-Bridge Ringer & Core-1 DSP Audio
- **Continuous DMA Audio & 5-Slot Dynamic Conference Mixer**: `audio_manager` captures handset audio via ESP-IDF **32 kHz continuous ADC DMA** (`2:1` boxcar decimated to 16 kHz) with **lock-free generation-fenced SPSC ring buffers** and a **5-slot dynamic conference mixer** (`slot 0` + 4 dynamic `[0x04]` / `[0x06]` inbound streams) alongside sidetone, `-18 dBFS` RMS leveling, outbound mic AGC, vintage carbon-mic filters, and local wavetable synthesis of 12 Bell System progress tones.
- **Microsecond IRAM Rotary Pulse Decoding**: Spinlock-protected IRAM ISRs (`esp_timer_get_time()` + `gpio_get_level()`) decode 1–10 mechanical pulses (`1`–`9`, `0`) at microsecond resolution without 64-bit ISR division, supporting 320ms antique-governor timing, bounce rejection (`>10` pulses ignored), 30ms stable hook debouncing, and accurate full-cycle break/make ratio & PPS telemetry.
- **`esp_timer` DRV8871 H-Bridge AC Bell Driver**: Hardware-timed `esp_timer` periodic callbacks drive complementary break-before-make outputs on **GPIO 7 (`IN1`)** and **GPIO 15 (`IN2`)** to ring polarized twin-gong mechanical bells (`10Hz–60Hz`, `20Hz` default) with customizable cadences (`traditional`, `double_ring`, `short_short_long`, `continuous`, custom) and acoustic mic RMS resonance sweep calibration.
- **Intelligent Power Scaling**: Automatic CPU frequency scaling (`80MHz` on-hook idle → `240MHz` active telephony) and Wi-Fi modem sleep minimize standby heat.

### 🗣️ Dual Local Offline Neural TTS Engine (Piper & Optional Kokoro)
- **100% Self-Hosted Voice Prompts**: Runs on a native Debian slim (`node:22-trixie-slim` (Debian 13) glibc) runtime with `espeak-ng`, giving you a choice during initial setup or anytime in Admin Settings between **Piper Neural ONNX** (SHA-256 verified binary download, lightweight & fast default), optional **Kokoro-82M q8 Neural ONNX** (natural expressive prosody downloaded on demand with live progress UI), and **eSpeak-NG (`--stdin`) / Klatt Formant** — with zero cloud API keys or external voice data leakage.

### 🔐 Unified TLS Manager (`proxy`, `acme`, and `local_ca`)
- **Reverse Proxy Mode (`proxy`, default)**: Clean HTTP backend for Nginx Proxy Manager, Caddy, or Traefik termination. The setup wizard and Admin Center ask whether DecaTone sits behind a proxy, which proxy addresses to trust (nothing is trusted until you choose **Yes**, which pre-fills `loopback, uniquelocal`; the test then offers one-click buttons to narrow it to your proxy's exact address or network), and include a live **Test proxy setup** check for client IPs, HTTPS, Host and WebSocket forwarding. See [docs/reverse-proxy.md](docs/reverse-proxy.md).
- **Automatic Let's Encrypt (`acme` mode)**: Built-in ACME HTTP-01 challenge responder (running on non-root port `8080` with `cap_net_bind_service` set at build time), automated certificate renewal, and live HTTPS certificate hot-reload for bare-metal / direct internet hosts.
- **Private LAN Root CA (`local_ca` mode)**: Built-in internal X.509 Root CA with downloadable `/api/tls/ca.crt`, configurable host/IP SANs, positive 127-bit serials, 365-day leaf certificates, and explicit ESP32-S3 Setup Portal CA pinning.

### 👥 Multi-Phone Accounts, Composite Area Codes & Party-Line Auto-Join
- **Multiple Telephones per Account & Composite Area Codes**: Link multiple physical rotary phones to one extension with per-device labels and ring toggles (`ring_enabled`), with composite `(area_code, phone_number)` routing support across up to 15-digit dial plans.
- **Party-Line Auto-Join & Browser `AudioWorklet` Softphone**: Lifting any handset on your account during an active call automatically joins as an E2EE conference, alongside an `AudioWorklet`-powered WebPhone softphone (supporting `PCM16`, `IMA-ADPCM`, and `Opus`, plus interactive click/keyboard/drag Bell 500 rotary dial and `WEB-MON-*` monitor-only tabs).

### 📻 Authentic Telephony Service Lines & In-Call Controls
- **`0`**: Interactive zero-access DTVM2 streaming voicemail inbox (`1` replay, `3` next, `7` delete, `9` keep).
- **`00`**: Household intercom across all paired handsets on your account.
- **`0 + [Ext]`**: Leave a direct-to-voicemail memo without ringing the recipient.
- **`069`**: Automatic last number redial.
- **`072 + [Ext]` / `073`**: Enable or disable rotary call forwarding.
- **`078` / `079`**: Spoken Do Not Disturb (DND) status readout & toggle.
- **`111`**: Physical bell ringback test (hang up, wait 3s, bells ring back).
- **`119` / `099`**: Real-time `[0x00]` acoustic echo loopback test.
- **`411`**: Speaking clock with classic time pips (configured timezone).
- **`567` / `300`**: Bell 103 / V.34 modem handshake simulator.
- **`611`**: Spoken hardware & line diagnostics (Wi-Fi RSSI, firmware version, PPS/break ratio, bell Hz, heap/PSRAM).
- **`711`**: Automated local weather hotline (Open-Meteo + configured location).
- **`900`–`909`**: Configurable Home Assistant MQTT rotary automation triggers.
- **In-Call Rotary Actions**: Dial `2` for hardware mic mute/unmute, `3 + [Ext]` to invite another party into E2EE conference, `5` to hear spoken 2-word E2EE Safety Code verification, `8` to park/unpark with comfort chime, `9` to trust a changed peer TOFU identity key, or tap the cradle (`80ms–500ms`) for Hook-Flash / Call Waiting swap.

---

## 🏛️ System Architecture

```mermaid
flowchart TB
    subgraph Vintage Rotary Telephone
        Hook["Handset Hook Switch"] -->|GPIO 4| ESP["ESP32-S3 Hosyond (mbedTLS E2EE)"]
        Pulse["Dial Pulse Contact"] -->|GPIO 5| ESP
        Shunt["Dial Off-Normal Shunt"] -->|GPIO 6| ESP
        ESP -->|"GPIO 7 (IN1) & GPIO 15 (IN2)"| HBridge["DRV8871 H-Bridge + 0.47uF Film Cap"]
        HBridge --> Bell["Polarized Mechanical Twin Bells"]
        ESP -->|"GPIO 16, 17, 18 I2S"| DAC["MAX98357A I2S DAC"]
        DAC --> Speaker["Handset Earpiece"]
        Mic["Handset MAX4466 Mic"] -->|GPIO 1 ADC1 DMA| ESP
    end

    subgraph DecaTone Hardened Docker Container
        ESP <-->|"WSS (Mozilla/Local CA): Signaling & E2EE Codec Frames"| Server["Node.js 22 / TS Switchboard"]
        Server <--> DB[("decatone.db SQLite WAL")]
        Server <--> TLS["Unified TLS Manager (Proxy / ACME / Local CA)"]
        Server <--> TTS["Local Piper & Kokoro ONNX TTS + eSpeak-NG"]
        Server <--> OTAService["ECDSA P-256 + SHA-256 Signed OTA Engine"]
        Server <--> BackupEngine["WAL Backup & Safe Restore Daemon"]
        Server <--> MQTT["Home Assistant MQTT Broker"]
    end

    subgraph User & Admin Web Client
        Browser["React Dashboard (HttpOnly Cookies & WebCrypto E2EE)"] <-->|"HTTPS & WSS"| Server
        Browser --> SwitchboardUI["Interactive Bell 500 Dial & AudioWorklet WebPhone"]
        Browser --> VoicemailUI["Zero-Access ECIES Voicemail Vault & Recovery Keys"]
        Browser --> AdminCenter["Fleet Inspector, TLS/TTS Settings, Backups & Branding"]
        Browser --> Diagnostics["Bell Resonance Calibration & DSP Tuning"]
    end
```

---

## 🔌 Hardware Pinout (Hosyond ESP32-S3)

| Pin | Function | Peripheral / Connection |
| :--- | :--- | :--- |
| **GPIO 1** | ADC1_CH0 (32 kHz DMA) | **MAX4466** Analog Microphone Output (powered from `3V3`) |
| **GPIO 4** | Input Pullup | **Handset Hook Switch** (Grounded when lifted; 30ms debounced) |
| **GPIO 5** | Input Pullup | **Rotary Dial Pulse Switch** (Pulses to GND on return) |
| **GPIO 6** | Input Pullup | **Rotary Dial Off-Normal Switch** (Grounded while wheel rotates) |
| **GPIO 7** | Digital Out | **DRV8871 H-Bridge `IN1`** (AC Bell Phase A, `LOW` when idle) |
| **GPIO 15** | Digital Out | **DRV8871 H-Bridge `IN2`** (AC Bell Phase B, `LOW` when idle) |
| **GPIO 16** | I2S Output | **MAX98357A I2S BCLK** (Bit Clock) |
| **GPIO 17** | I2S Output | **MAX98357A I2S LRCK** (Word Select / WS) |
| **GPIO 18** | I2S Output | **MAX98357A I2S DOUT** (Serial Audio Data Out) |
| **GPIO 48** | Output | **Built-in WS2812 RGB Status LED** |
| **GPIO 0** | Input Pullup | **Boot Button** (Hold 5s for Factory Reset & WPA2 Setup AP) |

👉 **[View Full DRV8871 H-Bridge & Audio Electrical Schematics](docs/schematics/schematic_diagrams.md)**

---

## 🚀 Quick Start (Docker Compose)

### 1. Install & Launch DecaTone
```bash
git clone https://github.com/TylerHats/DecaTone.git
cd DecaTone

# Generates a random 256-bit JWT_SECRET in .env (chmod 600) and starts DecaTone
./install.sh
```

Multi-arch container image (`linux/amd64` & `linux/arm64` on `node:22-trixie-slim` (Debian 13)):
- **`tylerhats/decatone:1.4.3`** (Pinned Release; `:1.4` and `:1` track the latest patch / minor)
- **`tylerhats/decatone:latest`** (Latest Stable)
- Mirrored on GitHub Container Registry as **`ghcr.io/tylerhats/decatone`** with the same tags.

The container handles `SIGTERM`, so `docker stop` / `docker compose down` shut DecaTone down cleanly (WebSockets closed, database checkpointed) in under a second.

> **Release automation:** publishing a GitHub Release builds the multi-arch (`linux/amd64` + `linux/arm64`) image with GitHub Actions and pushes it to Docker Hub (`tylerhats/decatone`) and GitHub Container Registry (`ghcr.io/tylerhats/decatone`) with the same tags: `:X.Y.Z`, `:X.Y`, `:X` and `:latest` (stable releases only; pre-releases only get their exact tag).

### 2. Initial Setup Wizard & Unified TLS
1. Browse to `http://localhost:4000` (or via your reverse proxy) and complete the Administrator Setup Wizard, selecting your preferred offline TTS engine (**Piper** default or **Kokoro Neural ONNX** downloaded on demand) and saving your **Account Recovery Key**.
2. Open **Admin Center → Networking & TLS** to stay in Reverse Proxy mode (change the trusted proxy addresses and re-run **Test proxy setup**; see [docs/reverse-proxy.md](docs/reverse-proxy.md)), enable automatic Let's Encrypt ACME HTTP-01 TLS, or initialize the Private LAN Root CA (`local_ca`) and download `decatone-local-ca.crt`. For manual bare-host Certbot setup, `sudo ./setup-ssl.sh` is also available.

### 3. Environment Variable Reference

All variables are **optional**. Set them in a `.env` file next to `docker-compose.yml` (Compose passes the ones listed in its `environment:` block through) or add them to the `environment:` block yourself. Several of these can also be changed at runtime in **Admin Center → Networking & TLS** / **System Settings**; where both exist, the environment variable wins (or is noted below).

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `JWT_SECRET` | auto-generated | Session-signing secret (min. 32 chars). If `data/jwt.secret` already exists it takes priority; otherwise this value is used, and if unset/insecure a random 512-bit secret is generated and saved to `data/jwt.secret`. `install.sh` writes one to `.env` for you. |
| `PORT` | `4000` | Port the HTTP (or native HTTPS) server listens on. |
| `NODE_ENV` | `production` in Docker | When `production`, WebSocket upgrade `Origin` headers must match `CORS_ORIGIN` or the request's own host (same-origin); clients that send no `Origin` (e.g. the ESP32 firmware) are allowed. |
| `DATA_DIR` | `backend/data` (`/app/backend/data` in Docker) | SQLite database, `jwt.secret`, firmware, branding, TLS material, TTS models, backups. Keep on a persistent volume. |
| `UPLOADS_DIR` | `backend/uploads` (`/app/backend/uploads` in Docker) | Voicemails and greetings. Keep on a persistent volume. |
| `PUBLIC_BASE_URL` | derived | Absolute public URL (`http://` or `https://`, e.g. `https://phone.example.com`) used when DecaTone builds links in emails (welcome, password reset, voicemail notification, test email). Overrides the `public_base_url` system setting. When unset, DecaTone falls back to the saved setting, the ACME domain, then a validated `Host` header (see `ALLOWED_HOSTS`), and finally `http://localhost:PORT`. **Set this when running behind a reverse proxy.** |
| `ALLOWED_HOSTS` | _(empty)_ | Comma-separated extra hostnames/IPs (ports ignored) that are trusted in the `Host` header when building public URLs. Always trusted: `localhost`, `127.0.0.1`, `::1`, the machine hostname (and `<hostname>.local`), the host's non-internal interface IPs, the ACME domain and Local CA hosts. Untrusted `Host` headers are ignored and logged. |
| `CORS_ORIGIN` | _(empty = same-origin only)_ | Comma-separated allowed browser/WebSocket origins, e.g. `https://phone.example.com`. A literal `*` is ignored (cookie auth requires explicit origins). Hostnames listed here are also added to the trusted-host list. |
| `TRUST_PROXY` | _(empty)_ | Trusted reverse proxies: IPs/CIDRs and the presets `loopback`, `uniquelocal`, `linklocal` (e.g. `172.18.0.0/16` or `loopback, uniquelocal`), `false`, or a hop count `1`-`10` (legacy; logs a deprecation warning). Overrides the value saved in the setup wizard / Admin Center; an invalid value is logged and treated as `false`. See [docs/reverse-proxy.md](docs/reverse-proxy.md). |
| `COOKIE_SECURE` | auto | `true` / `false` forces the `Secure` flag on the session cookie. Auto-detected from the request when unset (needs the proxy to be trusted when TLS terminates at a proxy). |
| `TLS_MODE` | _(empty)_ | `proxy`, `acme` or `local_ca`. When set, it locks the mode (the Admin Center selector is read-only). When unset the saved setting is used (default `proxy`). |
| `ACME_HTTP_PORT` | `80` (`8080` in the Docker image) | Port for the built-in ACME HTTP-01 challenge listener. In Docker publish it with `-p 80:8080`. |
| `SSL_CERT` / `SSL_KEY` | _(empty)_ | Paths to a PEM certificate and private key (both required and readable) for native HTTPS termination. When both exist they take precedence over ACME / Local CA credentials. |
| `HTTPS_PORT` | `443` | Only used when validating the `Host` header port while building public URLs: `Host: name:<HTTPS_PORT>` is accepted in addition to `80`, `443` and `PORT`. It does not change the listening port (use `PORT`). Set it if your external HTTPS port is not 443. |
| `SMTP_ALLOW_SELF_SIGNED` | `false` | Fallback for **Allow self-signed SMTP certificate** (`true`/`false`) when the setting has not been saved in Admin Center. Only enable for trusted internal mail servers. Other SMTP settings (host, port, user, password, from) are configured in Admin Center, not by environment variable. |
| `PIPER_SHA256_X64` / `PIPER_SHA256_ARM64` | pinned hashes | Expected SHA-256 of the Piper TTS release archive downloaded on demand. Override only if you pin a different Piper build. |
| `IS_DOCKER` / `DOCKER_CONTAINER` | auto | Set either to `true` to force "running in Docker" detection (which disables the automatic in-app server updater). `/.dockerenv` is detected automatically. |

Example `.env`:

```bash
JWT_SECRET=<64+ random hex characters>
PUBLIC_BASE_URL=https://phone.example.com
ALLOWED_HOSTS=phone.example.com
CORS_ORIGIN=https://phone.example.com
# Address(es) of your reverse proxy; run "Test proxy setup" in Admin Center to confirm
TRUST_PROXY=172.18.0.0/16
```

---

## ⚡ Hardware Flashing & Provisioning

```bash
cd firmware
pio run --target upload
```

1. On first boot (or after holding `BOOT` for 5 seconds), connect to Wi-Fi SSID **`DecaTone-Setup-XXXX`** using the **per-device 10-character WPA2 password printed to the USB Serial console**.
2. Browse to `http://192.168.4.1`, configure your Wi-Fi SSID, password, DecaTone Server URL (bare hostnames default to `https://`), optional **Local Root CA PEM** (`decatone-local-ca.crt` for `local_ca` LAN HTTPS deployments), optional **OTA Signing Public Key** (`ota_pub_b64` from Admin Center), and telephone chassis profile, then click **Save & Provision Hardware**.
3. Lift the rotary handset once connected to hear your spoken **`TONE-XXXX`** pairing code and device verification words, claim the phone in the DecaTone web portal, and confirm the matching fingerprint words to authorize Zero-Access Dial-0 voicemail decryption.

---

## 📚 Documentation & Wiki

Full guides are maintained in the **[DecaTone GitHub Wiki](https://github.com/TylerHats/DecaTone/wiki)**:
- **[Home & Architecture Overview](https://github.com/TylerHats/DecaTone/wiki)**
- **[Hardware Wiring & Pinouts](https://github.com/TylerHats/DecaTone/wiki/Hardware-Wiring-and-Pinouts)**
- **[Firmware Flashing & Setup](https://github.com/TylerHats/DecaTone/wiki/Firmware-Flashing-and-Setup)**
- **[Backend, TLS & Docker Deployment](https://github.com/TylerHats/DecaTone/wiki/Backend-and-Docker-Deployment)**
- **[Reverse Proxy Setup (Nginx, Caddy, Traefik)](docs/reverse-proxy.md)** (in this repository)
- **[Phone Numbering & Routing](https://github.com/TylerHats/DecaTone/wiki/Phone-Numbering-and-Routing)**
- **[Audio Normalization & Bell Ringer Tuning](https://github.com/TylerHats/DecaTone/wiki/Audio-and-Bell-Ringer-Tuning)**
- **[User & Admin Operations Guide](https://github.com/TylerHats/DecaTone/wiki/User-and-Admin-Guide)**
- **[Troubleshooting & FAQ](https://github.com/TylerHats/DecaTone/wiki/Troubleshooting-and-FAQ)**

---

## 📄 Copyright & License (GNU GPL v3.0)

Copyright (C) DecaTone Contributors.

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License** as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but **WITHOUT ANY WARRANTY**; without even the implied warranty of **MERCHANTABILITY** or **FITNESS FOR A PARTICULAR PURPOSE**. See the [GNU General Public License v3.0](LICENSE) for full details.

---

### How this project is built:
_I'm not a classically trained developer. I'm more of a project architect and manager. I work with several AI agents to build out code bases, fix bugs and maintain my projects. I take great care in their design, testing and hardening, though my lack of a traditional software background may show from time to time, so I appreciate all feedback! Everything I post in issues, PRs, emails or chat messages is written directly by me, never an agent._

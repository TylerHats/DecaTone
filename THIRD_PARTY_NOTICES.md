# Third-Party Notices

**DecaTone** includes, links, or downloads at runtime the following third-party open-source components:

## Speech Synthesis (Local / Offline)
- **`kokoro-js` & `Kokoro-82M-v1.0-ONNX`**: Apache-2.0 License.
- **`espeak-ng`** (Debian system package): GPL-3.0 License. Upstream source is distributed by Debian.

## Key Node.js Dependencies
- Predominantly **MIT**, **Apache-2.0**, **ISC**, **BSD-2-Clause**, and **BSD-3-Clause**.
- `node-forge`: BSD-3-Clause OR GPL-2.0 (used under BSD-3-Clause).
- Optional `@img/sharp-*` / `libvips`: LGPL-3.0-or-later / Apache-2.0 / MIT.
- Build-time `lightningcss`: MPL-2.0.
- Full dependency metadata is tracked in `backend/package-lock.json` and `frontend/package-lock.json`.

## ESP32-S3 Firmware (`firmware/`)
- `arduino-esp32`: LGPL-2.1; `platform-espressif32`: Apache-2.0; `ArduinoJson`: MIT.

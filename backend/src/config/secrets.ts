import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { Request } from 'express';
import { DATA_DIR, ensureDirectories } from './paths';
import { query, queryOne } from '../db/connection';

const INSECURE_JWT_DEFAULTS = new Set([
  'decatone_default_jwt_secret_change_me_in_production',
  'decatone_production_secret_change_me_12345',
  'changeme',
  'secret',
  ''
]);

const JWT_SECRET_FILE = path.join(DATA_DIR, 'jwt.secret');

export function loadOrGenerateJwtSecret(): string {
  ensureDirectories();

  try {
    if (fs.existsSync(JWT_SECRET_FILE)) {
      const existing = fs.readFileSync(JWT_SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32 && !INSECURE_JWT_DEFAULTS.has(existing)) {
        return existing;
      }
    }
  } catch (err) {
    console.warn('[Secrets] Warning reading jwt.secret, regenerating:', err);
  }

  const envSecret = (process.env.JWT_SECRET || '').trim();
  if (envSecret && envSecret.length >= 32 && !INSECURE_JWT_DEFAULTS.has(envSecret)) {
    return envSecret;
  }

  const generated = crypto.randomBytes(64).toString('hex');
  try {
    fs.writeFileSync(JWT_SECRET_FILE, generated, { mode: 0o600 });
  } catch (err) {
    console.warn('[Secrets] Could not persist jwt.secret to disk, using ephemeral secret:', err);
  }
  return generated;
}

let currentJwtSecret = loadOrGenerateJwtSecret();

export function getJwtSecret(): string {
  return currentJwtSecret;
}

export function rotateJwtSecret(): string {
  const fresh = crypto.randomBytes(64).toString('hex');
  ensureDirectories();
  try {
    fs.writeFileSync(JWT_SECRET_FILE, fresh, { mode: 0o600 });
  } catch (err) {
    console.warn('[Secrets] Failed to persist rotated jwt.secret:', err);
  }

  currentJwtSecret = fresh;
  return currentJwtSecret;
}

const STRICT_HOST_REGEX = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;

function extractHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket !== -1) {
      return trimmed.slice(1, endBracket);
    }
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed;
}

export async function getTrustedHostnames(): Promise<Set<string>> {
  const trusted = new Set<string>(['localhost', '127.0.0.1', '::1']);
  const osHost = os.hostname().trim().toLowerCase();
  if (osHost) {
    trusted.add(osHost);
    if (!osHost.includes('.')) {
      trusted.add(`${osHost}.local`);
    }
  }

  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      if (!list) continue;
      for (const iface of list) {
        if (!iface || iface.internal) continue;
        if (iface.address) {
          trusted.add(iface.address.toLowerCase());
        }
      }
    }
  } catch {}

  const allowedHostsEnv = (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const h of allowedHostsEnv) {
    trusted.add(extractHostname(h));
  }

  const corsOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o && o !== '*');
  for (const origin of corsOrigins) {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname) trusted.add(parsed.hostname.toLowerCase());
    } catch {}
  }

  try {
    const rows = await query<{ key: string; value: string }>(
      "SELECT key, value FROM system_settings WHERE key IN ('tls_acme_domain', 'tls_local_ca_hosts')"
    );
    for (const row of rows) {
      if (row.key === 'tls_acme_domain' && row.value?.trim()) {
        trusted.add(extractHostname(row.value));
      } else if (row.key === 'tls_local_ca_hosts' && row.value?.trim()) {
        for (const h of row.value.split(',')) {
          const clean = h.trim();
          if (clean) trusted.add(extractHostname(clean));
        }
      }
    }
  } catch {}

  return trusted;
}

export async function getSafePublicBaseUrl(req?: Request | { protocol?: string; secure?: boolean; headers?: Record<string, any> }): Promise<string> {
  const envUrl = (process.env.PUBLIC_BASE_URL || '').trim();
  if (envUrl) {
    try {
      const parsed = new URL(envUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return envUrl.replace(/\/+$/, '');
      }
    } catch {
      // Fall through if invalid URL
    }
  }

  try {
    const rows = await query<{ key: string; value: string }>(
      "SELECT key, value FROM system_settings WHERE key IN ('public_base_url', 'tls_mode', 'tls_acme_domain')"
    );
    const map: Record<string, string> = {};
    for (const r of rows) map[r.key] = r.value;

    const dbUrl = map['public_base_url']?.trim();
    if (dbUrl) {
      try {
        const parsed = new URL(dbUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return dbUrl.replace(/\/+$/, '');
        }
      } catch {
        // Ignore invalid DB URL and fall through to ACME fallback
      }
    }

    const tlsMode = (process.env.TLS_MODE || map['tls_mode'] || '').trim().toLowerCase();
    const acmeDomain = (map['tls_acme_domain'] || '').trim().toLowerCase();
    if (tlsMode === 'acme' && acmeDomain && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(acmeDomain)) {
      return `https://${acmeDomain}`;
    }
  } catch {
    // Ignore DB lookup errors during early boot
  }

  const rawHost = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : '';
  if (rawHost && STRICT_HOST_REGEX.test(rawHost)) {
    const hostname = extractHostname(rawHost);
    let portPart = '';
    if (rawHost.startsWith('[')) {
      const endBracket = rawHost.indexOf(']');
      if (endBracket !== -1 && rawHost[endBracket + 1] === ':') {
        portPart = rawHost.slice(endBracket + 2);
      }
    } else {
      const colonIdx = rawHost.indexOf(':');
      if (colonIdx !== -1) {
        portPart = rawHost.slice(colonIdx + 1);
      }
    }
    const allowedPorts = new Set([
      '',
      '80',
      '443',
      String(process.env.PORT || 4000),
      String(process.env.HTTPS_PORT || 443)
    ]);
    const trustedHosts = await getTrustedHostnames();
    if (trustedHosts.has(hostname) && allowedPorts.has(portPart)) {
      // Express req.secure / req.protocol only honors X-Forwarded-Proto when trust_proxy is explicitly enabled
      const safeProto = (req as any)?.secure || req?.protocol === 'https' ? 'https' : 'http';
      return `${safeProto}://${rawHost}`;
    }
    console.warn(`[Security] Ignoring untrusted Host header '${rawHost}' while constructing public base URL.`);
  }

  const port = process.env.PORT || 4000;
  return `http://localhost:${port}`;
}

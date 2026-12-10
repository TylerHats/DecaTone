import net from 'net';
import type { IncomingMessage } from 'http';
import proxyaddr from 'proxy-addr';
import { ipKeyGenerator } from 'express-rate-limit';

/**
 * Reverse proxy trust handling.
 *
 * DecaTone decides which peers may set X-Forwarded-For / X-Forwarded-Proto through the
 * `trust_proxy` setting (Admin Center or the TRUST_PROXY environment variable, which wins).
 * Accepted values:
 *   - off: '', 'false', '0', 'off', 'no'
 *   - a list of trusted proxy addresses: IPs, CIDRs and the presets
 *     'loopback' (127.0.0.1/8, ::1), 'linklocal' and 'uniquelocal' (10/8, 172.16/12, 192.168/16, fc00::/7)
 *   - a hop count (1-10): trust that many proxies in front of DecaTone whatever their address.
 *     Kept for older installs; an address list is safer because a hop count also trusts
 *     a client that connects directly.
 * Express' blanket `true` is never used: the legacy value 'true' maps to 1 hop.
 */

export type TrustProxyValue = false | number | string[];
export type TrustFn = (addr: string, index: number) => boolean;

export interface ParsedTrustProxy {
  ok: boolean;
  kind: 'off' | 'hops' | 'list';
  /** Value handed to Express' `trust proxy` setting. Never `true`. */
  value: TrustProxyValue;
  /** Canonical string stored in system_settings. */
  normalized: string;
  error?: string;
}

export const TRUST_PROXY_PRESETS = ['loopback', 'linklocal', 'uniquelocal'] as const;
export const SUGGESTED_TRUSTED_PROXIES = 'loopback, uniquelocal';
export const MAX_TRUST_PROXY_LENGTH = 1024;
export const MAX_TRUST_PROXY_HOPS = 10;
/** TEST-NET-2 address the proxy test sends as a fake X-Forwarded-For to check spoofing resistance. */
export const SPOOF_PROBE_ADDRESS = '198.51.100.77';

const OFF_VALUES = new Set(['', 'false', '0', 'off', 'no', 'none']);

function isValidEntry(entry: string): boolean {
  if ((TRUST_PROXY_PRESETS as readonly string[]).includes(entry)) return true;
  const slash = entry.indexOf('/');
  const ip = slash === -1 ? entry : entry.slice(0, slash);
  const family = net.isIP(ip);
  if (!family) return false;
  if (slash === -1) return true;
  const prefix = entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  return family === 4 ? bits >= 0 && bits <= 32 : bits >= 0 && bits <= 128;
}

export function parseTrustProxySetting(raw: unknown): ParsedTrustProxy {
  const off: ParsedTrustProxy = { ok: true, kind: 'off', value: false, normalized: 'false' };
  if (raw === undefined || raw === null || raw === false) return off;
  if (raw === true) {
    return { ok: false, kind: 'off', value: false, normalized: 'false', error: 'Trusting every proxy is not allowed. List your proxy addresses instead.' };
  }
  const val = String(raw).trim();
  if (val.length > MAX_TRUST_PROXY_LENGTH) {
    return { ...off, ok: false, error: `Trusted proxy list is too long (max ${MAX_TRUST_PROXY_LENGTH} characters).` };
  }
  const lower = val.toLowerCase();
  if (OFF_VALUES.has(lower)) return off;
  if (lower === 'true') {
    // Legacy value from older installs: one hop, never Express' blanket `true`.
    return { ok: true, kind: 'hops', value: 1, normalized: '1' };
  }
  if (/^\d+$/.test(val)) {
    const hops = parseInt(val, 10);
    if (hops < 1 || hops > MAX_TRUST_PROXY_HOPS) {
      return { ...off, ok: false, error: `Hop count must be between 1 and ${MAX_TRUST_PROXY_HOPS}.` };
    }
    return { ok: true, kind: 'hops', value: hops, normalized: String(hops) };
  }
  const entries = Array.from(new Set(lower.split(/[\s,]+/).map((e) => e.trim()).filter(Boolean)));
  const bad = entries.filter((e) => !isValidEntry(e));
  if (bad.length > 0) {
    return {
      ...off,
      ok: false,
      error: `Not a valid IP address, CIDR range or preset: ${bad.slice(0, 3).join(', ')}. Use addresses like 172.18.0.2, 10.0.0.0/8, or the presets loopback, uniquelocal, linklocal.`
    };
  }
  try {
    proxyaddr.compile(entries);
  } catch (err: any) {
    return { ...off, ok: false, error: `Invalid trusted proxy list: ${err?.message || 'unparseable'}` };
  }
  return { ok: true, kind: 'list', value: entries, normalized: entries.join(', ') };
}

export const HOP_COUNT_NOT_SAVABLE =
  'Hop counts are no longer saved here because they also trust clients that bypass the proxy. Enter your proxy\'s address or network instead (Test proxy setup shows it). The TRUST_PROXY environment variable still accepts hop counts.';

/** Parse a value an admin is saving (setup wizard / Admin Center): like parseTrustProxySetting, but hop counts are refused. */
export function parseSavableTrustProxySetting(raw: unknown): ParsedTrustProxy {
  const parsed = parseTrustProxySetting(raw);
  if (parsed.ok && parsed.kind === 'hops') {
    return { ok: false, kind: 'off', value: false, normalized: 'false', error: HOP_COUNT_NOT_SAVABLE };
  }
  return parsed;
}

export function compileTrust(value: TrustProxyValue): TrustFn {
  if (value === false) return () => false;
  if (typeof value === 'number') return (_addr, i) => i < value;
  return proxyaddr.compile(value);
}

export function normalizeAddress(addr: string | undefined | null): string {
  const a = String(addr || '');
  return a.toLowerCase().startsWith('::ffff:') && net.isIPv4(a.slice(7)) ? a.slice(7) : a;
}

function firstHeader(req: IncomingMessage, name: string, max = 300): string {
  const raw = req.headers[name];
  const v = Array.isArray(raw) ? raw.join(', ') : String(raw ?? '');
  return v.length > max ? `${v.slice(0, max)}…` : v;
}

/** Client address the way Express computes req.ip, usable on raw upgrade requests too. */
export function resolveClientAddress(req: IncomingMessage, trust: TrustFn): string {
  try {
    return normalizeAddress(proxyaddr(req as any, trust));
  } catch {
    return normalizeAddress(req.socket?.remoteAddress);
  }
}

/** Protocol the way Express computes req.protocol: X-Forwarded-Proto only from a trusted immediate peer. */
export function resolveProtocol(req: IncomingMessage, trust: TrustFn): 'http' | 'https' {
  const socketProto = (req.socket as any)?.encrypted ? 'https' : 'http';
  const peer = req.socket?.remoteAddress || '';
  if (!trust(peer, 0)) return socketProto;
  const header = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (header === 'https' || header === 'http') return header;
  return socketProto;
}

function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Boolean(req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto'] || req.headers['x-real-ip'] || req.headers.forwarded);
}

// --- Untrusted forwarding header tracking (replaces express-rate-limit's one-shot ERR_ERL_UNEXPECTED_X_FORWARDED_FOR warning) ---

interface UntrustedSighting { peer: string; count: number; firstSeen: string; lastSeen: string; lastLoggedAt: number }
const untrustedSightings = new Map<string, UntrustedSighting>();
const SIGHTING_LOG_INTERVAL_MS = 60 * 60 * 1000;
const MAX_SIGHTINGS = 32;

/**
 * Records requests that carry X-Forwarded-* headers from a peer that is not trusted. The headers are
 * ignored (so they cannot spoof the client address); the record lets the admin see a likely
 * misconfiguration and is logged at most once an hour per peer.
 */
export function noteForwardingHeaders(req: IncomingMessage, trust: TrustFn): void {
  if (!hasForwardingHeaders(req)) return;
  const peer = normalizeAddress(req.socket?.remoteAddress);
  if (!peer || trust(req.socket?.remoteAddress || '', 0)) return;
  const now = Date.now();
  let s = untrustedSightings.get(peer);
  if (!s) {
    if (untrustedSightings.size >= MAX_SIGHTINGS) {
      const oldest = untrustedSightings.keys().next().value;
      if (oldest !== undefined) untrustedSightings.delete(oldest);
    }
    s = { peer, count: 0, firstSeen: new Date(now).toISOString(), lastSeen: '', lastLoggedAt: 0 };
    untrustedSightings.set(peer, s);
  }
  s.count += 1;
  s.lastSeen = new Date(now).toISOString();
  if (now - s.lastLoggedAt > SIGHTING_LOG_INTERVAL_MS) {
    s.lastLoggedAt = now;
    console.warn(
      `[Proxy] Ignoring X-Forwarded-* headers from untrusted peer ${peer}. If DecaTone runs behind a reverse proxy at this address, ` +
        'add it under Admin Center → Networking & TLS → Reverse proxy (or TRUST_PROXY); otherwise these headers may be a spoofing attempt.'
    );
  }
}

export function getUntrustedForwardingSightings(): Array<Omit<UntrustedSighting, 'lastLoggedAt'>> {
  return Array.from(untrustedSightings.values())
    .sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1))
    .slice(0, 5)
    .map(({ lastLoggedAt: _l, ...rest }) => rest);
}

export function clearUntrustedForwardingSightings(): void {
  untrustedSightings.clear();
}

// --- Proxy setup diagnostics ---

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'info';
export interface ProxyCheck { id: string; status: CheckStatus; title: string; detail: string; suggestion?: string }

export interface ProxyDiagnosticsInput {
  trust: TrustFn;
  behindProxy: boolean;
  /** window.location.protocol of the admin's browser ('https:' / 'http:'). */
  pageProtocol?: string;
  /** window.location.host of the admin's browser. */
  pageHost?: string;
  publicBaseUrl?: string;
  /** True when the request deliberately carries SPOOF_PROBE_ADDRESS in X-Forwarded-For. */
  spoofProbe?: boolean;
}

function cleanHost(v: unknown): string {
  const s = String(v ?? '').trim().toLowerCase();
  return /^[a-z0-9.\-:\[\]]{1,255}$/.test(s) ? s : '';
}

function dockerSubnetSuggestion(peer: string): string | undefined {
  const m = /^172\.(1[6-9]|2\d|3[01])\.(\d{1,3})\.\d{1,3}$/.exec(peer);
  return m ? `172.${m[1]}.0.0/16` : undefined;
}

export function inspectProxyRequest(req: IncomingMessage, input: ProxyDiagnosticsInput) {
  const { trust, behindProxy } = input;
  const rawPeer = req.socket?.remoteAddress || '';
  const peer = normalizeAddress(rawPeer);
  const peerTrusted = trust(rawPeer, 0);
  let chain: string[] = [];
  try {
    chain = proxyaddr.all(req as any, trust).map(normalizeAddress);
  } catch {
    chain = [peer];
  }
  const clientIp = chain[chain.length - 1] || peer;
  const trustedHops = Math.max(0, chain.length - 1);
  const protocol = resolveProtocol(req, trust);
  const xff = firstHeader(req, 'x-forwarded-for');
  const xfp = firstHeader(req, 'x-forwarded-proto', 32);
  const xfh = firstHeader(req, 'x-forwarded-host', 255);
  const host = firstHeader(req, 'host', 255);
  const forwarded = hasForwardingHeaders(req);
  const pageHost = cleanHost(input.pageHost);
  const pageHttps = input.pageProtocol === 'https:';
  const checks: ProxyCheck[] = [];

  // 1. Who connected, and do we believe their headers?
  if (forwarded) {
    if (peerTrusted) {
      checks.push({ id: 'peer', status: 'pass', title: 'Proxy is trusted', detail: `Requests arrive through your proxy at ${peer}, which is in the trusted list.` });
    } else if (behindProxy) {
      checks.push({
        id: 'peer',
        status: 'fail',
        title: 'Proxy is not trusted',
        detail: `Requests arrive via proxy ${peer}, which isn't in your trusted list, so DecaTone ignores its X-Forwarded-* headers and every client would share ${peer}'s rate limits. Add ${peer}${dockerSubnetSuggestion(peer) ? ` (or its Docker network ${dockerSubnetSuggestion(peer)})` : ''} to the trusted list.`,
        suggestion: peer
      });
    } else {
      checks.push({
        id: 'peer',
        status: 'warn',
        title: 'A proxy was detected',
        detail: `This request came through a proxy at ${peer} (it added forwarding headers), but reverse-proxy mode is off, so every client would appear as ${peer}. Choose "Yes" and trust ${peer} if this is your proxy.`,
        suggestion: peer
      });
    }
  } else if (behindProxy) {
    checks.push({
      id: 'peer',
      status: 'warn',
      title: 'No proxy headers arrived',
      detail: peerTrusted
        ? `The request came from ${peer} without an X-Forwarded-For header. Either you opened DecaTone directly rather than through the proxy, or the proxy isn't sending X-Forwarded-For (then every client appears as ${peer}).`
        : `This request reached DecaTone directly from ${peer}, not through a proxy. Open DecaTone through your proxy's address to test it.`
    });
  } else {
    checks.push({ id: 'peer', status: 'pass', title: 'Direct connection', detail: `Direct connection from ${peer} with no proxy headers. Direct mode looks right.` });
  }

  // 2. Resulting client address / rate limit key
  if (behindProxy && peerTrusted && req.headers['x-forwarded-for']) {
    const clientAlsoTrusted = trust(rawPeer === clientIp ? rawPeer : clientIp, trustedHops);
    if (clientAlsoTrusted && clientIp !== SPOOF_PROBE_ADDRESS) {
      checks.push({
        id: 'client-ip',
        status: 'warn',
        title: 'Your own address is trusted',
        detail: `DecaTone sees you as ${clientIp}, but that address is itself inside the trusted list. That's expected when you test from a network you trust (for example private ranges), but devices on that network could fake their address with X-Forwarded-For. For tighter security trust only the proxy (${peer}).`,
        suggestion: peer
      });
    } else if (clientIp !== SPOOF_PROBE_ADDRESS) {
      checks.push({ id: 'client-ip', status: 'pass', title: 'Real client address resolved', detail: `DecaTone sees your address as ${clientIp}; rate limits count your requests under that address, separately from other clients.` });
    }
  }

  // 3. Spoofing resistance
  if (input.spoofProbe) {
    if (clientIp === SPOOF_PROBE_ADDRESS) {
      checks.push({
        id: 'spoof',
        status: 'fail',
        title: 'Client addresses can be faked',
        detail: `A fake X-Forwarded-For (${SPOOF_PROBE_ADDRESS}) sent by your browser was believed, so any client could dodge rate limits by inventing addresses. Trust only your proxy's exact address (or lower the hop count), and make sure the proxy appends to X-Forwarded-For.`
      });
    } else {
      checks.push({ id: 'spoof', status: 'pass', title: 'Spoofing blocked', detail: 'A fake X-Forwarded-For header sent by your browser was ignored, so clients cannot fake their address.' });
    }
  }

  // 4. HTTPS awareness
  let publicHttps = false;
  let publicHost = '';
  if (input.publicBaseUrl) {
    try {
      const u = new URL(input.publicBaseUrl);
      publicHttps = u.protocol === 'https:';
      publicHost = u.host.toLowerCase();
    } catch {}
  }
  if (!pageHttps && publicHttps && input.pageProtocol === 'http:' && protocol === 'http') {
    checks.push({
      id: 'https',
      status: 'warn',
      title: 'Opened over plain HTTP',
      detail: 'Your public URL uses https://, but this page was opened over plain HTTP, so HTTPS handling could not be tested. That is expected when you connect directly; open DecaTone through the proxy\'s https:// address to test it.'
    });
  } else if (pageHttps || publicHttps) {
    if (protocol === 'https') {
      checks.push({ id: 'https', status: 'pass', title: 'HTTPS detected', detail: 'DecaTone knows the connection is HTTPS, so session cookies get the Secure flag and links use https://.' });
    } else if (xfp && !peerTrusted) {
      checks.push({ id: 'https', status: 'fail', title: 'HTTPS header ignored', detail: `Your proxy reports HTTPS via X-Forwarded-Proto, but DecaTone ignores it because the proxy at ${peer} isn't trusted.` });
    } else if (!xfp && (peerTrusted || forwarded)) {
      checks.push({
        id: 'https',
        status: 'fail',
        title: 'X-Forwarded-Proto missing',
        detail: 'HTTPS is terminated at the proxy but it isn\'t sending "X-Forwarded-Proto: https", so DecaTone thinks the connection is plain HTTP: session cookies lose the Secure flag and generated links use http://. Add X-Forwarded-Proto (nginx: proxy_set_header X-Forwarded-Proto $scheme;).'
      });
    } else {
      checks.push({ id: 'https', status: 'fail', title: 'HTTPS not detected', detail: `Your browser uses HTTPS but DecaTone sees plain ${protocol.toUpperCase()}. Make sure the proxy is trusted and sends X-Forwarded-Proto.` });
    }
  } else {
    checks.push({ id: 'https', status: 'info', title: 'Plain HTTP', detail: 'You are using plain HTTP. That is fine on a private LAN; use HTTPS (at the proxy or built in) for anything reachable from the internet.' });
  }

  // 5. Host header preservation (Origin checks for the live WebSocket compare against Host)
  if (pageHost) {
    if (host.toLowerCase() === pageHost) {
      checks.push({ id: 'host', status: 'pass', title: 'Host header preserved', detail: `The proxy passes the original Host (${host}).` });
    } else {
      checks.push({
        id: 'host',
        status: 'fail',
        title: 'Proxy rewrites the Host header',
        detail: `Your browser used ${pageHost} but DecaTone received Host: ${host || '(none)'}${xfh ? ` (X-Forwarded-Host: ${xfh})` : ''}. DecaTone compares the browser's Origin with Host, so live WebSocket connections and some form posts will be rejected in production. Pass the original host and port (nginx: proxy_set_header Host $http_host; Caddy and Traefik do this by default).`
      });
    }
  }

  // 6. Public URL
  if (publicHost && pageHost && publicHost !== pageHost) {
    checks.push({ id: 'public-url', status: 'warn', title: 'Public URL differs', detail: `The public URL points at ${publicHost}, but you are using ${pageHost}. Links in emails will use the public URL.` });
  } else if (!input.publicBaseUrl && behindProxy) {
    checks.push({ id: 'public-url', status: 'info', title: 'Public URL not set', detail: 'Set the public URL (for example https://phone.example.com) so links in emails point at your proxy\'s address.' });
  }

  const overall: CheckStatus = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'pass';

  return {
    overall,
    checks,
    observed: {
      peerAddress: peer,
      peerTrusted,
      forwardingHeadersPresent: forwarded,
      xForwardedFor: xff || null,
      xForwardedProto: xfp || null,
      xForwardedHost: xfh || null,
      host: host || null,
      chain,
      trustedHops,
      clientIp,
      rateLimitKey: ipKeyGenerator(clientIp || 'unknown'),
      protocol,
      dockerSubnetSuggestion: dockerSubnetSuggestion(peer) || null
    }
  };
}

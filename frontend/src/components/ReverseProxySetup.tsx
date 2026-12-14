import React, { useState } from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Info, Network, Play } from 'lucide-react';

export interface ReverseProxyValue {
  behindProxy: boolean;
  trustedProxies: string;
  publicBaseUrl: string;
}

interface Check {
  id: string;
  status: 'pass' | 'warn' | 'fail' | 'info';
  title: string;
  detail: string;
  suggestion?: string;
}

interface Props {
  value: ReverseProxyValue;
  onChange: (next: ReverseProxyValue) => void;
  /** '/api/setup/proxy-check' during first-run setup, '/api/admin/proxy-check' in Admin Center. */
  checkEndpoint: string;
  trustEnvLocked?: boolean;
  publicUrlEnvLocked?: boolean;
  suggested?: string;
}

const PRESET_CHIPS = [
  { value: 'loopback', label: 'Loopback (127.0.0.1, ::1)' },
  { value: 'uniquelocal', label: 'Private networks incl. Docker (10/8, 172.16/12, 192.168/16, fc00::/7)' }
];

export const DEFAULT_SUGGESTED_PROXIES = 'loopback, uniquelocal';

/** Value stored as trust_proxy for the current choice. */
export function trustValueFor(v: ReverseProxyValue): string {
  return v.behindProxy ? v.trustedProxies.trim() || DEFAULT_SUGGESTED_PROXIES : 'false';
}

const STATUS_STYLE: Record<Check['status'], { color: string; Icon: React.FC<any> }> = {
  pass: { color: '#34d399', Icon: CheckCircle2 },
  warn: { color: 'var(--accent-amber)', Icon: AlertTriangle },
  fail: { color: '#f87171', Icon: XCircle },
  info: { color: 'var(--text-muted)', Icon: Info }
};

const BROAD_ENTRIES = new Set(['uniquelocal', 'linklocal', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']);

/** True when the list relies on broad private-network presets/ranges rather than specific proxy addresses. */
export function isBroadTrustList(list: string): boolean {
  return list.split(/[\s,]+/).some((p) => BROAD_ENTRIES.has(p.trim().toLowerCase()));
}

function addEntry(list: string, entry: string): string {
  const parts = list.split(/[\s,]+/).map((p) => p.trim()).filter(Boolean);
  if (!parts.includes(entry)) parts.push(entry);
  return parts.join(', ');
}

function probeWebSocket(params: URLSearchParams): Promise<any> {
  return new Promise((resolve) => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let settled = false;
    const done = (v: any) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    try {
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/proxy-check?${params}`);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        done({ websocket: 'timeout' });
      }, 6000);
      ws.onmessage = (ev) => {
        clearTimeout(timer);
        try { done(JSON.parse(String(ev.data))); } catch { done({ websocket: 'error' }); }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        done({ websocket: 'error' });
      };
      ws.onclose = () => {
        clearTimeout(timer);
        done({ websocket: 'error' });
      };
    } catch {
      done({ websocket: 'error' });
    }
  });
}

function websocketCheck(ws: any, httpClientIp: string | undefined): Check {
  if (ws?.websocket !== 'ok') {
    return {
      id: 'websocket',
      status: 'fail',
      title: 'WebSocket upgrade failed',
      detail:
        'The live phone/WebSocket connection could not be opened through this address. If you use a proxy it probably isn\'t forwarding WebSocket upgrades (nginx: proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";). Caddy and Traefik forward them automatically.'
    };
  }
  if (!ws.originAllowed) {
    return {
      id: 'websocket',
      status: 'fail',
      title: 'WebSocket would be refused',
      detail: 'The WebSocket upgrade reaches DecaTone, but the browser\'s Origin doesn\'t match the Host the proxy sends, so live phone connections from the web app would be refused. Make the proxy pass the original Host header.'
    };
  }
  if (ws.error) {
    return {
      id: 'websocket',
      status: 'fail',
      title: 'WebSocket proxy check rejected',
      detail: String(ws.error)
    };
  }
  if (httpClientIp && ws.clientIp && ws.clientIp !== httpClientIp) {
    return {
      id: 'websocket',
      status: 'warn',
      title: 'WebSocket sees a different address',
      detail: `WebSocket upgrades work, but DecaTone sees ${ws.clientIp} on the WebSocket and ${httpClientIp} on normal requests. Make sure the proxy sends X-Forwarded-For on WebSocket requests too.`
    };
  }
  return {
    id: 'websocket',
    status: 'pass',
    title: 'WebSocket works',
    detail: `WebSocket upgrades work through this address (${ws.protocol}), and DecaTone sees you as ${ws.clientIp}.`
  };
}

export const ReverseProxySetup: React.FC<Props> = ({ value, onChange, checkEndpoint, trustEnvLocked, publicUrlEnvLocked, suggested }) => {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ overall: Check['status']; checks: Check[]; observed?: any; error?: string } | null>(null);

  const set = (patch: Partial<ReverseProxyValue>) => onChange({ ...value, ...patch });

  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      const params = new URLSearchParams({
        pageProtocol: window.location.protocol,
        pageHost: window.location.host
      });
      if (!trustEnvLocked) params.set('trust', trustValueFor(value));
      if (!publicUrlEnvLocked && value.publicBaseUrl.trim()) params.set('publicUrl', value.publicBaseUrl.trim());

      const res = await fetch(`${checkEndpoint}?${params}`, { credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Proxy test failed');

      // Second request carries a fake X-Forwarded-For to check that clients cannot spoof their address.
      const spoofParams = new URLSearchParams(params);
      spoofParams.set('spoofProbe', '1');
      const spoofRes = await fetch(`${checkEndpoint}?${spoofParams}`, {
        credentials: 'include',
        headers: { 'X-Forwarded-For': data.spoofProbeAddress || '198.51.100.77' }
      });
      const spoofData = await spoofRes.json().catch(() => ({}));
      const spoofCheck = Array.isArray(spoofData.checks) ? spoofData.checks.find((c: Check) => c.id === 'spoof') : null;

      const ws = await probeWebSocket(params);
      const checks: Check[] = [...data.checks];
      if (spoofCheck) checks.push(spoofCheck);
      checks.push(websocketCheck(ws, data.observed?.clientIp));
      const overall = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'pass';
      setResult({ overall, checks, observed: data.observed });
    } catch (err: any) {
      setResult({ overall: 'fail', checks: [], error: err?.message || 'Proxy test failed' });
    } finally {
      setTesting(false);
    }
  };

  const observed = result?.observed;
  const detectedPeer: string | undefined = observed?.forwardingHeadersPresent && !observed?.peerTrusted ? observed.peerAddress : undefined;
  // Proxy found and already trusted, but only through a broad default: offer to replace it with something tighter.
  const narrowPeer: string | undefined =
    value.behindProxy && observed?.forwardingHeadersPresent && observed?.peerTrusted && isBroadTrustList(value.trustedProxies) ? observed.peerAddress : undefined;
  const summary =
    result?.overall === 'pass'
      ? 'Everything looks right.'
      : result?.overall === 'warn'
      ? 'Works, with things worth checking below.'
      : 'Something needs fixing before this setup works correctly.';

  return (
    <div style={{ background: 'rgba(0,0,0,0.25)', border: '1px solid var(--border-subtle)', padding: '0.9rem 1rem', borderRadius: 'var(--radius-sm)', marginBottom: '0.85rem' }}>
      <div style={{ fontSize: '0.9rem', fontWeight: 600, color: '#fff', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
        <Network size={16} color="var(--accent-cyan)" /> Is DecaTone behind a reverse proxy (Nginx, Caddy, Traefik, NPM)?
      </div>

      {trustEnvLocked && (
        <p style={{ fontSize: '0.78rem', color: 'var(--accent-amber)', margin: '0 0 0.5rem' }}>
          The TRUST_PROXY environment variable is set, so it overrides this choice. The test below checks the environment value.
        </p>
      )}

      <div style={{ display: 'flex', gap: '1.25rem', marginBottom: '0.6rem', fontSize: '0.85rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer' }}>
          <input type="radio" name="behindProxy" disabled={trustEnvLocked} checked={!value.behindProxy} onChange={() => set({ behindProxy: false })} />
          No, browsers and phones connect directly
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer' }}>
          <input
            type="radio"
            name="behindProxy"
            disabled={trustEnvLocked}
            checked={value.behindProxy}
            onChange={() => set({ behindProxy: true, trustedProxies: value.trustedProxies.trim() || suggested || DEFAULT_SUGGESTED_PROXIES })}
          />
          Yes
        </label>
      </div>

      {value.behindProxy && (
        <div className="form-group">
          <label className="form-label">Trusted proxy addresses (IPs, CIDR ranges, or presets)</label>
          <input
            type="text"
            className="form-input"
            disabled={trustEnvLocked}
            value={value.trustedProxies}
            onChange={(e) => set({ trustedProxies: e.target.value })}
            placeholder="172.18.0.2, loopback, uniquelocal"
            style={{ fontFamily: 'var(--font-mono)' }}
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.4rem' }}>
            {PRESET_CHIPS.map((chip) => (
              <button key={chip.value} type="button" disabled={trustEnvLocked} className="btn btn-secondary btn-sm" onClick={() => set({ trustedProxies: addEntry(value.trustedProxies, chip.value) })}>
                + {chip.label}
              </button>
            ))}
          </div>
          {isBroadTrustList(value.trustedProxies) && (
            <div
              style={{
                marginTop: '0.5rem',
                padding: '0.55rem 0.75rem',
                borderRadius: 'var(--radius-sm)',
                background: 'rgba(14, 165, 233, 0.1)',
                border: '1px solid rgba(14, 165, 233, 0.35)',
                fontSize: '0.78rem',
                color: 'var(--text-muted)',
                lineHeight: 1.45
              }}
            >
              <strong style={{ color: '#fff' }}>Tip:</strong> this default trusts every private address, which works for most home setups. It also means any device on
              your private networks could pretend to be someone else. Press <strong>Test proxy setup</strong> below and DecaTone will offer to narrow it to just your
              proxy&apos;s address or network.
            </div>
          )}
          <p style={{ fontSize: '0.76rem', color: 'var(--text-dim)', margin: '0.45rem 0 0' }}>
            Only these addresses may tell DecaTone the real client IP and HTTPS status. The tightest choice is your proxy's exact address; the test below shows it. A
            Docker container's address can change when it is recreated, so for Docker the network range (for example 172.18.0.0/16) is more robust. Hop counts such as
            &ldquo;1&rdquo; cannot be saved here because they also trust direct clients (only the <code>TRUST_PROXY</code> environment variable still accepts legacy hop counts).
          </p>
        </div>
      )}

      <div className="form-group">
        <label className="form-label">Public URL (optional{publicUrlEnvLocked ? ', set by PUBLIC_BASE_URL' : ''})</label>
        <input
          type="url"
          className="form-input"
          disabled={publicUrlEnvLocked}
          value={value.publicBaseUrl}
          onChange={(e) => set({ publicBaseUrl: e.target.value })}
          placeholder="https://phone.example.com"
        />
        <p style={{ fontSize: '0.76rem', color: 'var(--text-dim)', margin: '0.3rem 0 0' }}>
          The address people use to reach DecaTone. Used for links in emails; an https:// URL also tells the test to expect HTTPS.
        </p>
      </div>

      <button type="button" className="btn btn-secondary btn-sm" disabled={testing} onClick={() => void runTest()}>
        <Play size={14} /> {testing ? 'Testing…' : 'Test proxy setup'}
      </button>
      <span style={{ fontSize: '0.76rem', color: 'var(--text-dim)', marginLeft: '0.6rem' }}>
        Open this page through your proxy's address before testing. Nothing is saved by the test.
      </span>

      {result && (
        <div style={{ marginTop: '0.8rem' }}>
          {result.error ? (
            <div style={{ color: '#f87171', fontSize: '0.84rem' }}>{result.error}</div>
          ) : (
            <>
              <div style={{ fontSize: '0.86rem', fontWeight: 600, color: STATUS_STYLE[result.overall].color, marginBottom: '0.45rem' }}>{summary}</div>
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                {result.checks.map((c) => {
                  const { color, Icon } = STATUS_STYLE[c.status];
                  return (
                    <li key={c.id} style={{ display: 'flex', gap: '0.5rem', fontSize: '0.8rem', lineHeight: 1.45 }}>
                      <Icon size={15} color={color} style={{ flexShrink: 0, marginTop: '0.15rem' }} />
                      <span>
                        <strong style={{ color }}>{c.title}.</strong> <span style={{ color: 'var(--text-muted)' }}>{c.detail}</span>
                      </span>
                    </li>
                  );
                })}
              </ul>
              {detectedPeer && !trustEnvLocked && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.55rem' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => set({ behindProxy: true, trustedProxies: addEntry(value.behindProxy ? value.trustedProxies : '', detectedPeer) })}>
                    Trust detected proxy {detectedPeer}
                  </button>
                  {observed?.dockerSubnetSuggestion && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => set({ behindProxy: true, trustedProxies: addEntry(value.behindProxy ? value.trustedProxies : '', observed.dockerSubnetSuggestion) })}>
                      Trust Docker network {observed.dockerSubnetSuggestion}
                    </button>
                  )}
                </div>
              )}
              {narrowPeer && !trustEnvLocked && (
                <div
                  style={{
                    marginTop: '0.65rem',
                    padding: '0.7rem 0.85rem',
                    borderRadius: 'var(--radius-sm)',
                    background: 'rgba(52, 211, 153, 0.1)',
                    border: '1px solid rgba(52, 211, 153, 0.4)'
                  }}
                >
                  <div style={{ fontSize: '0.84rem', color: '#fff', fontWeight: 600, marginBottom: '0.3rem' }}>Recommended: trust only your proxy</div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '0.5rem', lineHeight: 1.45 }}>
                    Your proxy is at <code>{narrowPeer}</code>. Replacing the broad default with it means no other device can fake its address.
                    {observed?.dockerSubnetSuggestion
                      ? ` If the proxy is a Docker container, its address may change when it's recreated; its network ${observed.dockerSubnetSuggestion} survives that.`
                      : ''}
                    {' '}Run the test again afterwards to confirm.
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => set({ trustedProxies: narrowPeer })}>
                      Use only {narrowPeer}
                    </button>
                    {observed?.dockerSubnetSuggestion && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => set({ trustedProxies: observed.dockerSubnetSuggestion })}>
                        Use network {observed.dockerSubnetSuggestion}
                      </button>
                    )}
                  </div>
                </div>
              )}
              {observed && (
                <details style={{ marginTop: '0.55rem', fontSize: '0.76rem', color: 'var(--text-dim)' }}>
                  <summary style={{ cursor: 'pointer' }}>What DecaTone saw</summary>
                  <div style={{ fontFamily: 'var(--font-mono)', marginTop: '0.35rem', lineHeight: 1.6 }}>
                    <div>Connected peer: {observed.peerAddress} ({observed.peerTrusted ? 'trusted' : 'not trusted'})</div>
                    <div>X-Forwarded-For: {observed.xForwardedFor || '(none)'}</div>
                    <div>X-Forwarded-Proto: {observed.xForwardedProto || '(none)'}</div>
                    <div>Host: {observed.host || '(none)'}</div>
                    <div>Your address as seen by DecaTone: {observed.clientIp}</div>
                    <div>Protocol: {observed.protocol}</div>
                  </div>
                </details>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

import type { IncomingMessage } from 'http';
import type { Express, Request, Response } from 'express';
import WebSocket from 'ws';
import { queryOne } from '../db/connection';
import { authenticateWebSocketRequest } from '../middleware/authMiddleware';
import {
  compileTrust,
  inspectProxyRequest,
  normalizeAddress,
  parseSavableTrustProxySetting,
  parseTrustProxySetting,
  resolveClientAddress,
  SPOOF_PROBE_ADDRESS,
  TrustFn
} from '../config/proxyTrust';
import { tlsManagerService, validatePublicBaseUrl } from './tlsManagerService';
import { phoneSwitchService } from './phoneSwitchService';

/**
 * "Test proxy setup": reports what DecaTone sees for the admin's own request so the OOBE / Admin Center
 * can explain whether the reverse proxy is configured correctly. It only echoes the caller's own
 * connection details (peer address, X-Forwarded-* headers, resolved client address and protocol);
 * no settings, secrets or other clients' data. Available before setup is complete, and to admins after.
 */

async function isSystemInitialized(): Promise<boolean> {
  const row = await queryOne<{ count: number }>('SELECT COUNT(*) as count FROM users');
  return (row?.count || 0) > 0;
}

interface EvaluationParams {
  trust?: unknown;
  publicUrl?: unknown;
  pageProtocol?: unknown;
  pageHost?: unknown;
}

async function buildEvaluation(app: { get(name: string): any } | undefined, params: EvaluationParams) {
  const { raw: activeRaw, source } = await tlsManagerService.getTrustProxyRaw();
  const envLocked = source === 'env';
  const active = parseTrustProxySetting(activeRaw);
  let evaluated = active;
  let evaluatedSource: 'active' | 'candidate' = 'active';
  // A candidate value lets the admin test before saving. The env var always wins, so it is tested as-is.
  if (!envLocked && params.trust !== undefined && params.trust !== '') {
    const candidate = parseSavableTrustProxySetting(String(params.trust));
    if (!candidate.ok) return { error: candidate.error };
    evaluated = candidate;
    evaluatedSource = 'candidate';
  }
  const trust: TrustFn =
    evaluatedSource === 'active' && app ? ((app.get('trust proxy fn') as TrustFn) || compileTrust(active.value)) : compileTrust(evaluated.value);
  let publicBaseUrl = (process.env.PUBLIC_BASE_URL || '').trim();
  if (!publicBaseUrl && params.publicUrl !== undefined) {
    const checked = validatePublicBaseUrl(params.publicUrl);
    if (!checked.ok) return { error: checked.error };
    publicBaseUrl = checked.value;
  } else if (!publicBaseUrl) {
    const map = await tlsManagerService.getSettingsMap();
    publicBaseUrl = map['public_base_url'] || '';
  }
  const pageProtocol = params.pageProtocol === 'https:' || params.pageProtocol === 'http:' ? params.pageProtocol : undefined;
  return {
    trust,
    meta: {
      evaluatedTrust: { source: evaluatedSource, kind: evaluated.kind, value: evaluated.normalized },
      activeTrust: { kind: active.ok ? active.kind : 'off', value: active.ok ? active.normalized : 'false', envLocked },
      publicBaseUrl: publicBaseUrl || null
    },
    behindProxy: evaluated.kind !== 'off',
    pageProtocol,
    pageHost: typeof params.pageHost === 'string' ? params.pageHost.slice(0, 255) : undefined,
    publicBaseUrl
  };
}

/** HTTP handler. mode 'setup' refuses once the system is initialized; 'admin' is mounted behind requireAdmin. */
export function proxyCheckHttpHandler(mode: 'setup' | 'admin') {
  return async (req: Request, res: Response) => {
    try {
      if (mode === 'setup' && (await isSystemInitialized())) {
        return res.status(403).json({ error: 'System is already initialized. Use Admin Center → Networking & TLS.' });
      }
      const q = req.query as Record<string, unknown>;
      if (q.trust !== undefined && typeof q.trust !== 'string') {
        return res.status(400).json({ error: 'Invalid trust parameter.' });
      }
      if (q.publicUrl !== undefined && typeof q.publicUrl !== 'string') {
        return res.status(400).json({ error: 'Invalid publicUrl parameter.' });
      }
      const ev = await buildEvaluation(req.app, {
        trust: q.trust,
        publicUrl: q.publicUrl,
        pageProtocol: q.pageProtocol,
        pageHost: q.pageHost
      });
      if ('error' in ev) return res.status(400).json({ error: ev.error });
      // Treat spoofProbe=1 as active even when a proxy (e.g. Caddy) stripped SPOOF_PROBE_ADDRESS from XFF.
      const spoofProbe = q.spoofProbe === '1';
      const report = inspectProxyRequest(req, {
        trust: ev.trust,
        behindProxy: ev.behindProxy,
        pageProtocol: ev.pageProtocol,
        pageHost: ev.pageHost,
        publicBaseUrl: ev.publicBaseUrl,
        spoofProbe
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ ...report, ...ev.meta, spoofProbe, spoofProbeAddress: SPOOF_PROBE_ADDRESS });
    } catch (err) {
      console.error('[Proxy Check] Failed:', err);
      return res.status(500).json({ error: 'Proxy check failed' });
    }
  };
}

// WebSocket probe: small in-memory per-address budget (30 upgrades / 5 minutes).
const WS_WINDOW_MS = 5 * 60 * 1000;
const WS_MAX = 30;
const wsBudget = new Map<string, { count: number; resetAt: number }>();
function allowWsProbe(key: string): boolean {
  const now = Date.now();
  const cur = wsBudget.get(key);
  if (!cur || cur.resetAt <= now) {
    if (wsBudget.size > 1000) wsBudget.clear();
    wsBudget.set(key, { count: 1, resetAt: now + WS_WINDOW_MS });
    return true;
  }
  cur.count += 1;
  return cur.count <= WS_MAX;
}

const probeWss = new WebSocket.Server({ noServer: true, maxPayload: 1024 });

export function registerProxyCheckWebSocket(app: Express): void {
  phoneSwitchService.registerUpgradeHandler('/ws/proxy-check', async (request: IncomingMessage, socket: any, head: Buffer) => {
    try {
      const trustFn = (app.get('trust proxy fn') as TrustFn) || (() => false);
      const key = resolveClientAddress(request, trustFn) || normalizeAddress(request.socket?.remoteAddress);
      if (!allowWsProbe(key)) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (await isSystemInitialized()) {
        const user = await authenticateWebSocketRequest(request as any);
        if (!user || user.role !== 'admin') {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      const url = new URL(request.url || '/', 'http://localhost');
      const trustValues = url.searchParams.getAll('trust');
      const ev =
        trustValues.length > 1
          ? { error: 'Invalid trust parameter.' }
          : await buildEvaluation(app, {
              trust: trustValues[0] ?? undefined,
              pageProtocol: url.searchParams.get('pageProtocol') ?? undefined,
              pageHost: url.searchParams.get('pageHost') ?? undefined
            });
      // Would /ws/phone accept this browser's Origin under the trust setting being tested?
      const originAllowed = phoneSwitchService.isWebSocketOriginAllowed(request, 'error' in ev ? undefined : ev.trust);
      probeWss.handleUpgrade(request, socket, head, async (ws) => {
        try {
          if (!originAllowed) {
            // Reachable, but the live phone socket would refuse this Origin. Send no diagnostics cross-origin.
            ws.send(JSON.stringify({ type: 'proxy_check', websocket: 'ok', originAllowed: false }));
          } else {
            if ('error' in ev) {
              ws.send(JSON.stringify({ type: 'proxy_check', websocket: 'ok', originAllowed: true, error: ev.error }));
            } else {
              const report = inspectProxyRequest(request, {
                trust: ev.trust,
                behindProxy: ev.behindProxy,
                pageProtocol: ev.pageProtocol,
                pageHost: ev.pageHost
              });
              ws.send(
                JSON.stringify({
                  type: 'proxy_check',
                  websocket: 'ok',
                  originAllowed: true,
                  clientIp: report.observed.clientIp,
                  peerAddress: report.observed.peerAddress,
                  peerTrusted: report.observed.peerTrusted,
                  protocol: report.observed.protocol === 'https' ? 'wss' : 'ws',
                  forwardingHeadersPresent: report.observed.forwardingHeadersPresent
                })
              );
            }
          }
        } catch {}
        ws.close(1000, 'done');
      });
    } catch (err) {
      console.error('[Proxy Check] WebSocket probe failed:', err);
      socket.destroy();
    }
  });
}

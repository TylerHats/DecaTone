import { Request, Response } from 'express';
import { ipKeyGenerator, Options } from 'express-rate-limit';

/**
 * Shared configuration for express-rate-limit.
 *
 * Route files create their limiters locally with `rateLimit(limiterOptions(...))`
 * so every protected router visibly registers a limiter before its handlers.
 */
export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  message?: string;
  /** 'ip' (default): one bucket per client address. 'user': one bucket per authenticated user. */
  scope?: 'ip' | 'user';
}

const DEFAULT_MESSAGE = 'Too many requests, please try again later.';

let permissiveTrustLogged = false;

/**
 * Client address key. IPv6 addresses are grouped by /56 so one host cannot rotate through its range.
 *
 * req.ip honours X-Forwarded-For only through the proxies trusted by the `trust proxy` setting
 * (see config/proxyTrust.ts), so behind a configured proxy each client gets its own bucket and a
 * client cannot pick its own key by sending the header. Because this custom key generator replaces
 * express-rate-limit's default one, the library's own trust proxy checks don't run here; the same
 * guarantees are enforced instead: Express' permissive `true` is refused (it would let anyone choose
 * their key) and untrusted X-Forwarded-For headers are reported by noteForwardingHeaders().
 */
export function clientIpKey(req: Request): string {
  if (req.app?.get('trust proxy') === true) {
    if (!permissiveTrustLogged) {
      permissiveTrustLogged = true;
      console.error("[RateLimit] 'trust proxy' is true, which lets any client choose its address. Using the socket address instead.");
    }
    return ipKeyGenerator(req.socket?.remoteAddress || 'unknown');
  }
  return ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');
}

/**
 * Key for authenticated routes: the authenticated user id (set by authenticateToken).
 * Falls back to the client address when no user is attached to the request.
 */
export function authenticatedUserKey(req: Request): string {
  const userId = (req as Request & { user?: { id?: unknown } }).user?.id;
  if (typeof userId === 'number' || typeof userId === 'string') {
    return `user:${userId}`;
  }
  return `ip:${clientIpKey(req)}`;
}

export function limiterOptions(options: RateLimiterOptions): Partial<Options> {
  const { windowMs, max, message = DEFAULT_MESSAGE, scope = 'ip' } = options;
  return {
    windowMs,
    limit: max,
    standardHeaders: 'draft-6',
    legacyHeaders: false,
    keyGenerator: scope === 'user' ? authenticatedUserKey : clientIpKey,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({ error: message });
    }
  };
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/**
 * Limits by route group. Authenticated routes are keyed per user (so users behind one
 * NAT or reverse proxy do not share a budget); the per-IP tiers in front of them are
 * deliberately generous and exist to bound unauthenticated floods.
 *
 * ESP32 devices talk to the server over the /ws/phone WebSocket (not limited here), to the
 * firmware download endpoint (its own 30 / 15 min limiter, unchanged) and to /api/phone/enroll
 * (30 / 15 min limiter, unchanged). They never call the authenticated REST routes below.
 */
export const RATE_LIMITS = {
  /** In front of authenticateToken on every authenticated router: per client address. */
  apiIp: { windowMs: MINUTE, max: 2000, scope: 'ip', message: 'Too many requests from this address. Please slow down.' },
  /** Every authenticated route: per user. */
  userApi: { windowMs: MINUTE, max: 600, scope: 'user', message: 'Too many requests. Please slow down.' },
  /** Admin routes (per admin user). */
  adminApi: { windowMs: MINUTE, max: 600, scope: 'user', message: 'Too many admin requests. Please slow down.' },
  /** Branding images, hashed assets and the SPA shell: per client address. */
  staticIp: { windowMs: MINUTE, max: 1200, scope: 'ip', message: 'Too many requests. Please slow down.' },
  /** Unauthenticated firmware version lookup: per client address. */
  publicInfoIp: { windowMs: MINUTE, max: 120, scope: 'ip', message: 'Too many requests. Please slow down.' },
  /** Profile edits (per user). */
  profileChange: { windowMs: 15 * MINUTE, max: 20, scope: 'user', message: 'Too many profile changes. Please try again later.' },
  /** Encryption-key, recovery-key and terms updates (per user). */
  accountSecurity: { windowMs: 15 * MINUTE, max: 30, scope: 'user', message: 'Too many account security requests. Please try again later.' },
  /** Full account data export (per user). */
  exportData: { windowMs: HOUR, max: 10, scope: 'user', message: 'Too many data export requests. Please try again later.' },
  /** Voicemail greeting upload / reset (per user). */
  greetingUpload: { windowMs: 15 * MINUTE, max: 30, scope: 'user', message: 'Too many greeting changes. Please try again later.' },
  /** Backup create / download / delete (per admin). */
  adminBackupOps: { windowMs: 15 * MINUTE, max: 30, scope: 'user', message: 'Too many backup requests. Please try again later.' },
  /** Backup restore (per admin). */
  adminBackupRestore: { windowMs: HOUR, max: 5, scope: 'user', message: 'Too many restore attempts. Please try again later.' },
  /** System wipe and restart (per admin). */
  adminDestructive: { windowMs: HOUR, max: 5, scope: 'user', message: 'Too many system operations. Please try again later.' },
  /** Firmware binary upload (per admin). */
  adminFirmwareUpload: { windowMs: HOUR, max: 20, scope: 'user', message: 'Too many firmware uploads. Please try again later.' },
  /** Deleting user accounts (per admin). */
  adminUserDelete: { windowMs: 15 * MINUTE, max: 60, scope: 'user', message: 'Too many account deletions. Please try again later.' },
  /** "Test proxy setup" diagnostics (per admin). */
  adminProxyCheck: { windowMs: 15 * MINUTE, max: 60, scope: 'user', message: 'Too many proxy test requests. Please wait a few minutes.' },
  /** Applying software updates (per admin). */
  adminUpdateApply: { windowMs: HOUR, max: 10, scope: 'user', message: 'Too many update requests. Please try again later.' }
} as const satisfies Record<string, RateLimiterOptions>;

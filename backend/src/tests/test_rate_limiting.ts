import http from 'http';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { execute, queryOne } from '../db/connection';
import { runMigrations } from '../db/migrations';
import { signUserJwt } from '../middleware/authMiddleware';
import { limiterOptions, RATE_LIMITS, authenticatedUserKey } from '../middleware/rateLimit';
import authRoutes from '../routes/authRoutes';
import phoneRoutes from '../routes/phoneRoutes';
import friendRoutes from '../routes/friendRoutes';
import adminRoutes from '../routes/adminRoutes';
import voicemailRoutes from '../routes/voicemailRoutes';

function assert(condition: any, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function listen(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function statusOf(url: string, init?: RequestInit): Promise<number> {
  const res = await fetch(url, init);
  await res.arrayBuffer();
  return res.status;
}

async function runTests() {
  console.log('🧪 Starting rate limiting tests...');

  // 1. limiterOptions: per-user buckets, per-IP buckets, response shape
  console.log('\n--- 1. Limiter keys and response shape ---');
  const unitApp = express();
  unitApp.use((req, _res, next) => {
    const uid = req.headers['x-test-user'];
    if (typeof uid === 'string') (req as any).user = { id: Number(uid) };
    next();
  });
  unitApp.get('/user', rateLimit(limiterOptions({ windowMs: 60_000, max: 3, scope: 'user', message: 'user cap' })), (_req, res) => {
    res.json({ ok: true });
  });
  unitApp.get('/ip', rateLimit(limiterOptions({ windowMs: 60_000, max: 2, scope: 'ip', message: 'ip cap' })), (_req, res) => {
    res.json({ ok: true });
  });
  const unit = await listen(unitApp);
  try {
    const asUser = (id: number) => ({ headers: { 'x-test-user': String(id) } });
    for (let i = 0; i < 3; i++) {
      assert((await statusOf(`${unit.baseUrl}/user`, asUser(1))) === 200, `user 1 request ${i + 1} must pass`);
    }
    const limited = await fetch(`${unit.baseUrl}/user`, asUser(1));
    const limitedBody: any = await limited.json();
    assert(limited.status === 429, 'user 1 request 4 must be limited');
    assert(limitedBody.error === 'user cap', '429 body must carry the configured message');
    assert(Number(limited.headers.get('retry-after')) >= 1, '429 must carry Retry-After');
    assert((await statusOf(`${unit.baseUrl}/user`, asUser(2))) === 200, 'user 2 must have an independent budget from the same IP');
    assert((await statusOf(`${unit.baseUrl}/ip`)) === 200 && (await statusOf(`${unit.baseUrl}/ip`)) === 200, 'IP budget allows 2');
    assert((await statusOf(`${unit.baseUrl}/ip`)) === 429, 'third request from the same IP must be limited');
    assert(authenticatedUserKey({ user: { id: 7 }, ip: '1.2.3.4' } as any) === 'user:7', 'authenticated key uses the user id');
    assert(authenticatedUserKey({ ip: '1.2.3.4', socket: {} } as any).startsWith('ip:'), 'unauthenticated key falls back to the address');
    console.log('✓ Per-user and per-IP keys, 429 body and Retry-After verified');
  } finally {
    await new Promise<void>((resolve) => unit.server.close(() => resolve()));
  }

  // 2. Limit table sanity
  console.log('\n--- 2. Route-group limit table ---');
  const perMinute = (o: { windowMs: number; max: number }) => (o.max * 60_000) / o.windowMs;
  assert(RATE_LIMITS.userApi.scope === 'user' && RATE_LIMITS.adminApi.scope === 'user', 'Authenticated routes are keyed per user');
  assert(RATE_LIMITS.apiIp.scope === 'ip' && RATE_LIMITS.staticIp.scope === 'ip', 'Pre-auth and static tiers are keyed per IP');
  assert(RATE_LIMITS.userApi.max >= 600 && RATE_LIMITS.apiIp.max >= RATE_LIMITS.userApi.max, 'General limits stay generous');
  for (const key of ['profileChange', 'accountSecurity', 'exportData', 'greetingUpload', 'adminBackupOps', 'adminBackupRestore', 'adminDestructive', 'adminFirmwareUpload', 'adminUserDelete', 'adminUpdateApply'] as const) {
    assert(perMinute(RATE_LIMITS[key]) < perMinute(RATE_LIMITS.userApi) / 10, `${key} must be much tighter than the general per-user limit`);
  }
  assert(RATE_LIMITS.adminBackupRestore.max <= 5 && RATE_LIMITS.exportData.max <= 10, 'Restore and export-data are the tightest groups');
  console.log('✓ Limit table verified');

  // 3. Real routers
  console.log('\n--- 3. Real routers: per-user keys, sensitive limits, device enrollment ---');
  await runMigrations();
  const stamp = Date.now() % 100000;
  const names = [`rl_user_a_${stamp}`, `rl_user_b_${stamp}`, `rl_admin_${stamp}`];
  await execute("INSERT INTO users (username, password_hash, display_name, area_code, phone_number, role) VALUES (?, 'x', 'RL A', '212', ?, 'user')", [names[0], `71${stamp % 100}1`]);
  await execute("INSERT INTO users (username, password_hash, display_name, area_code, phone_number, role) VALUES (?, 'x', 'RL B', '212', ?, 'user')", [names[1], `72${stamp % 100}2`]);
  await execute("INSERT INTO users (username, password_hash, display_name, area_code, phone_number, role) VALUES (?, 'x', 'RL Admin', '212', ?, 'admin')", [names[2], `73${stamp % 100}3`]);
  const rows = await Promise.all(names.map((n) => queryOne<{ id: number; role: string }>('SELECT id, role FROM users WHERE username = ?', [n])));
  const tokens = rows.map((r, i) => signUserJwt({ id: r!.id, username: names[i], role: r!.role }));
  const bearer = (i: number) => ({ Authorization: `Bearer ${tokens[i]}`, 'Content-Type': 'application/json' });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/phone', phoneRoutes);
  app.use('/api/friends', friendRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/voicemail', voicemailRoutes);
  const real = await listen(app);

  try {
    // Per-user general limit on a real authenticated router
    const cap = RATE_LIMITS.userApi.max;
    let lastA = 0;
    for (let i = 0; i < cap; i++) {
      lastA = await statusOf(`${real.baseUrl}/api/friends`, { headers: bearer(0) });
      assert(lastA !== 429, `user A request ${i + 1} of ${cap} must not be limited`);
    }
    assert((await statusOf(`${real.baseUrl}/api/friends`, { headers: bearer(0) })) === 429, 'user A request beyond the cap must be limited');
    assert((await statusOf(`${real.baseUrl}/api/friends`, { headers: bearer(1) })) !== 429, 'user B must keep an independent budget');
    // Each router keeps its own counter, so user A is not throttled on voicemail yet.
    assert((await statusOf(`${real.baseUrl}/api/voicemail`, { headers: bearer(0) })) !== 429, 'voicemail router has an independent per-user counter');

    // Sensitive routes: export-data, profile
    const exportCap = RATE_LIMITS.exportData.max;
    for (let i = 0; i < exportCap; i++) {
      assert((await statusOf(`${real.baseUrl}/api/auth/export-data`, { headers: bearer(1) })) !== 429, `export-data request ${i + 1} must pass`);
    }
    assert((await statusOf(`${real.baseUrl}/api/auth/export-data`, { headers: bearer(1) })) === 429, 'export-data must be limited after its cap');
    assert((await statusOf(`${real.baseUrl}/api/auth/me`, { headers: bearer(1) })) !== 429, 'other account routes stay available after export-data is limited');

    const profileCap = RATE_LIMITS.profileChange.max;
    for (let i = 0; i < profileCap; i++) {
      assert((await statusOf(`${real.baseUrl}/api/auth/profile`, { method: 'PUT', headers: bearer(1), body: '{}' })) !== 429, `profile request ${i + 1} must pass`);
    }
    assert((await statusOf(`${real.baseUrl}/api/auth/profile`, { method: 'PUT', headers: bearer(1), body: '{}' })) === 429, 'profile changes must be limited after their cap');

    // Admin: restore is the tightest route; users without admin role are rejected, not throttled differently
    const restoreCap = RATE_LIMITS.adminBackupRestore.max;
    for (let i = 0; i < restoreCap; i++) {
      assert((await statusOf(`${real.baseUrl}/api/admin/backups/restore`, { method: 'POST', headers: bearer(2), body: '{}' })) !== 429, `restore request ${i + 1} must pass`);
    }
    assert((await statusOf(`${real.baseUrl}/api/admin/backups/restore`, { method: 'POST', headers: bearer(2), body: '{}' })) === 429, 'restore must be limited after its cap');
    assert((await statusOf(`${real.baseUrl}/api/admin/metrics`, { headers: bearer(2) })) !== 429, 'other admin routes stay available');
    assert((await statusOf(`${real.baseUrl}/api/admin/metrics`, { headers: bearer(0) })) === 403, 'non-admin users are still rejected by requireAdmin');

    // Device enrollment keeps its own (unchanged) cap of 30 per 15 minutes per IP
    for (let i = 0; i < 25; i++) {
      assert((await statusOf(`${real.baseUrl}/api/phone/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })) !== 429, `enroll request ${i + 1} must not be throttled in normal use`);
    }
    console.log('✓ Real routers: per-user budgets, export-data/profile/restore limits, enrollment unaffected');
  } finally {
    await new Promise<void>((resolve) => real.server.close(() => resolve()));
    for (const n of names) await execute('DELETE FROM users WHERE username = ?', [n]);
  }

  console.log('\n🎉 ALL RATE LIMITING TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

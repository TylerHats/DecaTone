import http from 'http';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { runMigrations } from '../db/migrations';
import { execute, queryOne } from '../db/connection';
import { limiterOptions } from '../middleware/rateLimit';
import {
  compileTrust,
  getUntrustedForwardingSightings,
  clearUntrustedForwardingSightings,
  HOP_COUNT_NOT_SAVABLE,
  noteForwardingHeaders,
  parseTrustProxySetting,
  resolveClientAddress,
  resolveProtocol,
  SPOOF_PROBE_ADDRESS
} from '../config/proxyTrust';
import { tlsManagerService, validatePublicBaseUrl } from '../services/tlsManagerService';
import { proxyCheckHttpHandler } from '../services/proxyCheckService';

function assert(condition: any, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function fakeReq(remoteAddress: string, headers: Record<string, string> = {}, encrypted = false): any {
  const socket: any = { remoteAddress, encrypted };
  return { headers, socket, connection: socket };
}

async function listen(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as any).port}` };
}

async function runTests() {
  console.log('🧪 Starting reverse proxy tests...');

  console.log('\n--- 1. Parsing trust settings ---');
  assert(parseTrustProxySetting('false').kind === 'off' && parseTrustProxySetting('').value === false, 'off values parse to false');
  assert(parseTrustProxySetting('1').value === 1, "'1' is one hop");
  assert(parseTrustProxySetting('true').value === 1, "legacy 'true' is one hop, never Express' blanket true");
  assert(!parseTrustProxySetting(true).ok, 'boolean true is refused');
  assert(!parseTrustProxySetting('11').ok && !parseTrustProxySetting('0x1').ok, 'hop count out of range / junk refused');
  const list = parseTrustProxySetting(' loopback,  172.18.0.0/16 10.0.0.5 ,fd00::/8 ');
  assert(list.ok && list.kind === 'list' && list.normalized === 'loopback, 172.18.0.0/16, 10.0.0.5, fd00::/8', `list normalized (${list.normalized})`);
  for (const bad of ['*', 'proxy.local', '10.0.0.0/33', '1.2.3', 'true,10.0.0.1', '::1/129']) {
    assert(!parseTrustProxySetting(bad).ok, `'${bad}' must be rejected`);
  }
  assert(!parseTrustProxySetting('1.1.1.1,'.repeat(200)).ok, 'over-long list rejected');
  assert(validatePublicBaseUrl('https://phone.example.com/').value === 'https://phone.example.com', 'public URL trailing slash trimmed');
  assert(!validatePublicBaseUrl('javascript:alert(1)').ok && !validatePublicBaseUrl('https://u:p@x.com').ok, 'unsafe public URLs rejected');
  console.log('✓ Trust settings parse and validate');

  console.log('\n--- 2. Client address and protocol resolution (also used for WebSocket upgrades) ---');
  const trustProxyNet = compileTrust(parseTrustProxySetting('172.18.0.0/16').value);
  assert(resolveClientAddress(fakeReq('::ffff:172.18.0.2', { 'x-forwarded-for': '203.0.113.9' }), trustProxyNet) === '203.0.113.9', 'trusted proxy: client from XFF');
  assert(
    resolveClientAddress(fakeReq('::ffff:172.18.0.2', { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }), trustProxyNet) === '203.0.113.9',
    'client-supplied leftmost XFF entry is not believed'
  );
  assert(resolveClientAddress(fakeReq('203.0.113.50', { 'x-forwarded-for': '1.2.3.4' }), trustProxyNet) === '203.0.113.50', 'untrusted direct peer cannot spoof');
  assert(resolveClientAddress(fakeReq('192.168.1.40'), trustProxyNet) === '192.168.1.40', 'ESP32 direct (no headers) keeps its own address');
  assert(resolveClientAddress(fakeReq('172.18.0.2', { 'x-forwarded-for': '1.2.3.4' }), compileTrust(false)) === '172.18.0.2', 'trust off ignores XFF');
  assert(resolveProtocol(fakeReq('172.18.0.2', { 'x-forwarded-proto': 'https' }), trustProxyNet) === 'https', 'XFP honoured from trusted proxy');
  assert(resolveProtocol(fakeReq('203.0.113.50', { 'x-forwarded-proto': 'https' }), trustProxyNet) === 'http', 'XFP ignored from untrusted peer');
  clearUntrustedForwardingSightings();
  const origWarn = console.warn;
  console.warn = () => {};
  noteForwardingHeaders(fakeReq('203.0.113.50', { 'x-forwarded-for': '1.2.3.4' }), trustProxyNet);
  noteForwardingHeaders(fakeReq('172.18.0.2', { 'x-forwarded-for': '1.2.3.4' }), trustProxyNet);
  console.warn = origWarn;
  const sightings = getUntrustedForwardingSightings();
  assert(sightings.length === 1 && sightings[0].peer === '203.0.113.50', 'only the untrusted peer is recorded');
  console.log('✓ Addresses, protocol and untrusted-header tracking verified');

  console.log('\n--- 3. Rate limiting behind a proxy ---');
  await runMigrations();
  const app = express();
  tlsManagerService.bindApp(app);
  app.get('/limited', rateLimit(limiterOptions({ windowMs: 60_000, max: 2, scope: 'ip' })), (req, res) => res.json({ ip: req.ip }));
  app.get('/api/admin/proxy-check', proxyCheckHttpHandler('admin'));
  app.get('/api/setup/proxy-check', proxyCheckHttpHandler('setup'));
  const { server, baseUrl } = await listen(app);
  const asClient = (xff?: string) => ({ headers: xff ? { 'x-forwarded-for': xff } : {} });
  const status = async (xff?: string) => {
    const r = await fetch(`${baseUrl}/limited`, asClient(xff));
    await r.arrayBuffer();
    return r.status;
  };
  try {
    // Test peer is 127.0.0.1, standing in for the proxy.
    await tlsManagerService.updateConfig({ trustProxy: 'loopback' });
    assert(Array.isArray(app.get('trust proxy')), 'address list applied to Express (hot)');
    assert((await status('198.51.100.1')) === 200 && (await status('198.51.100.1')) === 200, 'client A allowed twice');
    assert((await status('198.51.100.1')) === 429, 'client A limited on third request');
    assert((await status('198.51.100.2')) === 200, 'client B behind the same proxy has its own bucket');
    assert((await status('9.9.9.9, 198.51.100.1')) === 429, 'client A cannot escape by prepending a fake XFF entry');
    const ipRes: any = await (await fetch(`${baseUrl}/limited`, asClient('198.51.100.3'))).json();
    assert(ipRes.ip === '198.51.100.3', 'req.ip is the real client');

    // Peer not trusted: XFF ignored, everyone shares the peer bucket and cannot spoof a fresh one.
    await tlsManagerService.updateConfig({ trustProxy: '10.200.0.1' });
    const s1 = await status('198.51.100.10');
    const s2 = await status('198.51.100.11');
    const s3 = await status('198.51.100.12');
    assert(s1 === 200 && s2 === 200 && s3 === 429, `untrusted peer: spoofed XFF values share one bucket (${s1},${s2},${s3})`);

    let rejected = false;
    try {
      await tlsManagerService.updateConfig({ trustProxy: '*' });
    } catch {
      rejected = true;
    }
    assert(rejected && app.get('trust proxy') !== true, 'invalid trust value rejected without changing the active value');
    await tlsManagerService.updateConfig({ trustProxy: true });
    assert(JSON.stringify(app.get('trust proxy')) === JSON.stringify(['loopback', 'uniquelocal']), 'legacy boolean true maps to the safe suggested list');
    let hopRejected = false;
    try {
      await tlsManagerService.updateConfig({ trustProxy: '1' });
    } catch {
      hopRejected = true;
    }
    assert(hopRejected, 'new hop counts are refused when saved from the UI/API');
    console.log('✓ Per-client buckets behind a trusted proxy; spoofing resistance verified');

    console.log('\n--- 3b. Legacy hop-count migration ---');
    const origWarn2 = console.warn;
    const warnings: string[] = [];
    console.warn = (...a: any[]) => warnings.push(a.join(' '));
    try {
      for (const legacy of ['1', 'true', '2']) {
        await execute("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('trust_proxy', ?)", [legacy]);
        await execute("DELETE FROM system_settings WHERE key = 'trust_proxy_migrated_from'");
        await tlsManagerService.applyTrustProxy();
        assert(JSON.stringify(app.get('trust proxy')) === JSON.stringify(['loopback', 'uniquelocal']), `hop value '${legacy}' migrated to the address list`);
        const st: any = await tlsManagerService.getStatus();
        assert(st.trustProxyRaw === 'loopback, uniquelocal' && st.trustProxyMigratedFrom === legacy, `migration recorded for '${legacy}'`);
      }
      assert(warnings.some((w) => w.includes('Migrated saved trust_proxy hop count')), 'migration is logged');
      const before = warnings.length;
      assert((await tlsManagerService.migrateLegacyTrustProxy()) === false, 'second migration run is a no-op');
      await tlsManagerService.applyTrustProxy();
      assert(warnings.length === before, 'idempotent: nothing logged again');
      await tlsManagerService.updateConfig({ trustProxy: '127.0.0.1' });
      assert(((await tlsManagerService.getStatus()) as any).trustProxyMigratedFrom === null, 'saving a value clears the migration notice');
      await execute("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('trust_proxy', 'false')");
      assert((await tlsManagerService.migrateLegacyTrustProxy()) === false, "'false' is not migrated");

      process.env.TRUST_PROXY = '1';
      await tlsManagerService.applyTrustProxy();
      assert(app.get('trust proxy') === 1, 'TRUST_PROXY env hop count is still honoured');
      assert(warnings.some((w) => w.includes('TRUST_PROXY=1 is a hop count')), 'env hop count logs a deprecation warning');
      const row: any = await (await import('../db/connection')).queryOne("SELECT value FROM system_settings WHERE key = 'trust_proxy'");
      assert(row.value === 'false', 'env value is never written to the database');
    } finally {
      delete process.env.TRUST_PROXY;
      console.warn = origWarn2;
    }
    console.log('✓ Hop counts migrate once (logged, idempotent), env hop counts still work with a warning');

    console.log('\n--- 4. Proxy test endpoint ---');
    await tlsManagerService.updateConfig({ trustProxy: 'false' });
    // node:http instead of fetch so the test can set Host like a proxy would.
    const q = (params: Record<string, string>, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.get(`${baseUrl}/api/admin/proxy-check?${new URLSearchParams(params)}`, { headers }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode || 0, body: JSON.parse(data) }));
        });
        req.on('error', reject);
      });

    let r = await q({ pageProtocol: 'http:', pageHost: new URL(baseUrl).host });
    assert(r.status === 200 && r.body.overall === 'pass' && r.body.observed.peerAddress === '127.0.0.1', 'direct mode passes');

    r = await q({ pageProtocol: 'https:', pageHost: 'phone.example.com' }, { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https', host: 'phone.example.com' });
    assert(r.body.checks.find((c: any) => c.id === 'peer').status === 'warn', 'proxy headers with proxy mode off warns');
    assert(r.body.checks.find((c: any) => c.id === 'https').status === 'fail', 'HTTPS ignored from untrusted proxy fails');

    r = await q({ trust: 'loopback', pageProtocol: 'https:', pageHost: 'phone.example.com' }, { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https', host: 'phone.example.com' });
    assert(r.body.evaluatedTrust.source === 'candidate', 'candidate value evaluated without saving');
    assert(r.body.observed.clientIp === '203.0.113.7' && r.body.overall !== 'fail', `candidate trusted proxy resolves client (${JSON.stringify(r.body.checks)})`);
    assert(app.get('trust proxy') === false, 'candidate test did not change the live setting');

    r = await q({ trust: 'loopback', pageProtocol: 'https:', pageHost: 'phone.example.com' }, { 'x-forwarded-for': '203.0.113.7', host: 'phone.example.com' });
    assert(/X-Forwarded-Proto/.test(r.body.checks.find((c: any) => c.id === 'https').detail), 'missing X-Forwarded-Proto explained');

    r = await q({ trust: 'loopback', pageProtocol: 'http:', pageHost: 'phone.example.com:8080' }, { 'x-forwarded-for': '203.0.113.7', host: 'decatone:4000' });
    assert(r.body.checks.find((c: any) => c.id === 'host').status === 'fail', 'rewritten Host header fails');

    for (const legacy of ['1', '2', '10', 'true']) {
      r = await q({ trust: legacy });
      assert(r.status === 400 && r.body.error === HOP_COUNT_NOT_SAVABLE, `legacy hop candidate '${legacy}' rejected consistently with Save`);
    }
    const dupTrustRes = await fetch(`${baseUrl}/api/admin/proxy-check?trust=loopback&trust=1`);
    assert(dupTrustRes.status === 400, 'repeated trust query parameter rejected');
    const dupUrlRes = await fetch(`${baseUrl}/api/admin/proxy-check?publicUrl=https://a.example&publicUrl=https://b.example`);
    assert(dupUrlRes.status === 400, 'repeated publicUrl query parameter rejected');

    r = await q({ trust: 'loopback, 203.0.113.0/24', spoofProbe: '1' }, { 'x-forwarded-for': `${SPOOF_PROBE_ADDRESS}, 203.0.113.7` });
    assert(r.status === 200 && r.body.checks.find((c: any) => c.id === 'spoof').status === 'fail', 'overly broad trust list lets the canary through and fails');
    r = await q({ trust: 'loopback', spoofProbe: '1' }, { 'x-forwarded-for': `${SPOOF_PROBE_ADDRESS}, 203.0.113.7` });
    assert(r.status === 200 && r.body.checks.find((c: any) => c.id === 'spoof').status === 'pass' && r.body.observed.clientIp === '203.0.113.7', 'tight trust list blocks the canary');

    r = await q({ trust: 'loopback', spoofProbe: '1' }, { 'x-forwarded-for': '203.0.113.7' });
    assert(r.body.checks.find((c: any) => c.id === 'spoof')?.status === 'pass' && r.body.observed.clientIp === '203.0.113.7', 'proxy that strips spoofed XFF still passes spoof probe');

    const origWarnEnvTest = console.warn;
    console.warn = () => {};
    try {
      process.env.TRUST_PROXY = '2';
      await tlsManagerService.applyTrustProxy();
      r = await q({ spoofProbe: '1' }, { 'x-forwarded-for': `${SPOOF_PROBE_ADDRESS}, 203.0.113.7` });
      assert(r.status === 200 && r.body.checks.find((c: any) => c.id === 'spoof').status === 'fail', 'env-locked too-high hop count lets the canary through and fails');

      process.env.TRUST_PROXY = '1';
      await tlsManagerService.applyTrustProxy();
      r = await q({ spoofProbe: '1' }, { 'x-forwarded-for': `${SPOOF_PROBE_ADDRESS}, 203.0.113.7` });
      assert(r.status === 200 && r.body.checks.find((c: any) => c.id === 'spoof').status === 'pass' && r.body.observed.clientIp === '203.0.113.7', 'env-locked 1-hop trust remains testable and blocks the canary');
    } finally {
      delete process.env.TRUST_PROXY;
      await tlsManagerService.applyTrustProxy();
      console.warn = origWarnEnvTest;
    }

    r = await q({ trust: 'not-an-ip' });
    assert(r.status === 400, 'invalid candidate rejected');
    const raw = JSON.stringify(r.body);
    assert(!/jwt|secret|password/i.test(raw), 'no sensitive fields');

    const existingUsers = await queryOne<{ count: number }>('SELECT COUNT(*) as count FROM users');
    if ((existingUsers?.count || 0) === 0) {
      const setupOkRes = await fetch(`${baseUrl}/api/setup/proxy-check?trust=loopback`);
      assert(setupOkRes.status === 200, 'setup proxy check accepts valid candidate before initialization');
      for (const legacy of ['1', 'true']) {
        const setupHopRes = await fetch(`${baseUrl}/api/setup/proxy-check?trust=${legacy}`);
        const setupHopBody: any = await setupHopRes.json();
        assert(setupHopRes.status === 400 && setupHopBody.error === HOP_COUNT_NOT_SAVABLE, `setup proxy check rejects legacy candidate '${legacy}'`);
      }
      const setupDupRes = await fetch(`${baseUrl}/api/setup/proxy-check?trust=loopback&trust=1`);
      assert(setupDupRes.status === 400, 'setup proxy check rejects repeated trust query parameter');
    }

    const uid = Date.now();
    await execute("INSERT INTO users (username, password_hash, display_name, area_code, phone_number, role) VALUES (?, 'x', 'RP', '212', ?, 'user')", [`rp_${uid}`, `79${uid % 1000}`]);
    try {
      const setupRes = await fetch(`${baseUrl}/api/setup/proxy-check`);
      assert(setupRes.status === 403, 'setup proxy check is closed once the system is initialized');
    } finally {
      await execute('DELETE FROM users WHERE username = ?', [`rp_${uid}`]);
    }
    console.log('✓ Proxy test endpoint verdicts, candidate evaluation and setup gate verified');
  } finally {
    await tlsManagerService.updateConfig({ trustProxy: 'false' });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log('\n🎉 ALL REVERSE PROXY TESTS PASSED!');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Reverse proxy tests failed:', err);
    process.exit(1);
  });

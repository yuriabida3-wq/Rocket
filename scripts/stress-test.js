const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { hashPassword } = require('../backend/auth');

const STORE_FILE = path.join(__dirname, '..', 'data', 'store.json');
const TEST_PORT = 3999;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

async function req(urlPath, opts = {}, cookie = '') {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (cookie) headers.Cookie = cookie;
  const t0 = performance.now();
  const res = await fetch(BASE + urlPath, { ...opts, headers });
  const ms = performance.now() - t0;
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  let body = null;
  try { body = await res.json(); } catch (_) {}
  return { status: res.status, body, ms, setCookies };
}

(async () => {
  const originalStore = fs.existsSync(STORE_FILE) ? fs.readFileSync(STORE_FILE, 'utf8') : null;
  const USER_COUNT = 20;
  const testUsers = [];

  if (originalStore) {
    const seeded = JSON.parse(originalStore);
    const pwHash = hashPassword('StressPass123!');
    for (let i = 0; i < USER_COUNT; i++) {
      const u = `stress_u${i}`;
      testUsers.push(u);
      seeded.users[u] = {
        username: u, passwordHash: pwHash, balance: 50000, refCode: `STR${i}X`,
        referredBy: null, referralEarnings: 0, sessions: 0, losses: 0,
        totalWagered: 0, totalWon: 0, banned: false, isManaged: false, managedWinBoostPct: 0,
        createdAt: new Date().toISOString()
      };
    }
    fs.writeFileSync(STORE_FILE, JSON.stringify(seeded, null, 2), 'utf8');
  }

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(TEST_PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let srvErr = '';
  srv.stderr.on('data', (d) => { srvErr += d.toString(); });

  try {
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(BASE + '/api/config')).ok) break; } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }

    const protoCheck = await req('/api/register', { method: 'POST', body: JSON.stringify({ username: '__proto__', password: 'TestUser123!' }) });
    if (protoCheck.status !== 400) throw new Error(`Prototype key guard failed (${protoCheck.status})`);

    const admUnauth = await req('/api/admin/state');
    if (admUnauth.status !== 401) throw new Error(`Admin auth guard failed (${admUnauth.status})`);

    const sessions = [];
    for (const uname of testUsers) {
      const r = await req('/api/login', { method: 'POST', body: JSON.stringify({ username: uname, password: 'StressPass123!' }) });
      if (r.status !== 200) throw new Error(`Login failed for ${uname}: ${r.status}`);
      sessions.push({ uname, ck: r.setCookies.map((c) => c.split(';')[0]).join('; ') });
    }

    const wdTest = await req('/api/wallet/withdraw', { method: 'POST', body: JSON.stringify({ phoneNumber: '0712345678', amount: 250 }) }, sessions[0].ck);
    if (wdTest.status !== 200 || wdTest.body.withdrawal.status !== 'PENDING') {
      throw new Error('Withdrawal check failed: ' + JSON.stringify(wdTest));
    }

    const latencies = [];
    let errors5xx = 0;
    let rateLimited429 = 0;
    const ROUNDS = 18;
    const tStart = performance.now();

    // 20 parallel users executing concurrent action bursts loop-by-loop
    await Promise.all(sessions.map(async (s, uIdx) => {
      for (let r = 0; r < ROUNDS; r++) {
        const calls = await Promise.all([
          req('/api/live/state', {}, s.ck),
          req('/api/config'),
          req('/api/games/wheel', { method: 'POST', body: JSON.stringify({ amount: 50 }) }, s.ck),
          req('/api/games/dice', { method: 'POST', body: JSON.stringify({ amount: 50, mode: 'over7' }) }, s.ck),
          req('/api/live/bet', { method: 'POST', body: JSON.stringify({ slot: 1, amount: 50 }) }, s.ck),
          req('/api/live/cashout', { method: 'POST', body: JSON.stringify({ slot: 1 }) }, s.ck),
          req('/api/games/mines/start', { method: 'POST', body: JSON.stringify({ amount: 50, minesCount: 3 }) }, s.ck),
          req('/api/games/mines/pick', { method: 'POST', body: JSON.stringify({ index: (r + uIdx) % 25 }) }, s.ck),
          req('/api/games/mines/cashout', { method: 'POST' }, s.ck)
        ]);
        for (const res of calls) {
          latencies.push(res.ms);
          if (res.status === 429) rateLimited429 += 1;
          if (res.status >= 500) errors5xx += 1;
        }
      }
    }));

    const totalSec = (performance.now() - tStart) / 1000;
    for (const s of sessions) {
      const me = await req('/api/me', {}, s.ck);
      if (me.status !== 200 || Number(me.body.user.balance) < 0) {
        throw new Error(`Invalid balance invariant for ${s.uname}`);
      }
    }

    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
    const rps = Math.round(latencies.length / Math.max(0.01, totalSec));
    console.log(`STRESS TEST PASSED: ${latencies.length} requests across ${USER_COUNT} concurrent users in ${totalSec.toFixed(2)}s`);
    console.log(`Throughput: ${rps} req/s | p95 Latency: ${p95.toFixed(1)} ms | 429 Shielded: ${rateLimited429} | 5xx Errors: ${errors5xx}`);
    if (srvErr) console.log('Server stderr:', srvErr);
    if (errors5xx > 0) throw new Error(`Detected ${errors5xx} server 5xx errors!`);
  } finally {
    srv.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 350));
    if (originalStore !== null) fs.writeFileSync(STORE_FILE, originalStore, 'utf8');
  }
})();

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { getDb, saveStore, flushStoreSync } = require('./backend/store');
const {
  hashPassword, verifyPassword, signToken, verifyToken,
  parseCookies, setAuthCookie, clearAuthCookie, sanitizeUsername, makeRefCode
} = require('./backend/auth');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

const PORT = Number(process.env.PORT) || 3000;
const BETTING_DURATION_MS = 5500;
const CRASH_PAUSE_MS = 2800;
const DEFAULT_PACE = { base: 0.085, amp: 0.34, freq: 1.75, phi: 0.4, rampSec: 2.3 };

app.use(express.json({ limit: '64kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.path === '/rockets.html' || req.path.startsWith('/api/admin') || req.path.startsWith('/api/wallet')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

const rateBuckets = new Map();
function isRateLimited(key, maxHits, windowMs) {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  entry.count += 1;
  return entry.count > maxHits;
}

app.use('/api', (req, res, next) => {
  const ip = req.ip || 'local';
  // High ceiling on read telemetry so many users behind shared WiFi/CGNAT stay smooth
  if (req.method === 'GET' && isRateLimited('read:' + ip, 3000, 10 * 1000)) {
    return res.status(429).json({ error: 'Too many requests. Slow down briefly.' });
  }
  if (req.method !== 'GET' && isRateLimited('write:' + ip, 1200, 10 * 1000)) {
    return res.status(429).json({ error: 'Too many write requests. Slow down briefly.' });
  }
  if (req.path === '/webhooks/payhero' && isRateLimited('wh:' + ip, 60, 60 * 1000)) {
    return res.status(429).json({ error: 'Webhook rate limit.' });
  }
  next();
});
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (now > v.resetAt) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000).unref();

const roundKsh = (n) => Math.round((Number(n) || 0) * 100) / 100;
const cleanText = (val, max = 160) => String(val == null ? '' : val).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
const escapeHtml = (str) => String(str || '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const maskUsername = (name) => {
  const s = String(name || 'pilot');
  return s.length <= 3 ? s[0] + '**' : s.slice(0, 2) + '***' + s.slice(-2);
};
const cryptoFloat01 = () => crypto.randomBytes(4).readUInt32BE(0) / 4294967296;

function rollDieFair() {
  let b = crypto.randomBytes(1)[0];
  while (b >= 252) b = crypto.randomBytes(1)[0];
  return 1 + (b % 6);
}

function normalizeKenyanPhone(raw) {
  const digits = String(raw || '').replace(/[\s\-+()]/g, '');
  if (/^0(7|1)\d{8}$/.test(digits)) return '254' + digits.slice(1);
  if (/^254(7|1)\d{8}$/.test(digits)) return digits;
  return null;
}

function applyWinCap(rawWin, settings) {
  const cap = Math.max(100, Number(settings.maxWinCap) || 250000);
  return roundKsh(Math.min(cap, Math.max(0, Number(rawWin) || 0)));
}

function getAuthUser(req) {
  const db = getDb();
  const cookies = parseCookies(req);
  const payload = verifyToken(cookies.rx_user, db.admin.sessionSecret);
  if (!payload || payload.role !== 'user' || !payload.username) return null;
  const user = db.users[payload.username];
  return (!user || user.banned) ? null : user;
}

function requireAdmin(req, res, next) {
  const db = getDb();
  const cookies = parseCookies(req);
  const payload = verifyToken(cookies.rx_admin, db.admin.sessionSecret);
  if (!payload || payload.role !== 'admin') {
    return res.status(401).json({ error: 'Admin authentication required.' });
  }
  const role = payload.adminRole || 'super';
  if (role === 'viewer' && !(db.staff || []).some((x) => x.username === payload.username)) {
    return res.status(401).json({ error: 'Viewer session revoked.' });
  }
  req.adminUser = payload.username;
  req.adminRole = role;
  next();
}
function requireSuperAdmin(req, res, next) {
  requireAdmin(req, res, () => {
    if (req.adminRole !== 'super') return res.status(403).json({ error: 'Read-only viewer cannot modify platform.' });
    next();
  });
}

function makePaceProfile() {
  return {
    base: Number((0.068 + cryptoFloat01() * 0.058).toFixed(4)),
    amp: Number((0.52 + cryptoFloat01() * 0.16).toFixed(3)),
    freq: Number((1.15 + cryptoFloat01() * 1.35).toFixed(3)),
    phi: Number((cryptoFloat01() * Math.PI * 2).toFixed(3)),
    rampSec: Number((1.4 + cryptoFloat01() * 1.8).toFixed(2))
  };
}
function multAtElapsed(ms, pace) {
  const p = pace || DEFAULT_PACE;
  const sec = Math.max(0, ms / 1000);
  const ramp = p.base * (0.98 * sec - 0.24 * p.rampSec * (1 - Math.exp(-sec / p.rampSec)));
  const wave = p.base * (p.amp / p.freq) * (Math.cos(p.phi) - Math.cos(p.freq * sec + p.phi));
  return Math.max(1.00, Math.floor(Math.exp(Math.max(0, ramp + wave)) * 100) / 100);
}

function computeCrashPoint(houseEdgePct, managedBoostPct = 0) {
  const edge = Math.min(20, Math.max(1, Number(houseEdgePct) || 4)) / 100;
  let r = cryptoFloat01();
  if (managedBoostPct > 0 && cryptoFloat01() < Math.min(0.9, managedBoostPct / 100)) {
    r = 0.55 + cryptoFloat01() * 0.44;
  }
  if (r < edge) return 1.00;
  const raw = (1 - edge) / (1 - r);
  return Math.max(1.00, Math.min(1000.00, Math.floor(raw * 100) / 100));
}

function findUserByRefCode(db, code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  return Object.values(db.users).find((u) => u.refCode === clean && !u.banned) || null;
}

function publicUserView(db, user) {
  const invited = db.referrals.filter((r) => r.inviter === user.username);
  return {
    username: user.username,
    balance: roundKsh(user.balance),
    refCode: user.refCode,
    referredBy: user.referredBy || null,
    referralEarnings: roundKsh(user.referralEarnings || 0),
    invitedCount: invited.length,
    invitedUsers: invited.slice(-10).reverse().map((r) => ({
      username: r.invitee,
      bonus: r.inviterReward,
      commissionEarned: roundKsh(r.commissionEarned || 0),
      date: r.createdAt
    })),
    sessions: user.sessions || 0,
    totalWagered: roundKsh(user.totalWagered || 0),
    totalWon: roundKsh(user.totalWon || 0)
  };
}

function creditReferralCommission(db, user, amount) {
  const s = db.settings;
  if (!s.referralsEnabled || !user.referredBy) return;
  const inviter = db.users[user.referredBy];
  if (!inviter || inviter.banned) return;
  const pct = Math.max(0, Math.min(20, Number(s.refBetCommissionPct) || 0));
  if (pct <= 0) return;
  const comm = roundKsh(amount * (pct / 100));
  if (comm <= 0) return;
  inviter.balance = roundKsh(inviter.balance + comm);
  inviter.referralEarnings = roundKsh((inviter.referralEarnings || 0) + comm);
  const entry = db.referrals.find((r) => r.inviter === inviter.username && r.invitee === user.username);
  if (entry) entry.commissionEarned = roundKsh((entry.commissionEarned || 0) + comm);
}

function recordRoundEntry(db, entry) {
  db.rounds.push({ ...entry, time: new Date().toISOString() });
  if (db.rounds.length > 250) db.rounds = db.rounds.slice(-250);
}

function getRecentWins(db) {
  return db.rounds
    .filter((r) => r.result === 'won' && r.winAmount > 0 && r.username !== 'LIVE_FEED')
    .slice(-12)
    .reverse()
    .map((r) => ({
      player: maskUsername(r.username),
      game: r.game || 'ROCKET PRO',
      winAmount: roundKsh(r.winAmount),
      mult: r.target || r.crashAt || 1
    }));
}

// --- CONTINUOUS LIVE MULTIPLAYER ENGINE ---
const liveEngine = {
  phase: 'BETTING',
  roundId: crypto.randomBytes(4).toString('hex'),
  phaseStartedAt: Date.now(),
  bettingEndsAt: Date.now() + BETTING_DURATION_MS,
  flightStartedAt: 0,
  crashAt: 1.00,
  pace: makePaceProfile(),
  activeBets: new Map(),
  queuedBets: new Map()
};

function settleRocketBet(bet, won, exitMult, crashPoint) {
  if (!bet || bet.settled) return;
  bet.settled = true;
  const db = getDb();
  const user = db.users[bet.username];
  if (!user) return;
  let winAmount = 0;
  let result = 'lost';
  if (won) {
    result = 'won';
    const clampedMult = Math.max(1.01, Math.min(crashPoint, Number(exitMult)));
    winAmount = applyWinCap(bet.amount * clampedMult, db.settings);
    user.balance = roundKsh(user.balance + winAmount);
    user.totalWon = roundKsh((user.totalWon || 0) + winAmount);
    user.losses = 0;
    bet.cashedOutAt = clampedMult;
  } else {
    user.losses = (user.losses || 0) + 1;
  }
  bet.result = result;
  bet.winAmount = winAmount;
  creditReferralCommission(db, user, bet.amount);
  recordRoundEntry(db, {
    id: `${liveEngine.roundId}-${bet.slot}`,
    game: 'ROCKET PRO',
    username: user.username,
    slot: bet.slot,
    amount: bet.amount,
    target: bet.cashedOutAt || bet.autoCashout || null,
    crashAt: crashPoint,
    result,
    winAmount
  });
  saveStore();
}

function startBettingPhase() {
  const now = Date.now();
  liveEngine.phase = 'BETTING';
  liveEngine.roundId = crypto.randomBytes(4).toString('hex');
  liveEngine.phaseStartedAt = now;
  liveEngine.bettingEndsAt = now + BETTING_DURATION_MS;
  liveEngine.flightStartedAt = 0;
  liveEngine.crashAt = 1.00;
  liveEngine.activeBets.clear();
  for (const [key, qBet] of liveEngine.queuedBets.entries()) {
    liveEngine.activeBets.set(key, { ...qBet, roundId: liveEngine.roundId });
  }
  liveEngine.queuedBets.clear();
}

function startFlyingPhase() {
  const db = getDb();
  liveEngine.phase = 'FLYING';
  liveEngine.flightStartedAt = Date.now();
  liveEngine.phaseStartedAt = liveEngine.flightStartedAt;
  liveEngine.pace = makePaceProfile();

  // Only apply managed boost if ALL active bets in this round are managed accounts (fairness guarantee for regular users)
  let managedBoost = 0;
  if (liveEngine.activeBets.size > 0) {
    const players = Array.from(liveEngine.activeBets.values()).map((b) => db.users[b.username]).filter(Boolean);
    if (players.length > 0 && players.every((u) => u.isManaged && Number(u.managedWinBoostPct) > 0)) {
      managedBoost = Math.min(...players.map((u) => Number(u.managedWinBoostPct) || 0));
    }
  }
  if (liveEngine.nextCrashOverride >= 1) { liveEngine.crashAt = liveEngine.nextCrashOverride; liveEngine.nextCrashOverride = 0; } else { liveEngine.crashAt = computeCrashPoint(db.settings.houseEdgePct, managedBoost); }
}

function finishFlyingPhase() {
  const db = getDb();
  const crashPoint = liveEngine.crashAt;
  liveEngine.phase = 'CRASHED';
  liveEngine.phaseStartedAt = Date.now();
  for (const bet of liveEngine.activeBets.values()) {
    if (!bet.settled) settleRocketBet(bet, false, crashPoint, crashPoint);
  }
  if (liveEngine.activeBets.size === 0) {
    recordRoundEntry(db, {
      id: liveEngine.roundId,
      game: 'ROCKET PRO',
      username: 'LIVE_FEED',
      amount: 0,
      target: null,
      crashAt: crashPoint,
      result: 'preview',
      winAmount: 0
    });
    saveStore();
  }
}

setInterval(() => {
  const now = Date.now();
  if (liveEngine.phase === 'BETTING') {
    if (now >= liveEngine.bettingEndsAt) startFlyingPhase();
  } else if (liveEngine.phase === 'FLYING') {
    const currentMult = multAtElapsed(now - liveEngine.flightStartedAt, liveEngine.pace);
    for (const bet of liveEngine.activeBets.values()) {
      if (!bet.settled && bet.autoCashout && currentMult >= bet.autoCashout && bet.autoCashout <= liveEngine.crashAt) {
        settleRocketBet(bet, true, bet.autoCashout, liveEngine.crashAt);
      }
    }
    if (currentMult >= liveEngine.crashAt) finishFlyingPhase();
  } else if (liveEngine.phase === 'CRASHED') {
    if (now - liveEngine.phaseStartedAt >= CRASH_PAUSE_MS) startBettingPhase();
  }
}, 80);

// --- BRANDED REFERRAL LANDING ROUTE ---
app.get('/r/:code', (req, res) => {
  const db = getDb();
  const s = db.settings;
  const code = String(req.params.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
  const inviter = findUserByRefCode(db, code);
  if (inviter && s.referralsEnabled) {
    res.cookie('rx_ref', code, { maxAge: 7 * 24 * 3600 * 1000, path: '/', sameSite: 'lax' });
  }
  const brand = escapeHtml(s.brandName || 'ROCKET PRO');
  const title = escapeHtml(s.referralHeadline || `VIP Invite to ${s.brandName}`);
  const desc = escapeHtml(s.referralSubtext || 'Join via this official invite link for instant KSH welcome credits.');
  const bonus = Number(s.refSignupBonus || 0);
  const accent = /^#[0-9a-fA-F]{6}$/.test(s.accentColor || '') ? s.accentColor : '#e51b24';
  const gold = /^#[0-9a-fA-F]{6}$/.test(s.goldColor || '') ? s.goldColor : '#ffd400';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${brand} — ${title}</title>
<meta property="og:title" content="${brand} — ${title}">
<meta property="og:description" content="${desc}">
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:radial-gradient(circle at top,#24121b,#121622 65%);color:#fff;padding:18px}
  .card{max-width:440px;width:100%;background:#191f2e;border:1px solid #2b344d;border-radius:16px;padding:24px;text-align:center;box-shadow:0 18px 40px rgba(0,0,0,.45)}
  .tag{display:inline-block;padding:4px 10px;border-radius:99px;background:${accent};font-size:12px;font-weight:800;letter-spacing:.8px}
  h1{margin:14px 0 8px;font-size:1.5rem;color:${gold}}
  p{color:#c2c7d8;line-height:1.5;font-size:.95rem}
  .bonus{margin:16px 0;padding:12px;border-radius:10px;background:#101522;border:1px dashed ${gold};font-weight:800;color:${gold}}
  a.cta{display:block;padding:13px 18px;border-radius:10px;background:${gold};color:#111;font-weight:900;text-decoration:none;font-size:1rem}
</style></head><body>
<div class="card">
  <div class="tag">${brand}</div>
  <h1>${title}</h1>
  <p>${desc}</p>
  <div class="bonus">${inviter ? `Invited by ${escapeHtml(inviter.username)} • +KSH ${bonus} Welcome Bonus` : 'Invalid or expired invite code — join directly!'}</div>
  <a class="cta" href="/?ref=${encodeURIComponent(code)}">Claim Invite &amp; Play</a>
  <p style="margin:12px 0 0;font-size:11px;color:#98a4bd;line-height:1.4;">Strict Policy: Referral bonus credits are strictly for playing games only and cannot be withdrawn.</p>
</div></body></html>`);
});

// --- PUBLIC CONFIG, PROMO & REFERRAL LOOKUP ---
app.get('/api/config', (req, res) => {
  const db = getDb();
  const s = db.settings;
  res.json({
    brandName: s.brandName,
    brandTagline: s.brandTagline,
    currency: 'KSH',
    heroHeadline: s.heroHeadline || 'Multiply Your Stake Up To 1000x!',
    heroSubtext: s.heroSubtext || 'Play ROCKET PRO Crash, Spin & Win, Six Dice, and Mystery Mines in KSH.',
    operatorName: s.operatorName,
    supportEmail: s.supportEmail,
    licenseNotice: s.licenseNotice,
    minAge: Number(s.minAge || 18),
    referralHeadline: s.referralHeadline,
    referralSubtext: s.referralSubtext,
    accentColor: s.accentColor,
    goldColor: s.goldColor || '#ffd400',
    referralsEnabled: Boolean(s.referralsEnabled),
    refSignupBonus: Number(s.refSignupBonus || 0),
    refInviterReward: Number(s.refInviterReward || 0),
    refBetCommissionPct: Number(s.refBetCommissionPct || 0),
    minBet: Number(s.minBet || 10),
    maxBet: Number(s.maxBet || 25000),
    maxWinCap: Number(s.maxWinCap || 250000),
    gamesEnabled: s.gamesEnabled || { rocket: true, wheel: true, dice: true, mines: true },
    maintenanceMode: Boolean(s.maintenanceMode),
    maintenanceMessage: s.maintenanceMessage || 'Scheduled platform maintenance in progress.',
    heroCtaText: s.heroCtaText || 'Join & Claim Bonus',
    lobbySectionTitle: s.lobbySectionTitle || 'Popular & Exclusive Games',
    consentRequired: s.consentRequired !== false,
    consentTitle: s.consentTitle || '18+ Responsible Play & Privacy Consent',
    consentBody: s.consentBody || 'You must be 18+ years old to access KSH games and M-Pesa wallet features.',
    promoMessages: Array.isArray(s.promoMessages) ? s.promoMessages : [],
    recentCrashes: db.rounds.filter((r) => (r.game || 'ROCKET PRO') === 'ROCKET PRO').slice(-18).reverse().map((r) => r.crashAt),
    recentWins: getRecentWins(db)
  });
});

app.get('/api/promo', (req, res) => {
  const list = getDb().settings.promoMessages || [];
  res.json({ message: list.length ? list[Math.floor(Math.random() * list.length)] : 'Welcome to ROCKET PRO.' });
});

app.get('/api/ref/:code', (req, res) => {
  const db = getDb();
  const s = db.settings;
  const code = String(req.params.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
  const inviter = findUserByRefCode(db, code);
  res.json({
    valid: Boolean(inviter && s.referralsEnabled),
    code,
    inviter: inviter ? inviter.username : null,
    brandName: s.brandName,
    referralHeadline: s.referralHeadline,
    referralSubtext: s.referralSubtext,
    refSignupBonus: Number(s.refSignupBonus || 0),
    referralsEnabled: Boolean(s.referralsEnabled)
  });
});

// --- LIVE SESSION STATE & 2-SLOT ROCKET BETTING ---
app.get('/api/live/state', (req, res) => {
  const db = getDb();
  const now = Date.now();
  const user = getAuthUser(req);

  const mult = liveEngine.phase === 'FLYING'
    ? multAtElapsed(now - liveEngine.flightStartedAt, liveEngine.pace)
    : (liveEngine.phase === 'CRASHED' ? liveEngine.crashAt : 1.00);

  const countdownMs = liveEngine.phase === 'BETTING' ? Math.max(0, liveEngine.bettingEndsAt - now) : 0;

  let slots = { 1: null, 2: null };
  let balance = null;
  if (user) {
    balance = roundKsh(user.balance);
    for (const sNum of [1, 2]) {
      const k = `${user.username}:${sNum}`;
      const a = liveEngine.activeBets.get(k);
      const q = liveEngine.queuedBets.get(k);
      if (a) {
        slots[sNum] = {
          state: a.settled ? (a.result === 'won' ? 'won' : 'lost') : 'active',
          amount: a.amount,
          autoCashout: a.autoCashout || 0,
          cashedOutAt: a.cashedOutAt || null,
          winAmount: a.winAmount || 0
        };
      } else if (q) {
        slots[sNum] = { state: 'queued', amount: q.amount, autoCashout: q.autoCashout || 0 };
      }
    }
  }

  const liveBets = Array.from(liveEngine.activeBets.values()).slice(0, 20).map((b) => ({
    player: maskUsername(b.username), amount: b.amount,
    state: b.settled ? (b.result === 'won' ? 'won' : 'lost') : 'active',
    cashedOutAt: b.cashedOutAt || null, winAmount: b.winAmount || 0
  }));
  res.json({
    phase: liveEngine.phase, roundId: liveEngine.roundId, mult,
    crashAt: liveEngine.phase === 'CRASHED' ? liveEngine.crashAt : null,
    elapsedMs: liveEngine.phase === 'FLYING' ? Math.max(0, now - liveEngine.flightStartedAt) : 0,
    countdownMs, pace: liveEngine.pace,
    recentCrashes: db.rounds.filter((r) => (r.game || 'ROCKET PRO') === 'ROCKET PRO').slice(-18).reverse().map((r) => r.crashAt),
    recentWins: getRecentWins(db), liveBets, balance, slots
  });
});

app.post('/api/live/bet', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in to place a bet.' });
  const db = getDb();
  const s = db.settings;
  if (s.gamesEnabled && s.gamesEnabled.rocket === false) {
    return res.status(403).json({ error: 'ROCKET PRO is currently paused by operator.' });
  }
  const slot = Number((req.body && req.body.slot) || 1);
  if (slot !== 1 && slot !== 2) return res.status(400).json({ error: 'Invalid bet slot.' });

  const amount = roundKsh((req.body && req.body.amount) || 0);
  const autoRaw = req.body && req.body.autoCashout ? Number(req.body.autoCashout) : 0;
  const autoCashout = (Number.isFinite(autoRaw) && autoRaw >= 1.05 && autoRaw <= 1000) ? roundKsh(autoRaw) : 0;

  if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) {
    return res.status(400).json({ error: `Stake must be between KSH ${s.minBet} and KSH ${s.maxBet}.` });
  }
  const key = `${user.username}:${slot}`;
  const isBetting = liveEngine.phase === 'BETTING';
  if (isBetting && liveEngine.activeBets.has(key)) return res.status(400).json({ error: `Bet ${slot} is already active.` });
  if (!isBetting && liveEngine.queuedBets.has(key)) return res.status(400).json({ error: `Bet ${slot} is already queued.` });
  if (user.balance < amount) return res.status(400).json({ error: 'Insufficient KSH balance.' });

  user.balance = roundKsh(user.balance - amount);
  user.sessions = (user.sessions || 0) + 1;
  user.totalWagered = roundKsh((user.totalWagered || 0) + amount);
  saveStore();

  const betObj = { username: user.username, slot, amount, autoCashout, settled: false, result: null, cashedOutAt: null, winAmount: 0 };
  if (isBetting) liveEngine.activeBets.set(key, { ...betObj, roundId: liveEngine.roundId });
  else liveEngine.queuedBets.set(key, betObj);

  res.json({ ok: true, queued: !isBetting, slot, balance: user.balance });
});

app.post('/api/live/cancel', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const slot = Number((req.body && req.body.slot) || 1);
  if (slot !== 1 && slot !== 2) return res.status(400).json({ error: 'Invalid slot.' });
  const key = `${user.username}:${slot}`;

  let refunded = 0;
  if (liveEngine.phase === 'BETTING' && liveEngine.activeBets.has(key)) {
    const bet = liveEngine.activeBets.get(key);
    if (!bet.settled) {
      refunded = bet.amount;
      liveEngine.activeBets.delete(key);
    }
  } else if (liveEngine.queuedBets.has(key)) {
    refunded = liveEngine.queuedBets.get(key).amount;
    liveEngine.queuedBets.delete(key);
  }
  if (!refunded) return res.status(400).json({ error: 'No cancellable bet in this slot.' });

  user.balance = roundKsh(user.balance + refunded);
  user.totalWagered = Math.max(0, roundKsh((user.totalWagered || 0) - refunded));
  saveStore();
  res.json({ ok: true, balance: user.balance });
});

app.post('/api/live/cashout', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const slot = Number((req.body && req.body.slot) || 1);
  if (slot !== 1 && slot !== 2) return res.status(400).json({ error: 'Invalid slot.' });
  if (liveEngine.phase !== 'FLYING') return res.status(400).json({ error: 'Rocket is not airborne.' });

  const key = `${user.username}:${slot}`;
  const bet = liveEngine.activeBets.get(key);
  if (!bet || bet.settled) return res.status(400).json({ error: 'No active flight bet in this slot.' });

  const currentMult = multAtElapsed(Date.now() - liveEngine.flightStartedAt, liveEngine.pace);
  if (currentMult >= liveEngine.crashAt) {
    settleRocketBet(bet, false, liveEngine.crashAt, liveEngine.crashAt);
    return res.json({ ok: false, result: 'lost', crashAt: liveEngine.crashAt, balance: user.balance });
  }
  settleRocketBet(bet, true, Math.max(1.01, currentMult), liveEngine.crashAt);
  res.json({ ok: true, result: 'won', slot, cashedOutAt: bet.cashedOutAt, winAmount: bet.winAmount, balance: user.balance });
});

// --- GAME 2: SPIN & WIN ---
const WHEEL_SEGMENTS = [
  { label: '0x', mult: 0, weight: 32, color: '#262c3f' },
  { label: '1.5x', mult: 1.5, weight: 16, color: '#1b6ca8' },
  { label: '0.5x', mult: 0.5, weight: 20, color: '#3b4259' },
  { label: '2x', mult: 2.0, weight: 12, color: '#00a86b' },
  { label: '1.2x', mult: 1.2, weight: 11, color: '#533483' },
  { label: '3x', mult: 3.0, weight: 5, color: '#e51b24' },
  { label: '5x', mult: 5.0, weight: 3, color: '#ff8c1a' },
  { label: '10x', mult: 10.0, weight: 1, color: '#ffd400' }
];

app.post('/api/games/wheel', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to spin.' });
  const db = getDb();
  const s = db.settings;
  if (s.gamesEnabled && s.gamesEnabled.wheel === false) return res.status(403).json({ error: 'Spin & Win is currently paused.' });

  const amount = roundKsh((req.body && req.body.amount) || 0);
  if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) {
    return res.status(400).json({ error: `Stake must be between KSH ${s.minBet} and KSH ${s.maxBet}.` });
  }
  if (user.balance < amount) return res.status(400).json({ error: 'Insufficient KSH balance.' });

  user.balance = roundKsh(user.balance - amount);
  user.sessions = (user.sessions || 0) + 1;
  user.totalWagered = roundKsh((user.totalWagered || 0) + amount);

  const edgeFactor = Math.max(0.75, 1 - (Number(s.houseEdgePct || 4) - 4) * 0.015);
  const boost = (user.isManaged && Number(user.managedWinBoostPct) > 0) ? (1 + Number(user.managedWinBoostPct) / 25) : 1;
  const weights = WHEEL_SEGMENTS.map((seg) => (seg.mult >= 1.2 ? seg.weight * edgeFactor * boost : (seg.mult > 0 ? seg.weight * edgeFactor : seg.weight)));
  const totalW = weights.reduce((a, b) => a + b, 0);
  let pick = cryptoFloat01() * totalW;
  let idx = 0;
  for (let i = 0; i < weights.length; i++) {
    pick -= weights[i];
    if (pick <= 0) { idx = i; break; }
  }

  const seg = WHEEL_SEGMENTS[idx];
  const winAmount = seg.mult > 0 ? applyWinCap(amount * seg.mult, s) : 0;
  const result = winAmount > 0 ? 'won' : 'lost';
  if (winAmount > 0) {
    user.balance = roundKsh(user.balance + winAmount);
    user.totalWon = roundKsh((user.totalWon || 0) + winAmount);
  }
  creditReferralCommission(db, user, amount);
  recordRoundEntry(db, { id: crypto.randomBytes(4).toString('hex'), game: 'Spin & Win', username: user.username, amount, target: seg.mult, crashAt: seg.mult, result, winAmount });
  saveStore();
  res.json({ ok: true, segmentIndex: idx, label: seg.label, mult: seg.mult, result, winAmount, balance: user.balance });
});

// --- GAME 3: SIX DICE ---
app.post('/api/games/dice', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to roll.' });
  const db = getDb();
  const s = db.settings;
  if (s.gamesEnabled && s.gamesEnabled.dice === false) return res.status(403).json({ error: 'Six Dice is currently paused.' });

  const amount = roundKsh((req.body && req.body.amount) || 0);
  const mode = String((req.body && req.body.mode) || 'over7');
  if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) {
    return res.status(400).json({ error: `Stake must be between KSH ${s.minBet} and KSH ${s.maxBet}.` });
  }
  if (!['under7', 'seven', 'over7'].includes(mode)) return res.status(400).json({ error: 'Choose Under 7, Exact 7, or Over 7.' });
  if (user.balance < amount) return res.status(400).json({ error: 'Insufficient KSH balance.' });

  user.balance = roundKsh(user.balance - amount);
  user.sessions = (user.sessions || 0) + 1;
  user.totalWagered = roundKsh((user.totalWagered || 0) + amount);

  let d1 = rollDieFair();
  let d2 = rollDieFair();
  if (user.isManaged && Number(user.managedWinBoostPct) > 0 && cryptoFloat01() < Math.min(0.9, Number(user.managedWinBoostPct) / 100)) {
    const winningPairs = [];
    for (let a = 1; a <= 6; a++) {
      for (let b = 1; b <= 6; b++) {
        const sm = a + b;
        if ((mode === 'under7' && sm < 7) || (mode === 'over7' && sm > 7) || (mode === 'seven' && sm === 7)) winningPairs.push([a, b]);
      }
    }
    const chosen = winningPairs[Math.floor(cryptoFloat01() * winningPairs.length)];
    d1 = chosen[0];
    d2 = chosen[1];
  }

  const sum = d1 + d2;
  const edge = Math.min(20, Math.max(1, Number(s.houseEdgePct) || 4)) / 100;
  const prob = mode === 'seven' ? (6 / 36) : (15 / 36);
  const won = mode === 'under7' ? sum < 7 : (mode === 'over7' ? sum > 7 : sum === 7);
  const mult = Math.max(1.1, Math.floor(((1 - edge) / prob) * 100) / 100);
  const winAmount = won ? applyWinCap(amount * mult, s) : 0;
  const result = won ? 'won' : 'lost';
  if (winAmount > 0) {
    user.balance = roundKsh(user.balance + winAmount);
    user.totalWon = roundKsh((user.totalWon || 0) + winAmount);
  }
  creditReferralCommission(db, user, amount);
  recordRoundEntry(db, { id: crypto.randomBytes(4).toString('hex'), game: 'Six Dice', username: user.username, amount, target: mult, crashAt: sum, result, winAmount });
  saveStore();
  res.json({ ok: true, d1, d2, sum, mode, mult, result, winAmount, balance: user.balance });
});

// --- GAME 4: MYSTERY MINES ---
const activeMines = new Map();

function calcMinesMult(picks, minesCount, houseEdgePct) {
  if (picks <= 0) return 1.00;
  const edge = Math.min(20, Math.max(1, Number(houseEdgePct) || 4)) / 100;
  let mult = 1;
  for (let i = 0; i < picks; i++) mult *= (25 - i) / (25 - minesCount - i);
  return Math.max(1.01, Math.floor(mult * (1 - edge) * 100) / 100);
}

app.post('/api/games/mines/start', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to play Mystery Mines.' });
  const db = getDb();
  const s = db.settings;
  if (s.gamesEnabled && s.gamesEnabled.mines === false) return res.status(403).json({ error: 'Mystery Mines is currently paused.' });
  if (activeMines.has(user.username)) return res.status(400).json({ error: 'Finish or cash out your active Mystery Mines grid first.' });

  const amount = roundKsh((req.body && req.body.amount) || 0);
  const minesCount = Math.min(20, Math.max(1, Math.floor(Number((req.body && req.body.minesCount) || 5))));
  if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) {
    return res.status(400).json({ error: `Stake must be between KSH ${s.minBet} and KSH ${s.maxBet}.` });
  }
  if (user.balance < amount) return res.status(400).json({ error: 'Insufficient KSH balance.' });

  user.balance = roundKsh(user.balance - amount);
  user.sessions = (user.sessions || 0) + 1;
  user.totalWagered = roundKsh((user.totalWagered || 0) + amount);
  saveStore();

  const cells = Array.from({ length: 25 }, (_, i) => i);
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(cryptoFloat01() * (i + 1));
    [cells[i], cells[j]] = [cells[j], cells[i]];
  }
  activeMines.set(user.username, { id: crypto.randomBytes(4).toString('hex'), amount, minesCount, mines: new Set(cells.slice(0, minesCount)), opened: [] });
  res.json({ ok: true, minesCount, amount, balance: user.balance });
});

app.post('/api/games/mines/pick', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const session = activeMines.get(user.username);
  if (!session) return res.status(400).json({ error: 'No active Mystery Mines game.' });

  const idx = Math.floor(Number((req.body && req.body.index) ?? -1));
  if (idx < 0 || idx >= 25 || session.opened.includes(idx)) return res.status(400).json({ error: 'Invalid tile.' });

  const db = getDb();
  const s = db.settings;

  // Managed account shield if configured
  if (session.mines.has(idx) && user.isManaged && Number(user.managedWinBoostPct) > 0 && cryptoFloat01() < Math.min(0.9, Number(user.managedWinBoostPct) / 100)) {
    const swapIdx = Array.from({ length: 25 }, (_, i) => i).find((i) => i !== idx && !session.mines.has(i) && !session.opened.includes(i));
    if (swapIdx !== undefined) {
      session.mines.delete(idx);
      session.mines.add(swapIdx);
    }
  }

  if (session.mines.has(idx)) {
    const minePositions = Array.from(session.mines);
    activeMines.delete(user.username);
    creditReferralCommission(db, user, session.amount);
    recordRoundEntry(db, { id: session.id, game: 'Mystery Mines', username: user.username, amount: session.amount, target: session.opened.length, crashAt: 0, result: 'lost', winAmount: 0 });
    saveStore();
    return res.json({ ok: true, boom: true, index: idx, mines: minePositions, balance: user.balance });
  }

  session.opened.push(idx);
  const mult = calcMinesMult(session.opened.length, session.minesCount, s.houseEdgePct);
  const currentPayout = applyWinCap(session.amount * mult, s);
  const maxSafe = 25 - session.minesCount;
  if (session.opened.length >= maxSafe) {
    const minePositions = Array.from(session.mines);
    activeMines.delete(user.username);
    user.balance = roundKsh(user.balance + currentPayout);
    user.totalWon = roundKsh((user.totalWon || 0) + currentPayout);
    creditReferralCommission(db, user, session.amount);
    recordRoundEntry(db, { id: session.id, game: 'Mystery Mines', username: user.username, amount: session.amount, target: mult, crashAt: mult, result: 'won', winAmount: currentPayout });
    saveStore();
    return res.json({ ok: true, boom: false, clearedAll: true, index: idx, mult, winAmount: currentPayout, mines: minePositions, balance: user.balance });
  }
  const nextMult = calcMinesMult(session.opened.length + 1, session.minesCount, s.houseEdgePct);
  res.json({ ok: true, boom: false, index: idx, mult, nextMult, currentPayout, opened: session.opened });
});

app.post('/api/games/mines/cashout', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const session = activeMines.get(user.username);
  if (!session || session.opened.length === 0) return res.status(400).json({ error: 'Open at least 1 safe tile before cashing out.' });
  const db = getDb();
  const s = db.settings;
  const mult = calcMinesMult(session.opened.length, session.minesCount, s.houseEdgePct);
  const winAmount = applyWinCap(session.amount * mult, s);
  const minePositions = Array.from(session.mines);
  activeMines.delete(user.username);
  user.balance = roundKsh(user.balance + winAmount);
  user.totalWon = roundKsh((user.totalWon || 0) + winAmount);
  creditReferralCommission(db, user, session.amount);
  recordRoundEntry(db, { id: session.id, game: 'Mystery Mines', username: user.username, amount: session.amount, target: mult, crashAt: mult, result: 'won', winAmount });
  saveStore();
  res.json({ ok: true, mult, winAmount, mines: minePositions, balance: user.balance });
});

app.get('/api/my-bets', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to view your bet history.' });
  const bets = getDb().rounds.filter((r) => r.username === user.username).slice(-25).reverse();
  res.json({ ok: true, bets });
});

// --- PLAYER AUTH ---
app.post('/api/register', (req, res) => {
  const ip = req.ip || 'local';
  if (isRateLimited('reg:' + ip, 15, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many signups. Wait a few minutes.' });
  const db = getDb();
  const s = db.settings;
  const username = sanitizeUsername(req.body && req.body.username);
  const password = String((req.body && req.body.password) || '');
  if (username.length < 3) return res.status(400).json({ error: 'Username must be 3-20 letters, numbers, or underscores.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (db.users[username]) return res.status(409).json({ error: 'That username is already taken.' });

  const cookies = parseCookies(req);
  const rawCode = (req.body && req.body.refCode) || cookies.rx_ref || '';
  const cleanCode = String(rawCode).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
  const inviter = s.referralsEnabled ? findUserByRefCode(db, cleanCode) : null;

  let startBalance = 0;
  if (inviter && inviter.username !== username) {
    const signupBonus = Math.max(0, Number(s.refSignupBonus || 0));
    const inviterReward = Math.max(0, Number(s.refInviterReward || 0));
    startBalance = roundKsh(signupBonus);
    inviter.balance = roundKsh(inviter.balance + inviterReward);
    inviter.referralEarnings = roundKsh((inviter.referralEarnings || 0) + inviterReward);
    db.referrals.push({ inviter: inviter.username, invitee: username, code: inviter.refCode, inviterReward, signupBonus, commissionEarned: 0, createdAt: new Date().toISOString() });
  }

  let refCode = makeRefCode(username);
  while (findUserByRefCode(db, refCode)) refCode = makeRefCode(username);

  const user = {
    username, passwordHash: hashPassword(password), balance: startBalance, refCode,
    referredBy: inviter ? inviter.username : null, referralEarnings: 0, sessions: 0,
    losses: 0, totalWagered: 0, totalWon: 0, banned: false, isManaged: false, managedWinBoostPct: 0,
    createdAt: new Date().toISOString()
  };
  db.users[username] = user;
  saveStore();
  setAuthCookie(res, 'rx_user', signToken({ role: 'user', username }, db.admin.sessionSecret), 7 * 24 * 3600, req.secure);
  res.status(201).json({ ok: true, user: publicUserView(db, user) });
});

app.post('/api/login', (req, res) => {
  const ip = req.ip || 'local';
  if (isRateLimited('login:' + ip, 25, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many login attempts. Wait a few minutes.' });
  const db = getDb();
  const username = sanitizeUsername(req.body && req.body.username);
  const password = String((req.body && req.body.password) || '');
  const user = db.users[username];
  if (!user || !verifyPassword(password, user.passwordHash)) return res.status(401).json({ error: 'Invalid username or password.' });
  if (user.banned) return res.status(403).json({ error: 'This account is suspended.' });
  setAuthCookie(res, 'rx_user', signToken({ role: 'user', username }, db.admin.sessionSecret), 7 * 24 * 3600, req.secure);
  res.json({ ok: true, user: publicUserView(db, user) });
});

app.post('/api/logout', (req, res) => { clearAuthCookie(res, 'rx_user'); res.json({ ok: true }); });

app.post('/api/auth/change-password', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in first.' });
  const current = String((req.body && req.body.currentPassword) || '');
  const nextPass = String((req.body && req.body.newPassword) || '');
  if (!verifyPassword(current, user.passwordHash)) return res.status(401).json({ error: 'Current password is incorrect.' });
  if (nextPass.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  user.passwordHash = hashPassword(nextPass);
  saveStore();
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  res.json({ ok: true, user: publicUserView(getDb(), user) });
});

// --- PAYHERO KENYA STK DEPOSIT & MANUAL WITHDRAWAL QUEUE ---
function getPayheroConfig(db) {
  const stored = db.payhero || {};
  let rawToken = (process.env.PAYHERO_AUTH_TOKEN || stored.authToken || '').trim();
  if (rawToken && !/^Basic\s+/i.test(rawToken)) {
    rawToken = rawToken.includes(':') ? 'Basic ' + Buffer.from(rawToken, 'utf8').toString('base64') : 'Basic ' + rawToken;
  }
  return {
    authHeader: rawToken,
    channelId: Number(process.env.PAYHERO_CHANNEL_ID || stored.channelId || 0),
    callbackSecret: (process.env.PAYHERO_CALLBACK_SECRET || stored.callbackSecret || '').trim(),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || stored.publicBaseUrl || '').trim().replace(/\/+$/, '')
  };
}

function finalizeDepositSuccess(db, tx, mpesaRef = '') {
  if (!tx || tx.credited) return false;
  const user = db.users[tx.username];
  if (!user) return false;
  tx.status = 'SUCCESS';
  tx.credited = true;
  tx.mpesaRef = cleanText(mpesaRef, 40) || tx.mpesaRef || '';
  tx.completedAt = new Date().toISOString();
  user.balance = roundKsh(user.balance + tx.amount);
  saveStore();
  return true;
}

async function queryPayheroStatus(cfg, reference) {
  if (!cfg.authHeader || !reference) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(`https://backend.payhero.co.ke/api/v2/transaction-status?reference=${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: { Authorization: cfg.authHeader, Accept: 'application/json' },
      signal: ctrl.signal
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/wallet/deposit/stk', async (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in to deposit.' });
  if (isRateLimited('stk:' + user.username, 6, 3 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many STK requests. Please wait a minute.' });
  }
  const db = getDb();
  const cfg = getPayheroConfig(db);
  if (!cfg.authHeader || !cfg.channelId) {
    return res.status(503).json({ error: 'M-Pesa Express checkout is temporarily unavailable.' });
  }

  const phone = normalizeKenyanPhone(req.body && req.body.phoneNumber);
  const amount = Math.floor(Number((req.body && req.body.amount) || 0));
  if (!phone) return res.status(400).json({ error: 'Enter a valid Kenyan phone number (07XXXXXXXX or 2547XXXXXXXX).' });
  if (!Number.isFinite(amount) || amount < 10 || amount > 150000) {
    return res.status(400).json({ error: 'Deposit must be between KSH 10 and KSH 150,000.' });
  }

  const externalReference = 'RKP-' + crypto.randomBytes(5).toString('hex').toUpperCase();
  const origin = cfg.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
  const callbackUrl = cfg.callbackSecret
    ? `${origin}/api/webhooks/payhero?secret=${encodeURIComponent(cfg.callbackSecret)}`
    : `${origin}/api/webhooks/payhero`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const phRes = await fetch('https://backend.payhero.co.ke/api/v2/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: cfg.authHeader },
      body: JSON.stringify({
        amount,
        phone_number: phone,
        channel_id: cfg.channelId,
        provider: 'm-pesa',
        external_reference: externalReference,
        customer_name: user.username,
        callback_url: callbackUrl
      }),
      signal: ctrl.signal
    });
    const phData = await phRes.json().catch(() => ({}));
    if (!phRes.ok || phData.success === false) {
      const rawErr = String(phData.message || phData.error_message || '');
      return res.status(502).json({ error: (rawErr && !/payhero/i.test(rawErr)) ? rawErr : 'M-Pesa STK push failed. Check phone or try again.' });
    }

    const tx = {
      externalReference,
      payheroReference: cleanText(phData.reference || phData.CheckoutRequestID || externalReference, 80),
      username: user.username,
      phoneNumber: phone,
      amount,
      status: 'PENDING',
      credited: false,
      mpesaRef: '',
      createdAt: new Date().toISOString()
    };
    db.deposits.push(tx);
    if (db.deposits.length > 300) db.deposits = db.deposits.slice(-300);
    saveStore();
    res.json({ ok: true, reference: externalReference, phoneNumber: phone, amount, message: 'STK Prompt sent! Enter your M-Pesa PIN on your phone.' });
  } catch (err) {
    res.status(504).json({ error: 'Unable to reach M-Pesa checkout. Try again shortly.' });
  } finally {
    clearTimeout(timer);
  }
});

app.get('/api/wallet/deposit/status', async (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in required.' });
  const db = getDb();
  const ref = cleanText(req.query && req.query.ref, 60);
  const tx = db.deposits.find((d) => d.externalReference === ref && d.username === user.username);
  if (!tx) return res.status(404).json({ error: 'Deposit transaction not found.' });

  if (tx.status === 'PENDING' && !tx.credited) {
    const cfg = getPayheroConfig(db);
    const statusData = await queryPayheroStatus(cfg, tx.payheroReference || tx.externalReference);
    if (statusData) {
      const st = String(statusData.status || '').toUpperCase();
      if (st === 'SUCCESS') {
        finalizeDepositSuccess(db, tx, statusData.provider_reference || statusData.third_party_reference);
      } else if (st === 'FAILED') {
        tx.status = 'FAILED';
        saveStore();
      }
    }
  }
  res.json({ ok: true, status: tx.status, credited: tx.credited, amount: tx.amount, mpesaRef: tx.mpesaRef, balance: roundKsh(user.balance) });
});

app.post('/api/webhooks/payhero', async (req, res) => {
  const db = getDb();
  const cfg = getPayheroConfig(db);
  if (cfg.callbackSecret) {
    const supplied = String((req.query && req.query.secret) || req.get('x-webhook-secret') || '');
    const a = Buffer.from(supplied);
    const b = Buffer.from(cfg.callbackSecret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ error: 'Invalid webhook secret.' });
    }
  }

  const body = req.body || {};
  const r = body.response || {};
  const extRef = cleanText(r.User_Reference || r.external_reference || body.external_reference, 60);
  const tx = db.deposits.find((d) => d.externalReference === extRef);
  if (!tx) return res.status(200).json({ ok: true, ignored: true });
  if (tx.credited) return res.status(200).json({ ok: true, alreadyProcessed: true });

  if (body.status === true) {
    // Re-verify directly with PayHero API when possible so spoofed webhooks can never mint money
    const verified = await queryPayheroStatus(cfg, tx.payheroReference || tx.externalReference);
    const verifiedOk = verified ? String(verified.status || '').toUpperCase() === 'SUCCESS' : Boolean(cfg.callbackSecret);
    const paidAmount = Number(r.Amount || tx.amount);
    if (verifiedOk && paidAmount >= tx.amount) {
      finalizeDepositSuccess(db, tx, r.MPESA_Reference || r.Transaction_Reference || (verified && verified.provider_reference));
    }
  } else if (body.status === false && tx.status === 'PENDING') {
    tx.status = 'FAILED';
    saveStore();
  }
  res.status(200).json({ ok: true });
});

// Manual Withdrawal Request (NOT wired to PayHero — queued for Admin manual payout)
app.post('/api/wallet/withdraw', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in to withdraw.' });
  if (isRateLimited('wd:' + user.username, 6, 5 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many withdrawal requests. Please wait a few minutes.' });
  }
  const phone = normalizeKenyanPhone(req.body && req.body.phoneNumber);
  const amount = Math.floor(Number((req.body && req.body.amount) || 0));
  if (!phone) return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa number (07XXXXXXXX).' });
  if (!Number.isFinite(amount) || amount < 100 || amount > 150000) {
    return res.status(400).json({ error: 'Withdrawal must be between KSH 100 and KSH 150,000.' });
  }
  if (user.balance < amount) return res.status(400).json({ error: 'Insufficient KSH balance for withdrawal.' });

  const db = getDb();
  user.balance = roundKsh(user.balance - amount);
  const wd = {
    id: 'WD-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
    username: user.username,
    phoneNumber: phone,
    amount,
    status: 'PENDING',
    note: '',
    createdAt: new Date().toISOString()
  };
  db.withdrawals.push(wd);
  if (db.withdrawals.length > 300) db.withdrawals = db.withdrawals.slice(-300);
  saveStore();
  res.json({ ok: true, withdrawal: wd, balance: user.balance });
});

app.get('/api/wallet/history', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in required.' });
  const db = getDb();
  res.json({
    ok: true,
    deposits: db.deposits.filter((d) => d.username === user.username).slice(-12).reverse(),
    withdrawals: db.withdrawals.filter((w) => w.username === user.username).slice(-12).reverse()
  });
});

// --- SECURE ADMIN API FOR rockets.html ---
function ensureSeededViewer(db) {
  if (!Array.isArray(db.staff)) db.staff = [];
  if (!db.admin.viewerSeed2026) {
    if (!db.staff.some((x) => x.username === 'doomday')) {
      db.staff.push({ username: 'doomday', passwordHash: hashPassword('K9#mT7@qL2'), role: 'viewer', createdAt: new Date().toISOString() });
    }
    db.admin.viewerSeed2026 = true;
    saveStore();
  }
}

app.post('/api/admin/login', (req, res) => {
  const ip = req.ip || 'local';
  if (isRateLimited('adm:' + ip, 10, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many admin login attempts. Wait 15 minutes.' });
  const db = getDb();
  ensureSeededViewer(db);
  const username = sanitizeUsername(req.body && req.body.username);
  const password = String((req.body && req.body.password) || '');
  if (!db.admin.passwordHash) return res.status(503).json({ error: 'Admin password not initialized.' });
  let adminRole = null;
  if (username === db.admin.username && verifyPassword(password, db.admin.passwordHash)) {
    adminRole = 'super';
  } else {
    const viewer = (db.staff || []).find((x) => x.username === username);
    if (viewer && verifyPassword(password, viewer.passwordHash)) adminRole = 'viewer';
  }
  if (!adminRole) return res.status(401).json({ error: 'Invalid commander credentials.' });
  setAuthCookie(res, 'rx_admin', signToken({ role: 'admin', adminRole, username }, db.admin.sessionSecret, 12 * 3600 * 1000), 12 * 3600, req.secure);
  res.json({ ok: true, username, adminRole });
});

app.post('/api/admin/logout', (req, res) => { clearAuthCookie(res, 'rx_admin'); res.json({ ok: true }); });

app.get('/api/admin/state', requireAdmin, (req, res) => {
  const db = getDb();
  const usersList = Object.values(db.users).map((u) => ({
    username: u.username,
    balance: roundKsh(u.balance),
    refCode: u.refCode,
    referredBy: u.referredBy || null,
    referralEarnings: roundKsh(u.referralEarnings || 0),
    sessions: u.sessions || 0,
    totalWagered: roundKsh(u.totalWagered || 0),
    totalWon: roundKsh(u.totalWon || 0),
    banned: Boolean(u.banned),
    isManaged: Boolean(u.isManaged),
    managedWinBoostPct: Number(u.managedWinBoostPct || 0),
    createdAt: u.createdAt
  }));
  const totalWagered = usersList.reduce((s, u) => s + u.totalWagered, 0);
  const totalWon = usersList.reduce((s, u) => s + u.totalWon, 0);
  const ph = getPayheroConfig(db);

  ensureSeededViewer(db);
  if (req.adminRole !== 'super') {
    return res.json({
      ok: true,
      adminUsername: req.adminUser,
      adminRole: 'viewer',
      stats: { totalUsers: usersList.length, totalReferrals: db.referrals.length, totalRounds: db.rounds.length, totalWagered: roundKsh(totalWagered), totalWon: roundKsh(totalWon), houseNet: roundKsh(totalWagered - totalWon) },
      users: usersList.map((u) => ({ username: u.username, isManaged: u.isManaged, balance: u.balance, managedWinBoostPct: 0, refCode: u.refCode, totalWagered: u.totalWagered, totalWon: u.totalWon, banned: u.banned })),
      referrals: db.referrals.slice(-40).reverse(),
      rounds: db.rounds.slice(-30).reverse(),
      deposits: db.deposits.slice(-30).reverse(),
      withdrawals: db.withdrawals.slice(-40).reverse()
    });
  }
  res.json({
    ok: true,
    adminUsername: req.adminUser,
    adminRole: 'super',
    staff: (db.staff || []).map((x) => ({ username: x.username, role: x.role, createdAt: x.createdAt })),
    settings: db.settings,
    payheroSummary: {
      configured: Boolean(ph.authHeader && ph.channelId),
      channelId: ph.channelId || '',
      publicBaseUrl: ph.publicBaseUrl || '',
      hasToken: Boolean(ph.authHeader),
      hasSecret: Boolean(ph.callbackSecret)
    },
    liveSummary: {
      phase: liveEngine.phase,
      roundId: liveEngine.roundId,
      mult: liveEngine.phase === 'FLYING' ? multAtElapsed(Date.now() - liveEngine.flightStartedAt, liveEngine.pace) : (liveEngine.phase === 'CRASHED' ? liveEngine.crashAt : 1.00),
      activeBetsCount: liveEngine.activeBets.size,
      queuedBetsCount: liveEngine.queuedBets.size,
      totalStaked: roundKsh(Array.from(liveEngine.activeBets.values()).reduce((acc, b) => acc + Number(b.amount || 0), 0)),
      nextCrashOverride: Number(liveEngine.nextCrashOverride || 0)
    },
    stats: {
      totalUsers: usersList.length,
      totalReferrals: db.referrals.length,
      totalRounds: db.rounds.length,
      totalWagered: roundKsh(totalWagered),
      totalWon: roundKsh(totalWon),
      houseNet: roundKsh(totalWagered - totalWon)
    },
    users: usersList,
    referrals: db.referrals.slice(-40).reverse(),
    rounds: db.rounds.slice(-30).reverse(),
    deposits: db.deposits.slice(-30).reverse(),
    withdrawals: db.withdrawals.slice(-40).reverse()
  });
});

app.put('/api/admin/settings', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const b = req.body || {};
  const s = db.settings;

  if (b.brandName !== undefined) s.brandName = cleanText(b.brandName, 40) || 'ROCKET PRO';
  if (b.brandTagline !== undefined) s.brandTagline = cleanText(b.brandTagline, 90);
  if (b.heroHeadline !== undefined) s.heroHeadline = cleanText(b.heroHeadline, 90);
  if (b.heroSubtext !== undefined) s.heroSubtext = cleanText(b.heroSubtext, 160);
  if (b.operatorName !== undefined) s.operatorName = cleanText(b.operatorName, 80);
  if (b.supportEmail !== undefined) s.supportEmail = cleanText(b.supportEmail, 100);
  if (b.licenseNotice !== undefined) s.licenseNotice = cleanText(b.licenseNotice, 140);
  if (b.minAge !== undefined) s.minAge = Math.max(18, Math.min(25, Number(b.minAge) || 18));
  if (b.referralHeadline !== undefined) s.referralHeadline = cleanText(b.referralHeadline, 100);
  if (b.referralSubtext !== undefined) s.referralSubtext = cleanText(b.referralSubtext, 180);
  if (b.accentColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(b.accentColor).trim())) s.accentColor = String(b.accentColor).trim();
  if (b.goldColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(b.goldColor).trim())) s.goldColor = String(b.goldColor).trim();
  if (b.referralsEnabled !== undefined) s.referralsEnabled = Boolean(b.referralsEnabled);
  if (b.refSignupBonus !== undefined) s.refSignupBonus = Math.max(0, Math.min(100000, Number(b.refSignupBonus) || 0));
  if (b.refInviterReward !== undefined) s.refInviterReward = Math.max(0, Math.min(100000, Number(b.refInviterReward) || 0));
  if (b.refBetCommissionPct !== undefined) s.refBetCommissionPct = Math.max(0, Math.min(20, Number(b.refBetCommissionPct) || 0));
  if (b.houseEdgePct !== undefined) s.houseEdgePct = Math.max(1, Math.min(20, Number(b.houseEdgePct) || 4));
  if (b.minBet !== undefined) s.minBet = Math.max(1, Math.min(10000, Number(b.minBet) || 10));
  if (b.maxBet !== undefined) s.maxBet = Math.max(s.minBet, Math.min(1000000, Number(b.maxBet) || 25000));
  if (b.maxWinCap !== undefined) s.maxWinCap = Math.max(100, Math.min(10000000, Number(b.maxWinCap) || 250000));
  if (b.maintenanceMode !== undefined) s.maintenanceMode = Boolean(b.maintenanceMode);
  if (b.maintenanceMessage !== undefined) s.maintenanceMessage = cleanText(b.maintenanceMessage, 180);
  if (b.heroCtaText !== undefined) s.heroCtaText = cleanText(b.heroCtaText, 40) || 'Join & Claim Bonus';
  if (b.lobbySectionTitle !== undefined) s.lobbySectionTitle = cleanText(b.lobbySectionTitle, 60) || 'Popular & Exclusive Games';
  if (b.consentRequired !== undefined) s.consentRequired = Boolean(b.consentRequired);
  if (b.consentTitle !== undefined) s.consentTitle = cleanText(b.consentTitle, 90);
  if (b.consentBody !== undefined) s.consentBody = cleanText(b.consentBody, 320);
  if (b.gamesEnabled && typeof b.gamesEnabled === 'object') {
    s.gamesEnabled = {
      rocket: b.gamesEnabled.rocket !== false,
      wheel: b.gamesEnabled.wheel !== false,
      dice: b.gamesEnabled.dice !== false,
      mines: b.gamesEnabled.mines !== false
    };
  }
  if (Array.isArray(b.promoMessages)) s.promoMessages = b.promoMessages.map((m) => cleanText(m, 160)).filter(Boolean).slice(0, 10);

  saveStore();
  res.json({ ok: true, settings: s });
});

app.post('/api/admin/payhero/test', requireSuperAdmin, async (req, res) => {
  const cfg = getPayheroConfig(getDb());
  if (!cfg.authHeader || !cfg.channelId) return res.status(400).json({ error: 'Save Channel ID and Auth Token first.' });
  try {
    const r = await fetch('https://backend.payhero.co.ke/api/v2/transaction-status?reference=TEST_PING_CHECK', {
      headers: { Authorization: cfg.authHeader, Accept: 'application/json' }
    });
    if (r.status === 401 || r.status === 403) return res.status(400).json({ error: 'PayHero rejected your Basic Auth credentials (401/403).' });
    res.json({ ok: true, message: 'PayHero gateway reachable & credentials accepted! Channel ID: ' + cfg.channelId });
  } catch (_) { res.status(502).json({ error: 'Network error reaching PayHero API.' }); }
});

app.put('/api/admin/payhero', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const b = req.body || {};
  if (b.channelId !== undefined) db.payhero.channelId = cleanText(b.channelId, 30);
  if (b.publicBaseUrl !== undefined) db.payhero.publicBaseUrl = cleanText(b.publicBaseUrl, 160).replace(/\/+$/, '');
  if (b.authToken !== undefined && String(b.authToken).trim()) db.payhero.authToken = String(b.authToken).trim();
  if (b.callbackSecret !== undefined && String(b.callbackSecret).trim()) db.payhero.callbackSecret = String(b.callbackSecret).trim();
  saveStore();
  res.json({ ok: true });
});

app.post('/api/admin/create-managed-user', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const username = sanitizeUsername(req.body && req.body.username);
  const password = String((req.body && req.body.password) || '');
  const balance = roundKsh(Math.max(0, Math.min(10000000, Number((req.body && req.body.balance) || 0))));
  const winBoostPct = Math.max(0, Math.min(90, Number((req.body && req.body.winBoostPct) || 0)));

  if (username.length < 3) return res.status(400).json({ error: 'Username must be 3-20 letters, numbers, or underscores.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (db.users[username]) return res.status(409).json({ error: 'Username already exists.' });
  if (!req.body || req.body.acceptedConsent !== true) return res.status(400).json({ error: 'Please accept the 18+ Terms & Consent form.' });

  let refCode = makeRefCode(username);
  while (findUserByRefCode(db, refCode)) refCode = makeRefCode(username);

  db.users[username] = {
    username,
    passwordHash: hashPassword(password),
    balance,
    refCode,
    referredBy: null,
    referralEarnings: 0,
    sessions: 0,
    losses: 0,
    totalWagered: 0,
    totalWon: 0,
    banned: false,
    isManaged: true,
    managedWinBoostPct: winBoostPct,
    createdAt: new Date().toISOString()
  };
  saveStore();
  res.status(201).json({ ok: true, username, balance, winBoostPct, refCode });
});

app.post('/api/admin/user-action', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const username = sanitizeUsername(req.body && req.body.username);
  const action = String((req.body && req.body.action) || '');
  const user = db.users[username];
  if (!user) return res.status(404).json({ error: 'User not found.' });

  if (action === 'setBalance') {
    user.balance = roundKsh(Math.max(0, Number(req.body.value) || 0));
  } else if (action === 'addBalance') {
    user.balance = roundKsh(Math.max(0, user.balance + (Number(req.body.value) || 0)));
  } else if (action === 'toggleBan') {
    user.banned = !user.banned;
  } else if (action === 'resetPassword') {
    const np = String(req.body.value || '');
    if (np.length < 6) return res.status(400).json({ error: 'New password must be at least 6 chars.' });
    user.passwordHash = hashPassword(np);
  } else if (action === 'toggleManaged') {
    user.isManaged = !user.isManaged;
    if (user.isManaged) {
      const b = Number(req.body.value);
      user.managedWinBoostPct = Number.isFinite(b) && b >= 0 ? Math.min(90, b) : (user.managedWinBoostPct || 45);
    } else {
      user.managedWinBoostPct = 0;
    }
  } else if (action === 'deleteUser') {
    if (String(req.body.value || '').trim().toUpperCase() !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm account deletion.' });
    delete db.users[username];
    saveStore();
    return res.json({ ok: true, deleted: username });
  } else if (action === 'setWinBoost') {
    if (!user.isManaged) return res.status(400).json({ error: 'Success boost can only be adjusted on admin-managed accounts.' });
    user.managedWinBoostPct = Math.max(0, Math.min(90, Number(req.body.value) || 0));
  } else if (action === 'setRefCode') {
    const nextCode = String(req.body.value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
    if (nextCode.length < 3) return res.status(400).json({ error: 'Code must be at least 3 chars.' });
    const clash = findUserByRefCode(db, nextCode);
    if (clash && clash.username !== username) return res.status(409).json({ error: 'Referral code already in use.' });
    user.refCode = nextCode;
  } else {
    return res.status(400).json({ error: 'Unknown action.' });
  }
  saveStore();
  res.json({ ok: true, user: { ...publicUserView(db, user), isManaged: Boolean(user.isManaged), managedWinBoostPct: Number(user.managedWinBoostPct || 0) } });
});

app.post('/api/admin/withdrawal-action', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const id = cleanText(req.body && req.body.id, 30);
  const action = String((req.body && req.body.action) || '');
  const wd = db.withdrawals.find((w) => w.id === id);
  if (!wd) return res.status(404).json({ error: 'Withdrawal request not found.' });
  if (wd.status !== 'PENDING') return res.status(400).json({ error: 'Withdrawal already processed.' });

  if (action === 'paid') {
    wd.status = 'PAID';
    wd.note = cleanText(req.body && req.body.note, 80) || 'Paid manually by Admin';
    wd.processedAt = new Date().toISOString();
  } else if (action === 'reject') {
    wd.status = 'REJECTED';
    wd.note = cleanText(req.body && req.body.note, 80) || 'Rejected & refunded';
    wd.processedAt = new Date().toISOString();
    const user = db.users[wd.username];
    if (user) user.balance = roundKsh(user.balance + wd.amount);
  } else {
    return res.status(400).json({ error: 'Invalid withdrawal action.' });
  }
  saveStore();
  res.json({ ok: true, withdrawal: wd });
});

app.post('/api/admin/rocket-override', requireSuperAdmin, (req, res) => {
  const mult = Number((req.body && req.body.mult) || 0);
  if (mult !== 0 && (!Number.isFinite(mult) || mult < 1.00 || mult > 1000)) return res.status(400).json({ error: 'Enter 0 (auto) or 1.00 - 1000.' });
  liveEngine.nextCrashOverride = mult >= 1 ? roundKsh(mult) : 0;
  res.json({ ok: true, nextCrashOverride: liveEngine.nextCrashOverride });
});

app.post('/api/admin/rocket-force-crash', requireSuperAdmin, (req, res) => {
  if (liveEngine.phase !== 'FLYING') return res.status(400).json({ error: 'Rocket is not currently flying.' });
  const cp = Math.max(1.00, multAtElapsed(Date.now() - liveEngine.flightStartedAt, liveEngine.pace));
  liveEngine.crashAt = cp;
  finishFlyingPhase();
  res.json({ ok: true, crashAt: cp });
});

app.post('/api/admin/deposit-recheck', requireSuperAdmin, async (req, res) => {
  const db = getDb();
  const ref = cleanText(req.body && req.body.reference, 60);
  const tx = db.deposits.find((d) => d.externalReference === ref);
  if (!tx) return res.status(404).json({ error: 'Deposit not found.' });
  if (tx.credited) return res.json({ ok: true, status: tx.status, message: 'Already credited.' });
  const cfg = getPayheroConfig(db);
  if (!cfg.authHeader) return res.status(400).json({ error: 'PayHero not configured.' });
  try {
    const r = await fetch('https://backend.payhero.co.ke/api/v2/transaction-status?reference=' + encodeURIComponent(tx.payheroReference || tx.externalReference), {
      headers: { Authorization: cfg.authHeader, Accept: 'application/json' }
    });
    if (!r.ok) return res.status(502).json({ error: 'PayHero status request failed.' });
    const stData = await r.json();
    const st = String(stData.status || stData.Status || (stData.response && stData.response.Status) || '').toUpperCase();
    if (st === 'SUCCESS' || st === 'COMPLETED') {
      finalizeDepositSuccess(db, tx, stData.provider_reference || stData.third_party_reference);
      return res.json({ ok: true, status: 'SUCCESS', message: 'Deposit verified & credited KSH ' + tx.amount + '!' });
    }
    if (st === 'FAILED' || st === 'CANCELLED') { tx.status = 'FAILED'; saveStore(); }
    res.json({ ok: true, status: tx.status, message: 'PayHero reports status: ' + (st || tx.status) });
  } catch (_) { res.status(502).json({ error: 'Could not reach PayHero API.' }); }
});

app.post('/api/admin/create-viewer', requireSuperAdmin, (req, res) => {
  const db = getDb();
  ensureSeededViewer(db);
  const username = sanitizeUsername(req.body && req.body.username);
  const password = String((req.body && req.body.password) || '');
  if (username.length < 3) return res.status(400).json({ error: 'Username must be 3-20 chars.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 chars.' });
  if (username === db.admin.username || (db.staff || []).some((x) => x.username === username)) {
    return res.status(409).json({ error: 'Account username already exists.' });
  }
  db.staff.push({ username, passwordHash: hashPassword(password), role: 'viewer', createdAt: new Date().toISOString() });
  saveStore();
  res.status(201).json({ ok: true, username });
});

app.post('/api/admin/delete-viewer', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const username = sanitizeUsername(req.body && req.body.username);
  const before = (db.staff || []).length;
  db.staff = (db.staff || []).filter((x) => x.username !== username);
  if (db.staff.length === before) return res.status(404).json({ error: 'Viewer not found.' });
  saveStore();
  res.json({ ok: true, deleted: username });
});

app.post('/api/admin/change-password', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const current = String((req.body && req.body.currentPassword) || '');
  const nextPass = String((req.body && req.body.newPassword) || '');
  const nu = (req.body && req.body.newUsername) ? sanitizeUsername(req.body.newUsername) : '';
  if (!verifyPassword(current, db.admin.passwordHash)) return res.status(401).json({ error: 'Current password is incorrect.' });
  if (nextPass.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  if (req.body && req.body.newUsername && nu.length < 3) return res.status(400).json({ error: 'Username must be 3-20 chars.' });
  if (nu) db.admin.username = nu;
  db.admin.passwordHash = hashPassword(nextPass);
  db.admin.sessionSecret = crypto.randomBytes(32).toString('hex');
  saveStore();
  setAuthCookie(res, 'rx_admin', signToken({ role: 'admin', username: db.admin.username }, db.admin.sessionSecret, 12 * 3600 * 1000), 12 * 3600, req.secure);
  res.json({ ok: true, username: db.admin.username });
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body.' });
  }
  res.status(500).json({ error: 'Internal server error.' });
});

const server = app.listen(PORT, () => {
  console.log(`ROCKET PRO platform running on http://localhost:${PORT}`);
});

function gracefulShutdown() {
  flushStoreSync();
  server.close(() => process.exit(0));
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

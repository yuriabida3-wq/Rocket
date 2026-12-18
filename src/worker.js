import { DurableObject } from 'cloudflare:workers';

const BETTING_DURATION_MS = 5500;
const CRASH_PAUSE_MS = 2800;
const DEFAULT_PACE = { base: 0.085, amp: 0.34, freq: 1.75, phi: 0.4, rampSec: 2.3 };
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty']);

const WHEEL_SEGMENTS = [
  { label: '0x', mult: 0, weight: 32 },
  { label: '1.5x', mult: 1.5, weight: 16 },
  { label: '0.5x', mult: 0.5, weight: 20 },
  { label: '2x', mult: 2.0, weight: 12 },
  { label: '1.2x', mult: 1.2, weight: 11 },
  { label: '3x', mult: 3.0, weight: 5 },
  { label: '5x', mult: 5.0, weight: 3 },
  { label: '10x', mult: 10.0, weight: 1 }
];

const DEFAULT_SETTINGS = {
  brandName: 'ROCKET PRO',
  brandTagline: 'High-Altitude Crash & Arcade Terminal',
  currency: 'KSH',
  heroHeadline: 'Multiply Your Stake Up To 1000x!',
  heroSubtext: 'Play ROCKET PRO Crash, Spin & Win, Six Dice, and Mystery Mines in KSH.',
  operatorName: 'ROCKET PRO Interactive',
  supportEmail: 'support@rocketpro.local',
  licenseNotice: 'Registered Operator Platform • Configure License / Reg No. in Console',
  minAge: 18,
  referralHeadline: 'VIP Invite to ROCKET PRO',
  referralSubtext: 'Join with this official invite link and unlock instant KSH welcome credits.',
  accentColor: '#e51b24',
  goldColor: '#ffd400',
  referralsEnabled: true,
  refSignupBonus: 150,
  refInviterReward: 75,
  refBetCommissionPct: 3,
  houseEdgePct: 4,
  minBet: 10,
  maxBet: 25000,
  maxWinCap: 250000,
  gamesEnabled: { rocket: true, wheel: true, dice: true, mines: true },
  promoMessages: [
    'KARIBU BONUS: Create your account via invite link for instant KSH launch credits.',
    'ROCKET PRO LIVE: Ride two independent Flight Decks at once and eject anytime.',
    'INSTANT M-PESA DEPOSIT: Top up directly via PayHero STK Push in seconds.',
    'INVITE & EARN: Earn KSH referral rewards + 3% commission on every launch.'
  ]
};

// --- WEB CRYPTO UTILITIES (<1ms CPU for Workers Free Plan) ---
const te = new TextEncoder();
const td = new TextDecoder();

function bytesToHex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function randomHex(nBytes) {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}
function cryptoFloat01() {
  const b = new Uint32Array(1);
  crypto.getRandomValues(b);
  return b[0] / 4294967296;
}
function rollDieFair() {
  const b = new Uint8Array(1);
  do { crypto.getRandomValues(b); } while (b[0] >= 252);
  return 1 + (b[0] % 6);
}
function b64uEncode(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password, salt = randomHex(16)) {
  const key = await crypto.subtle.importKey('raw', te.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: te.encode(salt), iterations: 65000, hash: 'SHA-256' }, key, 256);
  return `pbkdf2:${salt}:${bytesToHex(bits)}`;
}

async function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('pbkdf2:')) return false;
  const [, salt, expected] = stored.split(':');
  if (!salt || !expected) return false;
  const check = await hashPassword(password, salt);
  return timingSafeEqualStr(check.split(':')[2], expected);
}

async function signToken(payload, secret, ttlMs = 7 * 24 * 3600 * 1000) {
  const b64 = b64uEncode(te.encode(JSON.stringify({ ...payload, exp: Date.now() + ttlMs })));
  const key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, te.encode(b64));
  return `${b64}.${b64uEncode(sig)}`;
}

async function verifyToken(token, secret) {
  if (!token || !token.includes('.')) return null;
  const [b64, sig] = token.split('.');
  if (!b64 || !sig) return null;
  const key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expectedSig = b64uEncode(await crypto.subtle.sign('HMAC', key, te.encode(b64)));
  if (!timingSafeEqualStr(sig, expectedSig)) return null;
  try {
    const data = JSON.parse(td.decode(b64uDecode(b64)));
    if (!data || !data.exp || Date.now() > data.exp) return null;
    return data;
  } catch (_) { return null; }
}

// --- HELPERS ---
const roundKsh = (n) => Math.round((Number(n) || 0) * 100) / 100;
const cleanText = (val, max = 160) => String(val == null ? '' : val).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
const escapeHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
function sanitizeUsername(raw) {
  const c = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  return (!c || FORBIDDEN_KEYS.has(c)) ? '' : c;
}
function makeRefCode(username) {
  return (sanitizeUsername(username).slice(0, 4).toUpperCase() || 'RKT') + randomHex(2).toUpperCase();
}
function maskUsername(name) {
  const s = String(name || 'pilot');
  return s.length <= 3 ? s[0] + '**' : s.slice(0, 2) + '***' + s.slice(-2);
}
function normalizeKenyanPhone(raw) {
  const digits = String(raw || '').replace(/[\s\-+()]/g, '');
  if (/^0(7|1)\d{8}$/.test(digits)) return '254' + digits.slice(1);
  if (/^254(7|1)\d{8}$/.test(digits)) return digits;
  return null;
}
function parseCookies(req) {
  const raw = req.headers.get('cookie') || '';
  const out = Object.create(null);
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (!k || FORBIDDEN_KEYS.has(k.toLowerCase())) continue;
    try { out[k] = decodeURIComponent(part.slice(idx + 1).trim()); } catch (_) { out[k] = ''; }
  }
  return out;
}
function cookieStr(name, val, maxAgeSec, isSecure) {
  return `${name}=${encodeURIComponent(val)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isSecure ? '; Secure' : ''}`;
}
function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', ...extraHeaders }
  });
}

function makePaceProfile() {
  return {
    base: Number((0.072 + cryptoFloat01() * 0.036).toFixed(4)),
    amp: Number((0.28 + cryptoFloat01() * 0.14).toFixed(3)),
    freq: Number((1.35 + cryptoFloat01() * 1.05).toFixed(3)),
    phi: Number((cryptoFloat01() * Math.PI * 2).toFixed(3)),
    rampSec: Number((1.8 + cryptoFloat01() * 1.4).toFixed(2))
  };
}
function multAtElapsed(ms, pace) {
  const p = pace || DEFAULT_PACE;
  const sec = Math.max(0, ms / 1000);
  const ramp = p.base * (0.95 * sec - 0.40 * p.rampSec * (1 - Math.exp(-sec / p.rampSec)));
  const wave = p.base * (p.amp / p.freq) * (Math.cos(p.phi) - Math.cos(p.freq * sec + p.phi));
  return Math.max(1.00, Math.floor(Math.exp(Math.max(0, ramp + wave)) * 100) / 100);
}
function computeCrashPoint(houseEdgePct, boost = 0) {
  const edge = Math.min(20, Math.max(1, Number(houseEdgePct) || 4)) / 100;
  let r = cryptoFloat01();
  if (boost > 0 && cryptoFloat01() < Math.min(0.9, boost / 100)) r = 0.55 + cryptoFloat01() * 0.44;
  if (r < edge) return 1.00;
  return Math.max(1.00, Math.min(1000.00, Math.floor(((1 - edge) / (1 - r)) * 100) / 100));
}
function calcMinesMult(picks, minesCount, edgePct) {
  if (picks <= 0) return 1.00;
  const edge = Math.min(20, Math.max(1, Number(edgePct) || 4)) / 100;
  let mult = 1;
  for (let i = 0; i < picks; i++) mult *= (25 - i) / (25 - minesCount - i);
  return Math.max(1.01, Math.floor(mult * (1 - edge) * 100) / 100);
}

// --- DURABLE OBJECT WITH SQLITE PERSISTENCE ---
export class RocketArenaDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.rateBuckets = new Map();
    this.activeMines = new Map();
    this.live = {
      phase: 'BETTING',
      roundId: randomHex(4),
      phaseStartedAt: Date.now(),
      bettingEndsAt: Date.now() + BETTING_DURATION_MS,
      flightStartedAt: 0,
      crashAt: 1.00,
      pace: makePaceProfile(),
      activeBets: new Map(),
      queuedBets: new Map()
    };
    this.state = null;
    this.ready = this.init();
  }

  async init() {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS kv_store (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    const rows = this.ctx.storage.sql.exec(`SELECT v FROM kv_store WHERE k = 'db'`).toArray();
    if (rows.length) {
      this.state = JSON.parse(rows[0].v);
    } else {
      const initPass = this.env.ADMIN_INIT_PASS || 'ChangeMe123!';
      this.state = {
        settings: { ...DEFAULT_SETTINGS, gamesEnabled: { ...DEFAULT_SETTINGS.gamesEnabled } },
        payhero: { authToken: '', channelId: '', callbackSecret: '', publicBaseUrl: '' },
        admin: {
          username: 'commander',
          passwordHash: await hashPassword(initPass),
          sessionSecret: randomHex(32)
        },
        users: {},
        referrals: [],
        rounds: [],
        deposits: [],
        withdrawals: []
      };
      this.saveDb();
    }
  }

  saveDb() {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO kv_store (k, v) VALUES ('db', ?)`,
      JSON.stringify(this.state)
    );
  }

  isRateLimited(key, maxHits, windowMs) {
    const now = Date.now();
    const e = this.rateBuckets.get(key);
    if (!e || now > e.resetAt) {
      this.rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return false;
    }
    e.count += 1;
    return e.count > maxHits;
  }

  applyWinCap(raw) {
    const cap = Math.max(100, Number(this.state.settings.maxWinCap) || 250000);
    return roundKsh(Math.min(cap, Math.max(0, Number(raw) || 0)));
  }

  findUserByRef(code) {
    const c = String(code || '').trim().toUpperCase();
    if (!c) return null;
    return Object.values(this.state.users).find((u) => u.refCode === c && !u.banned) || null;
  }

  publicUserView(user) {
    const invited = this.state.referrals.filter((r) => r.inviter === user.username);
    return {
      username: user.username,
      balance: roundKsh(user.balance),
      refCode: user.refCode,
      referredBy: user.referredBy || null,
      referralEarnings: roundKsh(user.referralEarnings || 0),
      invitedCount: invited.length,
      invitedUsers: invited.slice(-10).reverse().map((r) => ({
        username: r.invitee, bonus: r.inviterReward, commissionEarned: roundKsh(r.commissionEarned || 0), date: r.createdAt
      })),
      sessions: user.sessions || 0,
      totalWagered: roundKsh(user.totalWagered || 0),
      totalWon: roundKsh(user.totalWon || 0)
    };
  }

  creditReferralCommission(user, amount) {
    const s = this.state.settings;
    if (!s.referralsEnabled || !user.referredBy) return;
    const inviter = this.state.users[user.referredBy];
    if (!inviter || inviter.banned) return;
    const pct = Math.max(0, Math.min(20, Number(s.refBetCommissionPct) || 0));
    if (pct <= 0) return;
    const comm = roundKsh(amount * (pct / 100));
    if (comm <= 0) return;
    inviter.balance = roundKsh(inviter.balance + comm);
    inviter.referralEarnings = roundKsh((inviter.referralEarnings || 0) + comm);
    const entry = this.state.referrals.find((r) => r.inviter === inviter.username && r.invitee === user.username);
    if (entry) entry.commissionEarned = roundKsh((entry.commissionEarned || 0) + comm);
  }

  recordRound(entry) {
    this.state.rounds.push({ ...entry, time: new Date().toISOString() });
    if (this.state.rounds.length > 250) this.state.rounds = this.state.rounds.slice(-250);
  }

  getRecentWins() {
    return this.state.rounds
      .filter((r) => r.result === 'won' && r.winAmount > 0 && r.username !== 'LIVE_FEED')
      .slice(-12).reverse()
      .map((r) => ({ player: maskUsername(r.username), game: r.game || 'ROCKET PRO', winAmount: roundKsh(r.winAmount), mult: r.target || r.crashAt || 1 }));
  }

  settleRocketBet(bet, won, exitMult, crashPoint) {
    if (!bet || bet.settled) return;
    bet.settled = true;
    const user = this.state.users[bet.username];
    if (!user) return;
    let winAmount = 0;
    let result = 'lost';
    if (won) {
      result = 'won';
      const clamped = Math.max(1.01, Math.min(crashPoint, Number(exitMult)));
      winAmount = this.applyWinCap(bet.amount * clamped);
      user.balance = roundKsh(user.balance + winAmount);
      user.totalWon = roundKsh((user.totalWon || 0) + winAmount);
      user.losses = 0;
      bet.cashedOutAt = clamped;
    } else {
      user.losses = (user.losses || 0) + 1;
    }
    bet.result = result;
    bet.winAmount = winAmount;
    this.creditReferralCommission(user, bet.amount);
    this.recordRound({
      id: `${this.live.roundId}-${bet.slot}`, game: 'ROCKET PRO', username: user.username,
      slot: bet.slot, amount: bet.amount, target: bet.cashedOutAt || bet.autoCashout || null,
      crashAt: crashPoint, result, winAmount
    });
    this.saveDb();
  }

  advanceLive(now = Date.now()) {
    let guard = 0;
    while (guard++ < 12) {
      if (this.live.phase === 'BETTING') {
        if (now < this.live.bettingEndsAt) break;
        this.live.phase = 'FLYING';
        this.live.flightStartedAt = this.live.bettingEndsAt;
        this.live.phaseStartedAt = this.live.flightStartedAt;
        this.live.pace = makePaceProfile();
        let boost = 0;
        if (this.live.activeBets.size > 0) {
          const players = Array.from(this.live.activeBets.values()).map((b) => this.state.users[b.username]).filter(Boolean);
          if (players.length > 0 && players.every((u) => u.isManaged && Number(u.managedWinBoostPct) > 0)) {
            boost = Math.min(...players.map((u) => Number(u.managedWinBoostPct) || 0));
          }
        }
        this.live.crashAt = computeCrashPoint(this.state.settings.houseEdgePct, boost);
      } else if (this.live.phase === 'FLYING') {
        const curMult = multAtElapsed(now - this.live.flightStartedAt, this.live.pace);
        for (const bet of this.live.activeBets.values()) {
          if (!bet.settled && bet.autoCashout && curMult >= bet.autoCashout && bet.autoCashout <= this.live.crashAt) {
            this.settleRocketBet(bet, true, bet.autoCashout, this.live.crashAt);
          }
        }
        if (curMult < this.live.crashAt) break;
        const cp = this.live.crashAt;
        this.live.phase = 'CRASHED';
        this.live.phaseStartedAt = now;
        for (const bet of this.live.activeBets.values()) {
          if (!bet.settled) this.settleRocketBet(bet, false, cp, cp);
        }
        if (this.live.activeBets.size === 0) {
          this.recordRound({ id: this.live.roundId, game: 'ROCKET PRO', username: 'LIVE_FEED', amount: 0, target: null, crashAt: cp, result: 'preview', winAmount: 0 });
          this.saveDb();
        }
      } else {
        if (now - this.live.phaseStartedAt < CRASH_PAUSE_MS) break;
        this.live.phase = 'BETTING';
        this.live.roundId = randomHex(4);
        this.live.phaseStartedAt = now;
        this.live.bettingEndsAt = now + BETTING_DURATION_MS;
        this.live.flightStartedAt = 0;
        this.live.crashAt = 1.00;
        this.live.activeBets.clear();
        for (const [k, q] of this.live.queuedBets.entries()) this.live.activeBets.set(k, { ...q, roundId: this.live.roundId });
        this.live.queuedBets.clear();
      }
    }
  }

  getPayheroCfg() {
    const stored = this.state.payhero || {};
    let tok = String(this.env.PAYHERO_AUTH_TOKEN || stored.authToken || '').trim();
    if (tok && !/^Basic\s+/i.test(tok)) {
      tok = tok.includes(':') ? 'Basic ' + btoa(tok) : 'Basic ' + tok;
    }
    return {
      authHeader: tok,
      channelId: Number(this.env.PAYHERO_CHANNEL_ID || stored.channelId || 0),
      callbackSecret: String(this.env.PAYHERO_CALLBACK_SECRET || stored.callbackSecret || '').trim(),
      publicBaseUrl: String(this.env.PUBLIC_BASE_URL || stored.publicBaseUrl || '').trim().replace(/\/+$/, '')
    };
  }

  async queryPayheroStatus(cfg, ref) {
    if (!cfg.authHeader || !ref) return null;
    try {
      const r = await fetch(`https://backend.payhero.co.ke/api/v2/transaction-status?reference=${encodeURIComponent(ref)}`, {
        headers: { Authorization: cfg.authHeader, Accept: 'application/json' }
      });
      return r.ok ? await r.json() : null;
    } catch (_) { return null; }
  }

  finalizeDeposit(tx, mpesaRef = '') {
    if (!tx || tx.credited) return false;
    const u = this.state.users[tx.username];
    if (!u) return false;
    tx.status = 'SUCCESS';
    tx.credited = true;
    tx.mpesaRef = cleanText(mpesaRef, 40) || tx.mpesaRef || '';
    tx.completedAt = new Date().toISOString();
    u.balance = roundKsh(u.balance + tx.amount);
    this.saveDb();
    return true;
  }

  async authUser(req) {
    const p = await verifyToken(parseCookies(req).rx_user, this.state.admin.sessionSecret);
    if (!p || p.role !== 'user' || !p.username) return null;
    const u = this.state.users[p.username];
    return (!u || u.banned) ? null : u;
  }
  async authAdmin(req) {
    const p = await verifyToken(parseCookies(req).rx_admin, this.state.admin.sessionSecret);
    return (p && p.role === 'admin') ? p.username : null;
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const isSecure = url.protocol === 'https:';
    const db = this.state;
    const s = db.settings;

    if (p.startsWith('/api')) {
      if (m === 'GET' && this.isRateLimited('r:' + ip, 3000, 10000)) return jsonRes({ error: 'Too many requests.' }, 429);
      if (m !== 'GET' && this.isRateLimited('w:' + ip, 1200, 10000)) return jsonRes({ error: 'Too many write requests.' }, 429);
      if (p === '/api/webhooks/payhero' && this.isRateLimited('wh:' + ip, 60, 60000)) return jsonRes({ error: 'Rate limit.' }, 429);
    }

    let body = {};
    if (m === 'POST' || m === 'PUT') {
      try { body = await request.json(); } catch (_) { body = {}; }
    }

    // --- REFERRAL LANDING PAGE ---
    if (p.startsWith('/r/') && m === 'GET') {
      const code = p.slice(3).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
      const inviter = this.findUserByRef(code);
      const headers = { 'Content-Type': 'text/html; charset=utf-8' };
      if (inviter && s.referralsEnabled) {
        headers['Set-Cookie'] = `rx_ref=${encodeURIComponent(code)}; Path=/; SameSite=Lax; Max-Age=${7 * 86400}${isSecure ? '; Secure' : ''}`;
      }
      const brand = escapeHtml(s.brandName || 'ROCKET PRO');
      const title = escapeHtml(s.referralHeadline || `VIP Invite to ${s.brandName}`);
      const desc = escapeHtml(s.referralSubtext || 'Join for instant KSH welcome credits.');
      const accent = /^#[0-9a-fA-F]{6}$/.test(s.accentColor || '') ? s.accentColor : '#e51b24';
      const gold = /^#[0-9a-fA-F]{6}$/.test(s.goldColor || '') ? s.goldColor : '#ffd400';
      return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${brand} — ${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:radial-gradient(circle at top,#24121b,#121622 65%);color:#fff;padding:18px}.card{max-width:440px;width:100%;background:#191f2e;border:1px solid #2b344d;border-radius:16px;padding:24px;text-align:center}.tag{display:inline-block;padding:4px 10px;border-radius:99px;background:${accent};font-size:12px;font-weight:800}h1{margin:14px 0 8px;color:${gold}}.bonus{margin:16px 0;padding:12px;border-radius:10px;background:#101522;border:1px dashed ${gold};font-weight:800;color:${gold}}a.cta{display:block;padding:13px 18px;border-radius:10px;background:${gold};color:#111;font-weight:900;text-decoration:none}</style></head><body><div class="card"><div class="tag">${brand}</div><h1>${title}</h1><p>${desc}</p><div class="bonus">${inviter ? `Invited by ${escapeHtml(inviter.username)} • +KSH ${Number(s.refSignupBonus || 0)} Welcome Bonus` : 'Join directly today!'}</div><a class="cta" href="/?ref=${encodeURIComponent(code)}">Claim Invite &amp; Play</a></div></body></html>`, { headers });
    }

    this.advanceLive(Date.now());

    if (p === '/api/config' && m === 'GET') {
      return jsonRes({
        brandName: s.brandName, brandTagline: s.brandTagline, currency: 'KSH',
        heroHeadline: s.heroHeadline, heroSubtext: s.heroSubtext, operatorName: s.operatorName,
        supportEmail: s.supportEmail, licenseNotice: s.licenseNotice, minAge: Number(s.minAge || 18),
        referralHeadline: s.referralHeadline, referralSubtext: s.referralSubtext,
        accentColor: s.accentColor, goldColor: s.goldColor || '#ffd400',
        referralsEnabled: Boolean(s.referralsEnabled), refSignupBonus: Number(s.refSignupBonus || 0),
        refInviterReward: Number(s.refInviterReward || 0), refBetCommissionPct: Number(s.refBetCommissionPct || 0),
        minBet: Number(s.minBet || 10), maxBet: Number(s.maxBet || 25000), maxWinCap: Number(s.maxWinCap || 250000),
        gamesEnabled: s.gamesEnabled || { rocket: true, wheel: true, dice: true, mines: true },
        promoMessages: Array.isArray(s.promoMessages) ? s.promoMessages : [],
        recentCrashes: db.rounds.filter((r) => (r.game || 'ROCKET PRO') === 'ROCKET PRO').slice(-18).reverse().map((r) => r.crashAt),
        recentWins: this.getRecentWins()
      });
    }

    if (p === '/api/promo' && m === 'GET') {
      const list = s.promoMessages || [];
      return jsonRes({ message: list.length ? list[Math.floor(cryptoFloat01() * list.length)] : 'Welcome to ROCKET PRO.' });
    }

    if (p.startsWith('/api/ref/') && m === 'GET') {
      const code = p.slice(9).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
      const inv = this.findUserByRef(code);
      return jsonRes({ valid: Boolean(inv && s.referralsEnabled), code, inviter: inv ? inv.username : null, brandName: s.brandName, refSignupBonus: Number(s.refSignupBonus || 0) });
    }

    if (p === '/api/live/state' && m === 'GET') {
      const now = Date.now();
      const user = await this.authUser(request);
      const mult = this.live.phase === 'FLYING' ? multAtElapsed(now - this.live.flightStartedAt, this.live.pace) : (this.live.phase === 'CRASHED' ? this.live.crashAt : 1.00);
      const countdownMs = this.live.phase === 'BETTING' ? Math.max(0, this.live.bettingEndsAt - now) : 0;
      const slots = { 1: null, 2: null };
      if (user) {
        for (const sNum of [1, 2]) {
          const k = `${user.username}:${sNum}`;
          const a = this.live.activeBets.get(k);
          const q = this.live.queuedBets.get(k);
          if (a) slots[sNum] = { state: a.settled ? (a.result === 'won' ? 'won' : 'lost') : 'active', amount: a.amount, autoCashout: a.autoCashout || 0, cashedOutAt: a.cashedOutAt || null, winAmount: a.winAmount || 0 };
          else if (q) slots[sNum] = { state: 'queued', amount: q.amount, autoCashout: q.autoCashout || 0 };
        }
      }
      return jsonRes({
        phase: this.live.phase, roundId: this.live.roundId, mult,
        crashAt: this.live.phase === 'CRASHED' ? this.live.crashAt : null,
        elapsedMs: this.live.phase === 'FLYING' ? Math.max(0, now - this.live.flightStartedAt) : 0,
        countdownMs, pace: this.live.pace,
        recentCrashes: db.rounds.filter((r) => (r.game || 'ROCKET PRO') === 'ROCKET PRO').slice(-18).reverse().map((r) => r.crashAt),
        recentWins: this.getRecentWins(),
        balance: user ? roundKsh(user.balance) : null,
        slots
      });
    }

    if (p === '/api/live/bet' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Please sign in to place a bet.' }, 401);
      if (s.gamesEnabled && s.gamesEnabled.rocket === false) return jsonRes({ error: 'ROCKET PRO is currently paused.' }, 403);
      const slot = Number(body.slot || 1);
      if (slot !== 1 && slot !== 2) return jsonRes({ error: 'Invalid slot.' }, 400);
      const amount = roundKsh(body.amount || 0);
      const autoRaw = body.autoCashout ? Number(body.autoCashout) : 0;
      const autoCashout = (Number.isFinite(autoRaw) && autoRaw >= 1.05 && autoRaw <= 1000) ? roundKsh(autoRaw) : 0;
      if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) return jsonRes({ error: `Stake must be between KSH ${s.minBet} and KSH ${s.maxBet}.` }, 400);
      const key = `${user.username}:${slot}`;
      const isBetting = this.live.phase === 'BETTING';
      if (isBetting && this.live.activeBets.has(key)) return jsonRes({ error: `Bet ${slot} already active.` }, 400);
      if (!isBetting && this.live.queuedBets.has(key)) return jsonRes({ error: `Bet ${slot} already queued.` }, 400);
      if (user.balance < amount) return jsonRes({ error: 'Insufficient KSH balance.' }, 400);
      user.balance = roundKsh(user.balance - amount);
      user.sessions = (user.sessions || 0) + 1;
      user.totalWagered = roundKsh((user.totalWagered || 0) + amount);
      this.saveDb();
      const betObj = { username: user.username, slot, amount, autoCashout, settled: false, result: null, cashedOutAt: null, winAmount: 0 };
      if (isBetting) this.live.activeBets.set(key, { ...betObj, roundId: this.live.roundId });
      else this.live.queuedBets.set(key, betObj);
      return jsonRes({ ok: true, queued: !isBetting, slot, balance: user.balance });
    }

    if (p === '/api/live/cancel' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Unauthorized' }, 401);
      const slot = Number(body.slot || 1);
      const key = `${user.username}:${slot}`;
      let refunded = 0;
      if (this.live.phase === 'BETTING' && this.live.activeBets.has(key)) {
        const b = this.live.activeBets.get(key);
        if (!b.settled) { refunded = b.amount; this.live.activeBets.delete(key); }
      } else if (this.live.queuedBets.has(key)) {
        refunded = this.live.queuedBets.get(key).amount;
        this.live.queuedBets.delete(key);
      }
      if (!refunded) return jsonRes({ error: 'No cancellable bet in this slot.' }, 400);
      user.balance = roundKsh(user.balance + refunded);
      user.totalWagered = Math.max(0, roundKsh((user.totalWagered || 0) - refunded));
      this.saveDb();
      return jsonRes({ ok: true, balance: user.balance });
    }

    if (p === '/api/live/cashout' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Unauthorized' }, 401);
      const slot = Number(body.slot || 1);
      if (this.live.phase !== 'FLYING') return jsonRes({ error: 'Rocket is not airborne.' }, 400);
      const bet = this.live.activeBets.get(`${user.username}:${slot}`);
      if (!bet || bet.settled) return jsonRes({ error: 'No active flight bet.' }, 400);
      const curMult = multAtElapsed(Date.now() - this.live.flightStartedAt, this.live.pace);
      if (curMult >= this.live.crashAt) {
        this.settleRocketBet(bet, false, this.live.crashAt, this.live.crashAt);
        return jsonRes({ ok: false, result: 'lost', crashAt: this.live.crashAt, balance: user.balance });
      }
      this.settleRocketBet(bet, true, Math.max(1.01, curMult), this.live.crashAt);
      return jsonRes({ ok: true, result: 'won', slot, cashedOutAt: bet.cashedOutAt, winAmount: bet.winAmount, balance: user.balance });
    }

    if (p === '/api/games/wheel' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in to spin.' }, 401);
      if (s.gamesEnabled && s.gamesEnabled.wheel === false) return jsonRes({ error: 'Spin & Win paused.' }, 403);
      const amount = roundKsh(body.amount || 0);
      if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) return jsonRes({ error: `Stake must be KSH ${s.minBet}-${s.maxBet}.` }, 400);
      if (user.balance < amount) return jsonRes({ error: 'Insufficient KSH balance.' }, 400);
      user.balance = roundKsh(user.balance - amount);
      user.sessions = (user.sessions || 0) + 1;
      user.totalWagered = roundKsh((user.totalWagered || 0) + amount);
      const edgeFactor = Math.max(0.75, 1 - (Number(s.houseEdgePct || 4) - 4) * 0.015);
      const boost = (user.isManaged && Number(user.managedWinBoostPct) > 0) ? (1 + Number(user.managedWinBoostPct) / 25) : 1;
      const weights = WHEEL_SEGMENTS.map((seg) => (seg.mult >= 1.2 ? seg.weight * edgeFactor * boost : (seg.mult > 0 ? seg.weight * edgeFactor : seg.weight)));
      let pick = cryptoFloat01() * weights.reduce((a, b) => a + b, 0);
      let idx = 0;
      for (let i = 0; i < weights.length; i++) { pick -= weights[i]; if (pick <= 0) { idx = i; break; } }
      const seg = WHEEL_SEGMENTS[idx];
      const winAmount = seg.mult > 0 ? this.applyWinCap(amount * seg.mult) : 0;
      const result = winAmount > 0 ? 'won' : 'lost';
      if (winAmount > 0) { user.balance = roundKsh(user.balance + winAmount); user.totalWon = roundKsh((user.totalWon || 0) + winAmount); }
      this.creditReferralCommission(user, amount);
      this.recordRound({ id: randomHex(4), game: 'Spin & Win', username: user.username, amount, target: seg.mult, crashAt: seg.mult, result, winAmount });
      this.saveDb();
      return jsonRes({ ok: true, segmentIndex: idx, label: seg.label, mult: seg.mult, result, winAmount, balance: user.balance });
    }

    if (p === '/api/games/dice' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in to roll.' }, 401);
      if (s.gamesEnabled && s.gamesEnabled.dice === false) return jsonRes({ error: 'Six Dice paused.' }, 403);
      const amount = roundKsh(body.amount || 0);
      const mode = String(body.mode || 'over7');
      if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) return jsonRes({ error: `Stake must be KSH ${s.minBet}-${s.maxBet}.` }, 400);
      if (!['under7', 'seven', 'over7'].includes(mode)) return jsonRes({ error: 'Invalid mode.' }, 400);
      if (user.balance < amount) return jsonRes({ error: 'Insufficient KSH balance.' }, 400);
      user.balance = roundKsh(user.balance - amount);
      user.sessions = (user.sessions || 0) + 1;
      user.totalWagered = roundKsh((user.totalWagered || 0) + amount);
      let d1 = rollDieFair(), d2 = rollDieFair();
      if (user.isManaged && Number(user.managedWinBoostPct) > 0 && cryptoFloat01() < Math.min(0.9, Number(user.managedWinBoostPct) / 100)) {
        const pairs = [];
        for (let a = 1; a <= 6; a++) for (let b = 1; b <= 6; b++) if ((mode === 'under7' && a + b < 7) || (mode === 'over7' && a + b > 7) || (mode === 'seven' && a + b === 7)) pairs.push([a, b]);
        const c = pairs[Math.floor(cryptoFloat01() * pairs.length)]; d1 = c[0]; d2 = c[1];
      }
      const sum = d1 + d2;
      const edge = Math.min(20, Math.max(1, Number(s.houseEdgePct) || 4)) / 100;
      const won = mode === 'under7' ? sum < 7 : (mode === 'over7' ? sum > 7 : sum === 7);
      const mult = Math.max(1.1, Math.floor(((1 - edge) / (mode === 'seven' ? 6 / 36 : 15 / 36)) * 100) / 100);
      const winAmount = won ? this.applyWinCap(amount * mult) : 0;
      const result = won ? 'won' : 'lost';
      if (winAmount > 0) { user.balance = roundKsh(user.balance + winAmount); user.totalWon = roundKsh((user.totalWon || 0) + winAmount); }
      this.creditReferralCommission(user, amount);
      this.recordRound({ id: randomHex(4), game: 'Six Dice', username: user.username, amount, target: mult, crashAt: sum, result, winAmount });
      this.saveDb();
      return jsonRes({ ok: true, d1, d2, sum, mode, mult, result, winAmount, balance: user.balance });
    }

    if (p === '/api/games/mines/start' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in first.' }, 401);
      if (s.gamesEnabled && s.gamesEnabled.mines === false) return jsonRes({ error: 'Mystery Mines paused.' }, 403);
      if (this.activeMines.has(user.username)) return jsonRes({ error: 'Finish active grid first.' }, 400);
      const amount = roundKsh(body.amount || 0);
      const minesCount = Math.min(20, Math.max(1, Math.floor(Number(body.minesCount || 5))));
      if (!Number.isFinite(amount) || amount < s.minBet || amount > s.maxBet) return jsonRes({ error: `Stake must be KSH ${s.minBet}-${s.maxBet}.` }, 400);
      if (user.balance < amount) return jsonRes({ error: 'Insufficient KSH balance.' }, 400);
      user.balance = roundKsh(user.balance - amount);
      user.sessions = (user.sessions || 0) + 1;
      user.totalWagered = roundKsh((user.totalWagered || 0) + amount);
      this.saveDb();
      const cells = Array.from({ length: 25 }, (_, i) => i);
      for (let i = 24; i > 0; i--) { const j = Math.floor(cryptoFloat01() * (i + 1)); [cells[i], cells[j]] = [cells[j], cells[i]]; }
      this.activeMines.set(user.username, { id: randomHex(4), amount, minesCount, mines: new Set(cells.slice(0, minesCount)), opened: [] });
      return jsonRes({ ok: true, minesCount, amount, balance: user.balance });
    }

    if (p === '/api/games/mines/pick' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Unauthorized' }, 401);
      const session = this.activeMines.get(user.username);
      if (!session) return jsonRes({ error: 'No active Mines game.' }, 400);
      const idx = Math.floor(Number(body.index ?? -1));
      if (idx < 0 || idx >= 25 || session.opened.includes(idx)) return jsonRes({ error: 'Invalid tile.' }, 400);
      if (session.mines.has(idx) && user.isManaged && Number(user.managedWinBoostPct) > 0 && cryptoFloat01() < Math.min(0.9, Number(user.managedWinBoostPct) / 100)) {
        const swap = Array.from({ length: 25 }, (_, i) => i).find((i) => i !== idx && !session.mines.has(i) && !session.opened.includes(i));
        if (swap !== undefined) { session.mines.delete(idx); session.mines.add(swap); }
      }
      if (session.mines.has(idx)) {
        const mines = Array.from(session.mines);
        this.activeMines.delete(user.username);
        this.creditReferralCommission(user, session.amount);
        this.recordRound({ id: session.id, game: 'Mystery Mines', username: user.username, amount: session.amount, target: session.opened.length, crashAt: 0, result: 'lost', winAmount: 0 });
        this.saveDb();
        return jsonRes({ ok: true, boom: true, index: idx, mines, balance: user.balance });
      }
      session.opened.push(idx);
      const mult = calcMinesMult(session.opened.length, session.minesCount, s.houseEdgePct);
      const currentPayout = this.applyWinCap(session.amount * mult);
      if (session.opened.length >= 25 - session.minesCount) {
        const mines = Array.from(session.mines);
        this.activeMines.delete(user.username);
        user.balance = roundKsh(user.balance + currentPayout);
        user.totalWon = roundKsh((user.totalWon || 0) + currentPayout);
        this.creditReferralCommission(user, session.amount);
        this.recordRound({ id: session.id, game: 'Mystery Mines', username: user.username, amount: session.amount, target: mult, crashAt: mult, result: 'won', winAmount: currentPayout });
        this.saveDb();
        return jsonRes({ ok: true, boom: false, clearedAll: true, index: idx, mult, winAmount: currentPayout, mines, balance: user.balance });
      }
      return jsonRes({ ok: true, boom: false, index: idx, mult, nextMult: calcMinesMult(session.opened.length + 1, session.minesCount, s.houseEdgePct), currentPayout, opened: session.opened });
    }

    if (p === '/api/games/mines/cashout' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Unauthorized' }, 401);
      const session = this.activeMines.get(user.username);
      if (!session || session.opened.length === 0) return jsonRes({ error: 'Open at least 1 tile.' }, 400);
      const mult = calcMinesMult(session.opened.length, session.minesCount, s.houseEdgePct);
      const winAmount = this.applyWinCap(session.amount * mult);
      const mines = Array.from(session.mines);
      this.activeMines.delete(user.username);
      user.balance = roundKsh(user.balance + winAmount);
      user.totalWon = roundKsh((user.totalWon || 0) + winAmount);
      this.creditReferralCommission(user, session.amount);
      this.recordRound({ id: session.id, game: 'Mystery Mines', username: user.username, amount: session.amount, target: mult, crashAt: mult, result: 'won', winAmount });
      this.saveDb();
      return jsonRes({ ok: true, mult, winAmount, mines, balance: user.balance });
    }

    if (p === '/api/my-bets' && m === 'GET') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in required.' }, 401);
      return jsonRes({ ok: true, bets: db.rounds.filter((r) => r.username === user.username).slice(-25).reverse() });
    }

    if (p === '/api/register' && m === 'POST') {
      if (this.isRateLimited('reg:' + ip, 15, 600000)) return jsonRes({ error: 'Too many signups.' }, 429);
      const username = sanitizeUsername(body.username);
      const password = String(body.password || '');
      if (username.length < 3) return jsonRes({ error: 'Username must be 3-20 characters.' }, 400);
      if (password.length < 6) return jsonRes({ error: 'Password must be at least 6 characters.' }, 400);
      if (db.users[username]) return jsonRes({ error: 'Username taken.' }, 409);

      const code = String(body.refCode || parseCookies(request).rx_ref || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
      const inv = s.referralsEnabled ? this.findUserByRef(code) : null;
      let startBal = 0;
      if (inv && inv.username !== username) {
        const sb = Math.max(0, Number(s.refSignupBonus || 0)), ir = Math.max(0, Number(s.refInviterReward || 0));
        startBal = roundKsh(sb);
        inv.balance = roundKsh(inv.balance + ir);
        inv.referralEarnings = roundKsh((inv.referralEarnings || 0) + ir);
        db.referrals.push({ inviter: inv.username, invitee: username, code: inv.refCode, inviterReward: ir, signupBonus: sb, commissionEarned: 0, createdAt: new Date().toISOString() });
      }
      let refCode = makeRefCode(username);
      while (this.findUserByRef(refCode)) refCode = makeRefCode(username);
      const user = {
        username, passwordHash: await hashPassword(password), balance: startBal, refCode,
        referredBy: inv ? inv.username : null, referralEarnings: 0, sessions: 0, losses: 0,
        totalWagered: 0, totalWon: 0, banned: false, isManaged: false, managedWinBoostPct: 0, createdAt: new Date().toISOString()
      };
      db.users[username] = user;
      this.saveDb();
      const tok = await signToken({ role: 'user', username }, db.admin.sessionSecret);
      return jsonRes({ ok: true, user: this.publicUserView(user) }, 201, { 'Set-Cookie': cookieStr('rx_user', tok, 7 * 86400, isSecure) });
    }

    if (p === '/api/login' && m === 'POST') {
      if (this.isRateLimited('login:' + ip, 25, 600000)) return jsonRes({ error: 'Too many login attempts.' }, 429);
      const username = sanitizeUsername(body.username);
      const user = db.users[username];
      if (!user || !(await verifyPassword(String(body.password || ''), user.passwordHash))) return jsonRes({ error: 'Invalid credentials.' }, 401);
      if (user.banned) return jsonRes({ error: 'Account suspended.' }, 403);
      const tok = await signToken({ role: 'user', username }, db.admin.sessionSecret);
      return jsonRes({ ok: true, user: this.publicUserView(user) }, 200, { 'Set-Cookie': cookieStr('rx_user', tok, 7 * 86400, isSecure) });
    }

    if (p === '/api/logout' && m === 'POST') return jsonRes({ ok: true }, 200, { 'Set-Cookie': cookieStr('rx_user', '', 0, isSecure) });

    if (p === '/api/me' && m === 'GET') {
      const u = await this.authUser(request);
      return u ? jsonRes({ ok: true, user: this.publicUserView(u) }) : jsonRes({ error: 'Not signed in.' }, 401);
    }

    // --- PAYHERO DEPOSIT & MANUAL WITHDRAWAL ---
    if (p === '/api/wallet/deposit/stk' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in first.' }, 401);
      if (this.isRateLimited('stk:' + user.username, 6, 180000)) return jsonRes({ error: 'Too many STK requests.' }, 429);
      const cfg = this.getPayheroCfg();
      if (!cfg.authHeader || !cfg.channelId) return jsonRes({ error: 'PayHero not configured in Admin Console.' }, 503);
      const phone = normalizeKenyanPhone(body.phoneNumber);
      const amount = Math.floor(Number(body.amount || 0));
      if (!phone) return jsonRes({ error: 'Valid Kenyan phone required (07XXXXXXXX).' }, 400);
      if (!Number.isFinite(amount) || amount < 10 || amount > 150000) return jsonRes({ error: 'Amount must be KSH 10 - 150,000.' }, 400);

      const extRef = 'RKP-' + randomHex(5).toUpperCase();
      const baseOrigin = cfg.publicBaseUrl || url.origin;
      const callbackUrl = cfg.callbackSecret ? `${baseOrigin}/api/webhooks/payhero?secret=${encodeURIComponent(cfg.callbackSecret)}` : `${baseOrigin}/api/webhooks/payhero`;
      const phRes = await fetch('https://backend.payhero.co.ke/api/v2/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: cfg.authHeader },
        body: JSON.stringify({ amount, phone_number: phone, channel_id: cfg.channelId, provider: 'm-pesa', external_reference: extRef, customer_name: user.username, callback_url: callbackUrl })
      });
      const phData = await phRes.json().catch(() => ({}));
      if (!phRes.ok || phData.success === false) return jsonRes({ error: phData.message || 'PayHero STK push failed.' }, 502);
      db.deposits.push({
        externalReference: extRef, payheroReference: cleanText(phData.reference || phData.CheckoutRequestID || extRef, 80),
        username: user.username, phoneNumber: phone, amount, status: 'PENDING', credited: false, mpesaRef: '', createdAt: new Date().toISOString()
      });
      if (db.deposits.length > 300) db.deposits = db.deposits.slice(-300);
      this.saveDb();
      return jsonRes({ ok: true, reference: extRef, phoneNumber: phone, amount, message: 'STK Prompt sent! Enter your M-Pesa PIN on your phone.' });
    }

    if (p === '/api/wallet/deposit/status' && m === 'GET') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in required.' }, 401);
      const ref = cleanText(url.searchParams.get('ref'), 60);
      const tx = db.deposits.find((d) => d.externalReference === ref && d.username === user.username);
      if (!tx) return jsonRes({ error: 'Deposit not found.' }, 404);
      if (tx.status === 'PENDING' && !tx.credited) {
        const stData = await this.queryPayheroStatus(this.getPayheroCfg(), tx.payheroReference || tx.externalReference);
        if (stData) {
          const st = String(stData.status || '').toUpperCase();
          if (st === 'SUCCESS') this.finalizeDeposit(tx, stData.provider_reference || stData.third_party_reference);
          else if (st === 'FAILED') { tx.status = 'FAILED'; this.saveDb(); }
        }
      }
      return jsonRes({ ok: true, status: tx.status, credited: tx.credited, amount: tx.amount, mpesaRef: tx.mpesaRef, balance: roundKsh(user.balance) });
    }

    if (p === '/api/webhooks/payhero' && m === 'POST') {
      const cfg = this.getPayheroCfg();
      if (cfg.callbackSecret) {
        const sup = String(url.searchParams.get('secret') || request.headers.get('x-webhook-secret') || '');
        if (!timingSafeEqualStr(sup, cfg.callbackSecret)) return jsonRes({ error: 'Invalid secret.' }, 403);
      }
      const r = body.response || {};
      const extRef = cleanText(r.User_Reference || r.external_reference || body.external_reference, 60);
      const tx = db.deposits.find((d) => d.externalReference === extRef);
      if (!tx) return jsonRes({ ok: true, ignored: true });
      if (tx.credited) return jsonRes({ ok: true, alreadyProcessed: true });
      if (body.status === true) {
        const verified = await this.queryPayheroStatus(cfg, tx.payheroReference || tx.externalReference);
        const verifiedOk = verified ? String(verified.status || '').toUpperCase() === 'SUCCESS' : Boolean(cfg.callbackSecret);
        if (verifiedOk && Number(r.Amount || tx.amount) >= tx.amount) {
          this.finalizeDeposit(tx, r.MPESA_Reference || r.Transaction_Reference || (verified && verified.provider_reference));
        }
      } else if (body.status === false && tx.status === 'PENDING') {
        tx.status = 'FAILED'; this.saveDb();
      }
      return jsonRes({ ok: true });
    }

    if (p === '/api/wallet/withdraw' && m === 'POST') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in required.' }, 401);
      if (this.isRateLimited('wd:' + user.username, 6, 300000)) return jsonRes({ error: 'Too many requests.' }, 429);
      const phone = normalizeKenyanPhone(body.phoneNumber);
      const amount = Math.floor(Number(body.amount || 0));
      if (!phone) return jsonRes({ error: 'Valid Kenyan M-Pesa phone required.' }, 400);
      if (!Number.isFinite(amount) || amount < 100 || amount > 150000) return jsonRes({ error: 'Withdrawals are KSH 100 - 150,000.' }, 400);
      if (user.balance < amount) return jsonRes({ error: 'Insufficient KSH balance.' }, 400);
      user.balance = roundKsh(user.balance - amount);
      const wd = { id: 'WD-' + randomHex(4).toUpperCase(), username: user.username, phoneNumber: phone, amount, status: 'PENDING', note: '', createdAt: new Date().toISOString() };
      db.withdrawals.push(wd);
      if (db.withdrawals.length > 300) db.withdrawals = db.withdrawals.slice(-300);
      this.saveDb();
      return jsonRes({ ok: true, withdrawal: wd, balance: user.balance });
    }

    if (p === '/api/wallet/history' && m === 'GET') {
      const user = await this.authUser(request);
      if (!user) return jsonRes({ error: 'Sign in required.' }, 401);
      return jsonRes({
        ok: true,
        deposits: db.deposits.filter((d) => d.username === user.username).slice(-12).reverse(),
        withdrawals: db.withdrawals.filter((w) => w.username === user.username).slice(-12).reverse()
      });
    }

    // --- ADMIN ROUTES ---
    if (p === '/api/admin/login' && m === 'POST') {
      if (this.isRateLimited('adm:' + ip, 10, 900000)) return jsonRes({ error: 'Too many attempts.' }, 429);
      const u = sanitizeUsername(body.username);
      if (u !== db.admin.username || !(await verifyPassword(String(body.password || ''), db.admin.passwordHash))) {
        return jsonRes({ error: 'Invalid commander credentials.' }, 401);
      }
      const tok = await signToken({ role: 'admin', username: u }, db.admin.sessionSecret, 12 * 3600000);
      return jsonRes({ ok: true, username: u }, 200, { 'Set-Cookie': cookieStr('rx_admin', tok, 12 * 3600, isSecure) });
    }
    if (p === '/api/admin/logout' && m === 'POST') return jsonRes({ ok: true }, 200, { 'Set-Cookie': cookieStr('rx_admin', '', 0, isSecure) });

    if (p.startsWith('/api/admin/')) {
      const adminUser = await this.authAdmin(request);
      if (!adminUser) return jsonRes({ error: 'Admin authentication required.' }, 401);

      if (p === '/api/admin/state' && m === 'GET') {
        const usersList = Object.values(db.users).map((u) => ({
          username: u.username, balance: roundKsh(u.balance), refCode: u.refCode, referredBy: u.referredBy || null,
          referralEarnings: roundKsh(u.referralEarnings || 0), sessions: u.sessions || 0, totalWagered: roundKsh(u.totalWagered || 0),
          totalWon: roundKsh(u.totalWon || 0), banned: Boolean(u.banned), isManaged: Boolean(u.isManaged),
          managedWinBoostPct: Number(u.managedWinBoostPct || 0), createdAt: u.createdAt
        }));
        const totalWagered = usersList.reduce((sum, u) => sum + u.totalWagered, 0);
        const totalWon = usersList.reduce((sum, u) => sum + u.totalWon, 0);
        const ph = this.getPayheroCfg();
        return jsonRes({
          ok: true, adminUsername: adminUser, settings: s,
          payheroSummary: { configured: Boolean(ph.authHeader && ph.channelId), channelId: ph.channelId || '', publicBaseUrl: ph.publicBaseUrl || '', hasToken: Boolean(ph.authHeader), hasSecret: Boolean(ph.callbackSecret) },
          stats: { totalUsers: usersList.length, totalReferrals: db.referrals.length, totalRounds: db.rounds.length, totalWagered: roundKsh(totalWagered), totalWon: roundKsh(totalWon), houseNet: roundKsh(totalWagered - totalWon) },
          users: usersList, referrals: db.referrals.slice(-40).reverse(), rounds: db.rounds.slice(-30).reverse(),
          deposits: db.deposits.slice(-30).reverse(), withdrawals: db.withdrawals.slice(-40).reverse()
        });
      }

      if (p === '/api/admin/settings' && m === 'PUT') {
        if (body.brandName !== undefined) s.brandName = cleanText(body.brandName, 40) || 'ROCKET PRO';
        if (body.brandTagline !== undefined) s.brandTagline = cleanText(body.brandTagline, 90);
        if (body.heroHeadline !== undefined) s.heroHeadline = cleanText(body.heroHeadline, 90);
        if (body.heroSubtext !== undefined) s.heroSubtext = cleanText(body.heroSubtext, 160);
        if (body.operatorName !== undefined) s.operatorName = cleanText(body.operatorName, 80);
        if (body.supportEmail !== undefined) s.supportEmail = cleanText(body.supportEmail, 100);
        if (body.licenseNotice !== undefined) s.licenseNotice = cleanText(body.licenseNotice, 140);
        if (body.minAge !== undefined) s.minAge = Math.max(18, Math.min(25, Number(body.minAge) || 18));
        if (body.referralHeadline !== undefined) s.referralHeadline = cleanText(body.referralHeadline, 100);
        if (body.referralSubtext !== undefined) s.referralSubtext = cleanText(body.referralSubtext, 180);
        if (body.accentColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(body.accentColor).trim())) s.accentColor = String(body.accentColor).trim();
        if (body.goldColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(body.goldColor).trim())) s.goldColor = String(body.goldColor).trim();
        if (body.referralsEnabled !== undefined) s.referralsEnabled = Boolean(body.referralsEnabled);
        if (body.refSignupBonus !== undefined) s.refSignupBonus = Math.max(0, Math.min(100000, Number(body.refSignupBonus) || 0));
        if (body.refInviterReward !== undefined) s.refInviterReward = Math.max(0, Math.min(100000, Number(body.refInviterReward) || 0));
        if (body.refBetCommissionPct !== undefined) s.refBetCommissionPct = Math.max(0, Math.min(20, Number(body.refBetCommissionPct) || 0));
        if (body.houseEdgePct !== undefined) s.houseEdgePct = Math.max(1, Math.min(20, Number(body.houseEdgePct) || 4));
        if (body.minBet !== undefined) s.minBet = Math.max(1, Math.min(10000, Number(body.minBet) || 10));
        if (body.maxBet !== undefined) s.maxBet = Math.max(s.minBet, Math.min(1000000, Number(body.maxBet) || 25000));
        if (body.maxWinCap !== undefined) s.maxWinCap = Math.max(100, Math.min(10000000, Number(body.maxWinCap) || 250000));
        if (body.gamesEnabled && typeof body.gamesEnabled === 'object') {
          s.gamesEnabled = { rocket: body.gamesEnabled.rocket !== false, wheel: body.gamesEnabled.wheel !== false, dice: body.gamesEnabled.dice !== false, mines: body.gamesEnabled.mines !== false };
        }
        if (Array.isArray(body.promoMessages)) s.promoMessages = body.promoMessages.map((x) => cleanText(x, 160)).filter(Boolean).slice(0, 10);
        this.saveDb();
        return jsonRes({ ok: true, settings: s });
      }

      if (p === '/api/admin/payhero' && m === 'PUT') {
        if (body.channelId !== undefined) db.payhero.channelId = cleanText(body.channelId, 30);
        if (body.publicBaseUrl !== undefined) db.payhero.publicBaseUrl = cleanText(body.publicBaseUrl, 160).replace(/\/+$/, '');
        if (body.authToken !== undefined && String(body.authToken).trim()) db.payhero.authToken = String(body.authToken).trim();
        if (body.callbackSecret !== undefined && String(body.callbackSecret).trim()) db.payhero.callbackSecret = String(body.callbackSecret).trim();
        this.saveDb();
        return jsonRes({ ok: true });
      }

      if (p === '/api/admin/create-managed-user' && m === 'POST') {
        const username = sanitizeUsername(body.username);
        const password = String(body.password || '');
        const balance = roundKsh(Math.max(0, Math.min(10000000, Number(body.balance || 0))));
        const winBoostPct = Math.max(0, Math.min(90, Number(body.winBoostPct || 0)));
        if (username.length < 3 || password.length < 6) return jsonRes({ error: 'Invalid username or password.' }, 400);
        if (db.users[username]) return jsonRes({ error: 'Username already exists.' }, 409);
        let refCode = makeRefCode(username);
        while (this.findUserByRef(refCode)) refCode = makeRefCode(username);
        db.users[username] = {
          username, passwordHash: await hashPassword(password), balance, refCode,
          referredBy: null, referralEarnings: 0, sessions: 0, losses: 0, totalWagered: 0, totalWon: 0,
          banned: false, isManaged: true, managedWinBoostPct: winBoostPct, createdAt: new Date().toISOString()
        };
        this.saveDb();
        return jsonRes({ ok: true, username, balance, winBoostPct, refCode }, 201);
      }

      if (p === '/api/admin/user-action' && m === 'POST') {
        const username = sanitizeUsername(body.username);
        const user = db.users[username];
        if (!user) return jsonRes({ error: 'User not found.' }, 404);
        const action = String(body.action || '');
        if (action === 'setBalance') user.balance = roundKsh(Math.max(0, Number(body.value) || 0));
        else if (action === 'addBalance') user.balance = roundKsh(Math.max(0, user.balance + (Number(body.value) || 0)));
        else if (action === 'toggleBan') user.banned = !user.banned;
        else if (action === 'setWinBoost') {
          if (!user.isManaged) return jsonRes({ error: 'Success boost is only for managed accounts.' }, 400);
          user.managedWinBoostPct = Math.max(0, Math.min(90, Number(body.value) || 0));
        } else if (action === 'setRefCode') {
          const nc = String(body.value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
          if (nc.length < 3) return jsonRes({ error: 'Min 3 chars.' }, 400);
          const cl = this.findUserByRef(nc);
          if (cl && cl.username !== username) return jsonRes({ error: 'Code in use.' }, 409);
          user.refCode = nc;
        } else return jsonRes({ error: 'Unknown action.' }, 400);
        this.saveDb();
        return jsonRes({ ok: true, user: { ...this.publicUserView(user), isManaged: Boolean(user.isManaged), managedWinBoostPct: Number(user.managedWinBoostPct || 0) } });
      }

      if (p === '/api/admin/withdrawal-action' && m === 'POST') {
        const wd = db.withdrawals.find((w) => w.id === cleanText(body.id, 30));
        if (!wd) return jsonRes({ error: 'Not found.' }, 404);
        if (wd.status !== 'PENDING') return jsonRes({ error: 'Already processed.' }, 400);
        if (body.action === 'paid') { wd.status = 'PAID'; wd.note = cleanText(body.note, 80) || 'Paid manually'; }
        else if (body.action === 'reject') {
          wd.status = 'REJECTED'; wd.note = cleanText(body.note, 80) || 'Rejected & refunded';
          if (db.users[wd.username]) db.users[wd.username].balance = roundKsh(db.users[wd.username].balance + wd.amount);
        } else return jsonRes({ error: 'Invalid action.' }, 400);
        wd.processedAt = new Date().toISOString();
        this.saveDb();
        return jsonRes({ ok: true, withdrawal: wd });
      }

      if (p === '/api/admin/change-password' && m === 'POST') {
        if (!(await verifyPassword(String(body.currentPassword || ''), db.admin.passwordHash))) return jsonRes({ error: 'Wrong current password.' }, 401);
        const np = String(body.newPassword || '');
        if (np.length < 8) return jsonRes({ error: 'Min 8 characters.' }, 400);
        db.admin.passwordHash = await hashPassword(np);
        this.saveDb();
        return jsonRes({ ok: true });
      }
    }

    return jsonRes({ error: 'Not found' }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/rockets.html') {
      const assetRes = await env.ASSETS.fetch(request);
      const res = new Response(assetRes.body, assetRes);
      res.headers.set('X-Robots-Tag', 'noindex, nofollow');
      res.headers.set('Cache-Control', 'no-store');
      res.headers.set('X-Frame-Options', 'DENY');
      return res;
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/r/')) {
      const id = env.ARENA.idFromName('global-arena');
      return env.ARENA.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  }
};

const crypto = require('crypto');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty']);

function sanitizeUsername(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  if (!clean || FORBIDDEN_KEYS.has(clean)) return '';
  return clean;
}

function makeRefCode(username) {
  const prefix = sanitizeUsername(username).slice(0, 4).toUpperCase() || 'RKT';
  return prefix + crypto.randomBytes(2).toString('hex').toUpperCase();
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signToken(payload, secret, ttlMs = 7 * 24 * 3600 * 1000) {
  const body = { ...payload, exp: Date.now() + ttlMs };
  const b64 = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function parseCookies(req) {
  const raw = (req.headers && req.headers.cookie) || '';
  const out = Object.create(null);
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (!k || FORBIDDEN_KEYS.has(k.toLowerCase())) continue;
    try {
      out[k] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch (_) {
      out[k] = '';
    }
  }
  return out;
}

function setAuthCookie(res, name, val, maxAgeSec, isSecure = false) {
  const parts = [
    `${name}=${encodeURIComponent(val)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isSecure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(res, name) {
  res.append('Set-Cookie', `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

module.exports = {
  sanitizeUsername,
  makeRefCode,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  parseCookies,
  setAuthCookie,
  clearAuthCookie
};

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'store.json');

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
  gamesEnabled: {
    rocket: true,
    wheel: true,
    dice: true,
    mines: true
  },
  promoMessages: [
    'KARIBU BONUS: Create your account via invite link for instant KSH launch credits.',
    'ROCKET PRO LIVE: Ride two independent Flight Decks at once and eject anytime.',
    'INSTANT M-PESA DEPOSIT: Top up directly via M-Pesa Express STK Push in seconds.',
    'INVITE & EARN: Earn KSH referral rewards + 3% commission on every launch.'
  ]
};

const DEFAULT_PAYHERO = {
  authToken: '',
  channelId: '',
  callbackSecret: '',
  publicBaseUrl: ''
};

function createDefaultStore() {
  return {
    settings: { ...DEFAULT_SETTINGS, gamesEnabled: { ...DEFAULT_SETTINGS.gamesEnabled } },
    payhero: { ...DEFAULT_PAYHERO },
    admin: {
      username: 'commander',
      passwordHash: '',
      sessionSecret: crypto.randomBytes(32).toString('hex')
    },
    users: {},
    referrals: [],
    rounds: [],
    deposits: [],
    withdrawals: []
  };
}

let cache = null;
let saveInFlight = false;
let saveQueued = false;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getDb() {
  if (cache) return cache;
  ensureDir();
  if (!fs.existsSync(DB_FILE)) {
    cache = createDefaultStore();
    flushStoreSync();
    return cache;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    const base = createDefaultStore();
    cache = {
      ...base,
      ...raw,
      settings: {
        ...base.settings,
        ...(raw.settings || {}),
        currency: 'KSH',
        gamesEnabled: {
          ...base.settings.gamesEnabled,
          ...((raw.settings && raw.settings.gamesEnabled) || {})
        }
      },
      payhero: { ...base.payhero, ...(raw.payhero || {}) },
      admin: { ...base.admin, ...(raw.admin || {}) },
      users: raw.users || {},
      referrals: Array.isArray(raw.referrals) ? raw.referrals : [],
      rounds: Array.isArray(raw.rounds) ? raw.rounds : [],
      deposits: Array.isArray(raw.deposits) ? raw.deposits : [],
      withdrawals: Array.isArray(raw.withdrawals) ? raw.withdrawals : []
    };
  } catch (err) {
    console.error('Failed to read store.json, initializing fresh store:', err.message);
    cache = createDefaultStore();
  }
  return cache;
}

function flushStoreSync() {
  if (!cache) return;
  ensureDir();
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

async function runSaveLoop() {
  if (saveInFlight) {
    saveQueued = true;
    return;
  }
  saveInFlight = true;
  try {
    do {
      saveQueued = false;
      if (!cache) break;
      ensureDir();
      const snapshot = JSON.stringify(cache, null, 2);
      const tmp = `${DB_FILE}.${process.pid}.async.tmp`;
      await fs.promises.writeFile(tmp, snapshot, 'utf8');
      await fs.promises.rename(tmp, DB_FILE);
    } while (saveQueued);
  } catch (err) {
    console.error('Async store save warning:', err.message);
  } finally {
    saveInFlight = false;
  }
}

function saveStore() {
  if (!cache) return;
  runSaveLoop();
}

module.exports = {
  getDb,
  saveStore,
  flushStoreSync,
  DEFAULT_SETTINGS
};

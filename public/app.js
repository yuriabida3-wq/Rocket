(() => {
  const DEFAULT_PACE = { base: 0.09, amp: 0.58, freq: 1.65, phi: 0.4, rampSec: 2.1 };
  let config = null;
  let user = null;
  let authMode = 'login';
  let currentView = 'rocket';
  let promoIdx = 0;
  let winIdx = 0;
  let recentWins = [];

  let liveState = {
    phase: 'BETTING',
    roundId: '',
    mult: 1.00,
    crashAt: null,
    localFlightStart: 0,
    localBettingEnd: 0,
    pace: DEFAULT_PACE,
    slots: { 1: null, 2: null }
  };

  let wheelAngle = 0;
  let wheelSpinning = false;
  let wheelHighlightIdx = -1;
  let diceMode = 'under7';
  let diceRolling = false;
  let minesActive = false;
  let minesOpened = [];
  let activeStkRef = '';
  let stkPollTimer = null;

  const $ = (id) => document.getElementById(id);
  // --- PROCEDURAL WEB AUDIO SYNTHESIZER ---
  let audioCtx = null;
  let soundEnabled = localStorage.getItem('rx_sound') !== 'off';
  let lastMilestone = 1;

  function ensureAudio() {
    if (!soundEnabled) return null;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function tone(freq, dur, type = 'sine', vol = 0.08, delay = 0, slideTo = null) {
    const ctx = ensureAudio();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(vol, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  function noiseBurst(dur, filterFreq = 800, vol = 0.12) {
    const ctx = ensureAudio();
    if (!ctx) return;
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(filterFreq, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(90, ctx.currentTime + dur);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(vol, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start();
  }

  const SFX = {
    click: () => tone(620, 0.045, 'triangle', 0.05),
    takeoff: () => {
      tone(110, 0.42, 'sawtooth', 0.08, 0, 320);
      noiseBurst(0.45, 1100, 0.1);
    },
    milestone: () => tone(780, 0.11, 'sine', 0.06, 0, 1080),
    cashout: () => {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, 0.16, 'triangle', 0.09, i * 0.065));
    },
    crash: () => {
      tone(140, 0.42, 'sawtooth', 0.13, 0, 34);
      noiseBurst(0.5, 680, 0.18);
    },
    wheelTick: () => tone(920, 0.028, 'square', 0.035),
    diceRoll: () => {
      [0, 0.09, 0.18, 0.28, 0.38].forEach((d, i) => tone(260 + i * 35, 0.04, 'triangle', 0.06, d));
    },
    gem: (step = 1) => tone(480 * Math.pow(1.09, Math.min(12, step)), 0.14, 'sine', 0.085)
  };

  function updateSoundBtn() {
    const b = $('soundToggleBtn');
    if (!b) return;
    b.textContent = soundEnabled ? '🔊 Sound On' : '🔇 Muted';
    b.classList.toggle('is-muted', !soundEnabled);
  }


  function getCookie(name) {
    for (const part of document.cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
    }
    return '';
  }

  function setStatus(id, text, type = '') {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'status-bar' + (type ? ' ' + type : '');
  }

  function clientMultAtElapsed(ms, pace) {
    const p = pace || DEFAULT_PACE;
    const sec = Math.max(0, ms / 1000);
    const ramp = p.base * (0.98 * sec - 0.24 * p.rampSec * (1 - Math.exp(-sec / p.rampSec)));
    const wave = p.base * (p.amp / p.freq) * (Math.cos(p.phi) - Math.cos(p.freq * sec + p.phi));
    return Math.max(1.00, Math.floor(Math.exp(Math.max(0, ramp + wave)) * 100) / 100);
  }

  function switchView(view) {
    const ge = (config && config.gamesEnabled) || { rocket: true, wheel: true, dice: true, mines: true };
    if (view !== 'lobby' && view !== 'bets' && ge[view] === false) {
      return setStatus('gameStatus', 'This game is currently paused by the operator.', 'err');
    }
    currentView = view;
    const views = {
      rocket: 'viewRocket', lobby: 'viewLobby', wheel: 'viewWheel',
      dice: 'viewDice', mines: 'viewMines', bets: 'viewBets'
    };
    Object.values(views).forEach((vId) => $(vId).classList.add('hidden'));
    $(views[view] || 'viewRocket').classList.remove('hidden');

    document.querySelectorAll('.cat-tab').forEach((t) => t.classList.toggle('active', t.dataset.nav === view));
    document.querySelectorAll('.bnav-btn[data-nav]').forEach((b) => {
      const match = b.dataset.nav === view || (b.dataset.nav === 'wheel' && ['wheel', 'dice', 'mines'].includes(view));
      b.classList.toggle('active', match);
    });
    if (view === 'wheel') drawWheel(wheelAngle);
    if (view === 'bets') loadMyBets();
  }

  function switchWalletTab(tabName) {
    const map = { deposit: 'wPaneDeposit', withdraw: 'wPaneWithdraw', refer: 'wPaneRefer', history: 'wPaneHistory', password: 'wPanePassword' };
    document.querySelectorAll('[data-wtab]').forEach((b) => b.classList.toggle('is-active', b.dataset.wtab === tabName));
    Object.entries(map).forEach(([k, id]) => $(id).classList.toggle('hidden', k !== tabName));
    if (tabName === 'history') loadWalletHistory();
  }

  function openWalletModal(tabName = 'deposit') {
    if (!user) return openAuth('login');
    switchWalletTab(tabName);
    $('refModal').classList.remove('hidden');
  }

  function applyBrandName(name) {
    const full = String(name || 'ROCKET PRO').trim();
    const parts = full.split(/\s+/);
    if (parts.length >= 2) {
      $('brandMain').textContent = parts.slice(0, -1).join(' ');
      $('brandSubWord').textContent = parts[parts.length - 1];
    } else {
      $('brandMain').textContent = full;
      $('brandSubWord').textContent = '';
    }
    document.title = `${full} — KSH Crash & Arcade`;
  }

  function rotatePromo() {
    if (!config || !config.promoMessages || !config.promoMessages.length) return;
    const el = $('promoBannerText');
    el.classList.add('is-switching');
    setTimeout(() => {
      el.textContent = config.promoMessages[promoIdx % config.promoMessages.length];
      promoIdx += 1;
      el.classList.remove('is-switching');
    }, 200);
  }

  function rotateWinner() {
    const el = $('liveWinnerText');
    if (!recentWins.length) {
      el.textContent = 'Live arena active — launch or spin in KSH for instant payouts!';
      return;
    }
    const w = recentWins[winIdx % recentWins.length];
    winIdx += 1;
    el.textContent = `🏆 ${w.player} JUST WON KSH ${Number(w.winAmount).toFixed(0)} in ${w.game}`;
  }

  function applyConfig(cfg) {
    config = cfg;
    if (cfg.accentColor) document.documentElement.style.setProperty('--accent-crimson', cfg.accentColor);
    if (cfg.goldColor) document.documentElement.style.setProperty('--accent-gold', cfg.goldColor);
    applyBrandName(cfg.brandName);
    $('brandTagline').textContent = cfg.brandTagline || '';
    if ($('heroHeadline')) $('heroHeadline').textContent = cfg.heroHeadline || 'Multiply Your Stake Up To 1000x!';
    if ($('heroSubtext')) $('heroSubtext').textContent = cfg.heroSubtext || '';
    if ($('capBadge')) $('capBadge').textContent = 'Max Payout: KSH ' + Number(cfg.maxWinCap || 250000).toLocaleString();
    if ($('footerLicenseText')) $('footerLicenseText').textContent = cfg.licenseNotice || '';
    if ($('footerAgeBadge')) $('footerAgeBadge').textContent = (cfg.minAge || 18) + '+ PLAY RESPONSIBLY';
    if ($('footerCopy')) $('footerCopy').textContent = '© 2026 ' + (cfg.operatorName || cfg.brandName || 'ROCKET PRO') + '.';
    if ($('footerEmail')) $('footerEmail').textContent = cfg.supportEmail || 'support@rocketpro.local';
    if ($('heroAuthBtn') && !user) $('heroAuthBtn').textContent = cfg.heroCtaText || 'Join & Claim Bonus';
    if ($('lobbySectionTitle')) $('lobbySectionTitle').textContent = cfg.lobbySectionTitle || 'Popular & Exclusive Games';
    if ($('authConsentAge')) $('authConsentAge').textContent = (cfg.minAge || 18) + '+';
    if ($('consentModalTitle') && cfg.consentTitle) $('consentModalTitle').textContent = cfg.consentTitle;
    if ($('consentModalBody') && cfg.consentBody) $('consentModalBody').textContent = cfg.consentBody;
    if ($('maintenanceBanner')) {
      $('maintenanceBanner').textContent = cfg.maintenanceMessage || 'Maintenance mode active.';
      $('maintenanceBanner').classList.toggle('hidden', !cfg.maintenanceMode);
    }
    if (cfg.consentRequired !== false && !localStorage.getItem('rx_consent_v1') && $('consentModal')) {
      $('consentModal').classList.remove('hidden');
    }

    const ge = cfg.gamesEnabled || {};
    const tileMap = { rocket: 'tileRocket', wheel: 'tileWheel', dice: 'tileDice', mines: 'tileMines' };
    Object.entries(tileMap).forEach(([k, id]) => { if ($(id)) $(id).classList.toggle('is-disabled', ge[k] === false); });

    ['betAmount1', 'betAmount2', 'wheelStake', 'diceStake', 'minesStake'].forEach((id) => {
      if ($(id)) { $(id).min = cfg.minBet || 10; $(id).max = cfg.maxBet || 25000; }
    });
    if (cfg.recentWins) recentWins = cfg.recentWins;
    renderCrashHistory(cfg.recentCrashes || []);
    rotatePromo();
    rotateWinner();
    if (user) renderUser();
  }

  function renderCrashHistory(list) {
    const wrap = $('crashHistory');
    wrap.textContent = '';
    const lbl = document.createElement('span');
    lbl.className = 'hist-label';
    lbl.textContent = 'Recent';
    wrap.appendChild(lbl);
    if (!list.length) {
      const empty = document.createElement('span');
      empty.style.fontSize = '0.72rem';
      empty.style.color = '#7b8299';
      empty.textContent = 'Live feed active';
      wrap.appendChild(empty);
      return;
    }
    list.forEach((m) => {
      const val = Number(m);
      const pill = document.createElement('span');
      pill.className = 'pill ' + (val >= 5 ? 'high' : (val >= 2 ? 'mid' : 'low'));
      pill.textContent = val.toFixed(2) + 'x';
      wrap.appendChild(pill);
    });
  }

  function renderUser() {
    if ($('walletUserTag')) $('walletUserTag').textContent = user ? ('• @' + user.username) : '';
    if (!user) {
      $('balanceVal').textContent = '0.00';
      if ($('walletPill')) $('walletPill').classList.add('hidden');
      $('openAuthBtn').classList.remove('hidden');
      $('openJoinBtn').classList.remove('hidden');
      $('logoutBtn').classList.add('hidden');
      return;
    }
    $('balanceVal').textContent = Number(user.balance).toFixed(2);
    if ($('walletPill')) $('walletPill').classList.remove('hidden');
    $('openAuthBtn').classList.add('hidden');
    $('openJoinBtn').classList.add('hidden');
    $('logoutBtn').classList.remove('hidden');

    $('myRefLink').value = `${window.location.origin}/r/${user.refCode}`;
    $('statInvited').textContent = String(user.invitedCount || 0);
    $('statRefEarned').textContent = 'KSH ' + Number(user.referralEarnings || 0).toFixed(0);
    $('statRefCode').textContent = user.refCode;
    if (config) {
      $('refProgramDesc').textContent =
        `Share your ${config.brandName} link: invited friends get +KSH ${config.refSignupBonus} bonus, ` +
        `and you earn +KSH ${config.refInviterReward} per signup + ${config.refBetCommissionPct}% wager commission (strictly play-only; non-withdrawable).`;
    }
    const tbody = $('refTableBody');
    tbody.textContent = '';
    const rows = user.invitedUsers || [];
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 3; td.style.color = '#8b91a7'; td.textContent = 'No invites yet — copy and share your link!';
      tr.appendChild(td); tbody.appendChild(tr);
    } else {
      rows.forEach((r) => {
        const tr = document.createElement('tr');
        [r.username, '+KSH ' + Number(r.bonus || 0).toFixed(0), '+KSH ' + Number(r.commissionEarned || 0).toFixed(2)].forEach((txt) => {
          const td = document.createElement('td'); td.textContent = txt; tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }
  }

  function setAuthMode(mode) {
    authMode = mode;
    if (mode === 'register') {
      $('authModalTitle').textContent = 'Join ' + ((config && config.brandName) || 'ROCKET PRO');
      $('tabRegBtn').className = 'btn-gold';
      $('tabLoginBtn').className = 'btn-ghost';
      $('refInputWrap').classList.remove('hidden');
      if ($('authConsentWrap')) $('authConsentWrap').classList.remove('hidden');
      if ($('authConsentChk')) $('authConsentChk').required = true;
      $('authSubmitBtn').textContent = 'Create Account & Play';
    } else {
      $('authModalTitle').textContent = 'Pilot Log in';
      $('tabLoginBtn').className = 'btn-gold';
      $('tabRegBtn').className = 'btn-ghost';
      $('refInputWrap').classList.add('hidden');
      if ($('authConsentWrap')) $('authConsentWrap').classList.add('hidden');
      if ($('authConsentChk')) $('authConsentChk').required = false;
      $('authSubmitBtn').textContent = 'Log in & Enter';
    }
    $('authMsg').classList.add('hidden');
  }

  function openAuth(mode = 'login') {
    setAuthMode(mode);
    $('authModal').classList.remove('hidden');
  }

  // --- GAME 1: AGGRESSIVE ROCKET PRO CANVAS & ANTICIPATION ENGINE ---
  const stars = Array.from({ length: 85 }, () => ({
    x: Math.random(), y: Math.random(),
    r: 0.7 + Math.random() * 1.9,
    a: 0.28 + Math.random() * 0.7,
    s: 0.4 + Math.random() * 1.25
  }));
  const particles = [];
  let shockwave = 0;
  let lastFrameTs = performance.now();
  let lastPhase = '';

  function spawnExhaust(x, y, angle, count, launchpad = false) {
    for (let i = 0; i < count; i++) {
      const spread = (Math.random() - 0.5) * (launchpad ? 1.1 : 0.42);
      const speed = launchpad ? (0.9 + Math.random() * 2.4) : (3.0 + Math.random() * 5.8);
      const isSmoke = launchpad || Math.random() > 0.72;
      particles.push({
        x, y,
        vx: -Math.cos(angle + spread) * speed,
        vy: -Math.sin(angle + spread) * speed,
        life: 1,
        decay: isSmoke ? (0.02 + Math.random() * 0.015) : (0.036 + Math.random() * 0.026),
        size: isSmoke ? (4.5 + Math.random() * 5.5) : (2.4 + Math.random() * 4.2),
        color: launchpad
          ? 'rgba(220,230,245,0.42)'
          : (isSmoke ? 'rgba(255,145,80,0.42)' : (Math.random() > 0.55 ? '#ff2b3a' : (Math.random() > 0.35 ? '#ffd400' : '#7ae9ff')))
      });
    }
  }

  function spawnExplosion(x, y) {
    shockwave = 1;
    for (let i = 0; i < 60; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 2.4 + Math.random() * 8.5;
      particles.push({
        x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 1,
        decay: 0.015 + Math.random() * 0.02, size: 3 + Math.random() * 5.5,
        color: i % 3 === 0 ? '#ffd400' : (i % 2 === 0 ? '#ff2b3a' : '#ff7b00')
      });
    }
  }

  function drawAggressiveRocket(ctx, x, y, angle, mult, phase, now, scale) {
    if (phase === 'CRASHED') return;
    ctx.save();
    const flying = phase === 'FLYING';
    const vib = flying ? Math.min(4.2, 0.7 + (mult - 1) * 0.55) : 0;
    const vx = vib ? (Math.random() - 0.5) * vib : 0;
    const vy = vib ? (Math.random() - 0.5) * vib : Math.sin(now * 0.0055) * 2.2;
    ctx.translate(x + vx, y + vy);
    ctx.rotate(angle);
    ctx.scale(scale, scale);

    // Thruster bloom aura matching rocket
    const bloom = ctx.createRadialGradient(-20, 0, 2, -20, 0, flying ? 44 : 20);
    bloom.addColorStop(0, flying ? 'rgba(255, 196, 64, 0.65)' : 'rgba(229, 27, 36, 0.25)');
    bloom.addColorStop(1, 'rgba(229, 27, 36, 0)');
    ctx.fillStyle = bloom;
    ctx.beginPath(); ctx.arc(-20, 0, flying ? 44 : 20, 0, Math.PI * 2); ctx.fill();

    // Roaring plasma afterburner + shock diamonds
    if (flying) {
      const surge = 28 + Math.random() * 20 + Math.min(34, mult * 3.1);
      const plasma = ctx.createLinearGradient(-16, 0, -16 - surge, 0);
      plasma.addColorStop(0, '#ffffff');
      plasma.addColorStop(0.2, '#7ce8ff');
      plasma.addColorStop(0.48, '#ffd400');
      plasma.addColorStop(0.78, '#ff2a38');
      plasma.addColorStop(1, 'rgba(229, 27, 36, 0)');
      ctx.fillStyle = plasma;
      ctx.beginPath();
      ctx.moveTo(-16, -7.5);
      ctx.lineTo(-16 - surge, 0);
      ctx.lineTo(-16, 7.5);
      ctx.closePath();
      ctx.fill();

      // Mach vapor shock cone above 2.0x
      if (mult >= 2.0) {
        ctx.strokeStyle = 'rgba(180, 235, 255, ' + Math.min(0.45, (mult - 1.5) * 0.1) + ')';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(-14, -22);
        ctx.quadraticCurveTo(18, -11, 35, 0);
        ctx.quadraticCurveTo(18, 11, -14, 22);
        ctx.stroke();
      }
    }

    const crimson = getComputedStyle(document.documentElement).getPropertyValue('--accent-crimson').trim() || '#e51b24';

    // Aggressive swept delta wings
    const wingGrad = ctx.createLinearGradient(-22, -22, -2, 0);
    wingGrad.addColorStop(0, '#ff3342');
    wingGrad.addColorStop(0.55, '#a80914');
    wingGrad.addColorStop(1, '#26080f');
    ctx.fillStyle = wingGrad;
    ctx.beginPath(); ctx.moveTo(4, -7); ctx.lineTo(-21, -22); ctx.lineTo(-16, -6); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(4, 7); ctx.lineTo(-21, 22); ctx.lineTo(-16, 6); ctx.closePath(); ctx.fill();

    // Wingtip amber strobes
    ctx.fillStyle = '#ffd400';
    ctx.beginPath(); ctx.arc(-20.5, -21.5, 1.4, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(-20.5, 21.5, 1.4, 0, Math.PI * 2); ctx.fill();

    // Twin engine nozzle shroud
    ctx.fillStyle = '#1d2230';
    ctx.strokeStyle = '#6f7996';
    ctx.lineWidth = 1.1;
    ctx.beginPath(); ctx.moveTo(-12, -6); ctx.lineTo(-18.5, -8); ctx.lineTo(-18.5, 8); ctx.lineTo(-12, 6); ctx.closePath(); ctx.fill(); ctx.stroke();

    // Stealth interceptor titanium-carbon fuselage
    const hullGrad = ctx.createLinearGradient(0, -11, 0, 11);
    hullGrad.addColorStop(0, '#cfd7ea');
    hullGrad.addColorStop(0.28, '#f5f7fc');
    hullGrad.addColorStop(0.55, '#46506b');
    hullGrad.addColorStop(1, '#1a2030');
    ctx.fillStyle = hullGrad;
    ctx.beginPath();
    ctx.moveTo(33, 0);
    ctx.lineTo(14, -9.5);
    ctx.lineTo(-13, -8.5);
    ctx.lineTo(-15, 0);
    ctx.lineTo(-13, 8.5);
    ctx.lineTo(14, 9.5);
    ctx.closePath();
    ctx.fill();

    // Aggressive crimson spear nosecone
    const noseGrad = ctx.createLinearGradient(12, -7, 33, 7);
    noseGrad.addColorStop(0, '#ff3b47');
    noseGrad.addColorStop(0.6, crimson);
    noseGrad.addColorStop(1, '#70050b');
    ctx.fillStyle = noseGrad;
    ctx.beginPath();
    ctx.moveTo(33, 0);
    ctx.lineTo(15, -8.8);
    ctx.lineTo(11, 0);
    ctx.lineTo(15, 8.8);
    ctx.closePath();
    ctx.fill();

    // Angular armored fighter canopy
    ctx.fillStyle = '#070c17';
    ctx.strokeStyle = '#ffd400';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(12, 0);
    ctx.lineTo(4, -4.4);
    ctx.lineTo(-6, -3.5);
    ctx.lineTo(-6, 3.5);
    ctx.lineTo(4, 4.4);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Dorsal racing stripe
    ctx.fillStyle = '#ffd400';
    ctx.fillRect(-11, -1.1, 4, 2.2);

    ctx.restore();
  }

  function updateSlotCardsUI(mult) {
    for (const s of [1, 2]) {
      const slot = liveState.slots[s];
      const card = $('betCard' + s);
      const btn = $('slotBtn' + s);
      const tag = $('slot' + s + 'Status');
      card.classList.remove('is-live', 'is-queued');

      if (!slot) {
        btn.disabled = false; btn.className = 'btn-launch';
        if (liveState.phase === 'BETTING') { btn.textContent = 'PLACE BET ' + s; tag.textContent = 'Ready'; }
        else { btn.textContent = 'BET NEXT'; tag.textContent = 'Queue next'; }
      } else if (slot.state === 'active') {
        card.classList.add('is-live');
        if (liveState.phase === 'FLYING') {
          btn.disabled = false; btn.className = 'btn-cashout';
          btn.textContent = 'EJECT KSH ' + (slot.amount * mult).toFixed(0);
          tag.textContent = 'Flying (KSH ' + slot.amount + ')';
        } else {
          btn.disabled = false; btn.className = 'btn-cancel';
          btn.textContent = 'CANCEL (' + slot.amount + ')';
          tag.textContent = 'Locked';
        }
      } else if (slot.state === 'queued') {
        card.classList.add('is-queued');
        btn.disabled = false; btn.className = 'btn-queued';
        btn.textContent = 'CANCEL (' + slot.amount + ')';
        tag.textContent = 'Queued';
      } else if (slot.state === 'won') {
        btn.disabled = false; btn.className = 'btn-launch';
        btn.textContent = 'BET NEXT';
        tag.textContent = '+KSH ' + Number(slot.winAmount).toFixed(0) + ' @ ' + Number(slot.cashedOutAt).toFixed(2) + 'x';
      } else {
        btn.disabled = false; btn.className = 'btn-launch';
        btn.textContent = 'BET NEXT';
        tag.textContent = 'Crashed';
      }
    }
  }

  function renderCanvasLoop(now) {
    const dt = Math.min(0.05, (now - lastFrameTs) / 1000);
    lastFrameTs = now;

    if (currentView === 'rocket') {
      const canvas = $('flightCanvas');
      const ctx = canvas.getContext('2d');
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssW = canvas.clientWidth || 600;
      const cssH = canvas.clientHeight || 240;
      if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      let currentMult = liveState.mult || 1.00;
      if (liveState.phase === 'FLYING' && liveState.localFlightStart > 0) {
        currentMult = clientMultAtElapsed(Date.now() - liveState.localFlightStart, liveState.pace);
      } else if (liveState.phase === 'CRASHED') {
        currentMult = Number(liveState.crashAt || liveState.mult || 1.00);
      } else {
        currentMult = 1.00;
        const remMs = Math.max(0, liveState.localBettingEnd - Date.now());
        $('countdownFill').style.width = Math.min(100, (remMs / 5500) * 100) + '%';
        $('arenaSubReadout').textContent = 'Ignition in ' + (remMs / 1000).toFixed(1) + 's';
      }

      const disp = $('multiplier-display');
      if (liveState.phase === 'FLYING') {
        const nextMile = currentMult >= 10 ? 10 : (currentMult >= 5 ? 5 : (currentMult >= 2 ? 2 : 1));
        if (nextMile > lastMilestone) { lastMilestone = nextMile; SFX.milestone(); }
        disp.textContent = currentMult.toFixed(2) + 'x';
        disp.className = 'mult-flying';
        const pNow = liveState.pace || DEFAULT_PACE;
        const secNow = liveState.localFlightStart > 0 ? Math.max(0, (Date.now() - liveState.localFlightStart) / 1000) : 0;
        const surgeFactor = Math.max(0.12, 0.98 - 0.24 * Math.exp(-secNow / pNow.rampSec) + pNow.amp * Math.sin(pNow.freq * secNow + pNow.phi));
        $('arenaStateTag').textContent = currentMult >= 4 ? 'OVERDRIVE' : (surgeFactor > 1.18 ? 'TURBO SURGE' : (surgeFactor < 0.45 ? 'TENSE CLIMB' : 'IN FLIGHT'));
        $('arenaSubReadout').textContent = 'Mach ' + (1 + (currentMult - 1) * 0.65 + surgeFactor * 0.4).toFixed(1) + (surgeFactor > 1.18 ? ' • Afterburner surge!' : (surgeFactor < 0.45 ? ' • Holding breath...' : ' • Altitude climbing'));
        $('countdownWrap').classList.add('hidden');
      } else if (liveState.phase === 'BETTING') {
        disp.textContent = 'READY';
        disp.className = '';
        $('arenaStateTag').textContent = 'LAUNCH PAD';
        $('countdownWrap').classList.remove('hidden');
      } else {
        disp.textContent = currentMult.toFixed(2) + 'x';
        disp.className = 'mult-crashed';
        $('arenaStateTag').textContent = 'FLEW AWAY';
        $('arenaSubReadout').textContent = 'Detonated @ ' + currentMult.toFixed(2) + 'x';
        $('countdownWrap').classList.add('hidden');
      }

      updateSlotCardsUI(currentMult);

      // Dynamic matching orbital sky + crimson horizon glow
      const skyGlow = ctx.createRadialGradient(cssW * 0.18, cssH * 0.95, 10, cssW * 0.3, cssH * 0.8, cssW * 0.75);
      skyGlow.addColorStop(0, liveState.phase === 'CRASHED' ? 'rgba(255,40,60,0.32)' : 'rgba(229,27,36,0.22)');
      skyGlow.addColorStop(1, 'rgba(5,7,14,0)');
      ctx.fillStyle = skyGlow;
      ctx.fillRect(0, 0, cssW, cssH);

      const pPace = liveState.pace || DEFAULT_PACE;
      const secFly = (liveState.phase === 'FLYING' && liveState.localFlightStart > 0) ? Math.max(0, (Date.now() - liveState.localFlightStart) / 1000) : 0;
      const liveSurge = liveState.phase === 'FLYING' ? Math.max(0.12, 0.98 - 0.24 * Math.exp(-secFly / pPace.rampSec) + pPace.amp * Math.sin(pPace.freq * secFly + pPace.phi)) : 0.5;
      const starSpeed = liveState.phase === 'FLYING' ? (0.12 + (0.28 + Math.min(2.1, (currentMult - 1) * 0.32)) * (0.4 + liveSurge * 0.85)) : 0.025;
      stars.forEach((st) => {
        st.x -= starSpeed * st.s * dt;
        st.y += starSpeed * 0.38 * st.s * dt;
        if (st.x < 0) st.x = 1;
        if (st.y > 1) st.y = 0;
        const sx = st.x * cssW; const sy = st.y * cssH;
        if (liveState.phase === 'FLYING' && currentMult > 1.7) {
          ctx.strokeStyle = 'rgba(255, 225, 195, ' + (st.a * 0.45) + ')';
          ctx.lineWidth = st.r * 0.85;
          ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + Math.min(30, currentMult * 3.5), sy - Math.min(12, currentMult * 1.4)); ctx.stroke();
        } else {
          ctx.fillStyle = 'rgba(255,255,255,' + st.a + ')';
          ctx.beginPath(); ctx.arc(sx, sy, st.r, 0, Math.PI * 2); ctx.fill();
        }
      });

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
      ctx.lineWidth = 1;
      for (let gx = 60; gx < cssW; gx += 75) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, cssH); ctx.stroke(); }
      for (let gy = 48; gy < cssH; gy += 54) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(cssW, gy); ctx.stroke(); }

      const progress = liveState.phase === 'BETTING' ? 0.06 : Math.min(0.94, Math.log(Math.max(1, currentMult)) / Math.log(14));
      const startX = 34; const startY = cssH - 24;
      const endX = startX + (cssW - 92) * progress;
      const endY = startY - (cssH - 92) * Math.pow(progress, 1.42);
      const angle = liveState.phase === 'BETTING' ? -0.46 : (-Math.atan2((startY - endY) * 1.28, Math.max(28, endX - startX)) - (liveState.phase === 'FLYING' ? Math.min(0.14, Math.max(-0.04, (liveSurge - 0.8) * 0.11)) : 0));

      if (liveState.phase !== 'BETTING') {
        const grad = ctx.createLinearGradient(0, endY, 0, startY);
        if (liveState.phase === 'CRASHED') { grad.addColorStop(0, 'rgba(255, 45, 70, 0.38)'); grad.addColorStop(1, 'rgba(255, 45, 70, 0.01)'); }
        else { grad.addColorStop(0, 'rgba(229, 27, 36, 0.44)'); grad.addColorStop(0.55, 'rgba(255, 140, 26, 0.16)'); grad.addColorStop(1, 'rgba(255, 212, 0, 0.01)'); }
        ctx.beginPath(); ctx.moveTo(startX, startY); ctx.quadraticCurveTo(startX + (endX - startX) * 0.68, startY, endX, endY); ctx.lineTo(endX, startY); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();

        const strokeGrad = ctx.createLinearGradient(startX, startY, endX, endY);
        if (liveState.phase === 'CRASHED') { strokeGrad.addColorStop(0, '#ff3b4e'); strokeGrad.addColorStop(1, '#ff7a87'); }
        else { strokeGrad.addColorStop(0, '#e51b24'); strokeGrad.addColorStop(0.5, '#ff8c1a'); strokeGrad.addColorStop(1, '#ffd400'); }
        ctx.beginPath(); ctx.moveTo(startX, startY); ctx.quadraticCurveTo(startX + (endX - startX) * 0.68, startY, endX, endY); ctx.strokeStyle = strokeGrad; ctx.lineWidth = 4.5; ctx.stroke();
      }

      const rocketScale = cssW < 500 ? 1.25 : 1.55;
      if (liveState.phase === 'FLYING') spawnExhaust(endX - Math.cos(angle) * 21 * rocketScale, endY - Math.sin(angle) * 21 * rocketScale, angle, liveSurge > 1.15 ? 4 : (liveSurge < 0.45 ? 1 : 2), false);
      else if (liveState.phase === 'BETTING' && Math.random() < 0.42) spawnExhaust(endX - Math.cos(angle) * 19 * rocketScale, endY - Math.sin(angle) * 19 * rocketScale, angle, 1, true);

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i]; p.x += p.vx; p.y += p.vy; p.life -= p.decay;
        if (p.life <= 0) { particles.splice(i, 1); continue; }
        ctx.globalAlpha = Math.max(0, p.life); ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;

      if (shockwave > 0) {
        const rad = (1.05 - shockwave) * 125;
        ctx.strokeStyle = 'rgba(255, 59, 78, ' + shockwave + ')'; ctx.lineWidth = 3.8;
        ctx.beginPath(); ctx.arc(endX, endY, rad, 0, Math.PI * 2); ctx.stroke();
        shockwave = Math.max(0, shockwave - 0.03);
      }

      drawAggressiveRocket(ctx, endX, endY, angle, currentMult, liveState.phase, now, rocketScale);
    }
    requestAnimationFrame(renderCanvasLoop);
  }

  function renderLiveBets(list = []) {
    const body = $('liveBetsBody');
    const cnt = $('liveBetsCount');
    if (!body) return;
    if (cnt) cnt.textContent = list.length + ' active';
    body.textContent = '';
    if (!list.length) {
      const tr = document.createElement('tr'); const td = document.createElement('td');
      td.colSpan = 4; td.style.color = '#8b91a7'; td.textContent = 'No bets placed in current flight yet.';
      tr.appendChild(td); body.appendChild(tr); return;
    }
    list.forEach((b) => {
      const tr = document.createElement('tr');
      const cx = b.state === 'won' ? (Number(b.cashedOutAt).toFixed(2) + 'x') : (b.state === 'lost' ? 'Crashed' : 'Flying');
      const pay = b.state === 'won' ? ('+KSH ' + Number(b.winAmount).toFixed(0)) : '-';
      [b.player, 'KSH ' + Number(b.amount).toFixed(0), cx, pay].forEach((txt, idx) => {
        const td = document.createElement('td'); td.textContent = txt;
        if (idx === 3 && b.state === 'won') td.style.color = 'var(--win-green)';
        if (idx === 2 && b.state === 'lost') td.style.color = 'var(--loss-red)';
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
  }

  async function syncLiveState(force = false) {
    if (!force && document.hidden) return;
    try {
      const res = await fetch('/api/live/state');
      if (!res.ok) return;
      const st = await res.json();
      const prevPhase = lastPhase;
      lastPhase = st.phase;

      liveState.phase = st.phase;
      liveState.roundId = st.roundId;
      liveState.mult = st.mult;
      liveState.crashAt = st.crashAt;
      if (st.pace) liveState.pace = st.pace;
      liveState.slots = st.slots || { 1: null, 2: null };

      if (st.phase === 'FLYING') liveState.localFlightStart = Date.now() - (st.elapsedMs || 0);
      else if (st.phase === 'BETTING') liveState.localBettingEnd = Date.now() + (st.countdownMs || 0);
      if (st.recentWins) recentWins = st.recentWins;
      if (st.liveBets) renderLiveBets(st.liveBets);

      const arenaEl = document.querySelector('.arena');
      if (st.phase !== prevPhase && arenaEl) {
        arenaEl.classList.remove('is-flying', 'is-won', 'arena-shake');
        if (st.phase === 'FLYING') { arenaEl.classList.add('is-flying'); lastMilestone = 1; SFX.takeoff(); }
        else if (st.phase === 'CRASHED') {
          void arenaEl.offsetWidth;
          arenaEl.classList.add('arena-shake'); SFX.crash();
          const canvas = $('flightCanvas');
          const cssW = canvas.clientWidth || 600;
          const cssH = canvas.clientHeight || 240;
          const p = Math.min(0.94, Math.log(Math.max(1, st.crashAt || 1)) / Math.log(14));
          spawnExplosion(34 + (cssW - 92) * p, cssH - 24 - (cssH - 92) * Math.pow(p, 1.42));
          renderCrashHistory(st.recentCrashes || []);
        } else if (st.phase === 'BETTING') {
          renderCrashHistory(st.recentCrashes || []);
        }
      }
      if (st.balance !== null && st.balance !== undefined && user) {
        user.balance = st.balance;
        $('balanceVal').textContent = Number(st.balance).toFixed(2);
      }
    } catch (_) {}
  }

  async function handleSlotAction(slotNum) {
    if (!user) return openAuth('login');
    const slot = liveState.slots[slotNum];

    if (slot && slot.state === 'active' && liveState.phase === 'FLYING') {
      const res = await fetch('/api/live/cashout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slot: slotNum })
      });
      const d = await res.json();
      if (res.ok && d.result === 'won') {
        user.balance = d.balance;
        $('balanceVal').textContent = Number(d.balance).toFixed(2);
        document.querySelector('.arena').classList.add('is-won');
        SFX.cashout();
        setStatus('gameStatus', `Deck ${slotNum} ejected +KSH ${Number(d.winAmount).toFixed(2)} @ ${Number(d.cashedOutAt).toFixed(2)}x!`, 'ok');
      } else {
        setStatus('gameStatus', d.error || 'Missed ejection before crash.', 'err');
      }
      return syncLiveState();
    }

    if (slot && (slot.state === 'active' || slot.state === 'queued')) {
      const res = await fetch('/api/live/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slot: slotNum })
      });
      const d = await res.json();
      if (res.ok) {
        user.balance = d.balance;
        $('balanceVal').textContent = Number(d.balance).toFixed(2);
        setStatus('gameStatus', `Deck ${slotNum} refunded KSH.`, '');
      }
      return syncLiveState();
    }

    const amount = Number($('betAmount' + slotNum).value);
    const autoRaw = $('autoCashout' + slotNum).value.trim();
    const autoCashout = autoRaw ? Number(autoRaw) : 0;

    const res = await fetch('/api/live/bet', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slot: slotNum, amount, autoCashout })
    });
    const d = await res.json();
    if (!res.ok) return setStatus('gameStatus', d.error || 'Could not place bet.', 'err');
    user.balance = d.balance;
    $('balanceVal').textContent = Number(d.balance).toFixed(2);
    SFX.click();
    setStatus('gameStatus', d.queued ? `Deck ${slotNum} queued for next takeoff.` : `Deck ${slotNum} armed for launch!`, 'ok');
    syncLiveState();
  }

  // --- GAME 2: SPIN & WIN WHEEL (ENHANCED) ---
  const WHEEL_LABELS = ['0x', '1.5x', '0.5x', '2x', '1.2x', '3x', '5x', '10x'];
  const WHEEL_COLORS = ['#232a3d', '#1565a8', '#333b52', '#00a86b', '#56328a', '#e51b24', '#ff7a14', '#ffd400'];

  function drawWheel(rot) {
    const canvas = $('wheelCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const cx = canvas.width / 2; const cy = canvas.height / 2; const r = cx - 10;
    const slice = (Math.PI * 2) / WHEEL_LABELS.length;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    WHEEL_LABELS.forEach((lbl, i) => {
      const a0 = rot + i * slice - Math.PI / 2 - slice / 2;
      const a1 = a0 + slice;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, r, a0, a1); ctx.closePath();
      ctx.fillStyle = WHEEL_COLORS[i]; ctx.fill();
      if (i === wheelHighlightIdx) {
        ctx.fillStyle = 'rgba(255,255,255,0.22)';
        ctx.fill();
      }
      ctx.strokeStyle = '#0f131f'; ctx.lineWidth = 2.4; ctx.stroke();

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(a0 + slice / 2);
      ctx.fillStyle = i === 7 ? '#111' : '#fff';
      ctx.font = '900 14px system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(lbl, r - 16, 5);
      ctx.restore();

      // Metallic rim peg
      const px = cx + Math.cos(a0) * (r - 2);
      const py = cy + Math.sin(a0) * (r - 2);
      ctx.beginPath(); ctx.arc(px, py, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#ffd400'; ctx.fill();
    });

    ctx.beginPath(); ctx.arc(cx, cy, 24, 0, Math.PI * 2);
    ctx.fillStyle = '#121622'; ctx.fill();
    ctx.strokeStyle = '#ffd400'; ctx.lineWidth = 3.5; ctx.stroke();
  }

  async function spinWheel() {
    if (wheelSpinning) return;
    if (!user) return openAuth('login');
    const amount = Number($('wheelStake').value);
    wheelSpinning = true;
    wheelHighlightIdx = -1;
    $('spinBtn').disabled = true;
    setStatus('wheelStatus', 'Spinning prize wheel...', '');

    const res = await fetch('/api/games/wheel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount })
    });
    const d = await res.json();
    if (!res.ok) {
      wheelSpinning = false; $('spinBtn').disabled = false;
      return setStatus('wheelStatus', d.error || 'Cannot spin.', 'err');
    }

    const slice = (Math.PI * 2) / WHEEL_LABELS.length;
    const targetRot = (Math.PI * 2 * 6) - (d.segmentIndex * slice);
    const startRot = wheelAngle % (Math.PI * 2);
    const startTs = performance.now();
    const dur = 2700;

    let lastSliceIdx = -1;
    function anim(now) {
      const t = Math.min(1, (now - startTs) / dur);
      const ease = 1 - Math.pow(1 - t, 3.3);
      wheelAngle = startRot + (targetRot - startRot) * ease;
      const sIdx = Math.floor(wheelAngle / slice);
      if (sIdx !== lastSliceIdx && t < 0.98) { lastSliceIdx = sIdx; SFX.wheelTick(); }
      if (t >= 1) wheelHighlightIdx = d.segmentIndex;
      drawWheel(wheelAngle);
      if (t < 1) return requestAnimationFrame(anim);

      wheelSpinning = false; $('spinBtn').disabled = false;
      user.balance = d.balance;
      $('balanceVal').textContent = Number(d.balance).toFixed(2);
      if (d.result === 'won') { SFX.cashout(); setStatus('wheelStatus', `Landed on ${d.label}! Won +KSH ${Number(d.winAmount).toFixed(2)}!`, 'ok'); }
      else setStatus('wheelStatus', `Landed on ${d.label}. Spin again!`, 'err');
    }
    requestAnimationFrame(anim);
  }

  // --- GAME 3: SIX DICE (3D PIP DICE) ---
  const PIP_MAP = {
    1: [4],
    2: [0, 8],
    3: [0, 4, 8],
    4: [0, 2, 6, 8],
    5: [0, 2, 4, 6, 8],
    6: [0, 2, 3, 5, 6, 8]
  };

  function renderDiePips(el, val) {
    if (!el) return;
    const on = new Set(PIP_MAP[val] || [4]);
    el.textContent = '';
    for (let i = 0; i < 9; i++) {
      const dot = document.createElement('span');
      dot.className = 'die-pip' + (on.has(i) ? ' on' : '') + ((val === 1 && i === 4) ? ' red' : '');
      el.appendChild(dot);
    }
  }

  async function rollDice() {
    if (diceRolling) return;
    if (!user) return openAuth('login');
    const amount = Number($('diceStake').value);
    diceRolling = true;
    $('rollDiceBtn').disabled = true;
    $('die1Box').classList.add('rolling');
    $('die2Box').classList.add('rolling');
    SFX.diceRoll();
    setStatus('diceStatus', 'Rolling dice...', '');

    const res = await fetch('/api/games/dice', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount, mode: diceMode })
    });
    const d = await res.json();

    setTimeout(() => {
      $('die1Box').classList.remove('rolling');
      $('die2Box').classList.remove('rolling');
      diceRolling = false;
      $('rollDiceBtn').disabled = false;
      if (!res.ok) return setStatus('diceStatus', d.error || 'Roll failed.', 'err');

      renderDiePips($('die1Box'), d.d1);
      renderDiePips($('die2Box'), d.d2);
      user.balance = d.balance;
      $('balanceVal').textContent = Number(d.balance).toFixed(2);
      if (d.result === 'won') { SFX.cashout(); setStatus('diceStatus', `Rolled ${d.d1} + ${d.d2} = ${d.sum} (${d.mult}x)! Won +KSH ${Number(d.winAmount).toFixed(2)}!`, 'ok'); }
      else setStatus('diceStatus', `Rolled ${d.d1} + ${d.d2} = ${d.sum}. Try again!`, 'err');
    }, 520);
  }

  // --- GAME 4: MYSTERY MINES ---
  function buildMinesGrid() {
    const grid = $('minesGrid');
    grid.textContent = '';
    for (let i = 0; i < 25; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mine-cell';
      btn.dataset.idx = i;
      btn.textContent = '?';
      btn.addEventListener('click', () => pickMineTile(i, btn));
      grid.appendChild(btn);
    }
  }

  async function startMines() {
    if (!user) return openAuth('login');
    const amount = Number($('minesStake').value);
    const minesCount = Number($('minesCount').value);
    const res = await fetch('/api/games/mines/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount, minesCount })
    });
    const d = await res.json();
    if (!res.ok) return setStatus('minesStatus', d.error || 'Could not start vault.', 'err');

    user.balance = d.balance;
    $('balanceVal').textContent = Number(d.balance).toFixed(2);
    minesActive = true;
    minesOpened = [];
    buildMinesGrid();
    $('minesMultBadge').textContent = '1.00x';
    if ($('minesNextBadge')) $('minesNextBadge').textContent = 'Tap 1st tile';
    $('minesStartBtn').disabled = true;
    $('minesCashBtn').disabled = true;
    $('minesCashBtn').textContent = 'CASH OUT';
    setStatus('minesStatus', 'Vault armed! Uncover gold stars without hitting bombs.', '');
  }

  async function pickMineTile(index, btn) {
    if (!minesActive || minesOpened.includes(index)) return;
    const res = await fetch('/api/games/mines/pick', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index })
    });
    const d = await res.json();
    if (!res.ok) return setStatus('minesStatus', d.error || 'Pick failed.', 'err');

    if (d.boom) {
      minesActive = false;
      $('minesStartBtn').disabled = false;
      $('minesCashBtn').disabled = true;
      $('minesCashBtn').textContent = 'CASH OUT';
      if ($('minesNextBadge')) $('minesNextBadge').textContent = 'Boom!';
      d.mines.forEach((mIdx) => {
        const cell = $('minesGrid').children[mIdx];
        if (cell) { cell.classList.add('boom'); cell.textContent = '💣'; }
      });
      SFX.crash();
      setStatus('minesStatus', 'BOOM! Hit a hidden bomb.', 'err');
      return;
    }

    minesOpened.push(index);
    SFX.gem(minesOpened.length);
    btn.classList.add('safe');
    btn.textContent = '★';
    $('minesMultBadge').textContent = Number(d.mult).toFixed(2) + 'x';
    if ($('minesNextBadge') && d.nextMult) $('minesNextBadge').textContent = 'Next: ' + Number(d.nextMult).toFixed(2) + 'x';
    $('minesCashBtn').disabled = false;
    $('minesCashBtn').textContent = 'CASH OUT KSH ' + Number(d.currentPayout || d.winAmount).toFixed(0);

    if (d.clearedAll) {
      minesActive = false;
      $('minesStartBtn').disabled = false;
      $('minesCashBtn').disabled = true;
      user.balance = d.balance;
      $('balanceVal').textContent = Number(d.balance).toFixed(2);
      setStatus('minesStatus', `ALL CLEAR! Won +KSH ${Number(d.winAmount).toFixed(2)}!`, 'ok');
    } else {
      setStatus('minesStatus', `Safe! Cashout value: KSH ${Number(d.currentPayout).toFixed(2)} (${Number(d.mult).toFixed(2)}x)`, 'ok');
    }
  }

  async function cashoutMines() {
    if (!minesActive) return;
    const res = await fetch('/api/games/mines/cashout', { method: 'POST' });
    const d = await res.json();
    if (!res.ok) return setStatus('minesStatus', d.error || 'Cannot cash out.', 'err');
    minesActive = false;
    $('minesStartBtn').disabled = false;
    $('minesCashBtn').disabled = true;
    $('minesCashBtn').textContent = 'CASH OUT';
    d.mines.forEach((mIdx) => {
      const cell = $('minesGrid').children[mIdx];
      if (cell && !cell.classList.contains('safe')) { cell.classList.add('boom'); cell.textContent = '💣'; }
    });
    user.balance = d.balance;
    $('balanceVal').textContent = Number(d.balance).toFixed(2);
    SFX.cashout();
    setStatus('minesStatus', `Cashed out +KSH ${Number(d.winAmount).toFixed(2)} @ ${Number(d.mult).toFixed(2)}x!`, 'ok');
  }

  // --- M-PESA STK DEPOSIT, WITHDRAWAL & HISTORY ---
  async function checkDepositStatus(manual = false) {
    if (!activeStkRef) return;
    const res = await fetch('/api/wallet/deposit/status?ref=' + encodeURIComponent(activeStkRef));
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (manual) setStatus('stkStatusBox', d.error || 'Could not verify status.', 'err');
      return;
    }
    if (d.status === 'SUCCESS') {
      if (stkPollTimer) { clearInterval(stkPollTimer); stkPollTimer = null; }
      $('stkStatusBox').classList.remove('hidden');
      setStatus('stkStatusBox', `Confirmed! +KSH ${d.amount} credited${d.mpesaRef ? ' (Ref: ' + d.mpesaRef + ')' : ''}.`, 'ok');
      $('stkCheckBtn').classList.add('hidden');
      if (user) { user.balance = d.balance; renderUser(); }
      loadWalletHistory();
    } else if (d.status === 'FAILED') {
      if (stkPollTimer) { clearInterval(stkPollTimer); stkPollTimer = null; }
      setStatus('stkStatusBox', 'M-Pesa payment cancelled or failed.', 'err');
      $('stkCheckBtn').classList.add('hidden');
    } else if (manual) {
      setStatus('stkStatusBox', 'Still waiting for M-Pesa PIN confirmation on your phone...', '');
    }
  }

  async function loadWalletHistory() {
    if (!user) return;
    const res = await fetch('/api/wallet/history');
    if (!res.ok) return;
    const d = await res.json();
    const tbody = $('walletHistBody');
    tbody.textContent = '';
    const combined = [
      ...(d.deposits || []).map((x) => ({ type: 'Deposit', phone: x.phoneNumber, amount: x.amount, status: x.status, t: x.createdAt })),
      ...(d.withdrawals || []).map((x) => ({ type: 'Withdraw', phone: x.phoneNumber, amount: x.amount, status: x.status, t: x.createdAt }))
    ].sort((a, b) => String(b.t).localeCompare(String(a.t))).slice(0, 15);

    if (!combined.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4; td.style.color = '#8b91a7'; td.textContent = 'No wallet transactions yet.';
      tr.appendChild(td); tbody.appendChild(tr);
      return;
    }
    combined.forEach((row) => {
      const tr = document.createElement('tr');
      [row.type, row.phone, 'KSH ' + Number(row.amount).toFixed(0), row.status].forEach((val, idx) => {
        const td = document.createElement('td');
        td.textContent = val;
        if (idx === 3) td.style.color = (row.status === 'SUCCESS' || row.status === 'PAID') ? 'var(--win-green)' : ((row.status === 'FAILED' || row.status === 'REJECTED') ? 'var(--loss-red)' : 'var(--accent-gold)');
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }

  async function loadMyBets() {
    const tbody = $('myBetsBody');
    if (!user) {
      tbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-muted);">Log in to view your bet history.</td></tr>';
      return;
    }
    const res = await fetch('/api/my-bets');
    if (!res.ok) return;
    const d = await res.json();
    tbody.textContent = '';
    if (!d.bets.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4; td.style.color = '#8b91a7'; td.textContent = 'No bets placed yet.';
      tr.appendChild(td); tbody.appendChild(tr);
      return;
    }
    d.bets.forEach((b) => {
      const tr = document.createElement('tr');
      const resTxt = b.result === 'won' ? 'WON (' + (b.target || '-') + 'x)' : 'LOST';
      [b.game || 'ROCKET PRO', 'KSH ' + Number(b.amount).toFixed(0), resTxt, 'KSH ' + Number(b.winAmount || 0).toFixed(2)].forEach((txt, idx) => {
        const td = document.createElement('td');
        td.textContent = txt;
        if (idx === 2) td.style.color = b.result === 'won' ? 'var(--win-green)' : 'var(--loss-red)';
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }

  // --- EVENT BINDINGS ---
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.addEventListener('click', (e) => { e.preventDefault(); if (el.dataset.nav) switchView(el.dataset.nav); });
  });
  document.querySelectorAll('[data-wtab]').forEach((btn) => {
    btn.addEventListener('click', () => switchWalletTab(btn.dataset.wtab));
  });

  $('winnerPlayBtn').addEventListener('click', () => switchView('rocket'));
  $('topupBtn').addEventListener('click', () => openWalletModal('deposit'));
  if ($('topWithdrawBtn')) $('topWithdrawBtn').addEventListener('click', () => openWalletModal('withdraw'));
  $('bnavWalletBtn').addEventListener('click', () => openWalletModal('deposit'));
  $('promoCardRef').addEventListener('click', () => (user ? openWalletModal('refer') : openAuth('register')));
  $('heroAuthBtn').addEventListener('click', () => (user ? openWalletModal('deposit') : openAuth('register')));

  $('slotBtn1').addEventListener('click', () => handleSlotAction(1));
  $('slotBtn2').addEventListener('click', () => handleSlotAction(2));

  document.querySelectorAll('.chip-btn[data-slot]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const inp = $('betAmount' + chip.dataset.slot);
      if (chip.dataset.stake) inp.value = chip.dataset.stake;
      if (chip.dataset.mult) inp.value = Math.max(1, Math.round((Number(inp.value) || 10) * Number(chip.dataset.mult)));
    });
  });

  document.querySelectorAll('.chip-btn[data-target]').forEach((chip) => {
    chip.addEventListener('click', () => { $(chip.dataset.target).value = chip.dataset.val; });
  });

  document.querySelectorAll('[data-dice-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      diceMode = btn.dataset.diceMode;
      document.querySelectorAll('[data-dice-mode]').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
  });

  $('spinBtn').addEventListener('click', spinWheel);
  $('rollDiceBtn').addEventListener('click', rollDice);
  $('minesStartBtn').addEventListener('click', startMines);
  $('minesCashBtn').addEventListener('click', cashoutMines);
  $('refreshBetsBtn').addEventListener('click', loadMyBets);

  $('openAuthBtn').addEventListener('click', () => openAuth('login'));
  $('openJoinBtn').addEventListener('click', () => openAuth('register'));
  $('closeAuthBtn').addEventListener('click', () => $('authModal').classList.add('hidden'));
  $('tabLoginBtn').addEventListener('click', () => setAuthMode('login'));
  $('tabRegBtn').addEventListener('click', () => setAuthMode('register'));
  $('closeRefBtn').addEventListener('click', () => $('refModal').classList.add('hidden'));
  $('claimRefBtn').addEventListener('click', () => openAuth('register'));

  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const endpoint = authMode === 'register' ? '/api/register' : '/api/login';
    const res = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: $('authUser').value.trim(), password: $('authPass').value, refCode: $('authRef').value.trim(), acceptedConsent: authMode === 'register' ? Boolean($('authConsentChk') && $('authConsentChk').checked) : true })
    });
    const data = await res.json();
    if (!res.ok) {
      $('authMsg').textContent = data.error || 'Auth failed.';
      $('authMsg').classList.remove('hidden');
      return;
    }
    user = data.user;
    $('authModal').classList.add('hidden');
    $('refInviteBanner').classList.add('hidden');
    renderUser();
    syncLiveState();
    setStatus('gameStatus', `Welcome aboard, ${user.username}!`, 'ok');
  });

  if ($('userPassForm')) {
    $('userPassForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const box = $('uPassMsg');
      box.classList.remove('hidden', 'ok', 'err');
      if ($('uNewPass').value !== $('uConfirmPass').value) {
        box.textContent = 'New passwords do not match.';
        box.classList.add('err');
        return;
      }
      const res = await fetch('/api/auth/change-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: $('uCurPass').value, newPassword: $('uNewPass').value })
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        box.textContent = d.error || 'Could not update password.';
        box.classList.add('err');
        return;
      }
      $('uCurPass').value = ''; $('uNewPass').value = ''; $('uConfirmPass').value = '';
      box.textContent = 'Password updated successfully!';
      box.classList.add('ok');
    });
  }

  $('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    user = null;
    liveState.slots = { 1: null, 2: null };
    renderUser();
    setStatus('gameStatus', 'Signed out. Live session active.', '');
  });

  $('stkDepositForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!user) return openAuth('login');
    $('stkSubmitBtn').disabled = true;
    $('stkStatusBox').classList.remove('hidden');
    setStatus('stkStatusBox', 'Sending M-Pesa STK prompt to your phone...', '');

    const res = await fetch('/api/wallet/deposit/stk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: $('depPhone').value.trim(), amount: Number($('depAmount').value) })
    });
    const d = await res.json().catch(() => ({}));
    $('stkSubmitBtn').disabled = false;
    if (!res.ok) return setStatus('stkStatusBox', d.error || 'Could not initiate deposit.', 'err');

    activeStkRef = d.reference;
    setStatus('stkStatusBox', d.message + ` (Ref: ${activeStkRef})`, 'ok');
    $('stkCheckBtn').classList.remove('hidden');
    if (stkPollTimer) clearInterval(stkPollTimer);
    let ticks = 0;
    stkPollTimer = setInterval(() => {
      ticks += 1;
      if (ticks > 20) { clearInterval(stkPollTimer); stkPollTimer = null; return; }
      checkDepositStatus(false);
    }, 3500);
  });

  $('stkCheckBtn').addEventListener('click', () => checkDepositStatus(true));

  $('withdrawForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!user) return openAuth('login');
    $('wdSubmitBtn').disabled = true;
    const res = await fetch('/api/wallet/withdraw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: $('wdPhone').value.trim(), amount: Number($('wdAmount').value) })
    });
    const d = await res.json().catch(() => ({}));
    $('wdSubmitBtn').disabled = false;
    $('wdStatusBox').classList.remove('hidden');
    if (!res.ok) return setStatus('wdStatusBox', d.error || 'Withdrawal request failed.', 'err');
    user.balance = d.balance;
    renderUser();
    setStatus('wdStatusBox', `Request ${d.withdrawal.id} confirmed! Your money (KSH ${d.withdrawal.amount}) will arrive shortly via M-Pesa to ${d.withdrawal.phoneNumber}.`, 'ok');
    loadWalletHistory();
  });

  $('copyRefBtn').addEventListener('click', async () => {
    const val = $('myRefLink').value;
    if (!val) return;
    try { await navigator.clipboard.writeText(val); } catch (_) { $('myRefLink').select(); document.execCommand('copy'); }
    $('copyMsg').classList.remove('hidden');
    setTimeout(() => $('copyMsg').classList.add('hidden'), 2500);
  });

  function renderLegalDoc(tab) {
    const brand = (config && config.brandName) || 'ROCKET PRO';
    const op = (config && config.operatorName) || brand;
    const mail = (config && config.supportEmail) || 'support@rocketpro.local';
    const lic = (config && config.licenseNotice) || 'Registered Operator Platform';
    const age = (config && config.minAge) || 18;
    const refBonus = (config && config.refSignupBonus) || 0;
    const refInv = (config && config.refInviterReward) || 0;
    const refComm = (config && config.refBetCommissionPct) || 0;

    const docs = {
      terms: ['Terms of Service — ' + brand, [
        ['1. Operator & Eligibility', op + ' operates ' + brand + ' (' + lic + '). Access is restricted to users aged ' + age + '+.'],
        ['2. Wallet & Settlements', 'Deposits via M-Pesa STK Push credit once confirmed. Withdrawals are reviewed manually. All game rounds settle server-side.'],
        ['3. Non-Withdrawable Referral Funds', 'Strict Policy: Any bonus funds, signup rewards, or commissions earned through referrals are strictly play-only credits intended solely for gameplay. Direct withdrawal of referral money is strictly prohibited, and violating or abusing the referral program results in forfeiture of bonus balances and account suspension.']
      ]],
      privacy: ['Privacy & Cookie Policy', [
        ['1. Data Collected', 'Username, salted password hash, KSH transactions, round history, and referral attribution.'],
        ['2. Security', 'HttpOnly session cookies (rx_user) and rate-limited endpoints. Contact ' + mail + ' for inquiries.']
      ]],
      fairness: ['Fair Play & RNG', [
        ['1. Cryptographic RNG', 'Multipliers, wheel spins, dice rolls, and mine layouts use Node crypto.randomBytes server-side.'],
        ['2. Payout Caps', 'Operator payout caps and house edge settings enforce transparent max win limits on every round.']
      ]],
      responsible: ['Responsible Play (' + age + '+)', [
        ['1. Play Responsibly', 'Set clear KSH limits and use Auto Eject targets. Support: ' + mail + '.']
      ]],
      referrals: ['Referral Rules', [
        ['1. Branded Invites', 'Invited friends receive +KSH ' + refBonus + '; inviters earn +KSH ' + refInv + ' plus ' + refComm + '% wager commission.'],
        ['2. Strict Play-Only Policy (No Withdrawals)', 'All referral rewards, welcome bonuses, and invite commissions may ONLY be used to place bets and play games on the platform. Referral funds are strictly non-withdrawable and may not be cashed out to M-Pesa.'],
        ['3. Anti-Abuse Enforcement', 'Self-referrals, duplicate accounts, automated signups, or attempts to extract referral bonus money without genuine play are strictly prohibited and may lead to permanent account suspension and balance forfeiture.']
      ]]
    };

    const chosen = docs[tab] || docs.terms;
    $('legalModalTitle').textContent = chosen[0];
    const body = $('legalBody'); body.textContent = '';
    chosen[1].forEach(([h, p]) => {
      const h4 = document.createElement('h4'); h4.textContent = h;
      const para = document.createElement('p'); para.textContent = p;
      body.append(h4, para);
    });
    $('legalModal').classList.remove('hidden');
  }

  document.querySelectorAll('[data-legal]').forEach((btn) => btn.addEventListener('click', () => renderLegalDoc(btn.dataset.legal)));
  document.querySelectorAll('[data-legal-tab]').forEach((btn) => btn.addEventListener('click', () => renderLegalDoc(btn.dataset.legalTab)));
  $('closeLegalBtn').addEventListener('click', () => $('legalModal').classList.add('hidden'));
  if ($('acceptConsentBtn')) {
    $('acceptConsentBtn').addEventListener('click', () => {
      localStorage.setItem('rx_consent_v1', new Date().toISOString());
      $('consentModal').classList.add('hidden');
    });
  }
  if ($('consentReadTermsBtn')) {
    $('consentReadTermsBtn').addEventListener('click', () => renderLegalDoc('terms'));
  }

  (async () => {
    updateSoundBtn();
    window.addEventListener('pointerdown', () => ensureAudio(), { once: true });
    if ($('soundToggleBtn')) {
      $('soundToggleBtn').addEventListener('click', () => {
        soundEnabled = !soundEnabled;
        localStorage.setItem('rx_sound', soundEnabled ? 'on' : 'off');
        updateSoundBtn();
        if (soundEnabled) SFX.click();
      });
    }
    renderDiePips($('die1Box'), 4);
    renderDiePips($('die2Box'), 3);
    buildMinesGrid();
    drawWheel(0);
    requestAnimationFrame(renderCanvasLoop);
    setInterval(rotatePromo, 7000);
    setInterval(rotateWinner, 5000);

    try {
      const cfgRes = await fetch('/api/config');
      if (cfgRes.ok) applyConfig(await cfgRes.json());
    } catch (_) {}

    const params = new URLSearchParams(window.location.search);
    const code = (params.get('ref') || getCookie('rx_ref') || '').trim().toUpperCase();
    if (code) {
      $('authRef').value = code;
      try {
        const r = await fetch('/api/ref/' + encodeURIComponent(code));
        const d = await r.json();
        if (d.valid) {
          $('refInviteBanner').classList.remove('hidden');
          $('refBannerTitle').textContent = `${d.brandName} Official Invite (${d.code})`;
          $('refBannerBody').textContent = `Invited by ${d.inviter} — Join now for +KSH ${d.refSignupBonus} play-only welcome bonus (strictly for games; non-withdrawable).`;
        }
      } catch (_) {}
    }

    try {
      const meRes = await fetch('/api/me');
      if (meRes.ok) {
        const me = await meRes.json();
        user = me.user;
        renderUser();
      }
    } catch (_) {}

    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncLiveState(true); });
    await syncLiveState(true);
    setInterval(() => syncLiveState(false), 1100);
  })();
})();

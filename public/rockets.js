(() => {
  const $ = (id) => document.getElementById(id);
  let cachedUsers = [];
  let currentRole = 'super';

  function showStatus(el, msg, kind = 'ok') {
    if (!el) return;
    el.textContent = msg;
    el.className = 'status ' + (kind === 'err' ? 'err' : 'ok');
  }

  function cell(text, cls = '') {
    const td = document.createElement('td');
    td.textContent = text;
    if (cls) td.className = cls;
    return td;
  }

  function setLoggedIn(isIn, username = '', role = 'super') {
    currentRole = role || 'super';
    const isSuper = currentRole === 'super';
    $('loginSection').classList.toggle('hidden', isIn);
    $('dashSection').classList.toggle('hidden', !isIn);
    $('jumpPassBtn').classList.toggle('hidden', !isIn || !isSuper);
    $('refreshBtn').classList.toggle('hidden', !isIn);
    $('logoutBtn').classList.toggle('hidden', !isIn);
    $('admBadge').classList.toggle('hidden', !isIn);
    $('admBadge').textContent = username ? ((isSuper ? 'Commander: ' : 'Viewer (Read-Only): ') + username) : '';
    ['quickNav', 'liveCard', 'payheroCard', 'settingsForm', 'managedCard', 'userActionForm', 'viewerCard', 'securityCard'].forEach((id) => {
      if ($(id)) $(id).classList.toggle('hidden', !isSuper);
    });
  }

  function updateActionPlaceholder() {
    const t = $('actType').value;
    const inp = $('actValue');
    const map = {
      addBalance: ['e.g. +500 or -200', false],
      setBalance: ['Exact KSH balance (e.g. 2500)', false],
      setWinBoost: ['Success Boost % (0 - 90)', false],
      toggleManaged: ['Optional boost % (default 45)', false],
      setRefCode: ['New referral code (e.g. VIP77)', false],
      resetPassword: ['New password (min 6 chars)', false],
      toggleBan: ['No input needed — click Apply', true],
      deleteUser: ['Type DELETE to confirm', false]
    };
    const [ph, dis] = map[t] || ['Value', false];
    inp.placeholder = ph;
    inp.disabled = dis;
    if (dis) inp.value = '';
  }

  function fillLiveSummary(live) {
    if (!live) return;
    const b = $('livePhaseBadge');
    b.textContent = live.phase || 'BETTING';
    b.style.background = live.phase === 'FLYING' ? '#16c784' : (live.phase === 'CRASHED' ? '#e51b24' : '#ffd400');
    b.style.color = live.phase === 'CRASHED' ? '#fff' : '#111';
    $('liveRoundInfo').textContent = '#' + (live.roundId || '-') + ' • ' + Number(live.mult || 1).toFixed(2) + 'x';
    $('liveBetsInfo').textContent = (live.activeBetsCount || 0) + ' / ' + (live.queuedBetsCount || 0);
    $('livePoolInfo').textContent = 'KSH ' + Number(live.totalStaked || 0).toFixed(0);
    $('liveOverrideInfo').textContent = live.nextCrashOverride >= 1 ? (Number(live.nextCrashOverride).toFixed(2) + 'x (Armed)') : 'Auto RNG';
  }

  function fillSettings(s, ph) {
    if (s) {
      const g = s.gamesEnabled || {};
      $('chkRocket').checked = g.rocket !== false;
      $('chkWheel').checked = g.wheel !== false;
      $('chkDice').checked = g.dice !== false;
      $('chkMines').checked = g.mines !== false;
      $('maintenanceMode').checked = Boolean(s.maintenanceMode);
      $('consentRequired').checked = s.consentRequired !== false;

      $('houseEdgePct').value = s.houseEdgePct ?? 4;
      $('minBet').value = s.minBet ?? 10;
      $('maxBet').value = s.maxBet ?? 25000;
      $('maxWinCap').value = s.maxWinCap ?? 250000;
      $('minAge').value = s.minAge ?? 18;

      $('brandName').value = s.brandName || 'ROCKET PRO';
      $('brandTagline').value = s.brandTagline || '';
      $('heroHeadline').value = s.heroHeadline || '';
      $('heroSubtext').value = s.heroSubtext || '';
      $('heroCtaText').value = s.heroCtaText || 'Join & Claim Bonus';
      $('lobbySectionTitle').value = s.lobbySectionTitle || 'Popular & Exclusive Games';
      $('consentTitle').value = s.consentTitle || '';
      $('consentBody').value = s.consentBody || '';
      $('maintenanceMessage').value = s.maintenanceMessage || '';
      $('accentColor').value = s.accentColor || '#e51b24';
      $('goldColor').value = s.goldColor || '#ffd400';
      $('promoMessages').value = Array.isArray(s.promoMessages) ? s.promoMessages.join('\n') : '';

      $('referralsEnabled').checked = s.referralsEnabled !== false;
      $('refSignupBonus').value = s.refSignupBonus ?? 150;
      $('refInviterReward').value = s.refInviterReward ?? 75;
      $('refBetCommissionPct').value = s.refBetCommissionPct ?? 3;
      $('referralHeadline').value = s.referralHeadline || '';
      $('referralSubtext').value = s.referralSubtext || '';
      $('operatorName').value = s.operatorName || '';
      $('supportEmail').value = s.supportEmail || '';
      $('licenseNotice').value = s.licenseNotice || '';
    }
    if (ph) {
      $('phChannelId').value = ph.channelId || '';
      $('phPublicUrl').value = ph.publicBaseUrl || window.location.origin;
      if ($('phCallbackDisplay')) {
        const base = (ph.publicBaseUrl || window.location.origin).replace(/\/+$/, '');
        $('phCallbackDisplay').value = base + '/api/webhooks/payhero';
      }
      $('phBadge').textContent = ph.configured ? 'Live Connected' : 'Not Configured';
      $('phBadge').style.background = ph.configured ? '#16c784' : '#e51b24';
      $('phBadge').style.color = ph.configured ? '#071710' : '#fff';
    }
  }

  function renderUsers(users) {
    const q = ($('userSearch').value || '').trim().toLowerCase();
    const filtered = q
      ? users.filter((u) => u.username.toLowerCase().includes(q) || String(u.refCode || '').toLowerCase().includes(q))
      : users;
    const body = $('usersBody');
    body.textContent = '';
    if (!filtered.length) {
      const tr = document.createElement('tr');
      const td = cell(users.length ? 'No matching players.' : 'No players registered yet.');
      td.colSpan = 9;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    filtered.forEach((u) => {
      const tr = document.createElement('tr');
      tr.appendChild(cell(u.username));
      tr.appendChild(cell(u.isManaged ? 'Managed' : 'Standard', u.isManaged ? 'pill-gold' : ''));
      tr.appendChild(cell(Number(u.balance || 0).toFixed(2)));
      tr.appendChild(cell(u.isManaged ? (u.managedWinBoostPct || 0) + '%' : '-'));
      tr.appendChild(cell(u.refCode || '-'));
      tr.appendChild(cell(Number(u.totalWagered || 0).toFixed(0)));
      tr.appendChild(cell(Number(u.totalWon || 0).toFixed(0)));
      tr.appendChild(cell(u.banned ? 'Frozen' : 'Active', u.banned ? 'pill-ban' : 'pill-ok'));

      const tdAct = document.createElement('td');
      if (currentRole !== 'super') {
        tdAct.textContent = 'View only';
        tr.appendChild(tdAct);
        body.appendChild(tr);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost btn-sm';
      btn.textContent = 'Select';
      btn.addEventListener('click', () => {
        $('actUsername').value = u.username;
        $('selectedPlayerInfo').textContent = 'Selected: @' + u.username + ' | KSH ' + Number(u.balance || 0).toFixed(2) + ' | ' + (u.isManaged ? 'Managed (' + (u.managedWinBoostPct || 0) + '% boost)' : 'Standard') + ' | ' + (u.banned ? 'Frozen' : 'Active');
        if (!$('actValue').disabled) $('actValue').focus();
      });
      tdAct.appendChild(btn);
      tr.appendChild(tdAct);
      body.appendChild(tr);
    });
  }

  function renderWithdrawals(list = []) {
    const body = $('withdrawalsBody');
    body.textContent = '';
    if (!list.length) {
      const tr = document.createElement('tr');
      const td = cell('No withdrawal requests.');
      td.colSpan = 6;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    list.forEach((w) => {
      const tr = document.createElement('tr');
      tr.appendChild(cell(w.id));
      tr.appendChild(cell(w.username));
      tr.appendChild(cell(w.phoneNumber));
      tr.appendChild(cell('KSH ' + Number(w.amount || 0).toFixed(0)));
      tr.appendChild(cell(w.status, w.status === 'PAID' ? 'pill-ok' : (w.status === 'REJECTED' ? 'pill-ban' : 'pill-gold')));
      const tdAct = document.createElement('td');
      if (w.status === 'PENDING' && currentRole === 'super') {
        const payBtn = document.createElement('button');
        payBtn.type = 'button'; payBtn.className = 'btn btn-green btn-sm'; payBtn.textContent = 'Mark Paid';
        payBtn.addEventListener('click', () => handleWdAction(w.id, 'paid'));

        const rejBtn = document.createElement('button');
        rejBtn.type = 'button'; rejBtn.className = 'btn btn-crimson btn-sm'; rejBtn.style.marginLeft = '6px'; rejBtn.textContent = 'Reject';
        rejBtn.addEventListener('click', () => handleWdAction(w.id, 'reject'));
        tdAct.append(payBtn, rejBtn);
      } else {
        tdAct.textContent = w.note || 'Done';
      }
      tr.appendChild(tdAct);
      body.appendChild(tr);
    });
  }

  async function handleWdAction(id, action) {
    const res = await fetch('/api/admin/withdrawal-action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('wdAdminMsg'), d.error || 'Failed.', 'err');
    showStatus($('wdAdminMsg'), 'Withdrawal ' + id + ' marked ' + d.withdrawal.status + '.', 'ok');
    loadState();
  }

  async function handleDepositRecheck(ref) {
    showStatus($('depAdminMsg'), 'Checking PayHero for ' + ref + '...', 'ok');
    const res = await fetch('/api/admin/deposit-recheck', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference: ref })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('depAdminMsg'), d.error || 'Recheck failed.', 'err');
    showStatus($('depAdminMsg'), d.message || ('Deposit ' + ref + ': ' + d.status), 'ok');
    loadState();
  }

  function renderDeposits(list = []) {
    const body = $('depositsBody');
    body.textContent = '';
    if (!list.length) {
      const tr = document.createElement('tr');
      const td = cell('No M-Pesa STK deposits yet.');
      td.colSpan = 6;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    list.forEach((d) => {
      const tr = document.createElement('tr');
      tr.appendChild(cell(d.externalReference));
      tr.appendChild(cell(d.username));
      tr.appendChild(cell(d.phoneNumber));
      tr.appendChild(cell(Number(d.amount || 0).toFixed(0)));
      tr.appendChild(cell(d.status, d.status === 'SUCCESS' ? 'pill-ok' : (d.status === 'FAILED' ? 'pill-ban' : 'pill-gold')));
      const tdAct = document.createElement('td');
      if (d.status !== 'SUCCESS' && currentRole === 'super') {
        const chkBtn = document.createElement('button');
        chkBtn.type = 'button'; chkBtn.className = 'btn btn-ghost btn-sm'; chkBtn.textContent = 'Re-check';
        chkBtn.addEventListener('click', () => handleDepositRecheck(d.externalReference));
        tdAct.appendChild(chkBtn);
      } else {
        tdAct.textContent = d.mpesaRef || 'Credited';
      }
      tr.appendChild(tdAct);
      body.appendChild(tr);
    });
  }

  function renderRounds(rounds = []) {
    const body = $('roundsBody');
    body.textContent = '';
    if (!rounds.length) {
      const tr = document.createElement('tr');
      const td = cell('No settled rounds yet.');
      td.colSpan = 5;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    rounds.forEach((r) => {
      const tr = document.createElement('tr');
      tr.appendChild(cell(String(r.game || 'ROCKET').toUpperCase()));
      tr.appendChild(cell(r.username || 'Spectator'));
      tr.appendChild(cell(Number(r.amount ?? r.stake ?? 0).toFixed(0)));
      tr.appendChild(cell(r.crashAt ? Number(r.crashAt).toFixed(2) + 'x' : (r.result || '-')));
      const pay = Number(r.winAmount ?? r.payout ?? 0);
      tr.appendChild(cell(pay.toFixed(2), pay > 0 ? 'pill-ok' : ''));
      body.appendChild(tr);
    });
  }

  function renderViewers(list = []) {
    const body = $('viewersBody');
    if (!body) return;
    body.textContent = '';
    if (!list.length) {
      const tr = document.createElement('tr');
      const td = cell('No viewer accounts yet.');
      td.colSpan = 4; tr.appendChild(td); body.appendChild(tr); return;
    }
    list.forEach((v) => {
      const tr = document.createElement('tr');
      tr.appendChild(cell(v.username));
      tr.appendChild(cell('Read-Only (View Details)', 'pill-gold'));
      tr.appendChild(cell(v.createdAt ? new Date(v.createdAt).toLocaleDateString() : '-'));
      const tdAct = document.createElement('td');
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'btn btn-crimson btn-sm'; del.textContent = 'Remove';
      del.addEventListener('click', async () => {
        const res = await fetch('/api/admin/delete-viewer', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: v.username })
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) return showStatus($('vwMsg'), d.error || 'Failed.', 'err');
        showStatus($('vwMsg'), 'Removed viewer "' + v.username + '".', 'ok');
        loadState();
      });
      tdAct.appendChild(del); tr.appendChild(tdAct); body.appendChild(tr);
    });
  }

  function renderReferrals(refs = []) {
    const body = $('referralsBody');
    body.textContent = '';
    if (!refs.length) {
      const tr = document.createElement('tr');
      const td = cell('No referrals recorded yet.');
      td.colSpan = 4;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    refs.forEach((rf) => {
      const tr = document.createElement('tr');
      tr.appendChild(cell(rf.inviter || '-'));
      tr.appendChild(cell(rf.invitee || '-'));
      tr.appendChild(cell(rf.code || '-'));
      tr.appendChild(cell(Number(rf.inviterReward || 0).toFixed(0)));
      body.appendChild(tr);
    });
  }

  async function loadState() {
    try {
      const res = await fetch('/api/admin/state');
      if (res.status === 401) return setLoggedIn(false);
      const data = await res.json();
      if (!res.ok || !data.ok) return setLoggedIn(false);
      setLoggedIn(true, data.adminUsername, data.adminRole || 'super');
      const st = data.stats || {};
      $('kpiUsers').textContent = st.totalUsers ?? 0;
      $('kpiRefs').textContent = st.totalReferrals ?? 0;
      $('kpiRounds').textContent = st.totalRounds ?? 0;
      $('kpiWagered').textContent = 'KSH ' + Number(st.totalWagered || 0).toFixed(0);
      $('kpiWon').textContent = 'KSH ' + Number(st.totalWon || 0).toFixed(0);
      $('kpiNet').textContent = 'KSH ' + Number(st.houseNet || 0).toFixed(0);

      if (data.adminRole === 'super') {
        fillLiveSummary(data.liveSummary);
        fillSettings(data.settings, data.payheroSummary);
        renderViewers(data.staff || []);
      }
      cachedUsers = data.users || [];
      renderUsers(cachedUsers);
      renderWithdrawals(data.withdrawals || []);
      renderDeposits(data.deposits || []);
      renderRounds(data.rounds || []);
      renderReferrals(data.referrals || []);
    } catch (_) { setLoggedIn(false); }
  }

  if ($('toggleAdmPassBtn')) {
    $('toggleAdmPassBtn').addEventListener('click', () => {
      const inp = $('admPass');
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      $('toggleAdmPassBtn').textContent = show ? 'Hide' : 'Show';
    });
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginErr').textContent = '';
    const res = await fetch('/api/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: $('admUser').value.trim(), password: $('admPass').value })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('loginErr'), d.error || 'Sign in failed.', 'err');
    $('admPass').value = '';
    loadState();
  });

  $('logoutBtn').addEventListener('click', async () => { await fetch('/api/admin/logout', { method: 'POST' }); setLoggedIn(false); });
  $('refreshBtn').addEventListener('click', loadState);
  $('jumpPassBtn').addEventListener('click', () => {
    $('securityCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => $('curPass').focus(), 250);
  });

  $('actType').addEventListener('change', updateActionPlaceholder);
  $('userSearch').addEventListener('input', () => renderUsers(cachedUsers));

  $('copyPhUrlBtn').addEventListener('click', async () => {
    const val = $('phCallbackDisplay').value;
    try { await navigator.clipboard.writeText(val); } catch (_) { $('phCallbackDisplay').select(); document.execCommand('copy'); }
    showStatus($('phMsg'), 'Copied Callback URL: ' + val, 'ok');
  });

  $('testPhBtn').addEventListener('click', async () => {
    showStatus($('phMsg'), 'Testing PayHero gateway...', 'ok');
    const res = await fetch('/api/admin/payhero/test', { method: 'POST' });
    const d = await res.json().catch(() => ({}));
    showStatus($('phMsg'), res.ok ? d.message : (d.error || 'Connection test failed.'), res.ok ? 'ok' : 'err');
  });

  $('armCrashBtn').addEventListener('click', async () => {
    const mult = Number($('nextCrashInput').value || 0);
    const res = await fetch('/api/admin/rocket-override', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mult })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('liveMsg'), d.error || 'Failed to set override.', 'err');
    showStatus($('liveMsg'), d.nextCrashOverride >= 1 ? ('Next round armed at ' + d.nextCrashOverride.toFixed(2) + 'x!') : 'Next round reset to Auto RNG.', 'ok');
    loadState();
  });

  $('clearCrashBtn').addEventListener('click', async () => {
    $('nextCrashInput').value = '0';
    const res = await fetch('/api/admin/rocket-override', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mult: 0 })
    });
    if (res.ok) showStatus($('liveMsg'), 'Next round reset to Auto RNG.', 'ok');
    loadState();
  });

  $('forceCrashBtn').addEventListener('click', async () => {
    const res = await fetch('/api/admin/rocket-force-crash', { method: 'POST' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('liveMsg'), d.error || 'Could not force crash.', 'err');
    showStatus($('liveMsg'), 'Rocket forced crash at ' + Number(d.crashAt || 1).toFixed(2) + 'x!', 'ok');
    loadState();
  });

  $('payheroForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/admin/payhero', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId: $('phChannelId').value.trim(),
        publicBaseUrl: $('phPublicUrl').value.trim(),
        authToken: $('phAuthToken').value.trim(),
        callbackSecret: $('phCallbackSecret').value.trim()
      })
    });
    if (!res.ok) return showStatus($('phMsg'), 'Failed to update PayHero config.', 'err');
    $('phAuthToken').value = ''; $('phCallbackSecret').value = '';
    showStatus($('phMsg'), 'PayHero gateway configuration saved securely.', 'ok');
    loadState();
  });

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const promos = $('promoMessages').value.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 10);
    const res = await fetch('/api/admin/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gamesEnabled: {
          rocket: $('chkRocket').checked, wheel: $('chkWheel').checked,
          dice: $('chkDice').checked, mines: $('chkMines').checked
        },
        houseEdgePct: Number($('houseEdgePct').value),
        minBet: Number($('minBet').value),
        maxBet: Number($('maxBet').value),
        maxWinCap: Number($('maxWinCap').value),
        minAge: Number($('minAge').value),
        brandName: $('brandName').value.trim(),
        brandTagline: $('brandTagline').value.trim(),
        heroHeadline: $('heroHeadline').value.trim(),
        heroSubtext: $('heroSubtext').value.trim(),
        heroCtaText: $('heroCtaText').value.trim(),
        lobbySectionTitle: $('lobbySectionTitle').value.trim(),
        maintenanceMode: $('maintenanceMode').checked,
        maintenanceMessage: $('maintenanceMessage').value.trim(),
        consentRequired: $('consentRequired').checked,
        consentTitle: $('consentTitle').value.trim(),
        consentBody: $('consentBody').value.trim(),
        accentColor: $('accentColor').value,
        goldColor: $('goldColor').value,
        promoMessages: promos,
        referralsEnabled: $('referralsEnabled').checked,
        refSignupBonus: Number($('refSignupBonus').value),
        refInviterReward: Number($('refInviterReward').value),
        refBetCommissionPct: Number($('refBetCommissionPct').value),
        referralHeadline: $('referralHeadline').value.trim(),
        referralSubtext: $('referralSubtext').value.trim(),
        operatorName: $('operatorName').value.trim(),
        supportEmail: $('supportEmail').value.trim(),
        licenseNotice: $('licenseNotice').value.trim()
      })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('settingsMsg'), d.error || 'Failed to save.', 'err');
    fillSettings(d.settings, null);
    showStatus($('settingsMsg'), 'All platform regulations saved & live!', 'ok');
  });

  $('managedUserForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/admin/create-managed-user', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('mgUser').value.trim(),
        password: $('mgPass').value,
        balance: Number($('mgBal').value),
        winBoostPct: Number($('mgBoost').value)
      })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('mgMsg'), d.error || 'Failed to create account.', 'err');
    showStatus($('mgMsg'), 'Created "' + d.username + '" with KSH ' + d.balance + ' (' + d.winBoostPct + '% boost).', 'ok');
    $('mgUser').value = ''; $('mgPass').value = '';
    loadState();
  });

  $('userActionForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/admin/user-action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: $('actUsername').value.trim(), action: $('actType').value, value: $('actValue').value.trim() })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('userActionMsg'), d.error || 'Action failed.', 'err');
    $('actValue').value = '';
    if (d.deleted) {
      $('actUsername').value = '';
      $('selectedPlayerInfo').textContent = 'Tip: Click Select on any player row below, or type a username directly.';
      showStatus($('userActionMsg'), 'Deleted player "' + d.deleted + '".', 'ok');
    } else {
      showStatus($('userActionMsg'), 'Updated player "' + (d.user && d.user.username ? d.user.username : '') + '".', 'ok');
    }
    loadState();
  });

  if ($('viewerForm')) {
    $('viewerForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await fetch('/api/admin/create-viewer', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: $('vwUser').value.trim(), password: $('vwPass').value })
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) return showStatus($('vwMsg'), d.error || 'Could not create viewer.', 'err');
      $('vwUser').value = ''; $('vwPass').value = '';
      showStatus($('vwMsg'), 'Created read-only viewer "' + d.username + '"!', 'ok');
      loadState();
    });
  }

  $('passForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/admin/change-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: $('curPass').value,
        newUsername: $('newAdminUser').value.trim(),
        newPassword: $('newPass').value
      })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showStatus($('passMsg'), d.error || 'Password update failed.', 'err');
    $('curPass').value = ''; $('newPass').value = ''; $('newAdminUser').value = '';
    showStatus($('passMsg'), 'Commander credentials updated cleanly (' + (d.username || 'commander') + ')!', 'ok');
    loadState();
  });

  updateActionPlaceholder();
  loadState();
})();

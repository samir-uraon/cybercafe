(() => {
  const $ = (id) => document.getElementById(id);
  const state = { types: [], computers: [], sessions: [], packages: [], memberships: [], customers: [], services: [], users: [], payments: [], report: null };
  let token = localStorage.getItem('cc_token');
  let me = null;
  let liveTimer = null;
  let payId = null;
  let editSvcId = null;
  let editTypeId = null;

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const round2 = (n) => Math.round(n * 100) / 100;
  const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const fmtDate = (iso) => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const isAdmin = () => me && me.role === 'admin';
  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}h ${pad(m)}m` : `${m}m ${pad(sec)}s`;
  }
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }
  const fmtMin = (m) => `${Math.floor(m / 60)}h ${pad(Math.round(m % 60))}m`;

  let toastTimer;
  function toast(msg, isError = false, ms = 3500) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = 'toast'), ms);
  }

  function beep(times = 1) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      for (let i = 0; i < times; i++) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.frequency.value = 880; g.gain.value = 0.15;
        o.start(ctx.currentTime + i * 0.35);
        o.stop(ctx.currentTime + i * 0.35 + 0.2);
      }
    } catch { /* sound is optional */ }
  }

  async function api(url, method = 'GET', body) {
    const res = await fetch(url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login') { showLogin(); throw new Error(data.error || 'Please sign in again.'); }
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

  /* ---------- login / session ---------- */
  function showLogin() {
    token = null; me = null;
    localStorage.removeItem('cc_token');
    clearInterval(liveTimer);
    $('appView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    $('loginPass').value = '';
  }

  async function startApp(user) {
    me = user;
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    document.querySelectorAll('[data-admin]').forEach((el) => el.classList.toggle('hidden', !isAdmin()));
    $('userLabel').textContent = `${user.username} (${user.role})`;
    await loadAll();
    clearInterval(liveTimer);
    liveTimer = setInterval(guard(loadLive), 30000);
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginErr').textContent = '';
    try {
      const r = await api('/api/auth/login', 'POST', { username: $('loginUser').value, password: $('loginPass').value });
      token = r.token;
      localStorage.setItem('cc_token', token);
      await startApp(r.user);
    } catch (err) { $('loginErr').textContent = err.message; }
  });

  $('logoutBtn').addEventListener('click', showLogin);

  /* ---------- renderers ---------- */
  function renderStats(d) {
    $('statTotal').textContent = d.total;
    $('statAvailable').textContent = d.available;
    $('statActive').textContent = d.active;
    $('statIncome').textContent = money(d.income);
    $('statOnline').textContent = d.online;
    $('statPending').textContent = d.pending;
  }

  const CLIENT_LABEL = { active: 'In use', idle: 'Idle', offline: 'Offline' };

  /* Matrix: one row per system type, one cell per system. All systems in a row share the price. */
  function renderMatrix() {
    const active = document.activeElement;
    if (active && $('matBody').contains(active) && active.tagName === 'INPUT') return;
    const label = { available: 'Available', busy: 'In use', reserved: 'Reserved' };
    const byType = (t) => state.computers.filter((c) => c.type_id === t.id).sort((a, b) => a.id - b.id);
    const max = Math.max(1, ...state.types.map((t) => byType(t).length));
    $('matHead').innerHTML = `<tr><th>System type</th><th>Price / hr</th>${Array.from({ length: max }, (_, i) => `<th>#${i + 1}</th>`).join('')}${isAdmin() ? '<th>Manage</th>' : ''}</tr>`;
    $('matBody').innerHTML = state.types.length
      ? state.types.map((t) => {
        const list = byType(t);
        const cells = Array.from({ length: max }, (_, i) => {
          const c = list[i];
          if (!c) return '<td class="mx-empty"></td>';
          return `<td><div class="mx-cell ${c.status}"><strong>${esc(c.name)}</strong>
            <span class="badge ${c.status === 'available' ? 'ok' : 'busy'}">${label[c.status]}</span>
            <small><span class="dot ${c.client_state}"></span>${c.client_state === 'offline' ? 'Offline' : 'Online · ' + (c.client_state === 'active' ? 'user active' : 'idle')}</small>
            ${isAdmin() ? `<button class="btn danger sm" data-del-pc="${c.id}" ${c.status !== 'available' ? 'disabled' : ''}>Remove</button>` : ''}</div></td>`;
        }).join('');
        return `<tr><td class="type-name"><strong>${esc(t.name)}</strong><br><small>${list.length} system${list.length === 1 ? '' : 's'}</small></td>
          <td class="num"><strong>${money(t.hourly_rate)}</strong> / hr</td>${cells}
          ${isAdmin() ? `<td><div class="actions"><button class="btn ghost sm" data-add-pc="${t.id}">＋ System</button><button class="btn ghost sm" data-edit-type="${t.id}">Edit</button><button class="btn danger sm" data-del-type="${t.id}">Delete type</button></div></td>` : ''}</tr>`;
      }).join('')
      : '<tr><td class="empty">No system types yet. An admin can add the first type.</td></tr>';
  }

  function renderComputers() {
    renderMatrix();
    const rows = state.computers;
    const keep = $('sessPc').value;
    const free = rows.filter((c) => c.status === 'available');
    $('sessPc').innerHTML = free.length
      ? free.map((c) => `<option value="${c.id}">${esc(c.name)}${c.type_name ? ' (' + esc(c.type_name) + ')' : ''} — ${money(c.hourly_rate)}/hr</option>`).join('')
      : '<option value="">No computer available</option>';
    if (keep && free.some((c) => String(c.id) === keep)) $('sessPc').value = keep;
  }

  function renderPlanSelect() {
    const keep = $('sessPlan').value;
    $('sessPlan').innerHTML = '<option value="">Hourly (pay as you go)</option>' +
      state.packages.map((p) => `<option value="${p.id}">${esc(p.name)} — ${p.minutes} min — ${money(p.price)}</option>`).join('');
    $('sessPlan').value = keep;
  }

  /* Same rule as the server: package price + overtime, or hours x rate (discount is applied when ending) */
  function liveCharge(s, nowMs) {
    const mins = Math.max(0, nowMs - new Date(s.start_time)) / 60000;
    if (s.package_minutes) return s.package_price + (Math.max(0, mins - s.package_minutes) / 60) * s.hourly_rate;
    return (mins / 60) * s.hourly_rate;
  }

  const PAY_LABEL = { cash: 'Cash', wallet: 'Wallet', upi: 'Online (UPI)', card: 'Card' };

  function sessionRow(s) {
    const now = Date.now();
    const booking = s.kind === 'booking';
    const who = `<td><strong>${esc(s.customer_name)}</strong>${s.customer_phone ? `<br><small>${esc(s.customer_phone)}</small>` : ''}${booking ? '<br><span class="badge ok">Online booking</span>' : ''}</td>`;
    const plan = s.package_name ? `${esc(s.package_name)}<br><small>${s.package_minutes} min</small>` : 'Hourly';
    const head = `${who}<td>${esc(s.computer_name)}</td><td>${plan}</td><td>${fmtDate(s.start_time)}</td>`;

    if (s.status === 'pending') {
      const left = Math.max(0, new Date(s.hold_until) - now);
      return `<tr class="warn">${head}
        <td class="num"><span class="badge warn">Hold ${fmtClock(left)}</span></td><td class="num">—</td><td class="num">—</td>
        <td class="num"><strong>${money(s.total)}</strong><br><small>Pay at counter</small></td>
        <td><div class="actions"><button class="btn primary sm" data-confirm="${s.id}">✔ Paid · Start</button><button class="btn danger sm" data-cancel-booking="${s.id}">Cancel</button></div></td></tr>`;
    }
    if (s.status === 'scheduled') {   // paid online, starts later
      return `<tr>${head}<td class="num">${fmtMin(s.booked_minutes)}<br><span class="badge warn">Starts ${fmtDate(s.start_time)}</span></td>
        <td class="num">${money(s.pc_charge)}${s.discount_amount ? `<br><small>−${money(s.discount_amount)} (${s.discount_percent}% off)</small>` : ''}</td>
        <td class="num">${money(s.extra_charge)}</td><td class="num"><strong>${money(s.total)}</strong><br><small>${PAY_LABEL[s.payment_method]}</small></td>
        <td><span class="badge ok">Scheduled</span></td></tr>`;
    }
    if (s.status === 'cancelled') {
      return `<tr>${head}<td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td><span class="badge done">Cancelled</span></td></tr>`;
    }

    const active = s.status === 'active';
    const elapsed = (active ? now : new Date(s.end_time)) - new Date(s.start_time);
    const pc = active ? (booking ? s.pc_charge : round2(liveCharge(s, now))) : s.pc_charge;
    const total = active ? (booking ? s.total : round2(pc + s.extra_charge)) : s.total;
    let cls = '', left = '';
    if (active && s.ends_at) {
      const rem = new Date(s.ends_at) - now;
      if (rem <= 0) { cls = booking ? '' : 'over'; left = booking ? '<br><span class="badge done">Finishing…</span>' : `<br><span class="badge over">Over +${fmtClock(-rem)}</span>`; }
      else { cls = rem <= 300000 ? 'warn' : ''; left = `<br><span class="badge ${cls || 'ok'}">${fmtClock(rem)} left</span>`; }
    }
    const disc = s.discount_amount ? `<br><small>−${money(s.discount_amount)} (${s.discount_percent}% off)</small>` : '';
    return `
      <tr class="${cls}">${head}
        <td class="num">${fmtDuration(Math.min(elapsed, booking && s.booked_minutes ? s.booked_minutes * 60000 : Infinity))}${left}</td>
        <td class="num">${money(pc)}${active && !booking ? ' <small>(running)</small>' : disc}</td>
        <td class="num">${money(s.extra_charge)}</td>
        <td class="num"><strong>${money(total)}</strong>${s.payment_method ? `<br><small>${PAY_LABEL[s.payment_method]}</small>` : ''}</td>
        <td>${active
          ? `<div class="actions"><button class="btn ghost sm" data-extra="${s.id}">＋ Extra</button><button class="btn primary sm" data-end="${s.id}">■ End</button></div>`
          : `<div class="actions"><span class="badge done">Completed</span><button class="btn ghost sm" data-receipt-session="${s.id}">🖨 Receipt</button></div>`}</td>
      </tr>`;
  }

  function renderSessions() {
    $('sessBody').innerHTML = state.sessions.length
      ? state.sessions.map(sessionRow).join('')
      : '<tr><td colspan="9" class="empty">No sessions yet. Start one from a free computer.</td></tr>';
  }

  const alerted = new Set();
  function tickAlerts() {
    const now = Date.now();
    const msgs = [];
    state.sessions.filter((s) => s.status === 'active' && s.ends_at).forEach((s) => {
      const rem = new Date(s.ends_at) - now;
      if (s.kind === 'booking' && rem <= 0) return;
      const label = `${s.computer_name} · ${s.customer_name}`;
      if (rem <= 0) {
        msgs.push(`<div class="over">⏰ ${esc(label)}: package time is over. Overtime is billed at ${money(s.hourly_rate)}/hr.</div>`);
        if (!alerted.has('o' + s.id)) { alerted.add('o' + s.id); beep(3); toast(`Time over: ${label}`, true, 8000); }
      } else if (rem <= 300000) {
        msgs.push(`<div class="warn">⏳ ${esc(label)}: ${fmtClock(rem)} left.</div>`);
        if (!alerted.has('w' + s.id)) { alerted.add('w' + s.id); beep(1); toast(`5 minutes left: ${label}`, false, 6000); }
      }
    });
    state.sessions.filter((s) => s.status === 'pending').forEach((s) => {
      msgs.push(`<div class="warn">💳 ${esc(s.computer_name)} · ${esc(s.customer_name)} booked online and will pay ${money(s.total)} at the counter. Hold ends in ${fmtClock(new Date(s.hold_until) - now)}.</div>`);
      if (!alerted.has('p' + s.id)) { alerted.add('p' + s.id); beep(1); }
    });
    $('alertBar').innerHTML = msgs.join('');
    $('alertBar').classList.toggle('hidden', !msgs.length);
  }

  function renderCustomers() {
    const opts = (sel) => '<option value="">None</option>' +
      state.memberships.map((m) => `<option value="${m.id}" ${sel === m.id ? 'selected' : ''}>${esc(m.name)} (${m.discount_percent}%)</option>`).join('');
    $('custMembership').innerHTML = '<option value="">No membership</option>' +
      state.memberships.map((m) => `<option value="${m.id}">${esc(m.name)} (${m.discount_percent}%)</option>`).join('');
    $('custBody').innerHTML = state.customers.length
      ? state.customers.map((c) => `
        <tr>
          <td>#${c.id}</td><td>${esc(c.name)}${c.has_account ? ' <span class="badge ok">Online</span>' : ''}</td><td>${esc(c.phone) || '—'}</td>
          <td><select data-cust-mem="${c.id}" aria-label="Membership for ${esc(c.name)}">${opts(c.membership_id)}</select></td>
          <td class="num"><strong>${money(c.balance)}</strong></td>
          <td>${fmtDate(c.created_at)}</td>
          <td><div class="actions"><button class="btn ghost sm" data-topup="${c.id}">＋ Top up</button><button class="btn ghost sm" data-setpw="${c.id}">${c.has_account ? 'Reset' : 'Set'} password</button></div></td>
        </tr>`).join('')
      : '<tr><td colspan="7" class="empty">Customers appear here after you start a session or add one above.</td></tr>';
  }

  function renderServices() {
    $('svcBody').innerHTML = state.services.length
      ? state.services.map((s) => `
        <tr>
          <td>${esc(s.name)}</td><td class="num">${s.quantity}</td><td class="num">${money(s.unit_price)}</td>
          <td class="num"><strong>${money(s.amount)}</strong></td><td>${fmtDate(s.created_at)}</td>
          <td><div class="actions">
            <button class="btn ghost sm" data-receipt-service="${s.id}">🖨 Receipt</button>
            ${isAdmin() ? `<button class="btn ghost sm" data-edit-svc="${s.id}">Edit</button><button class="btn danger sm" data-del-svc="${s.id}">Delete</button>` : ''}
          </div></td>
        </tr>`).join('')
      : '<tr><td colspan="6" class="empty">No services recorded yet.</td></tr>';
  }

  function renderPayments() {
    const M = { wallet: 'Wallet', upi: 'Online (UPI demo)', card: 'Card (demo)', counter: 'Cash at counter' };
    $('payBody').innerHTML = state.payments.length
      ? state.payments.map((p) => `<tr><td>${fmtDate(p.created_at)}</td><td>${esc(p.customer_name)}</td>
          <td>${p.purpose === 'topup' ? 'Wallet top-up' : 'Session'}</td><td>${M[p.method]}</td>
          <td class="num"><strong>${money(p.amount)}</strong></td>
          <td><span class="badge ${p.status === 'paid' ? 'ok' : p.status === 'pending' ? 'warn' : 'done'}">${p.status}</span></td>
          <td><small>${esc(p.reference || '')}</small></td></tr>`).join('')
      : '<tr><td colspan="7" class="empty">No payments yet.</td></tr>';
  }

  function renderPlans() {
    $('pkgBody').innerHTML = state.packages.length
      ? state.packages.map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.minutes}</td><td class="num">${money(p.price)}</td><td><button class="btn danger sm" data-del-pkg="${p.id}">Remove</button></td></tr>`).join('')
      : '<tr><td colspan="4" class="empty">No packages yet.</td></tr>';
    $('memBody').innerHTML = state.memberships.length
      ? state.memberships.map((m) => `<tr><td>${esc(m.name)}</td><td class="num">${m.discount_percent}%</td><td><button class="btn danger sm" data-del-mem="${m.id}">Remove</button></td></tr>`).join('')
      : '<tr><td colspan="3" class="empty">No memberships yet.</td></tr>';
  }

  function renderUsers() {
    $('userBody').innerHTML = state.users.map((u) => `
      <tr><td><strong>${esc(u.username)}</strong>${u.id === me.id ? ' <small>(you)</small>' : ''}</td>
      <td><span class="badge ${u.role === 'admin' ? 'busy' : 'ok'}">${u.role}</span></td><td>${fmtDate(u.created_at)}</td>
      <td><div class="actions"><button class="btn ghost sm" data-pw-user="${u.id}">Reset password</button>
      ${u.id === me.id ? '' : `<button class="btn danger sm" data-del-user="${u.id}">Remove</button>`}</div></td></tr>`).join('');
  }

  /* ---------- data loading ---------- */
  async function loadLive() {
    const [dash, computers, sessions, payments] = await Promise.all([api('/api/dashboard'), api('/api/computers'), api('/api/sessions'), api('/api/payments')]);
    state.computers = computers; state.sessions = sessions; state.payments = payments;
    renderStats(dash); renderComputers(); renderSessions(); renderPayments(); tickAlerts();
  }

  async function loadAll() {
    const jobs = [api('/api/packages'), api('/api/memberships'), api('/api/customers'), api('/api/services'), api('/api/system-types')];
    if (isAdmin()) jobs.push(api('/api/users'));
    const [packages, memberships, customers, services, types, users] = await Promise.all(jobs);
    Object.assign(state, { packages, memberships, customers, services, types, users: users || [] });
    await loadLive();
    renderPlanSelect(); renderCustomers(); renderServices();
    if (isAdmin()) { renderPlans(); renderUsers(); }
  }

  /* ---------- receipts ---------- */
  const PAY = { cash: 'Cash / UPI', wallet: 'Prepaid wallet', upi: 'Online (UPI)', card: 'Card' };

  function receiptHtml(r) {
    const c = r.cafe;
    const head = `<h1>${esc(c.name)}</h1>${c.address ? `<p>${esc(c.address)}</p>` : ''}${c.phone ? `<p>Tel: ${esc(c.phone)}</p>` : ''}<hr>`;
    let body;
    if (r.kind === 'session') {
      const s = r.session;
      const mins = (new Date(s.end_time) - new Date(s.start_time)) / 60000;
      const rows = [
        [s.package_name ? `PC time: ${s.package_name} (${s.package_minutes} min)` : `PC time @ ${money(s.hourly_rate)}/hr`, money(s.pc_charge)],
      ];
      if (s.discount_amount) rows.push([`Membership discount (${s.discount_percent}%)`, '−' + money(s.discount_amount)]);
      if (s.extra_charge) rows.push(['Extra charges', money(s.extra_charge)]);
      body = `
        <p>Receipt: <b>${r.receipt_no}</b></p>
        <p>Date: ${new Date(s.end_time).toLocaleString('en-IN')}</p>
        <p>Customer: ${esc(s.customer_name)}</p>
        <p>Computer: ${esc(s.computer_name)}</p>
        <p>In: ${fmtDate(s.start_time)} &nbsp; Out: ${fmtDate(s.end_time)}</p>
        <p>Time used: ${fmtMin(mins)}</p><hr>
        <table>${rows.map((x) => `<tr><td>${x[0]}</td><td class="r">${x[1]}</td></tr>`).join('')}
        <tr class="t"><td>TOTAL</td><td class="r">${money(s.total)}</td></tr></table>
        <p>Paid by: ${PAY[s.payment_method] || '—'}</p>
        ${s.payment_method === 'wallet' ? `<p>Wallet balance: ${money(s.customer_balance)}</p>` : ''}`;
    } else {
      const s = r.service;
      body = `
        <p>Receipt: <b>${r.receipt_no}</b></p>
        <p>Date: ${new Date(s.created_at).toLocaleString('en-IN')}</p><hr>
        <table><tr><td>${esc(s.name)}<br>${s.quantity} × ${money(s.unit_price)}</td><td class="r">${money(s.amount)}</td></tr>
        <tr class="t"><td>TOTAL</td><td class="r">${money(s.amount)}</td></tr></table>`;
    }
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt ${r.receipt_no}</title><style>
      body{font:13px/1.45 "Courier New",monospace;width:72mm;margin:0 auto;padding:8px;color:#000}
      h1{font-size:17px;text-align:center;margin:0 0 4px}p{margin:2px 0}.head p{text-align:center}
      hr{border:0;border-top:1px dashed #000;margin:8px 0}table{width:100%;border-collapse:collapse}
      td{padding:2px 0;vertical-align:top}.r{text-align:right;white-space:nowrap}.t td{border-top:1px solid #000;font-weight:bold;font-size:15px;padding-top:5px}
      .foot{text-align:center;margin-top:10px}@media print{@page{margin:4mm}}
    </style></head><body><div class="head">${head}</div>${body}<hr><p class="foot">Thank you! Visit again.</p></body></html>`;
  }

  async function printReceipt(kind, id, win) {
    const w = win || window.open('', '_blank', 'width=420,height=700');
    if (!w) { toast('Allow pop-ups to print receipts.', true); return; }
    try {
      const r = await api(`/api/receipts/${kind}/${id}`);
      w.document.open(); w.document.write(receiptHtml(r)); w.document.close();
      w.focus(); setTimeout(() => w.print(), 300);
    } catch (e) { w.close(); throw e; }
  }

  /* ---------- end session dialog ---------- */
  let billSeq = 0;
  /* Bill is worked out on the server from the used time typed in the box. */
  async function showBill() {
    const seq = ++billSeq;
    const used = $('payUsed').value.trim();
    const { session: s, bill } = await api(`/api/sessions/${payId}/preview?used_minutes=${encodeURIComponent(used)}`);
    if (seq !== billSeq) return;
    const row = (a, b, cls = '') => `<tr class="${cls}"><td>${a}</td><td>${b}</td></tr>`;
    $('payBill').innerHTML = `<table class="bill">
      ${row('Customer', esc(s.customer_name))}
      ${row('Computer', esc(s.computer_name))}
      ${row('Plan', s.package_name ? esc(s.package_name) : 'Hourly')}
      ${row('Started', fmtDate(s.start_time))}
      ${row('Time used', fmtMin(bill.minutes))}
      ${bill.overtime_minutes ? row('Overtime', fmtMin(bill.overtime_minutes)) : ''}
      ${row('PC charge', money(bill.pc_charge))}
      ${bill.discount_amount ? row(`Membership discount (${bill.discount_percent}%)`, '−' + money(bill.discount_amount)) : ''}
      ${bill.extra_charge ? row('Extra charges', money(bill.extra_charge)) : ''}
      ${row('Total to pay', money(bill.total), 'total')}</table>`;
    const enough = s.customer_balance >= bill.total;
    $('payWalletLabel').textContent = `Prepaid wallet (balance ${money(s.customer_balance)})${enough ? '' : ' — not enough'}`;
    $('payWallet').disabled = !enough;
    if (!enough && $('payWallet').checked) document.querySelector('input[name="payMethod"][value="cash"]').checked = true;
  }

  async function openPay(id) {
    payId = id;
    const s = state.sessions.find((x) => String(x.id) === String(id));
    const booking = !!s && s.kind === 'booking';
    $('payMethods').classList.toggle('hidden', booking);
    $('payUsedWrap').classList.toggle('hidden', booking);
    $('payUsed').value = '';
    document.querySelector('input[name="payMethod"][value="cash"]').checked = true;
    await showBill();
    $('payDialog').showModal();
    if (!booking) $('payUsed').focus();
  }

  let usedTimer;
  $('payUsed').addEventListener('input', () => { clearTimeout(usedTimer); usedTimer = setTimeout(guard(showBill), 250); });

  $('payCancel').addEventListener('click', () => $('payDialog').close());
  $('payConfirm').addEventListener('click', guard(async () => {
    const method = document.querySelector('input[name="payMethod"]:checked').value;
    const booking = $('payUsedWrap').classList.contains('hidden');
    const used = $('payUsed').value.trim();
    if (!booking && !/^\d+$/.test(used)) throw new Error('Type the used time in minutes.');
    const win = $('payPrint').checked ? window.open('', '_blank', 'width=420,height=700') : null;
    try {
      const s = await api(`/api/sessions/${payId}/end`, 'POST', { payment_method: method, used_minutes: used });
      $('payDialog').close();
      toast(`Session ended. Bill: ${money(s.total)}`);
      if (win) await printReceipt('session', payId, win);
      await loadAll();
    } catch (e) { if (win) win.close(); throw e; }
  }));

  /* ---------- events ---------- */
  $('refreshBtn').addEventListener('click', guard(async () => { await loadAll(); toast('Dashboard refreshed.'); }));

  /* system types + systems (matrix) */
  $('toggleAddType').addEventListener('click', () => {
    editTypeId = null;
    $('typeTitle').textContent = 'Add system type';
    $('typeForm').reset(); $('typeCount').value = 1;
    $('typeCountWrap').classList.remove('hidden');
    $('typeDialog').showModal();
  });
  $('typeCancel').addEventListener('click', () => $('typeDialog').close());
  $('typeForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const body = { name: $('typeName').value, hourly_rate: $('typeRate').value };
    if (editTypeId) await api(`/api/system-types/${editTypeId}`, 'PUT', body);
    else await api('/api/system-types', 'POST', { ...body, count: $('typeCount').value });
    $('typeDialog').close();
    toast(editTypeId ? 'System type updated. New price applies to every system in the row.' : 'System type added.');
    await loadAll();
  }));
  $('matBody').addEventListener('click', guard(async (e) => {
    const d = e.target.dataset;
    if (d.delPc) {
      if (confirm('Remove this computer?')) { await api(`/api/computers/${d.delPc}`, 'DELETE'); toast('Computer removed.'); await loadAll(); }
    } else if (d.addPc) {
      const name = prompt('System name (leave empty for an automatic name):');
      if (name === null) return;
      await api('/api/computers', 'POST', { type_id: d.addPc, name }); toast('System added.'); await loadAll();
    } else if (d.editType) {
      const t = state.types.find((x) => String(x.id) === d.editType);
      editTypeId = t.id;
      $('typeTitle').textContent = 'Edit system type';
      $('typeName').value = t.name; $('typeRate').value = t.hourly_rate;
      $('typeCountWrap').classList.add('hidden');
      $('typeDialog').showModal();
    } else if (d.delType) {
      if (confirm('Delete this system type? Only possible when it has no systems.')) { await api(`/api/system-types/${d.delType}`, 'DELETE'); toast('System type deleted.'); await loadAll(); }
    }
  }));

  $('sessionForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('/api/sessions/start', 'POST', {
      computer_id: $('sessPc').value, customer_name: $('sessName').value,
      phone: $('sessPhone').value, package_id: $('sessPlan').value || null,
      start_time: new Date($('sessStart').value).toISOString(),   // typed start time (local time -> ISO)
    });
    $('sessName').value = ''; $('sessPhone').value = ''; $('sessPlan').value = ''; $('sessStart').value = '';
    toast('Session started.'); await loadAll();
  }));

  $('sessBody').addEventListener('click', guard(async (e) => {
    const d = e.target.dataset;
    if (d.confirm) {
      await api(`/api/bookings/${d.confirm}/confirm`, 'POST'); toast('Payment confirmed. Session started.'); await loadAll();
    } else if (d.cancelBooking) {
      if (confirm('Cancel this booking?')) { await api(`/api/bookings/${d.cancelBooking}/cancel`, 'POST'); toast('Booking cancelled.'); await loadAll(); }
    } else if (d.end) await openPay(d.end);
    else if (d.receiptSession) await printReceipt('session', d.receiptSession);
    else if (d.extra) {
      const val = prompt('Extra charge amount (₹):');
      if (val === null) return;
      await api(`/api/sessions/${d.extra}/extra`, 'POST', { amount: val });
      toast('Extra charge added.'); await loadLive();
    }
  }));

  $('serviceForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const s = await api('/api/services', 'POST', { name: $('svcName').value, quantity: $('svcQty').value, unit_price: $('svcPrice').value });
    $('serviceForm').reset(); $('svcQty').value = 1;
    toast(`Service saved (${money(s.amount)}).`); await loadAll();
  }));

  $('svcBody').addEventListener('click', guard(async (e) => {
    const d = e.target.dataset;
    if (d.receiptService) return printReceipt('service', d.receiptService);
    if (d.delSvc) {
      if (!confirm('Delete this service entry? It will be removed from income totals.')) return;
      await api(`/api/services/${d.delSvc}`, 'DELETE'); toast('Service deleted.'); await loadAll();
    }
    if (d.editSvc) {
      const s = state.services.find((x) => String(x.id) === d.editSvc);
      editSvcId = s.id;
      $('editSvcName').value = s.name; $('editSvcQty').value = s.quantity; $('editSvcPrice').value = s.unit_price;
      $('svcDialog').showModal();
    }
  }));
  $('svcEditCancel').addEventListener('click', () => $('svcDialog').close());
  $('svcEditForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api(`/api/services/${editSvcId}`, 'PUT', { name: $('editSvcName').value, quantity: $('editSvcQty').value, unit_price: $('editSvcPrice').value });
    $('svcDialog').close(); toast('Service updated.'); await loadAll();
  }));

  $('custForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('/api/customers', 'POST', { name: $('custName').value, phone: $('custPhone').value, membership_id: $('custMembership').value || null });
    $('custForm').reset(); toast('Customer added.'); await loadAll();
  }));
  $('custBody').addEventListener('click', guard(async (e) => {
    if (e.target.dataset.setpw) {
      const pw = prompt('Online login password for this customer (min 6 characters). They sign in with their phone number.');
      if (pw === null) return;
      await api(`/api/customers/${e.target.dataset.setpw}/password`, 'PUT', { password: pw });
      toast('Password saved.'); await loadAll(); return;
    }
    const id = e.target.dataset.topup;
    if (!id) return;
    const val = prompt('Top-up amount (₹):');
    if (val === null) return;
    const c = await api(`/api/customers/${id}/topup`, 'POST', { amount: val });
    toast(`Wallet balance for ${c.name}: ${money(c.balance)}`); await loadAll();
  }));
  $('custBody').addEventListener('change', guard(async (e) => {
    const id = e.target.dataset.custMem;
    if (!id) return;
    await api(`/api/customers/${id}`, 'PUT', { membership_id: e.target.value || null });
    toast('Membership updated.'); await loadAll();
  }));

  $('pkgForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('/api/packages', 'POST', { name: $('pkgName').value, minutes: $('pkgMinutes').value, price: $('pkgPrice').value });
    $('pkgForm').reset(); toast('Package added.'); await loadAll();
  }));
  $('memForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('/api/memberships', 'POST', { name: $('memName').value, discount_percent: $('memDiscount').value });
    $('memForm').reset(); toast('Membership added.'); await loadAll();
  }));
  $('plans').addEventListener('click', guard(async (e) => {
    const d = e.target.dataset;
    if (d.delPkg && confirm('Remove this package? Past sessions keep their records.')) { await api(`/api/packages/${d.delPkg}`, 'DELETE'); await loadAll(); }
    if (d.delMem && confirm('Remove this membership? Customers on it will have none.')) { await api(`/api/memberships/${d.delMem}`, 'DELETE'); await loadAll(); }
  }));

  /* users */
  $('userForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('/api/users', 'POST', { username: $('userName').value, password: $('userPass').value, role: $('userRole').value });
    $('userForm').reset(); toast('User added.'); await loadAll();
  }));
  $('userBody').addEventListener('click', guard(async (e) => {
    const d = e.target.dataset;
    if (d.pwUser) {
      const pw = prompt('New password (min 6 characters):');
      if (pw === null) return;
      await api(`/api/users/${d.pwUser}/password`, 'PUT', { password: pw }); toast('Password updated.');
    }
    if (d.delUser && confirm('Remove this user?')) { await api(`/api/users/${d.delUser}`, 'DELETE'); toast('User removed.'); await loadAll(); }
  }));

  /* reports */
  function renderReport() {
    const { income, usage, services } = state.report;
    const t = income.totals;
    $('repSummary').innerHTML = [
      ['Total revenue', money(t.total)], ['Session income', money(t.sessions)], ['Service income', money(t.services)],
      ['Sessions', t.sessions_count], ['Wallet top-ups collected', money(t.topups)],
    ].map(([a, b]) => `<div class="stat"><span>${a}</span><strong>${b}</strong></div>`).join('');

    const max = Math.max(1, ...income.rows.map((r) => r.total));
    $('repIncomeBody').innerHTML = income.rows.length
      ? income.rows.map((r) => `<tr><td>${esc(r.period)}</td><td class="num">${r.sessions_count}</td><td class="num">${money(r.sessions_income)}</td>
          <td class="num">${money(r.services_income)}</td><td class="num"><strong>${money(r.total)}</strong></td>
          <td class="bar-cell"><div class="bar" style="width:${(r.total / max) * 100}%"></div></td></tr>`).join('')
      : '<tr><td colspan="6" class="empty">No income in this range.</td></tr>';

    $('repUsageBody').innerHTML = usage.rows.length
      ? usage.rows.map((r) => {
        const util = r.minutes > 0 && r.active_minutes > 0 ? Math.min(100, Math.round((r.active_minutes / r.minutes) * 100)) + '%' : '—';
        return `<tr><td><strong>${esc(r.name)}</strong></td><td class="num">${r.sessions}</td><td class="num">${fmtMin(r.minutes)}</td>
          <td class="num">${r.active_minutes > 0 ? fmtMin(r.active_minutes) : '—'}</td><td class="num">${util}</td><td class="num"><strong>${money(r.revenue)}</strong></td></tr>`;
      }).join('')
      : '<tr><td colspan="6" class="empty">No computers yet.</td></tr>';

    const totalSvc = services.rows.reduce((a, r) => a + r.revenue, 0) || 1;
    $('repSvcBody').innerHTML = services.rows.length
      ? services.rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.entries}</td><td class="num">${r.quantity}</td>
          <td class="num"><strong>${money(r.revenue)}</strong></td><td class="num">${Math.round((r.revenue / totalSvc) * 100)}%</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">No services in this range.</td></tr>';
  }

  $('repForm').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const q = `from=${$('repFrom').value}&to=${$('repTo').value}`;
    const [income, usage, services] = await Promise.all([
      api(`/api/reports/income?${q}&period=${$('repPeriod').value}`), api(`/api/reports/usage?${q}`), api(`/api/reports/services?${q}`),
    ]);
    state.report = { income, usage, services };
    renderReport();
  }));

  function downloadCsv(name, header, rows) {
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const text = [header, ...rows].map((r) => r.map(cell).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    a.download = `${name}-${ymd(new Date())}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  $('reports').addEventListener('click', (e) => {
    const kind = e.target.dataset.csv;
    if (!kind) return;
    if (!state.report) return toast('Run the report first.', true);
    const { income, usage, services } = state.report;
    if (kind === 'income') downloadCsv('income', ['Period', 'Sessions', 'Session income', 'Service income', 'Total'],
      income.rows.map((r) => [r.period, r.sessions_count, r.sessions_income, r.services_income, r.total]));
    if (kind === 'usage') downloadCsv('computer-usage', ['Computer', 'Sessions', 'Billed minutes', 'Active minutes', 'Revenue'],
      usage.rows.map((r) => [r.name, r.sessions, r.minutes, r.active_minutes, r.revenue]));
    if (kind === 'services') downloadCsv('service-revenue', ['Service', 'Entries', 'Units', 'Revenue'],
      services.rows.map((r) => [r.name, r.entries, r.quantity, r.revenue]));
  });

  /* ---------- sidebar highlight & timers ---------- */
  const links = [...document.querySelectorAll('nav a')];
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => { if (en.isIntersecting) links.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === '#' + en.target.id)); });
  }, { rootMargin: '-20% 0px -70% 0px' });
  ['dashboard', 'computers', 'sessions', 'customers', 'services', 'payments', 'plans', 'reports', 'users'].forEach((id) => $(id) && io.observe($(id)));

  setInterval(() => {
    if (me && state.sessions.some((s) => s.status === 'active')) { renderSessions(); tickAlerts(); }
  }, 1000);

  /* ---------- boot ---------- */
  const today = new Date(), past = new Date(); past.setDate(today.getDate() - 29);
  $('repFrom').value = ymd(past); $('repTo').value = ymd(today);

  (async () => {
    if (!token) return showLogin();
    try { await startApp(await api('/api/auth/me')); } catch { showLogin(); }
  })();
})();

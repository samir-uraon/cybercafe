(() => {
  const $ = (id) => document.getElementById(id);
  const state = { me: null, current: null, types: [], options: { min: 15, max: 480, hold_minutes: 15 }, bookings: [], offset: 0 };
  let token = localStorage.getItem('cc_ctoken');
  let afterLogin = null;              // action to resume once the customer has logged in
  const alerted = new Set();

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const round2 = (n) => Math.round(n * 100) / 100;
  const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const fmtDate = (iso) => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const clock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  };
  const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} hr${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`);
  const PAY = { wallet: 'Wallet', upi: 'Online (UPI demo)', card: 'Card (demo)', cash: 'Cash at counter' };

  let toastTimer;
  function toast(msg, isError = false, ms = 3800) {
    const t = $('toast');
    t.textContent = msg; t.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = 'toast'), ms);
  }

  function beep(times = 1) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      for (let i = 0; i < times; i++) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination); o.frequency.value = 880; g.gain.value = 0.15;
        o.start(ctx.currentTime + i * 0.35); o.stop(ctx.currentTime + i * 0.35 + 0.2);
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
    if (res.status === 401 && token) { logout(); throw new Error('Your session expired. Please log in again.'); }
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

  /* ---------- auth ---------- */
  function logout() {
    token = null; localStorage.removeItem('cc_ctoken');
    state.me = null; state.current = null; state.bookings = [];
    renderAuth(); renderCurrent(); renderTypes();
  }

  function renderAuth() {
    const on = !!state.me;
    $('guestBtns').classList.toggle('hidden', on);
    $('userBox').classList.toggle('hidden', !on);
    document.querySelectorAll('.auth-only').forEach((el) => el.classList.toggle('hidden', !on));
    $('mybookings').classList.toggle('hidden', !on);
    $('wallet').classList.toggle('hidden', !on);
    if (on) {
      const c = state.me.customer;
      $('userName').textContent = c.name.split(' ')[0];
      $('userBalance').textContent = money(c.balance);
      $('walBalance').textContent = money(c.balance);
      $('walMember').textContent = c.membership_name ? `${c.membership_name} member · ${c.discount_percent}% off PC time` : '';
    }
  }

  function openAuth(tab = 'login', msg = '') {
    switchTab(tab);
    $('authMsg').textContent = msg; $('authMsg').classList.toggle('hidden', !msg);
    $('loginErr').textContent = ''; $('regErr').textContent = '';
    if (!$('authDialog').open) $('authDialog').showModal();
  }
  function switchTab(tab) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    $('loginForm').classList.toggle('hidden', tab !== 'login');
    $('registerForm').classList.toggle('hidden', tab !== 'register');
  }

  async function onAuthSuccess(r) {
    token = r.token; localStorage.setItem('cc_ctoken', token);
    $('authDialog').close();
    await loadMe();
    toast(`Welcome, ${r.customer.name.split(' ')[0]}!`);
    if (afterLogin) { const f = afterLogin; afterLogin = null; f(); }
  }

  $('openLogin').addEventListener('click', () => openAuth('login'));
  $('openRegister').addEventListener('click', () => openAuth('register'));
  $('authClose').addEventListener('click', () => { afterLogin = null; $('authDialog').close(); });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  $('logoutBtn').addEventListener('click', () => { logout(); toast('Logged out.'); });

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('loginErr').textContent = '';
    try { await onAuthSuccess(await api('/api/portal/login', 'POST', { phone: $('loginPhone').value, password: $('loginPass').value })); }
    catch (err) { $('loginErr').textContent = err.message; }
  });
  $('registerForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('regErr').textContent = '';
    try { await onAuthSuccess(await api('/api/portal/register', 'POST', { name: $('regName').value, phone: $('regPhone').value, password: $('regPass').value })); }
    catch (err) { $('regErr').textContent = err.message; }
  });

  /* ---------- data ---------- */
  async function loadPublic() {
    const [types, options] = await Promise.all([api('/api/portal/types'), api('/api/portal/options')]);
    state.types = types; state.options = options;
    renderTypes();
  }

  async function loadMe() {
    if (!token) return;
    const prev = state.current;
    const [me, bookings] = await Promise.all([api('/api/portal/me'), api('/api/portal/bookings')]);
    state.me = { customer: me.customer };
    state.current = me.current;
    state.offset = Date.parse(me.server_time) - Date.now();
    state.bookings = bookings;
    if (prev && prev.status === 'active' && prev.ends_at && !me.current) { beep(3); toast('Your session has ended. Thank you!', false, 7000); }
    renderAuth(); renderBookings(); renderCurrent();
  }

  /* ---------- system types (customers never see single computers) ---------- */
  function renderTypes() {
    $('sysGrid').innerHTML = state.types.length
      ? state.types.map((t) => `
        <article class="sys ${t.available_now ? '' : 'busy'}">
          <div class="sys-top"><h3>${esc(t.name)}</h3><span class="badge ok">${t.total} system${t.total === 1 ? '' : 's'}</span></div>
          <p class="rate">${money(t.hourly_rate)}<small> / hour</small></p>
          <p class="count">${t.available_now} of ${t.total} free right now</p>
          <button class="btn primary" data-pick="${t.id}" ${t.total ? '' : 'disabled'}>Book ${esc(t.name)}</button>
        </article>`).join('')
      : '<p class="muted">No systems have been added yet. Please check back soon.</p>';
  }

  $('sysGrid').addEventListener('click', (e) => {
    const id = e.target.dataset.pick;
    if (!id) return;
    const go = () => openBook(Number(id));
    if (!state.me) { afterLogin = go; openAuth('login', 'Log in or register to book.'); } else go();
  });

  /* ---------- my session ---------- */
  function renderCurrent() {
    const sec = $('current'), c = state.current;
    if (!state.me || !c) { sec.classList.add('hidden'); return; }
    sec.classList.remove('hidden');
    const now = Date.now() + state.offset;

    if (c.status === 'pending') {
      const left = Math.max(0, Date.parse(c.hold_until) - now);
      $('curBadge').className = 'badge warn'; $('curBadge').textContent = 'Awaiting payment';
      $('curBody').innerHTML = `
        <p>Please pay <b>${money(c.total)}</b> at the counter for <b>${esc(c.computer_name)}</b> (${esc(c.package_name)}).</p>
        <div class="big-timer ${left < 120000 ? 'warn' : ''}">${clock(left)}</div>
        <p class="muted">The system is held for you until the timer ends. The staff will start your session once you have paid.</p>
        <button class="btn danger" data-cancel="${c.id}">Cancel booking</button>`;
      return;
    }

    $('curBadge').className = 'badge ok'; $('curBadge').textContent = 'Running';
    const started = Date.parse(c.start_time);
    if (c.ends_at) {
      const rem = Date.parse(c.ends_at) - now, total = (c.booked_minutes || c.package_minutes) * 60000;
      const warn = rem <= 300000;
      if (warn && !alerted.has('w5' + c.id)) { alerted.add('w5' + c.id); beep(1); }
      if (rem <= 60000 && !alerted.has('w1' + c.id)) { alerted.add('w1' + c.id); beep(2); }
      $('curBody').innerHTML = `
        ${warn ? `<div class="banner warn">Only ${clock(rem)} left. Save your work. Book again to keep playing.</div>` : ''}
        <div class="big-timer ${warn ? 'warn' : ''}">${clock(rem)}</div>
        <div class="bar-wrap"><div class="bar ${warn ? 'warn' : ''}" style="width:${Math.max(0, Math.min(100, (rem / total) * 100))}%"></div></div>
        <div class="facts"><span>System <b>${esc(c.computer_name)}</b></span><span>Plan <b>${esc(c.package_name)}</b></span>
          <span>Started <b>${fmtTime(c.start_time)}</b></span><span>Ends <b>${fmtTime(c.ends_at)}</b></span><span>Paid <b>${money(c.total)}</b></span></div>`;
    } else {
      $('curBody').innerHTML = `
        <div class="big-timer">${clock(now - started)}</div>
        <div class="facts"><span>System <b>${esc(c.computer_name)}</b></span><span>Started <b>${fmtTime(c.start_time)}</b></span><span>Billed hourly at the counter when you finish</span></div>`;
    }
  }

  $('curBody').addEventListener('click', guard(async (e) => {
    const id = e.target.dataset.cancel;
    if (!id || !confirm('Cancel this booking?')) return;
    await api(`/api/portal/bookings/${id}/cancel`, 'POST');
    toast('Booking cancelled.'); await Promise.all([loadMe(), loadPublic()]);
  }));

  /* ---------- my bookings ---------- */
  function renderBookings() {
    const statusBadge = { pending: ['warn', 'Awaiting payment'], scheduled: ['ok', 'Scheduled'], active: ['ok', 'Running'], completed: ['', 'Completed'], cancelled: ['', 'Cancelled'] };
    $('bkBody').innerHTML = state.bookings.length
      ? state.bookings.map((b) => {
        const [cls, txt] = statusBadge[b.status];
        const paid = b.payment_method ? PAY[b.payment_method] : b.status === 'pending' ? 'Pay at counter' : '—';
        return `<tr><td>${fmtDate(b.start_time)}</td><td>${esc(b.computer_name)}</td>
          <td>${b.package_name ? esc(b.package_name) + `<br><small>${fmtMin(b.package_minutes)}</small>` : 'Hourly'}</td>
          <td><strong>${b.status === 'cancelled' ? '—' : money(b.total)}</strong>${b.discount_amount ? `<br><small>${b.discount_percent}% member discount</small>` : ''}</td>
          <td>${paid}</td><td><span class="badge ${cls}">${txt}</span></td>
          <td>${b.payment_method && b.status !== 'pending' && b.status !== 'cancelled' ? `<button class="btn ghost sm" data-receipt="${b.id}">🖨 Receipt</button>` : ''}</td></tr>`;
      }).join('')
      : '<tr><td colspan="7" class="empty">No bookings yet. Select a system above to get started.</td></tr>';
  }

  /* ---------- book a system type ---------- */
  const book = { type: null, method: 'wallet', avail: null };
  const localInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

  /* Reads the typed start time and duration. error is empty when both are valid. */
  function bookInput() {
    const { min, max } = state.options;
    const hv = $('bkHours').value.trim(), mv = $('bkMins').value.trim();
    const start = $('bkStart').value ? new Date($('bkStart').value) : null;
    const minutes = Number(hv || 0) * 60 + Number(mv || 0);
    let error = '';
    if (!start || Number.isNaN(start.getTime())) error = 'Choose the start date and time.';
    else if (start.getTime() < Date.now() - 300000) error = 'Start time cannot be in the past.';
    else if (hv === '' && mv === '') error = 'Type the session duration.';
    else if (!Number.isInteger(minutes)) error = 'Type whole hours and minutes.';
    else if (minutes < min || minutes > max) error = `Duration must be between ${fmtMin(min)} and ${fmtMin(max)}.`;
    return { start, minutes, error };
  }

  function openBook(typeId) {
    const t = state.types.find((x) => x.id === typeId);
    if (!t) { toast('That system type is no longer available.', true); loadPublic(); return; }
    book.type = t; book.avail = null;
    book.method = state.me.customer.balance > 0 ? 'wallet' : 'upi';
    const now = new Date();
    $('bkStart').value = localInput(now); $('bkStart').min = localInput(now);     // default = now
    $('bkHours').value = ''; $('bkMins').value = ''; $('bkAgree').checked = false;
    $('bkErr').textContent = '';
    $('bkTitle').textContent = `Book ${t.name}`;
    $('bkSub').textContent = `Hourly rate ${money(t.hourly_rate)}/hour${state.me.customer.membership_name ? ` · ${state.me.customer.membership_name} member` : ''}`;
    renderBook();
    $('bookDialog').showModal();
  }

  function renderBook() {
    const t = book.type, inp = bookInput(), ok = !inp.error;
    const pct = state.me.customer.discount_percent || 0;
    const price = ok ? round2((t.hourly_rate * inp.minutes) / 60) : 0;
    const disc = round2((price * pct) / 100), total = round2(price - disc);
    const startsNow = ok && inp.start.getTime() <= Date.now() + 60000;
    $('bkSummary').innerHTML = `
      <div><span>Start time</span><span>${ok ? (startsNow ? 'Now' : fmtDate(inp.start)) : '--:--'}</span></div>
      <div><span>Session duration</span><span>${ok ? fmtMin(inp.minutes) : '-- hours -- minutes'}</span></div>
      <div><span>Expected end time</span><span>${ok ? fmtDate(new Date((startsNow ? Date.now() : inp.start.getTime()) + inp.minutes * 60000)) : '--:--'}</span></div>
      ${disc ? `<div><span>Membership discount (${pct}%)</span><span>−${money(disc)}</span></div>` : ''}
      <div class="total"><span>Total amount</span><span>₹${total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>`;
    $('bkAvail').className = 'avail' + (ok && book.avail === 0 ? ' bad' : ok && book.avail > 0 ? ' ok' : '');
    $('bkAvail').textContent = inp.error ? inp.error : book.avail === null ? 'Checking availability…'
      : book.avail === 0 ? 'No system of this type is free for this time. Change the time or choose another type.'
      : `${book.avail} system${book.avail === 1 ? '' : 's'} free for this time.`;

    const bal = state.me.customer.balance, enough = ok && bal >= total;
    if (book.method === 'wallet' && !enough && bal < total) book.method = 'upi';
    const m = (id, title, note, off) => `<label class="method ${book.method === id ? 'sel' : ''} ${off ? 'off' : ''}">
      <input type="radio" name="bkMethod" value="${id}" ${book.method === id ? 'checked' : ''} ${off ? 'disabled' : ''}><span>${title}<small>${note}</small></span></label>`;
    $('bkMethods').innerHTML =
      m('wallet', 'Wallet', `Balance ${money(bal)}${ok && bal < total ? ' · not enough, add money first' : ''}`, ok && bal < total) +
      m('upi', 'Pay online (UPI)', 'Demo payment. Booking is confirmed immediately.', false) +
      m('card', 'Pay using card', 'Demo payment. Booking is confirmed immediately.', false) +
      m('counter', 'Pay at counter', `Cash or UPI at the counter. System is held for ${state.options.hold_minutes} minutes.`, false);
    $('bkConfirm').textContent = book.method === 'counter' ? 'Reserve this system' : `Pay ${money(total)} & book`;
    $('bkConfirm').disabled = !ok || book.avail === 0 || !$('bkAgree').checked;
  }

  /* asks the server how many systems of this type are free for the typed time (public, nothing is booked) */
  let availTimer, availSeq = 0;
  function checkAvail() {
    clearTimeout(availTimer); book.avail = null; $('bkErr').textContent = '';
    const inp = bookInput();
    renderBook();
    if (inp.error) return;
    availTimer = setTimeout(async () => {
      const seq = ++availSeq;
      try {
        const r = await api(`/api/portal/availability?type_id=${book.type.id}&start_time=${encodeURIComponent(inp.start.toISOString())}&minutes=${inp.minutes}`);
        if (seq === availSeq) { book.avail = r.available; renderBook(); }
      } catch { /* the message is shown when the customer presses the button */ }
    }, 300);
  }

  ['bkStart', 'bkHours', 'bkMins'].forEach((id) => $(id).addEventListener('input', checkAvail));
  $('bkAgree').addEventListener('change', renderBook);
  $('bkMethods').addEventListener('change', (e) => { if (e.target.name === 'bkMethod') { book.method = e.target.value; renderBook(); } });
  $('bkCancel').addEventListener('click', () => $('bookDialog').close());

  $('bkConfirm').addEventListener('click', async () => {
    $('bkErr').textContent = '';
    const inp = bookInput();
    if (inp.error) { $('bkErr').textContent = inp.error; return; }
    if (!$('bkAgree').checked) { $('bkErr').textContent = 'Please accept the terms and conditions.'; return; }
    const btn = $('bkConfirm'); btn.disabled = true;
    try {
      const s = await api('/api/portal/book', 'POST', {
        type_id: book.type.id, start_time: inp.start.toISOString(), minutes: inp.minutes, method: book.method, agree: true,
      });
      $('bookDialog').close();
      toast(s.status === 'pending' ? `Reserved ${s.computer_name}. Please pay ${money(s.total)} at the counter.`
        : s.status === 'scheduled' ? `Booked! ${s.computer_name} is yours from ${fmtDate(s.start_time)} for ${fmtMin(s.booked_minutes)}.`
        : `Payment received. ${s.computer_name} is yours for ${fmtMin(s.booked_minutes)}!`, false, 7000);
      await Promise.all([loadMe(), loadPublic()]);
      if (s.status !== 'scheduled') $('current').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      $('bkErr').textContent = err.message;
      if (/no system/.test(err.message)) checkAvail();
    } finally { renderBook(); }
  });

  /* ---------- wallet top-up (demo) ---------- */
  $('openTopup').addEventListener('click', () => { $('tpErr').textContent = ''; $('topupDialog').showModal(); });
  $('tpCancel').addEventListener('click', () => $('topupDialog').close());
  $('tpChips').addEventListener('click', (e) => { if (e.target.dataset.amt) $('tpAmount').value = e.target.dataset.amt; });
  $('tpConfirm').addEventListener('click', async () => {
    $('tpErr').textContent = '';
    try {
      const c = await api('/api/portal/topup', 'POST', { amount: $('tpAmount').value });
      $('topupDialog').close(); toast(`Wallet updated. New balance ${money(c.balance)}.`);
      await loadMe();
    } catch (err) { $('tpErr').textContent = err.message; }
  });

  /* ---------- receipts ---------- */
  function receiptHtml(r) {
    const c = r.cafe, s = r.session, end = s.end_time || s.ends_at;
    const rows = [[`${esc(s.package_name || 'PC time')} (${fmtMin(s.package_minutes || 0)})`, money(s.pc_charge)]];
    if (s.discount_amount) rows.push([`Membership discount (${s.discount_percent}%)`, '−' + money(s.discount_amount)]);
    if (s.extra_charge) rows.push(['Extra charges', money(s.extra_charge)]);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt ${r.receipt_no}</title><style>
      body{font:13px/1.45 "Courier New",monospace;width:72mm;margin:0 auto;padding:8px;color:#000}
      h1{font-size:17px;text-align:center;margin:0 0 4px}p{margin:2px 0}.head p{text-align:center}
      hr{border:0;border-top:1px dashed #000;margin:8px 0}table{width:100%;border-collapse:collapse}
      td{padding:2px 0;vertical-align:top}.r{text-align:right;white-space:nowrap}.t td{border-top:1px solid #000;font-weight:bold;font-size:15px;padding-top:5px}
      .foot{text-align:center;margin-top:10px}@media print{@page{margin:4mm}}</style></head><body>
      <div class="head"><h1>${esc(c.name)}</h1>${c.address ? `<p>${esc(c.address)}</p>` : ''}${c.phone ? `<p>Tel: ${esc(c.phone)}</p>` : ''}</div><hr>
      <p>Receipt: <b>${r.receipt_no}</b></p><p>Customer: ${esc(s.customer_name)}</p><p>System: ${esc(s.computer_name)}</p>
      <p>From: ${fmtDate(s.start_time)}</p><p>Until: ${fmtDate(end)}</p><hr>
      <table>${rows.map((x) => `<tr><td>${x[0]}</td><td class="r">${x[1]}</td></tr>`).join('')}<tr class="t"><td>TOTAL</td><td class="r">${money(s.total)}</td></tr></table>
      <p>Paid by: ${PAY[s.payment_method] || '—'}</p><hr><p class="foot">Thank you! Visit again.</p></body></html>`;
  }

  $('bkBody').addEventListener('click', guard(async (e) => {
    const id = e.target.dataset.receipt;
    if (!id) return;
    const w = window.open('', '_blank', 'width=420,height=700');
    if (!w) return toast('Allow pop-ups to print receipts.', true);
    try {
      const r = await api(`/api/portal/receipts/${id}`);
      w.document.open(); w.document.write(receiptHtml(r)); w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
    } catch (err) { w.close(); throw err; }
  }));

  /* ---------- timers & boot ---------- */
  setInterval(() => { if (state.current) renderCurrent(); }, 1000);
  setInterval(() => loadPublic().catch(() => {}), 8000);
  setInterval(() => { if (token) loadMe().catch(() => {}); }, 10000);

  (async () => {
    renderAuth();
    try { await loadPublic(); } catch { $('sysGrid').innerHTML = '<p class="muted">Cannot reach the server. Please try again.</p>'; }
    if (token) { try { await loadMe(); } catch { /* logged out by api() on 401 */ } }
  })();
})();

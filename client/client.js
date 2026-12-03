/* Station monitor: runs in a browser on each cafe computer.
   - Shows this computer's session, countdown and running charge
   - Shows which other computers are free
   - Sends a heartbeat (online + user-active) to the central system */
(() => {
  const $ = (id) => document.getElementById(id);
  const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const pad = (n) => String(n).padStart(2, '0');
  const clock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  };

  /* Settings can be passed once as ?pc=1&key=station123 and are then remembered */
  const params = new URLSearchParams(location.search);
  if (params.get('pc')) {
    localStorage.setItem('st_pc', params.get('pc'));
    if (params.get('key')) localStorage.setItem('st_key', params.get('key'));
    history.replaceState(null, '', location.pathname);
  }
  let pcId = localStorage.getItem('st_pc');
  let key = localStorage.getItem('st_key');

  let computer = null, session = null, offset = 0, lastActivity = Date.now(), ended = 0;
  const alerted = new Set();

  function beep(times) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      for (let i = 0; i < times; i++) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.frequency.value = 880; g.gain.value = 0.2;
        o.start(ctx.currentTime + i * 0.35); o.stop(ctx.currentTime + i * 0.35 + 0.2);
      }
    } catch { /* sound is optional */ }
  }

  const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };

  /* ----- setup screen ----- */
  async function showSetup() {
    $('station').classList.add('hidden');
    $('setup').classList.remove('hidden');
    try {
      const list = await get('/api/client/computers');
      $('setupPc').innerHTML = list.map((c) => `<option value="${c.id}">${c.name.replace(/</g, '&lt;')}</option>`).join('');
      if (!list.length) $('setupErr').textContent = 'No computers are registered yet. Ask an admin to add this one.';
    } catch { $('setupErr').textContent = 'Cannot reach the central system.'; }
  }

  $('setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('setupPc').value, k = $('setupKey').value;
    const r = await fetch(`/api/client/heartbeat/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-station-key': k }, body: JSON.stringify({ active: true }) });
    if (!r.ok) { $('setupErr').textContent = r.status === 401 ? 'Wrong station key.' : 'Could not save these settings.'; return; }
    localStorage.setItem('st_pc', id); localStorage.setItem('st_key', k);
    location.reload();
  });

  $('resetBtn').addEventListener('click', () => {
    localStorage.removeItem('st_pc'); localStorage.removeItem('st_key'); location.reload();
  });

  /* ----- live data ----- */
  function setConn(ok) {
    $('conn').className = 'conn ' + (ok ? 'ok' : 'bad');
    $('conn').textContent = ok ? 'Connected to central system' : 'Connection lost. Retrying…';
  }

  async function poll() {
    try {
      const d = await get(`/api/client/station/${pcId}`);
      offset = Date.parse(d.server_time) - Date.now();
      const prev = session;
      computer = d.computer; session = d.session;
      if (!session && prev && prev.ends_at) ended = Date.now();
      if (session) ended = 0;
      setConn(true);
      $('pcName').textContent = computer.name;
      $('pcBadge').textContent = { available: 'Available', busy: 'In use', reserved: 'Reserved' }[computer.status];
      $('pcBadge').className = 'badge ' + (computer.status === 'available' ? 'free' : 'used');
      if (!session) alerted.clear();
      tick();
    } catch { setConn(false); }
  }

  async function pollBoard() {
    try {
      const list = await get('/api/client/computers');
      $('board').innerHTML = list.map((c) => `
        <div class="tile ${c.status === 'available' ? 'free' : 'used'} ${String(c.id) === pcId ? 'me' : ''}">
          ${c.name.replace(/</g, '&lt;')}${String(c.id) === pcId ? ' (this PC)' : ''}
          <small>${{ available: 'Available', busy: 'In use', reserved: 'Reserved' }[c.status]}</small></div>`).join('');
    } catch { /* shown by connection indicator */ }
  }

  async function heartbeat() {
    try {
      const r = await fetch(`/api/client/heartbeat/${pcId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-station-key': key },
        body: JSON.stringify({ active: Date.now() - lastActivity < 60000 }),
      });
      if (r.status === 401) $('conn').textContent = 'Station key rejected. Change station settings.';
    } catch { /* retry next beat */ }
  }
  ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'].forEach((ev) => window.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true }));

  /* ----- per-second display ----- */
  function showNotice(cls, text) {
    $('notice').className = 'notice ' + cls;
    $('notice').textContent = text;
  }

  function tick() {
    if (!computer) return;
    const now = Date.now() + offset;
    const timer = $('timer'), bar = $('bar'), notice = $('notice');

    if (!session) {
      $('info').classList.add('hidden'); $('barWrap').classList.add('hidden'); $('overtime').classList.add('hidden');
      const showEnded = ended && Date.now() - ended < 600000;
      if (showEnded) showNotice('over', 'Your time is over. Please save your work and leave this computer for the next customer.');
      else notice.classList.add('hidden');
      timer.className = 'timer'; timer.textContent = '--:--';
      $('timerLabel').textContent = showEnded ? 'Your session has ended' : computer.status === 'available' ? 'This computer is free' : computer.status === 'reserved' ? 'Reserved for a customer' : 'Waiting for session details…';
      $('stSub').textContent = 'To start, please see the counter.';
      document.title = `${computer.name} · Available`;
      return;
    }

    $('info').classList.remove('hidden');
    $('stSub').textContent = `Welcome, ${session.customer}`;
    const elapsed = now - Date.parse(session.start_time);
    const mins = elapsed / 60000;
    let pc;
    if (session.package_minutes) pc = session.package_price + (Math.max(0, mins - session.package_minutes) / 60) * session.hourly_rate;
    else pc = (mins / 60) * session.hourly_rate;
    const total = pc * (1 - session.discount_percent / 100) + session.extra_charge;

    $('iCustomer').textContent = session.customer;
    $('iPlan').textContent = session.package_name ? `${session.package_name} (${session.package_minutes} min)` : 'Hourly';
    $('iStart').textContent = new Date(session.start_time).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    $('iRate').textContent = `${money(session.hourly_rate)}/hr`;
    $('iCharge').textContent = money(total);

    if (session.ends_at) {
      const rem = Date.parse(session.ends_at) - now;
      const total_ms = session.package_minutes * 60000;
      $('barWrap').classList.remove('hidden');
      if (rem > 0) {
        const warn = rem <= 300000;
        $('timerLabel').textContent = 'Time left';
        timer.textContent = clock(rem); timer.className = 'timer' + (warn ? ' warn' : '');
        bar.style.width = Math.max(0, (rem / total_ms) * 100) + '%'; bar.className = 'bar' + (warn ? ' warn' : '');
        $('overtime').classList.add('hidden');
        if (warn) showNotice('warn', `Only ${clock(rem)} left. Please save your work or ask the counter to extend.`);
        else notice.classList.add('hidden');
        if (rem <= 300000 && !alerted.has('w5')) { alerted.add('w5'); beep(1); }
        if (rem <= 60000 && !alerted.has('w1')) { alerted.add('w1'); beep(2); }
        document.title = `${computer.name} · ${clock(rem)} left`;
      } else {
        $('timerLabel').textContent = 'Package time is over';
        timer.textContent = '+' + clock(-rem); timer.className = 'timer over';
        bar.style.width = '100%'; bar.className = 'bar over';
        $('overtime').textContent = `Overtime is billed at ${money(session.hourly_rate)} per hour. Please visit the counter.`;
        $('overtime').classList.remove('hidden');
        showNotice('over', 'Your time is up. Please save your work and visit the counter.');
        if (!alerted.has('o')) { alerted.add('o'); beep(3); }
        document.title = `⏰ ${computer.name} · TIME OVER`;
      }
    } else {
      $('timerLabel').textContent = 'Time used';
      timer.textContent = clock(elapsed); timer.className = 'timer';
      $('barWrap').classList.add('hidden'); $('overtime').classList.add('hidden'); notice.classList.add('hidden');
      document.title = `${computer.name} · ${clock(elapsed)}`;
    }
  }

  /* ----- start ----- */
  if (!pcId || !key) { showSetup(); return; }
  $('station').classList.remove('hidden');
  poll(); pollBoard(); heartbeat();
  setInterval(poll, 5000);
  setInterval(pollBoard, 10000);
  setInterval(heartbeat, 15000);
  setInterval(tick, 1000);
})();

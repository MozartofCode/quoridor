// Wallway UI + room-code multiplayer (peer-to-peer over WebRTC via PeerJS).
(() => {
  const R = window.WallwayRules;
  const K = 0.24;                 // gap width relative to a square (matches the CSS grid)
  const TRACKS = 9 + 8 * K;
  const PREFIX = 'wallway-v2-';
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const $ = id => document.getElementById(id);

  const POWER = {
    surge:   { icon: '⚡', name: 'Surge',     desc: 'Take another turn straight away.' },
    phase:   { icon: '👻', name: 'Phase',     desc: 'Keep it, then step straight through one wall.' },
    breaker: { icon: '💥', name: 'Breaker',   desc: 'Keep it, then spend a turn smashing any wall.' },
    stock:   { icon: '🧱', name: 'Stockpile', desc: 'Two extra walls.' },
    gust:    { icon: '🌪️', name: 'Gust',      desc: 'Blows your opponent up to two squares back.' },
  };

  let mode = 'menu';              // menu | local | host | guest
  let me = null;                  // my player index when online
  let code = null;
  let state = null;
  let myName = '';
  let names = ['', ''];           // names by player index; '' means not set
  let peer = null, conn = null, connected = false, synced = false;
  let guestToken = null;          // host: token of the accepted guest; guest: my own token
  let netNote = '';               // connection message shown in the status line
  let flash = '';                 // short-lived message (e.g. why a wall was refused)
  let flashTimer = 0, retryTimer = 0, toastTimer = 0, hostTries = 0;
  let hover = null, pending = null, lastPointer = 'mouse';
  let shownEvent = '', celebrated = '';

  const boardEl = $('board');
  const cells = [];
  const wallEls = new Map();
  const tileEls = new Map();
  const pawnEls = [];
  let ghostEl;

  const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 14);

  // ---------- names ----------
  const online = () => mode !== 'local';
  const isMe = p => online() && p === me;
  function nameOf(p) {
    if (!online()) return `Player ${p + 1}`;
    if (names[p]) return names[p];
    return p === me ? 'You' : 'Opponent';
  }
  // Sentence helper: picks the "you" wording for the local player.
  const say3 = (p, you, they) => isMe(p) ? you : they.replace('%', nameOf(p));

  // ---------- board ----------
  function buildBoard() {
    boardEl.textContent = '';
    cells.length = 0; wallEls.clear(); tileEls.clear(); pawnEls.length = 0;
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) {
      const el = document.createElement('div');
      el.className = 'cell' + (r === 0 ? ' goal0' : r === 8 ? ' goal1' : '');
      el.style.gridRow = String(2 * r + 1);
      el.style.gridColumn = String(2 * c + 1);
      boardEl.append(el);
      cells.push(el);
    }
    ghostEl = document.createElement('div');
    ghostEl.hidden = true;
    boardEl.append(ghostEl);
    for (let p = 0; p < 2; p++) {
      const el = document.createElement('div');
      el.className = 'pawn p' + p;
      boardEl.append(el);
      pawnEls.push(el);
    }
  }

  function placeWall(el, o, r, c) {
    if (o === 'h') { el.style.gridRow = String(2 * r + 2); el.style.gridColumn = `${2 * c + 1} / span 3`; }
    else { el.style.gridColumn = String(2 * c + 2); el.style.gridRow = `${2 * r + 1} / span 3`; }
  }

  const flipped = () => online() && me === 1;

  // Which player may act on this device right now (null if nobody).
  function actor() {
    if (!state || state.winner !== null) return null;
    if (mode === 'local') return state.turn;
    if (!connected) return null;
    return state.turn === me ? me : null;
  }

  function render() {
    if (!state) return;
    boardEl.classList.toggle('flipped', flipped());
    const act = actor();
    boardEl.classList.toggle('can-act', act !== null);

    state.pawns.forEach((p, i) => {
      pawnEls[i].style.left = (p.c * (1 + K) / TRACKS * 100) + '%';
      pawnEls[i].style.top = (p.r * (1 + K) / TRACKS * 100) + '%';
      pawnEls[i].classList.toggle('turn', state.winner === null && state.turn === i);
      pawnEls[i].classList.toggle('ghostly', state.powers[i].phase > 0);
    });

    const seen = new Set();
    for (const o of ['h', 'v']) for (let i = 0; i < 64; i++) {
      const owner = state[o][i];
      if (!owner) continue;
      const key = o + i;
      seen.add(key);
      let el = wallEls.get(key);
      if (!el) {
        el = document.createElement('div');
        placeWall(el, o, (i / 8) | 0, i % 8);
        boardEl.append(el);
        wallEls.set(key, el);
      }
      const isLast = state.last && state.last.k === 'w' && key === state.last.o + (state.last.r * 8 + state.last.c);
      el.className = `wall ${o} own${owner - 1}${isLast ? ' last' : ''}`;
    }
    for (const [key, el] of wallEls) if (!seen.has(key)) { el.remove(); wallEls.delete(key); }

    const live = new Set();
    for (const t of state.tiles) {
      const key = `${t.r},${t.c},${t.t}`;
      live.add(key);
      if (tileEls.has(key)) continue;
      const el = document.createElement('div');
      el.className = 'tile t-' + t.t;
      el.textContent = POWER[t.t].icon;
      cells[t.r * 9 + t.c].append(el);
      cells[t.r * 9 + t.c].title = `${POWER[t.t].name} — ${POWER[t.t].desc}`;
      tileEls.set(key, el);
    }
    for (const [key, el] of tileEls) if (!live.has(key)) { el.parentElement.removeAttribute('title'); el.remove(); tileEls.delete(key); }

    cells.forEach(el => el.classList.remove('hint', 'hint0', 'hint1', 'hint-phase'));
    if (act !== null) for (const m of R.legalMoves(state, act)) {
      cells[m.r * 9 + m.c].classList.add('hint', 'hint' + act);
      if (m.phase) cells[m.r * 9 + m.c].classList.add('hint-phase');
    }

    renderPanels();
    renderStatus();
    renderOverlay();
    drawGhost();
    announce();
  }

  function renderPanels() {
    const bottom = online() ? me : 0;
    [[$('panelBottom'), bottom], [$('panelTop'), 1 - bottom]].forEach(([el, p]) => {
      const left = state.walls[p];
      const pw = state.powers[p];
      let tag = '';
      if (!online()) tag = p === 0 ? 'heading up' : 'heading down';
      else if (p === me && names[p]) tag = 'you';
      let badges = '';
      for (const t of ['phase', 'breaker']) for (let i = 0; i < pw[t]; i++) {
        badges += `<span class="badge t-${t}" title="${esc(POWER[t].desc)}">${POWER[t].icon} ${POWER[t].name}</span>`;
      }
      el.className = `panel p${p}${state.winner === null && state.turn === p ? ' active' : ''}`;
      el.innerHTML =
        `<div class="who"><span class="chip p${p}"></span><span class="name">${esc(nameOf(p))}</span>` +
        (tag ? `<span class="sub">${tag}</span>` : '') + badges + `</div>` +
        `<div class="stock" title="${left} walls left"><div class="pips">` +
        Array.from({ length: Math.max(R.WALLS_EACH, left) }, (_, i) => `<i class="${i < left ? 'on' : ''}"></i>`).join('') +
        `</div><span class="count">${left}</span></div>`;
    });
  }

  function renderStatus() {
    const el = $('status');
    let text = '', warn = false;
    const act = actor();
    if (flash) { text = flash; warn = true; }
    else if (online() && !connected) {
      text = netNote || (mode === 'host' ? 'Waiting for your opponent — send them the invite link.' : 'Connecting to the room…');
    }
    else if (state.winner !== null) text = '';
    else if (pending) text = pending.k === 'b' ? 'Tap the wall again to smash it.' : 'Tap the wall again to place it.';
    else if (act !== null && state.powers[act].breaker > 0) text = (online() ? 'Your move' : `${nameOf(act)}'s move`) + ' — you can smash a wall: click one.';
    else if (!online()) text = `${nameOf(state.turn)}'s move`;
    else text = state.turn === me ? 'Your move — step forward or drop a wall.' : `Waiting for ${nameOf(1 - me)}…`;
    el.textContent = text;
    el.classList.toggle('warn', warn);
  }

  function renderOverlay() {
    const over = state.winner !== null;
    $('overlay').hidden = !over;
    if (!over) return;
    const w = state.winner;
    $('overlayTitle').textContent = isMe(w) ? 'You won!' : `${nameOf(w)} wins`;
    const a = online() ? me : 0;
    const la = online() ? 'You' : nameOf(0);
    $('overlayScore').textContent = `${la} ${state.score[a]} – ${state.score[1 - a]} ${nameOf(1 - a)}`;
    $('rematchBtn').textContent = isMe(1 - w) ? 'Rematch' : 'Play again';
    const key = state.gid + ':win';
    if (celebrated !== key && (!online() || w === me)) confetti();
    celebrated = key;
  }

  function confetti() {
    const box = $('confetti');
    box.textContent = '';
    const colors = ['#f5f5f4', '#f59e0b', '#facc15', '#a78bfa', '#34d399', '#38bdf8', '#f87171'];
    for (let i = 0; i < 60; i++) {
      const bit = document.createElement('i');
      bit.style.left = Math.random() * 100 + '%';
      bit.style.background = colors[i % colors.length];
      bit.style.animationDelay = (Math.random() * 0.6) + 's';
      bit.style.animationDuration = (1.6 + Math.random() * 1.4) + 's';
      bit.style.setProperty('--drift', (Math.random() * 120 - 60) + 'px');
      box.append(bit);
    }
  }

  // Announce the latest power-up event once, with a banner and some drama.
  function announce() {
    const ev = state.ev;
    if (!ev) return;
    const key = state.gid + ':' + ev.n;
    if (key === shownEvent) return;
    shownEvent = key;
    const p = ev.p, q = 1 - p;
    let icon, title, sub, kind = ev.t;
    if (ev.t === 'surge') { icon = '⚡'; title = 'Surge!'; sub = say3(p, 'You get another turn!', '% gets another turn!'); }
    else if (ev.t === 'phase') { icon = '👻'; title = 'Phase!'; sub = say3(p, 'You can walk through one wall.', '% can walk through one wall.'); }
    else if (ev.t === 'breaker') { icon = '💥'; title = 'Breaker!'; sub = say3(p, 'You can smash any wall.', '% can smash any wall.'); }
    else if (ev.t === 'stock') { icon = '🧱'; title = 'Stockpile!'; sub = say3(p, 'Two more walls for you.', 'Two more walls for %.'); }
    else if (ev.t === 'gust') {
      icon = '🌪️'; title = 'Gust!';
      sub = ev.moved
        ? say3(q, `You're blown back ${ev.moved} square${ev.moved > 1 ? 's' : ''}!`, `% is blown back ${ev.moved} square${ev.moved > 1 ? 's' : ''}!`)
        : say3(q, 'You hold your ground.', '% holds firm.');
    }
    else if (ev.t === 'phased') { icon = '👻'; title = 'Ghosted!'; sub = say3(p, 'You walked straight through a wall.', '% walked straight through a wall.'); kind = 'phase'; }
    else if (ev.t === 'smash') { icon = '💥'; title = 'Smash!'; sub = say3(p, 'You broke a wall.', '% broke a wall.'); kind = 'breaker'; }
    else return;

    const toast = $('toast');
    toast.className = 'toast t-' + kind;
    toast.innerHTML = `<span class="toast-icon">${icon}</span><span class="toast-title">${title}</span><span class="toast-sub">${esc(sub)}</span>`;
    void toast.offsetWidth;                 // restart the animation
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2000);

    if (ev.t === 'gust' || ev.t === 'smash') {
      const frame = $('frame');
      frame.classList.remove('shake'); void frame.offsetWidth; frame.classList.add('shake');
    }
    if (Number.isInteger(ev.r)) {
      const ring = document.createElement('div');
      ring.className = 'burst t-' + kind;
      cells[ev.r * 9 + ev.c].append(ring);
      setTimeout(() => ring.remove(), 800);
    }
  }

  function drawGhost() {
    const g = pending || hover;
    const p = actor();
    wallEls.forEach(el => el.classList.remove('doomed'));
    if (!g || p === null) { ghostEl.hidden = true; return; }
    if (g.k === 'b') {
      ghostEl.hidden = true;
      const el = wallEls.get(g.o + (g.r * 8 + g.c));
      if (el) el.classList.add('doomed');
      return;
    }
    placeWall(ghostEl, g.o, g.r, g.c);
    const ok = R.canPlaceWall(state, p, g.o, g.r, g.c);
    ghostEl.className = `wall ghost ${g.o} own${p}${ok ? '' : ' bad'}${pending ? ' armed' : ''}`;
    ghostEl.hidden = false;
  }

  function say(msg) {
    flash = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flash = ''; renderStatus(); }, 2200);
    renderStatus();
  }

  // ---------- input ----------
  // Turn a pointer position into a square, a wall slot to build in, or a wall to smash.
  function locate(ev) {
    const rect = boardEl.getBoundingClientRect();
    const size = rect.width;
    let x = ev.clientX - rect.left, y = ev.clientY - rect.top;
    if (flipped()) { x = size - x; y = size - y; }
    const a = size / TRACKS, g = K * a, u = a + g;
    const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
    const row = clamp(Math.floor(y / u), 8), col = clamp(Math.floor(x / u), 8);
    const p = actor();
    if (p !== null) {
      const gx = (x - a - g / 2) / u, gy = (y - a - g / 2) / u;   // position measured in gap lines
      const ix = Math.round(gx), iy = Math.round(gy);
      const dx = Math.abs(gx - ix) * u, dy = Math.abs(gy - iy) * u;
      const reach = g / 2 + a * 0.17;
      const nearV = dx < reach && ix >= 0 && ix <= 7;
      const nearH = dy < reach && iy >= 0 && iy <= 7;
      const o = nearV && (!nearH || dx <= dy) ? 'v' : nearH ? 'h' : null;
      if (o && state.powers[p].breaker > 0) {
        if (o === 'v') { for (const r of [row, row - 1]) if (r >= 0 && r <= 7 && state.v[r * 8 + ix]) return { k: 'b', o, r, c: ix }; }
        else { for (const c of [col, col - 1]) if (c >= 0 && c <= 7 && state.h[iy * 8 + c]) return { k: 'b', o, r: iy, c }; }
      }
      if (o && state.walls[p] > 0) {
        return o === 'v' ? { k: 'w', o, r: clamp(iy, 7), c: ix } : { k: 'w', o, r: iy, c: clamp(ix, 7) };
      }
    }
    return { k: 'm', r: row, c: col };
  }

  const sameSpot = (a, b) => a && b && a.k === b.k && a.o === b.o && a.r === b.r && a.c === b.c;

  boardEl.addEventListener('pointerdown', ev => { lastPointer = ev.pointerType || 'mouse'; });
  boardEl.addEventListener('pointermove', ev => {
    if (ev.pointerType === 'touch' || !state) return;
    const t = locate(ev);
    const next = t.k === 'm' ? null : t;
    if (sameSpot(next, hover) || (!next && !hover)) return;
    hover = next;
    drawGhost();
  });
  boardEl.addEventListener('pointerleave', () => { hover = null; drawGhost(); });

  boardEl.addEventListener('click', ev => {
    const p = actor();
    if (p === null) return;
    const t = locate(ev);
    if (t.k === 'm') {
      pending = null;
      if (R.legalMoves(state, p).some(m => m.r === t.r && m.c === t.c)) doAction(t);
      else render();
      return;
    }
    const problem = t.k === 'w' ? R.wallProblem(state, p, t.o, t.r, t.c) : null;
    if (lastPointer !== 'mouse' && !sameSpot(pending, t)) {   // touch: first tap previews
      pending = t; hover = null; render();
      if (problem) say(explain(problem));
      return;
    }
    if (problem) { say(explain(problem)); return; }
    pending = null; hover = null;
    doAction(t);
  });

  function explain(problem) {
    if (problem === 'blocks') return 'Not allowed — that would seal off the only way through.';
    if (problem === 'overlap') return 'There is already a wall in the way.';
    if (problem === 'none-left') return 'You are out of walls.';
    return 'A wall cannot go there.';
  }

  function doAction(a) {
    const p = actor();
    if (p === null) return;
    if (!R.apply(state, p, a)) { render(); return; }
    if (mode === 'guest') send({ t: 'action', a });     // host confirms with the full state
    if (mode === 'host') pushState();
    render();
  }

  function rematch() {
    if (mode === 'guest') { send({ t: 'rematch' }); return; }
    if (!state || state.winner === null) return;
    state = R.newGame(1 - state.first, state.score);    // the other player starts next time
    if (mode === 'host') pushState();
    render();
  }

  // ---------- networking ----------
  function send(msg) { if (conn && conn.open) { try { conn.send(msg); } catch (e) { /* dropped; state resyncs on reconnect */ } } }
  function pushState() { saveHost(); send({ t: 'state', s: state, names }); }
  const hostKey = c => 'wallway2:host:' + c;
  function saveHost() { try { sessionStorage.setItem(hostKey(code), JSON.stringify({ state, guestToken, names })); } catch (e) { /* private mode */ } }

  function makeCode() {
    const pick = new Uint32Array(5);
    crypto.getRandomValues(pick);
    return Array.from(pick, n => ALPHABET[n % ALPHABET.length]).join('');
  }

  function readName() {
    myName = cleanName($('nameInput').value);
    try { localStorage.setItem('wallway:name', myName); } catch (e) { /* ignore */ }
  }

  function enterGame() {
    $('menu').hidden = true;
    $('game').hidden = false;
    $('roomBox').hidden = mode === 'local';
    $('roomCode').textContent = code || '';
    shownEvent = state.ev ? state.gid + ':' + state.ev.n : '';
    celebrated = state.winner !== null ? state.gid + ':win' : '';
    buildBoard();
    render();
  }

  function startLocal() {
    mode = 'local'; me = null; code = null;
    state = R.newGame(0);
    enterGame();
  }

  function startHost(c, saved) {
    if (typeof Peer === 'undefined') { $('menuError').textContent = 'Could not load the networking library. Check your connection and reload.'; return; }
    mode = 'host'; me = 0; code = c;
    state = saved && saved.state ? saved.state : R.newGame(0);
    guestToken = saved ? saved.guestToken || null : null;
    names = saved && saved.names ? saved.names : ['', ''];
    names[0] = myName;
    saveHost();
    history.replaceState(null, '', '?room=' + code);
    enterGame();
    openHostPeer();
  }

  function openHostPeer() {
    netNote = 'Opening the room…'; renderStatus();
    const pr = peer = new Peer(PREFIX + code);
    pr.on('open', () => { hostTries = 0; netNote = ''; renderStatus(); });
    pr.on('connection', c => {
      const token = c.metadata && c.metadata.token;
      if (conn && conn.open && guestToken && token !== guestToken) {   // room already has two players
        c.on('open', () => { try { c.send({ t: 'full' }); } catch (e) { /* ignore */ } setTimeout(() => c.close(), 600); });
        return;
      }
      const old = conn;
      conn = c; guestToken = token || null;
      names[1] = cleanName(c.metadata && c.metadata.name);
      saveHost();
      if (old && old !== c) { try { old.close(); } catch (e) { /* ignore */ } }
      c.on('open', () => { if (conn !== c) return; connected = true; netNote = ''; pushState(); render(); });
      c.on('data', msg => {
        if (conn !== c || !msg) return;
        if (msg.t === 'action') { R.apply(state, 1, msg.a); pushState(); render(); }
        else if (msg.t === 'rematch') rematch();
      });
      c.on('close', () => {
        if (conn !== c) return;
        conn = null; connected = false;
        netNote = `${nameOf(1)} disconnected — waiting for them to come back.`;
        render();
      });
      c.on('error', () => {});
    });
    pr.on('disconnected', () => setTimeout(() => { if (peer === pr && !pr.destroyed) pr.reconnect(); }, 1500));
    pr.on('error', err => {
      if (peer !== pr) return;
      if (err.type === 'unavailable-id' && hostTries++ < 6) {    // our old tab may still hold the id for a moment
        pr.destroy();
        setTimeout(() => { if (peer === pr) openHostPeer(); }, 1500);
        return;
      }
      if (err.type === 'unavailable-id') netNote = 'This room code is already in use. Leave and create a new room.';
      else if (!connected) netNote = 'Connection trouble — retrying…';
      renderStatus();
    });
  }

  function startGuest(c) {
    if (typeof Peer === 'undefined') { $('menuError').textContent = 'Could not load the networking library. Check your connection and reload.'; return; }
    mode = 'guest'; me = 1; code = c; synced = false;
    state = R.newGame(0);       // placeholder until the host sends the real state
    state.tiles = [];
    names = ['', myName];
    try {
      guestToken = sessionStorage.getItem('wallway:token') || makeCode() + makeCode();
      sessionStorage.setItem('wallway:token', guestToken);
      sessionStorage.setItem('wallway2:joined', code);
    } catch (e) { guestToken = makeCode() + makeCode(); }
    history.replaceState(null, '', '?room=' + code);
    enterGame();
    const pr = peer = new Peer();
    pr.on('open', connectToHost);
    pr.on('disconnected', () => setTimeout(() => { if (peer === pr && !pr.destroyed) pr.reconnect(); }, 1500));
    pr.on('error', err => {
      if (peer !== pr || connected) return;
      netNote = err.type === 'peer-unavailable'
        ? `Room ${code} isn't open yet — check the code. Still looking…`
        : 'Connection trouble — retrying…';
      if (conn && !conn.open) conn = null;
      retryLater();
      renderStatus();
    });
  }

  function retryLater() { clearTimeout(retryTimer); retryTimer = setTimeout(connectToHost, 2500); }

  function connectToHost() {
    if (mode !== 'guest' || !peer || peer.destroyed || connected) return;
    if (peer.disconnected) { retryLater(); return; }
    const c = conn = peer.connect(PREFIX + code, { reliable: true, metadata: { token: guestToken, name: myName } });
    const giveUp = setTimeout(() => {
      if (conn !== c || c.open) return;
      conn = null;
      try { c.close(); } catch (e) { /* ignore */ }
      netNote = 'Still trying to reach the room…';
      renderStatus();
      retryLater();
    }, 12000);
    c.on('open', () => { clearTimeout(giveUp); if (conn !== c) return; connected = true; netNote = ''; render(); });
    c.on('data', msg => {
      if (conn !== c || !msg) return;
      if (msg.t === 'state') {
        state = msg.s; pending = null;
        if (Array.isArray(msg.names)) names = [cleanName(msg.names[0]), myName];
        if (!synced) {            // joining mid-game: don't replay old announcements
          synced = true;
          shownEvent = state.ev ? state.gid + ':' + state.ev.n : '';
          celebrated = state.winner !== null ? state.gid + ':win' : '';
        }
        render();
      }
      else if (msg.t === 'full') { mode = 'full'; netNote = 'This room already has two players.'; connected = false; renderStatus(); }
    });
    c.on('close', () => {
      clearTimeout(giveUp);
      if (conn !== c) return;
      conn = null; connected = false;
      if (mode === 'guest') { netNote = 'Lost the connection — reconnecting…'; retryLater(); }
      render();
    });
    c.on('error', () => {});
  }

  function leave() {
    try { if (code) sessionStorage.removeItem(hostKey(code)); sessionStorage.removeItem('wallway2:joined'); } catch (e) { /* ignore */ }
    try { if (peer) peer.destroy(); } catch (e) { /* ignore */ }
    location.href = location.pathname;
  }

  // ---------- wiring ----------
  const powerList = Object.values(POWER);
  $('legend').innerHTML = powerList.map(p => `<span title="${esc(p.desc)}">${p.icon} ${p.name}</span>`).join('');
  $('powerRules').innerHTML = powerList.map(p => `<li><b>${p.icon} ${p.name}.</b> ${esc(p.desc)}</li>`).join('');
  $('legend').addEventListener('click', () => $('rules').showModal());

  try { $('nameInput').value = cleanName(localStorage.getItem('wallway:name')); } catch (e) { /* ignore */ }

  $('createBtn').addEventListener('click', () => { readName(); startHost(makeCode(), null); });
  $('localBtn').addEventListener('click', startLocal);
  $('joinForm').addEventListener('submit', ev => {
    ev.preventDefault();
    const c = $('joinInput').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(c)) { $('menuError').textContent = 'Room codes are 5 letters and numbers.'; return; }
    readName();
    startGuest(c);
  });
  $('leaveBtn').addEventListener('click', leave);
  $('rematchBtn').addEventListener('click', rematch);
  document.querySelectorAll('[data-rules]').forEach(b => b.addEventListener('click', () => $('rules').showModal()));
  $('copyBtn').addEventListener('click', async () => {
    const url = location.origin + location.pathname + '?room=' + code;
    const btn = $('copyBtn');
    try { await navigator.clipboard.writeText(url); btn.textContent = 'Copied!'; }
    catch (e) { prompt('Copy this link and send it to your opponent:', url); }
    setTimeout(() => { btn.textContent = 'Copy invite link'; }, 1600);
  });

  const room = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  if (/^[A-Z0-9]{5}$/.test(room)) {
    let saved = null, joined = null;
    try { saved = JSON.parse(sessionStorage.getItem(hostKey(room))); joined = sessionStorage.getItem('wallway2:joined'); } catch (e) { /* ignore */ }
    readNameQuiet();
    if (saved) startHost(room, saved);
    else if (joined === room) startGuest(room);
    else {
      // Arrived from an invite link: ask for a name, then join.
      $('lobbyActions').hidden = true;
      $('inviteActions').hidden = false;
      $('inviteCode').textContent = room;
      $('inviteJoin').addEventListener('click', () => { readName(); startGuest(room); });
      $('inviteCancel').addEventListener('click', () => { location.href = location.pathname; });
      $('nameInput').focus();
    }
  }
  function readNameQuiet() { myName = cleanName($('nameInput').value); }
})();

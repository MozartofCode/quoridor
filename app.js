// Wallway UI + room-code multiplayer (peer-to-peer over WebRTC via PeerJS).
(() => {
  const R = window.WallwayRules;
  const K = 0.24;                 // gap width relative to a square (matches the CSS grid)
  const TRACKS = 9 + 8 * K;
  const PREFIX = 'wallway-v1-';
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const NAMES = ['White', 'Dark'];
  const $ = id => document.getElementById(id);

  let mode = 'menu';              // menu | local | host | guest
  let me = null;                  // my player index when online
  let code = null;
  let state = null;
  let peer = null, conn = null, connected = false;
  let guestToken = null;          // host: token of the accepted guest; guest: my own token
  let netNote = '';               // connection message shown in the status line
  let flash = '';                 // short-lived message (e.g. why a wall was refused)
  let flashTimer = 0, retryTimer = 0, hostTries = 0;
  let hover = null, pending = null, lastPointer = 'mouse';

  const boardEl = $('board');
  const cells = [];
  const wallEls = new Map();
  const pawnEls = [];
  let ghostEl;

  // ---------- board ----------
  function buildBoard() {
    boardEl.textContent = '';
    cells.length = 0; wallEls.clear(); pawnEls.length = 0;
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

  const flipped = () => mode !== 'local' && me === 1;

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

    cells.forEach(el => el.classList.remove('hint', 'hint0', 'hint1'));
    if (act !== null) for (const m of R.legalMoves(state, act)) cells[m.r * 9 + m.c].classList.add('hint', 'hint' + act);

    renderPanels();
    renderStatus();
    renderOverlay();
    drawGhost();
  }

  function label(p) {
    if (mode === 'local') return { name: NAMES[p], sub: p === 0 ? 'moves up the board' : 'moves down the board' };
    return { name: p === me ? 'You' : 'Friend', sub: NAMES[p] };
  }

  function renderPanels() {
    const bottom = mode === 'local' ? 0 : me;
    [[$('panelBottom'), bottom], [$('panelTop'), 1 - bottom]].forEach(([el, p]) => {
      const { name, sub } = label(p);
      const left = state.walls[p];
      el.className = `panel p${p}${state.winner === null && state.turn === p ? ' active' : ''}`;
      el.innerHTML =
        `<div class="who"><span class="chip p${p}"></span><span class="name">${name}</span><span class="sub">${sub}</span></div>` +
        `<div class="stock" title="${left} walls left"><div class="pips">` +
        Array.from({ length: R.WALLS_EACH }, (_, i) => `<i class="${i < left ? 'on' : ''}"></i>`).join('') +
        `</div><span class="count">${left}</span></div>`;
    });
  }

  function renderStatus() {
    const el = $('status');
    let text = '', warn = false;
    if (flash) { text = flash; warn = true; }
    else if (mode !== 'local' && !connected) {
      text = netNote || (mode === 'host' ? 'Waiting for your friend — send them the invite link.' : 'Connecting to the room…');
    }
    else if (state.winner !== null) text = '';
    else if (pending) text = 'Tap the wall again to place it.';
    else if (mode === 'local') text = `${NAMES[state.turn]} to move`;
    else text = state.turn === me ? 'Your turn — move, or place a wall.' : 'Friend is thinking…';
    el.textContent = text;
    el.classList.toggle('warn', warn);
  }

  function renderOverlay() {
    const over = state.winner !== null;
    $('overlay').hidden = !over;
    if (!over) return;
    const w = state.winner;
    $('overlayTitle').textContent = mode === 'local' ? `${NAMES[w]} wins` : (w === me ? 'You win!' : 'Friend wins');
    const a = mode === 'local' ? 0 : me;
    const la = mode === 'local' ? 'White' : 'You', lb = mode === 'local' ? 'Dark' : 'Friend';
    $('overlayScore').textContent = `${la} ${state.score[a]} – ${state.score[1 - a]} ${lb}`;
  }

  function drawGhost() {
    const g = pending || hover;
    const p = actor();
    if (!g || p === null) { ghostEl.hidden = true; return; }
    placeWall(ghostEl, g.o, g.r, g.c);
    if (g.o === 'h') ghostEl.style.gridRow = String(2 * g.r + 2); else ghostEl.style.gridColumn = String(2 * g.c + 2);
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
  // Turn a pointer position into either a square or the wall slot nearest to it.
  function locate(ev) {
    const rect = boardEl.getBoundingClientRect();
    const size = rect.width;
    let x = ev.clientX - rect.left, y = ev.clientY - rect.top;
    if (flipped()) { x = size - x; y = size - y; }
    const a = size / TRACKS, g = K * a, u = a + g;
    const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
    const p = actor();
    if (p !== null && state.walls[p] > 0) {
      const gx = (x - a - g / 2) / u, gy = (y - a - g / 2) / u;   // position measured in gap lines
      const ix = Math.round(gx), iy = Math.round(gy);
      const dx = Math.abs(gx - ix) * u, dy = Math.abs(gy - iy) * u;
      const reach = g / 2 + a * 0.17;
      const nearV = dx < reach && ix >= 0 && ix <= 7;
      const nearH = dy < reach && iy >= 0 && iy <= 7;
      if (nearV && (!nearH || dx <= dy)) return { k: 'w', o: 'v', r: clamp(iy, 7), c: ix };
      if (nearH) return { k: 'w', o: 'h', r: iy, c: clamp(ix, 7) };
    }
    return { k: 'm', r: clamp(Math.floor(y / u), 8), c: clamp(Math.floor(x / u), 8) };
  }

  const sameWall = (a, b) => a && b && a.o === b.o && a.r === b.r && a.c === b.c;

  boardEl.addEventListener('pointerdown', ev => { lastPointer = ev.pointerType || 'mouse'; });
  boardEl.addEventListener('pointermove', ev => {
    if (ev.pointerType === 'touch' || !state) return;
    const t = locate(ev);
    const next = t.k === 'w' ? t : null;
    if (sameWall(next, hover) || (!next && !hover)) return;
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
    const problem = R.wallProblem(state, p, t.o, t.r, t.c);
    if (lastPointer !== 'mouse' && !sameWall(pending, t)) {   // touch: first tap previews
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
    if (mode === 'host') { saveHost(); send({ t: 'state', s: state }); }
    render();
  }

  function rematch() {
    if (mode === 'guest') { send({ t: 'rematch' }); return; }
    if (!state || state.winner === null) return;
    state = R.newGame(1 - state.first, state.score);    // loser of the coin flip starts next time
    if (mode === 'host') { saveHost(); send({ t: 'state', s: state }); }
    render();
  }

  // ---------- networking ----------
  function send(msg) { if (conn && conn.open) { try { conn.send(msg); } catch (e) { /* dropped; state resyncs on reconnect */ } } }
  const hostKey = c => 'wallway:host:' + c;
  function saveHost() { try { sessionStorage.setItem(hostKey(code), JSON.stringify({ state, guestToken })); } catch (e) { /* private mode */ } }

  function makeCode() {
    const pick = new Uint32Array(5);
    crypto.getRandomValues(pick);
    return Array.from(pick, n => ALPHABET[n % ALPHABET.length]).join('');
  }

  function enterGame() {
    $('menu').hidden = true;
    $('game').hidden = false;
    $('roomBox').hidden = mode === 'local';
    $('roomCode').textContent = code || '';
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
      conn = c; guestToken = token || null; saveHost();
      if (old && old !== c) { try { old.close(); } catch (e) { /* ignore */ } }
      c.on('open', () => { if (conn !== c) return; connected = true; netNote = ''; send({ t: 'state', s: state }); render(); });
      c.on('data', msg => {
        if (conn !== c || !msg) return;
        if (msg.t === 'action') { R.apply(state, 1, msg.a); saveHost(); send({ t: 'state', s: state }); render(); }
        else if (msg.t === 'rematch') rematch();
      });
      c.on('close', () => { if (conn !== c) return; conn = null; connected = false; netNote = 'Your friend disconnected — waiting for them to come back.'; render(); });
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
    mode = 'guest'; me = 1; code = c;
    state = R.newGame(0);       // placeholder until the host sends the real state
    try {
      guestToken = sessionStorage.getItem('wallway:token') || makeCode() + makeCode();
      sessionStorage.setItem('wallway:token', guestToken);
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
    const c = conn = peer.connect(PREFIX + code, { reliable: true, metadata: { token: guestToken } });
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
      if (msg.t === 'state') { state = msg.s; pending = null; render(); }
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
    try { if (code) sessionStorage.removeItem(hostKey(code)); } catch (e) { /* ignore */ }
    try { if (peer) peer.destroy(); } catch (e) { /* ignore */ }
    location.href = location.pathname;
  }

  // ---------- wiring ----------
  $('createBtn').addEventListener('click', () => startHost(makeCode(), null));
  $('localBtn').addEventListener('click', startLocal);
  $('joinForm').addEventListener('submit', ev => {
    ev.preventDefault();
    const c = $('joinInput').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(c)) { $('menuError').textContent = 'Room codes are 5 letters and numbers.'; return; }
    startGuest(c);
  });
  $('leaveBtn').addEventListener('click', leave);
  $('rematchBtn').addEventListener('click', rematch);
  document.querySelectorAll('[data-rules]').forEach(b => b.addEventListener('click', () => $('rules').showModal()));
  $('copyBtn').addEventListener('click', async () => {
    const url = location.origin + location.pathname + '?room=' + code;
    const btn = $('copyBtn');
    try { await navigator.clipboard.writeText(url); btn.textContent = 'Copied!'; }
    catch (e) { prompt('Copy this link and send it to your friend:', url); }
    setTimeout(() => { btn.textContent = 'Copy invite link'; }, 1600);
  });

  const room = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  if (/^[A-Z0-9]{5}$/.test(room)) {
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(hostKey(room))); } catch (e) { /* ignore */ }
    if (saved) startHost(room, saved); else startGuest(room);
  }
})();

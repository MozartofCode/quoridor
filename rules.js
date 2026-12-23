// Wallway rules engine. Pure logic, no DOM — runs in the browser and in Node.
//
// Board: 9x9 squares, rows 0 (top) to 8 (bottom).
// Player 0 starts bottom-centre and wins on row 0.
// Player 1 starts top-centre and wins on row 8.
// Walls live on an 8x8 grid of slots, each two squares long:
//   h[r*8+c] lies under row r and covers columns c and c+1
//   v[r*8+c] lies right of column c and covers rows r and r+1
// A slot holds 0 (empty) or owner+1.
//
// Power-up tiles sit on squares in the middle rows. Moving your pawn onto one
// collects it:
//   surge    take another turn straight away
//   phase    kept until used: one step straight through a wall
//   breaker  kept until used: spend a turn to smash any wall
//   stock    two extra walls
//   gust     the other pawn is blown up to two squares back toward its start
//
// All randomness comes from a seed stored in the state, so two devices that
// apply the same actions always end up with the same board.
(function (root) {
  const N = 9;
  const W = N - 1;
  const WALLS_EACH = 10;
  const DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const GOAL = [0, N - 1];
  const POWERS = ['surge', 'phase', 'breaker', 'stock', 'gust'];
  const MAX_TILES = 3;
  const RESPAWN_TURNS = 3;

  function rnd(s) {
    s.seed = (Math.imul(s.seed, 1664525) + 1013904223) >>> 0;
    return s.seed / 4294967296;
  }
  const pick = (s, n) => Math.floor(rnd(s) * n);

  function newGame(first, score, seed) {
    const s = {
      pawns: [{ r: N - 1, c: 4 }, { r: 0, c: 4 }],
      walls: [WALLS_EACH, WALLS_EACH],
      h: new Array(W * W).fill(0),
      v: new Array(W * W).fill(0),
      first: first || 0,
      turn: first || 0,
      winner: null,
      last: null,
      score: score || [0, 0],
      seed: (seed === undefined ? Math.floor(Math.random() * 4294967296) : seed) >>> 0,
      tiles: [],
      powers: [{ phase: 0, breaker: 0 }, { phase: 0, breaker: 0 }],
      cooldown: RESPAWN_TURNS,
      ev: null,       // latest power-up event, for the UI to announce
      evn: 0,
    };
    s.gid = s.seed;   // identifies this game
    // One tile on the centre row, plus a mirrored pair so both sides get the same offer.
    s.tiles.push({ r: 4, c: pick(s, N), t: POWERS[pick(s, POWERS.length)] });
    const r = 5 + pick(s, 2), c = pick(s, N), t = POWERS[pick(s, POWERS.length)];
    s.tiles.push({ r, c, t }, { r: N - 1 - r, c: N - 1 - c, t });
    return s;
  }

  const inSlots = (r, c) => r >= 0 && r < W && c >= 0 && c < W;
  const hAt = (s, r, c) => inSlots(r, c) && s.h[r * W + c] > 0;
  const vAt = (s, r, c) => inSlots(r, c) && s.v[r * W + c] > 0;
  const inBoard = (r, c) => r >= 0 && r < N && c >= 0 && c < N;

  // Can a pawn step one square from (r,c) in direction (dr,dc)?
  function canStep(s, r, c, dr, dc) {
    if (!inBoard(r + dr, c + dc)) return false;
    if (dr === 1) return !(hAt(s, r, c) || hAt(s, r, c - 1));
    if (dr === -1) return !(hAt(s, r - 1, c) || hAt(s, r - 1, c - 1));
    if (dc === 1) return !(vAt(s, r, c) || vAt(s, r - 1, c));
    return !(vAt(s, r, c - 1) || vAt(s, r - 1, c - 1));
  }

  // Moves marked { phase: true } go through a wall and use up a Phase charge.
  function legalMoves(s, p) {
    const me = s.pawns[p], op = s.pawns[1 - p];
    const out = [];
    for (const [dr, dc] of DIRS) {
      if (!canStep(s, me.r, me.c, dr, dc)) continue;
      const nr = me.r + dr, nc = me.c + dc;
      if (nr !== op.r || nc !== op.c) { out.push({ r: nr, c: nc }); continue; }
      // The other pawn is in the way: hop straight over it if possible...
      if (canStep(s, nr, nc, dr, dc)) { out.push({ r: nr + dr, c: nc + dc }); continue; }
      // ...otherwise (wall or board edge behind it) slip to either side of it.
      for (const [sr, sc] of DIRS) {
        if (sr === dr && sc === dc) continue;
        if (sr === -dr && sc === -dc) continue;
        if (canStep(s, nr, nc, sr, sc)) out.push({ r: nr + sr, c: nc + sc });
      }
    }
    if (s.powers[p].phase > 0) {
      for (const [dr, dc] of DIRS) {
        const nr = me.r + dr, nc = me.c + dc;
        if (!inBoard(nr, nc) || canStep(s, me.r, me.c, dr, dc)) continue;
        if (nr === op.r && nc === op.c) continue;
        if (out.some(m => m.r === nr && m.c === nc)) continue;
        // Never phase into a walled-off pocket with no way out to the goal.
        s.pawns[p] = { r: nr, c: nc };
        const open = hasPath(s, p);
        s.pawns[p] = me;
        if (open) out.push({ r: nr, c: nc, phase: true });
      }
    }
    return out;
  }

  // Is there still some route to the goal row? Pawns never count as obstacles.
  function hasPath(s, p) {
    const start = s.pawns[p];
    const seen = new Uint8Array(N * N);
    const queue = [start.r * N + start.c];
    seen[queue[0]] = 1;
    while (queue.length) {
      const cur = queue.pop();
      const r = (cur / N) | 0, c = cur % N;
      if (r === GOAL[p]) return true;
      for (const [dr, dc] of DIRS) {
        if (!canStep(s, r, c, dr, dc)) continue;
        const k = (r + dr) * N + (c + dc);
        if (!seen[k]) { seen[k] = 1; queue.push(k); }
      }
    }
    return false;
  }

  // Returns null if the wall is allowed, otherwise the reason it is not.
  function wallProblem(s, p, o, r, c) {
    if (o !== 'h' && o !== 'v') return 'bad';
    if (!Number.isInteger(r) || !Number.isInteger(c) || !inSlots(r, c)) return 'bad';
    if (s.walls[p] <= 0) return 'none-left';
    if (o === 'h') {
      if (hAt(s, r, c) || hAt(s, r, c - 1) || hAt(s, r, c + 1) || vAt(s, r, c)) return 'overlap';
    } else {
      if (vAt(s, r, c) || vAt(s, r - 1, c) || vAt(s, r + 1, c) || hAt(s, r, c)) return 'overlap';
    }
    const grid = o === 'h' ? s.h : s.v;
    grid[r * W + c] = p + 1;
    const open = hasPath(s, 0) && hasPath(s, 1);
    grid[r * W + c] = 0;
    return open ? null : 'blocks';
  }

  const canPlaceWall = (s, p, o, r, c) => wallProblem(s, p, o, r, c) === null;

  const tileAt = (s, r, c) => s.tiles.findIndex(t => t.r === r && t.c === c);

  function spawnTile(s) {
    const spots = [];
    for (let r = 2; r <= 6; r++) for (let c = 0; c < N; c++) {
      if (tileAt(s, r, c) >= 0) continue;
      if (s.pawns.some(p => Math.abs(p.r - r) + Math.abs(p.c - c) < 2)) continue;
      spots.push({ r, c });
    }
    if (!spots.length) return;
    const spot = spots[pick(s, spots.length)];
    s.tiles.push({ r: spot.r, c: spot.c, t: POWERS[pick(s, POWERS.length)] });
  }

  function announce(s, p, t, extra) {
    s.ev = Object.assign({ n: ++s.evn, p, t }, extra || {});
  }

  // Hand power t to player p. Returns true if p gets another turn.
  function grant(s, p, t) {
    const at = { r: s.pawns[p].r, c: s.pawns[p].c };
    if (t === 'surge') { announce(s, p, t, at); return true; }
    if (t === 'phase') s.powers[p].phase++;
    else if (t === 'breaker') s.powers[p].breaker++;
    else if (t === 'stock') s.walls[p] += 2;
    else if (t === 'gust') {
      const q = 1 - p, pawn = s.pawns[q];
      const dr = GOAL[q] === 0 ? 1 : -1;      // away from their goal
      let moved = 0;
      while (moved < 2 && canStep(s, pawn.r, pawn.c, dr, 0) &&
             !(pawn.r + dr === s.pawns[p].r && pawn.c === s.pawns[p].c)) {
        pawn.r += dr; moved++;
      }
      const under = tileAt(s, pawn.r, pawn.c);   // a tile they land on is flattened, not collected
      if (moved && under >= 0) s.tiles.splice(under, 1);
      announce(s, p, t, Object.assign({ moved }, at));
      return false;
    }
    announce(s, p, t, at);
    return false;
  }

  // Apply an action for player p. Returns true if it was legal (state is mutated).
  //   { k: 'm', r, c }        move the pawn
  //   { k: 'w', o, r, c }     place a wall, o is 'h' or 'v'
  //   { k: 'b', o, r, c }     smash the wall in that slot (needs a Breaker)
  function apply(s, p, a) {
    if (!a || s.winner !== null || s.turn !== p) return false;
    let again = false;
    if (a.k === 'm') {
      const mv = legalMoves(s, p).find(m => m.r === a.r && m.c === a.c);
      if (!mv) return false;
      if (mv.phase) { s.powers[p].phase--; announce(s, p, 'phased', { r: a.r, c: a.c }); }
      s.pawns[p] = { r: a.r, c: a.c };
      s.last = { k: 'm', p, r: a.r, c: a.c };
      if (a.r === GOAL[p]) { s.winner = p; s.score[p]++; return true; }
      const ti = tileAt(s, a.r, a.c);
      if (ti >= 0) {
        const t = s.tiles.splice(ti, 1)[0].t;
        s.cooldown = RESPAWN_TURNS;
        again = grant(s, p, t);
      }
    } else if (a.k === 'w') {
      if (!canPlaceWall(s, p, a.o, a.r, a.c)) return false;
      (a.o === 'h' ? s.h : s.v)[a.r * W + a.c] = p + 1;
      s.walls[p]--;
      s.last = { k: 'w', p, o: a.o, r: a.r, c: a.c };
    } else if (a.k === 'b') {
      if (s.powers[p].breaker <= 0) return false;
      if ((a.o !== 'h' && a.o !== 'v') || !Number.isInteger(a.r) || !Number.isInteger(a.c) || !inSlots(a.r, a.c)) return false;
      const grid = a.o === 'h' ? s.h : s.v;
      if (!grid[a.r * W + a.c]) return false;
      grid[a.r * W + a.c] = 0;
      s.powers[p].breaker--;
      s.last = { k: 'b', p, o: a.o, r: a.r, c: a.c };
      announce(s, p, 'smash');
    } else {
      return false;
    }
    if (s.tiles.length < MAX_TILES && --s.cooldown <= 0) { spawnTile(s); s.cooldown = RESPAWN_TURNS; }
    if (!again) s.turn = 1 - p;
    return true;
  }

  const api = { N, W, WALLS_EACH, GOAL, POWERS, newGame, canStep, legalMoves, hasPath, wallProblem, canPlaceWall, apply };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WallwayRules = api;
})(typeof self !== 'undefined' ? self : this);

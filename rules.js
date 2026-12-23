// Wallway rules engine. Pure logic, no DOM — runs in the browser and in Node.
//
// Board: 9x9 squares, rows 0 (top) to 8 (bottom).
// Player 0 (white) starts bottom-centre and wins on row 0.
// Player 1 (dark) starts top-centre and wins on row 8.
// Walls live on an 8x8 grid of slots, each two squares long:
//   h[r*8+c] lies under row r and covers columns c and c+1
//   v[r*8+c] lies right of column c and covers rows r and r+1
// A slot holds 0 (empty) or owner+1.
(function (root) {
  const N = 9;
  const W = N - 1;
  const WALLS_EACH = 10;
  const DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const GOAL = [0, N - 1];

  function newGame(first, score) {
    return {
      pawns: [{ r: N - 1, c: 4 }, { r: 0, c: 4 }],
      walls: [WALLS_EACH, WALLS_EACH],
      h: new Array(W * W).fill(0),
      v: new Array(W * W).fill(0),
      first: first || 0,
      turn: first || 0,
      winner: null,
      last: null,
      score: score || [0, 0],
    };
  }

  const inSlots = (r, c) => r >= 0 && r < W && c >= 0 && c < W;
  const hAt = (s, r, c) => inSlots(r, c) && s.h[r * W + c] > 0;
  const vAt = (s, r, c) => inSlots(r, c) && s.v[r * W + c] > 0;

  // Can a pawn step one square from (r,c) in direction (dr,dc)?
  function canStep(s, r, c, dr, dc) {
    const nr = r + dr, nc = c + dc;
    if (nr < 0 || nr >= N || nc < 0 || nc >= N) return false;
    if (dr === 1) return !(hAt(s, r, c) || hAt(s, r, c - 1));
    if (dr === -1) return !(hAt(s, r - 1, c) || hAt(s, r - 1, c - 1));
    if (dc === 1) return !(vAt(s, r, c) || vAt(s, r - 1, c));
    return !(vAt(s, r, c - 1) || vAt(s, r - 1, c - 1));
  }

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

  // Apply an action for player p. Returns true if it was legal (state is mutated).
  //   { k: 'm', r, c }        move the pawn
  //   { k: 'w', o, r, c }     place a wall, o is 'h' or 'v'
  function apply(s, p, a) {
    if (!a || s.winner !== null || s.turn !== p) return false;
    if (a.k === 'm') {
      if (!legalMoves(s, p).some(m => m.r === a.r && m.c === a.c)) return false;
      s.pawns[p] = { r: a.r, c: a.c };
      s.last = { k: 'm', p, r: a.r, c: a.c };
      if (a.r === GOAL[p]) { s.winner = p; s.score[p]++; return true; }
    } else if (a.k === 'w') {
      if (!canPlaceWall(s, p, a.o, a.r, a.c)) return false;
      (a.o === 'h' ? s.h : s.v)[a.r * W + a.c] = p + 1;
      s.walls[p]--;
      s.last = { k: 'w', p, o: a.o, r: a.r, c: a.c };
    } else {
      return false;
    }
    s.turn = 1 - p;
    return true;
  }

  const api = { N, W, WALLS_EACH, GOAL, newGame, canStep, legalMoves, hasPath, wallProblem, canPlaceWall, apply };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WallwayRules = api;
})(typeof self !== 'undefined' ? self : this);

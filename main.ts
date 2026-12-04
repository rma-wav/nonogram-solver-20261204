// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
// Written from scratch in this session: exact line solving by forward/backward
// placement DP, propagation to a fixed point, single-cell probing, and
// depth-first search branching on the most constrained line. Deterministic:
// the search is cut off by counted work (line solves), never by the clock,
// so two runs write byte-identical output.
//
// Usage: node main.ts  (reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt)
// Locally: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---- Work budget (deterministic; counted in line solves, never wall time) ----
// The whole set shares one budget of line solves; each instance takes a fair
// share of what is left when its turn comes, so a hard instance cannot starve
// the rest of the set and the total work stays bounded well inside the 60 s wall.
// 600k line solves run in ~20 s on this machine, leaving a wide margin for a
// harder final set and a slower grader machine: the practice set's four large
// puzzles show no progress even at 1.2M work each, so a larger budget here
// would buy wall time risk, not points.
const TOTAL_WORK = 600000;
let workLeft = TOTAL_WORK;
let workSpent = 0;
// Absolute workSpent cap for the instance currently being solved (fair share;
// see main()). Infinity when no instance is running.
let workCap = Infinity;

// ---- Puzzle parsing ----
// puzzle.txt: "<width> <height>", then one line of block lengths per row, top to
// bottom, then one per column, left to right; an empty clue is written "0".
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

// ---- Exact line solving ----
// For one line (an array of UNKNOWN/FILLED/EMPTY cells) against its clue, work
// out every cell all valid placements agree on. Two DP tables:
//   fwd[j][i]: the first j blocks fit inside the first i cells.
//   bwd[j][i]: blocks j..k-1 fit inside cells [i, L).
// A cell can be empty when some split of the blocks leaves it out, and filled
// when some block covers it; a cell that can be only one way is forced, and a
// cell that can be neither means the line contradicts its clue.
// Scratch buffers are reused across calls (solveLine is never re-entered).
const scratch = {
  fwd: new Uint8Array(0),
  bwd: new Uint8Array(0),
  emptyBefore: new Int32Array(0),
  filledBefore: new Int32Array(0),
};

function ensureScratch(maxLen, maxBlocks) {
  const fwdSize = (maxBlocks + 1) * (maxLen + 1);
  const bwdSize = (maxBlocks + 1) * (maxLen + 2);
  if (scratch.fwd.length < fwdSize) scratch.fwd = new Uint8Array(fwdSize);
  if (scratch.bwd.length < bwdSize) scratch.bwd = new Uint8Array(bwdSize);
  if (scratch.emptyBefore.length < maxLen + 1) {
    scratch.emptyBefore = new Int32Array(maxLen + 1);
    scratch.filledBefore = new Int32Array(maxLen + 1);
  }
}

// Fill the scratch forward/backward feasibility tables for one line against its
// clue and report whether any placement fits at all. The tables are what both
// the exact line solver and placement enumeration below read.
function computeTables(line, clue) {
  const L = line.length;
  const k = clue.length;
  const { fwd, bwd, emptyBefore, filledBefore } = scratch;
  const W1 = L + 1;
  const W2 = L + 2;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;

  // Forward table: fwd[j * W1 + i] — first j blocks fit in [0, i).
  // Row 0: no blocks fit iff the prefix holds no filled cell. Column 0 of
  // every later row is 0: j >= 1 blocks never fit in zero cells. (The scratch
  // buffers are reused, so every cell the loops below do not write must be
  // set explicitly — a stale 1 here would claim impossible placements fit.)
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) fwd[j * W1] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = line[i - 1] !== FILLED && fwd[base + i - 1] === 1;
      if (!ok) {
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) ok = fwd[s] === 1;
          else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        }
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  // Backward table: bwd[j * W2 + i] — blocks j..k-1 fit in [i, L).
  // Row k: the empty block set fits iff the suffix holds no filled cell.
  // Column L of every earlier row is 0: blocks never fit in zero cells.
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = 0; j < k; j++) bwd[j * W2 + L] = 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      if (!ok) {
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[k * W2 + e] === 1;
          else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        }
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  return true;
}

// Solve one line in place: `line` is read, `out` receives the forced cells
// (UNKNOWN where the line leaves a cell open). Returns false on contradiction.
function solveLine(line, clue, out) {
  const L = line.length;
  const k = clue.length;
  if (!computeTables(line, clue)) return false;
  const { fwd, bwd, emptyBefore, filledBefore } = scratch;
  const W1 = L + 1;
  const W2 = L + 2;
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;

  // Which cells can be empty, and which can be filled, in some valid placement.
  for (let c = 0; c < L; c++) {
    let canEmpty = 0;
    if (line[c] !== FILLED) {
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
          canEmpty = 1;
          break;
        }
      }
    }
    let canFill = 0;
    if (line[c] !== EMPTY) {
      for (let j = 0; j < k && !canFill; j++) {
        const len = clue[j];
        const lo = Math.max(0, c - len + 1);
        const hi = Math.min(c, L - len);
        for (let s = lo; s <= hi; s++) {
          if (!noEmpty(s, s + len)) continue;
          const e = s + len;
          const left =
            j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
          if (!left) continue;
          const right =
            j === k - 1
              ? bwd[k * W2 + e] === 1
              : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
          if (right) {
            canFill = 1;
            break;
          }
        }
      }
    }
    if (!canEmpty && !canFill) return false;
    out[c] = canFill && canEmpty ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

// ---- Propagation to a fixed point ----
// Repeatedly line-solve dirty rows and columns until nothing moves.
// Returns 'solved' | 'stuck' | 'contradiction' | 'out' (work budget spent).
// `budget` is the line solves this call may spend; every call counts against
// the shared pool through workSpent/workLeft.
function propagate(puzzle, grid, budget, dirtyRows = null, dirtyCols = null) {
  const { width: W, height: H, rows, cols } = puzzle;
  // The call may spend at most its budget and at most up to this instance's cap.
  budget = Math.min(budget, workCap - workSpent);
  if (budget <= 0) return 'out';
  // Incremental propagation: when the caller says only some lines changed
  // (a trial that set one cell, a branch that set one line), only those start
  // dirty; the fixed-point loop dirties the rest as cells change. A caller
  // that passes nothing re-solves every line, as the first call on a grid does.
  const rowDirty = dirtyRows ? dirtyRows.slice() : new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ? dirtyCols.slice() : new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  let spent = 0;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++spent > budget) {
        workSpent += spent;
        workLeft -= spent;
        return 'out';
      }
      if (!solveLine(rowBuf, rows[y], rowOut)) {
        workSpent += spent;
        workLeft -= spent;
        return 'contradiction';
      }
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++spent > budget) {
        workSpent += spent;
        workLeft -= spent;
        return 'out';
      }
      if (!solveLine(colBuf, cols[x], colOut)) {
        workSpent += spent;
        workLeft -= spent;
        return 'contradiction';
      }
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  workSpent += spent;
  workLeft -= spent;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

// Whether a full grid satisfies every clue.
function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = [];
    for (let y = 0; y < H; y++) col.push(grid[y * W + x]);
    if (!same(lineClue(col), cols[x])) return false;
  }
  return true;
}

function lineClue(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

// Count the unknown cells of every row and column; returns the line (row or
// column) with the fewest unknowns, as {isRow, index, cells, first}.
function mostConstrainedLine(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  let best = null;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = { isRow: true, index: y, first, count: n };
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = { isRow: false, index: x, first, count: n };
    }
  }
  return best;
}

// ---- Probing ----
// At a stuck node, try every unknown cell both ways with propagation: a value
// that contradicts is ruled out (the other is set), and cells both trials agree
// on are set. Returns 'solved' | 'stuck' | 'contradiction' | 'out'. Each trial
// propagates incrementally — only the trial cell's row and column start dirty,
// since the grid was already at a fixed point — and the whole call stops after
// `maxTrials` trials, so a huge grid cannot eat the budget in one probe pass.
function probe(puzzle, grid, maxTrials) {
  const { width: W, height: H } = puzzle;
  let trials = 0;
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (trials >= maxTrials || workSpent >= workCap || workLeft <= 0) return 'stuck';
      trials++;
      const y = (cell / W) | 0;
      const x = cell % W;
      const dr = new Uint8Array(H);
      const dc = new Uint8Array(W);
      dr[y] = 1;
      dc[x] = 1;
      const a = grid.slice();
      a[cell] = FILLED;
      const ra = propagate(puzzle, a, workLeft, dr, dc);
      if (ra === 'solved') {
        grid.set(a);
        return 'solved';
      }
      if (ra === 'out') return 'out';
      const b = grid.slice();
      b[cell] = EMPTY;
      const rb = propagate(puzzle, b, workLeft, dr, dc);
      if (rb === 'solved' && ra === 'contradiction') {
        grid.set(b);
        return 'solved';
      }
      if (rb === 'out') return 'out';
      if (ra === 'contradiction' && rb === 'contradiction') return 'contradiction';
      if (ra === 'contradiction') {
        grid.set(b);
        moved = true;
      } else if (rb === 'contradiction') {
        grid.set(a);
        moved = true;
      } else {
        // Cells both trials agree on are forced.
        let changed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a[i] !== UNKNOWN && a[i] === b[i]) {
            grid[i] = a[i];
            changed = true;
          }
        }
        if (changed) {
          moved = true;
          const r = propagate(puzzle, grid, workLeft);
          if (r !== 'stuck') return r;
        }
      }
    }
    if (!moved) break;
  }
  return 'stuck';
}

// ---- Line placements ----
// How many ways a line's blocks can sit in it, consistent with its known
// cells, capped at cap + 1 (so "more than cap" is one cheap answer). Counting
// DP over the blocks: cnt[j][i] counts the first j blocks in the first i cells.
function countPlacements(line, clue, cap) {
  const L = line.length;
  const k = clue.length;
  const W1 = L + 1;
  const cnt = new Float64Array((k + 1) * W1);
  const emptyBefore = new Int32Array(L + 1);
  const filledBefore = new Int32Array(L + 1);
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  for (let i = 0; i <= L; i++) cnt[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let v = line[i - 1] !== FILLED ? cnt[base + i - 1] : 0;
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) v += cnt[s];
        else if (s >= 1 && line[s - 1] !== FILLED) v += cnt[prev + s - 1];
      }
      cnt[base + i] = Math.min(v, cap + 1);
    }
  }
  return cnt[k * W1 + L];
}

// Every placement of a line's blocks (each an array of FILLED/EMPTY for the
// whole line), or null when there are more than `cap` of them. Enumerated by
// walking the blocks left to right, pruned by the feasibility tables.
function enumPlacements(line, clue, cap) {
  const L = line.length;
  const k = clue.length;
  if (!computeTables(line, clue)) return null;
  const { fwd, bwd } = scratch;
  const W1 = L + 1;
  const W2 = L + 2;
  const out = [];
  const cur = new Int8Array(L).fill(EMPTY);
  const place = (j, start) => {
    if (out.length > cap) return;
    if (j === k) {
      for (let i = start; i < L; i++) if (line[i] === FILLED) return;
      out.push(cur.slice());
      return;
    }
    const len = clue[j];
    for (let s = start; s + len <= L; s++) {
      let fits = true;
      for (let i = s; i < s + len; i++) {
        if (line[i] === EMPTY) {
          fits = false;
          break;
        }
      }
      if (!fits) continue;
      const e = s + len;
      // Prefix before this block must fit, and the rest after it.
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
      if (!left) continue;
      const right =
        j === k - 1
          ? bwd[k * W2 + e] === 1
          : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      // No filled cell may sit between `start` and this block.
      let gapOk = true;
      for (let i = start; i < s; i++) {
        if (line[i] === FILLED) {
          gapOk = false;
          break;
        }
      }
      if (!gapOk) continue;
      for (let i = s; i < e; i++) cur[i] = FILLED;
      place(j + 1, e + 1);
      for (let i = s; i < e; i++) cur[i] = EMPTY;
      if (out.length > cap) return;
    }
  };
  place(0, 0);
  return out.length > cap ? null : out;
}

// The line to branch on: among the lines with the fewest unknown cells, the
// one with the fewest valid placements (at most PLACEMENT_CAP of them). A
// whole-line branch decides far more per node than a single cell. Returns
// {isRow, index, placements} or null when no line is enumerable cheaply.
const PLACEMENT_CAP = 64;
function pickBranchLine(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const cands = [];
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0) cands.push({ isRow: true, index: y, n });
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0) cands.push({ isRow: false, index: x, n });
  }
  cands.sort((a, b) => a.n - b.n);
  let best = null;
  let bestCount = Infinity;
  for (const c of cands.slice(0, 12)) {
    const line = new Int8Array(c.isRow ? W : H);
    if (c.isRow) {
      for (let x = 0; x < W; x++) line[x] = grid[c.index * W + x];
    } else {
      for (let y = 0; y < H; y++) line[y] = grid[y * W + c.index];
    }
    const clue = c.isRow ? rows[c.index] : cols[c.index];
    const count = countPlacements(line, clue, PLACEMENT_CAP);
    if (count > 1 && count < bestCount) {
      bestCount = count;
      best = { isRow: c.isRow, index: c.index, line, clue };
      if (count <= 2) break;
    }
  }
  if (!best || bestCount > PLACEMENT_CAP) return null;
  const placements = enumPlacements(best.line, best.clue, PLACEMENT_CAP);
  if (!placements || placements.length < 2) return null;
  return { isRow: best.isRow, index: best.index, placements };
}


// ---- Depth-first search ----
// Propagate, probe, then branch: a whole line's placements when one line is
// cheap to enumerate, else the first unknown cell of the most constrained line
// (filled first: the puzzles run near 50% density, slightly filled-heavy).
// `budget` is the line solves this whole search may spend. Returns
// {grid, solved} — on failure the best grid seen (partial, unknowns written as
// empty by the caller).
function search(puzzle, budget, depth) {
  const { width: W, height: H } = puzzle;
  const start = new Int8Array(W * H);
  let best = start.slice();
  let bestUnknown = Infinity;
  const consider = (grid) => {
    let n = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
    if (n < bestUnknown) {
      bestUnknown = n;
      best = grid.slice();
    }
  };

  const visit = (grid, d, dirtyRows, dirtyCols) => {
    if (workLeft <= 0 || workSpent >= workCap) return null;
    const status = propagate(puzzle, grid, Math.min(budget, workLeft), dirtyRows, dirtyCols);
    if (status === 'solved') return grid;
    if (status !== 'stuck') return null;
    consider(grid);
    // Probe at every node: contradictions found here prune whole subtrees.
    // The root gets an (effectively) unbounded pass, like the reference's
    // probing; deeper nodes get a short pass, since branching does the work.
    const pr = probe(puzzle, grid, d === 0 ? 1000000 : 100);
    if (pr === 'solved') return grid;
    if (pr === 'contradiction' || pr === 'out') return null;
    if (workLeft <= 0 || workSpent >= workCap) return null;
    consider(grid);
    const branch = pickBranchLine(puzzle, grid);
    if (branch) {
      for (const placement of branch.placements) {
        const g = grid.slice();
        const dr = new Uint8Array(H);
        const dc = new Uint8Array(W);
        if (branch.isRow) {
          for (let x = 0; x < W; x++) g[branch.index * W + x] = placement[x];
          dr[branch.index] = 1;
          dc.fill(1);
        } else {
          for (let y = 0; y < H; y++) g[y * W + branch.index] = placement[y];
          dc[branch.index] = 1;
          dr.fill(1);
        }
        const r = visit(g, d + 1, dr, dc);
        if (r) return r;
        if (workLeft <= 0 || workSpent >= workCap) return null;
      }
      return null;
    }
    const line = mostConstrainedLine(puzzle, grid);
    if (!line) return verify(puzzle, grid) ? grid : null;
    const cell = line.first;
    const y = (cell / W) | 0;
    const x = cell % W;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      const dr = new Uint8Array(H);
      const dc = new Uint8Array(W);
      dr[y] = 1;
      dc[x] = 1;
      const r = visit(g, d + 1, dr, dc);
      if (r) return r;
      if (workLeft <= 0 || workSpent >= workCap) return null;
    }
    return null;
  };

  const solved = visit(start, 0, null, null);
  return { grid: solved ?? best, solved: solved !== null };
}


// ---- Driver ----
// One run answers the whole set: /input/<id>/puzzle.txt -> /output/<id>/solution.txt.
// Instances are solved smallest first (the set is already tiered that way, but
// sort defensively by cell count so a hard small puzzle cannot eat the budget
// a big one needs). Each instance gets a fair share of the work left; unused
// work rolls over to the rest. An unsolved instance still gets a grid written
// (its best partial grid, unknowns as '.'), so every instance is answered in
// the stated format.
function gridText(puzzle, grid) {
  const out = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  const puzzles = ids.map((id) => {
    const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    return { id, puzzle };
  });
  puzzles.sort((a, b) => a.puzzle.width * a.puzzle.height - b.puzzle.width * b.puzzle.height);

  for (let n = 0; n < puzzles.length; n++) {
    const { id, puzzle } = puzzles[n];
    const maxLen = Math.max(puzzle.width, puzzle.height);
    let maxBlocks = 0;
    for (const c of [...puzzle.rows, ...puzzle.cols]) maxBlocks = Math.max(maxBlocks, c.length);
    ensureScratch(maxLen, maxBlocks);
    // Fair share of the work left, over the instances still to go.
    const share = Math.ceil(workLeft / (puzzles.length - n));
    const before = workSpent;
    workCap = workSpent + share;
    const { grid, solved } = search(puzzle, share, 0);
    workCap = Infinity;
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
    // A line of stderr per instance is the only output; stdout stays clean.
    console.error(`${id} ${puzzle.width}x${puzzle.height} ${solved ? 'solved' : 'unsolved'} work=${workSpent - before}`);
  }
}

main();

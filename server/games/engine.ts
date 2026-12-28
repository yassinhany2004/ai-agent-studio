import type { Connect4State, GameCell, GameMode, GameState, GameType, TicTacToeState, Game2048State } from '../../shared/types';

export const GAME_TYPES: GameType[] = ['tictactoe', 'connect4', '2048'];
export const GAME_MODES: GameMode[] = ['human-vs-ai', 'ai-vs-ai', 'two-player'];

export interface GameCatalogEntry {
  id: GameType;
  nameEn: string;
  nameAr: string;
  taglineEn: string;
  taglineAr: string;
  modes: GameMode[];
  emoji: string;
}

export const GAME_CATALOG: GameCatalogEntry[] = [
  {
    id: 'tictactoe',
    nameEn: 'Tic-Tac-Toe',
    nameAr: 'إكس أو',
    taglineEn: 'Classic 3×3 duel — perfect minimax fallback.',
    taglineAr: 'مبارزة كلاسيكية 3×3 مع بديل محلي مثالي.',
    modes: ['human-vs-ai', 'ai-vs-ai', 'two-player'],
    emoji: '⭕',
  },
  {
    id: 'connect4',
    nameEn: 'Connect Four',
    nameAr: 'اربط أربعة',
    taglineEn: 'Drop discs, build a line of four before the AI does.',
    taglineAr: 'أسقط الأقراص واصنع خطاً من أربعة قبل الذكاء الاصطناعي.',
    modes: ['human-vs-ai', 'ai-vs-ai', 'two-player'],
    emoji: '🔴',
  },
  {
    id: '2048',
    nameEn: '2048',
    nameAr: '2048',
    taglineEn: 'Slide and merge tiles while the AI hunts for the best move.',
    taglineAr: 'حرّك ودمج المربعات بينما يبحث الذكاء الاصطناعي عن أفضل حركة.',
    modes: ['human-vs-ai', 'ai-vs-ai'],
    emoji: '🧩',
  },
];

const TTT_LINES: number[][] = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

export function tttWinner(board: GameCell[]): { winner: 'X' | 'O' | 'draw' | null; line: number[] | null } {
  for (const line of TTT_LINES) {
    const [a, b, c] = line;
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a] as 'X' | 'O', line };
    }
  }
  if (board.every((cell) => cell !== null)) return { winner: 'draw', line: null };
  return { winner: null, line: null };
}

export function createTicTacToeState(): TicTacToeState {
  return { type: 'tictactoe', board: Array<GameCell>(9).fill(null), turn: 'X', winner: null, winningLine: null };
}

export function legalTicTacToeMoves(state: TicTacToeState): number[] {
  if (state.winner) return [];
  const out: number[] = [];
  for (let i = 0; i < 9; i++) if (!state.board[i]) out.push(i);
  return out;
}

export function applyTicTacToeMove(state: TicTacToeState, move: number): { state: TicTacToeState; notation: string; player: 'X' | 'O' } {
  if (state.winner) throw new Error('The game is already over.');
  if (!Number.isInteger(move) || move < 0 || move > 8 || state.board[move]) throw new Error('Illegal Tic-Tac-Toe move.');
  const player = state.turn;
  const board = [...state.board];
  board[move] = player;
  const result = tttWinner(board);
  const nextTurn: 'X' | 'O' = player === 'X' ? 'O' : 'X';
  return {
    state: { ...state, board, turn: result.winner ? state.turn : nextTurn, winner: result.winner, winningLine: result.line },
    notation: `cell ${move + 1}`,
    player,
  };
}

function minimaxTtt(board: GameCell[], player: 'X' | 'O', ai: 'X' | 'O', depth: number): { score: number; move: number | null } {
  const { winner } = tttWinner(board);
  if (winner === ai) return { score: 10 - depth, move: null };
  if (winner && winner !== 'draw') return { score: depth - 10, move: null };
  if (winner === 'draw') return { score: 0, move: null };
  const other: 'X' | 'O' = player === 'X' ? 'O' : 'X';
  let best: { score: number; move: number | null } = { score: player === ai ? -Infinity : Infinity, move: null };
  for (let i = 0; i < 9; i++) {
    if (board[i]) continue;
    board[i] = player;
    const result = minimaxTtt(board, other, ai, depth + 1);
    board[i] = null;
    if (player === ai ? result.score > best.score : result.score < best.score) {
      best = { score: result.score, move: i };
    }
  }
  return best;
}

export function fallbackTicTacToeMove(state: TicTacToeState): { move: number; note: string } {
  const ai = state.turn;
  const board = [...state.board];
  // Prefer winning / blocking, then minimax for perfect play. Short-circuiting
  // also keeps fallback deterministic when several moves are equivalent.
  const result = minimaxTtt(board, ai, ai, 0);
  if (result.move === null) throw new Error('No legal Tic-Tac-Toe move.');
  return { move: result.move, note: result.score > 0 ? 'minimax: winning line' : result.score === 0 ? 'minimax: draw safe' : 'minimax: best defense' };
}

// ---------------------------------------------------------------------------
// Connect Four
// ---------------------------------------------------------------------------

const C4_ROWS = 6;
const C4_COLS = 7;

export function createConnect4State(): Connect4State {
  return {
    type: 'connect4',
    columns: Array.from({ length: C4_COLS }, () => []),
    turn: 'X',
    winner: null,
    winningCells: [],
  };
}

export function legalConnect4Moves(state: Connect4State): number[] {
  if (state.winner) return [];
  const out: number[] = [];
  for (let c = 0; c < C4_COLS; c++) if (state.columns[c].length < C4_ROWS) out.push(c);
  return out;
}

function findConnect4Win(columns: Array<Array<'X' | 'O'>>, col: number, row: number, player: 'X' | 'O'): Array<[number, number]> | null {
  const dirs: Array<[number, number]> = [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, -1],
  ];
  for (const [dc, dr] of dirs) {
    const cells: Array<[number, number]> = [[col, row]];
    for (const sign of [1, -1]) {
      let c = col + dc * sign;
      let r = row + dr * sign;
      while (c >= 0 && c < C4_COLS && r >= 0 && r < C4_ROWS && columns[c][r] === player) {
        cells.push([c, r]);
        c += dc * sign;
        r += dr * sign;
      }
    }
    if (cells.length >= 4) return cells.slice(0, 4);
  }
  return null;
}

export function applyConnect4Move(state: Connect4State, move: number): { state: Connect4State; notation: string; player: 'X' | 'O' } {
  if (state.winner) throw new Error('The game is already over.');
  if (!Number.isInteger(move) || move < 0 || move >= C4_COLS || state.columns[move].length >= C4_ROWS) {
    throw new Error('Illegal Connect Four column.');
  }
  const player = state.turn;
  const columns = state.columns.map((col, i) => (i === move ? [...col, player] : [...col]));
  const row = columns[move].length - 1;
  const win = findConnect4Win(columns, move, row, player);
  let winner: 'X' | 'O' | 'draw' | null = win ? player : null;
  if (!winner && columns.every((c) => c.length >= C4_ROWS)) winner = 'draw';
  const nextTurn: 'X' | 'O' = player === 'X' ? 'O' : 'X';
  return {
    state: { ...state, columns, turn: winner ? player : nextTurn, winner, winningCells: win || [] },
    notation: `col ${move + 1}`,
    player,
  };
}

function cloneColumns(columns: Array<Array<'X' | 'O'>>): Array<Array<'X' | 'O'>> {
  return columns.map((c) => [...c]);
}

function dropOnColumns(columns: Array<Array<'X' | 'O'>>, col: number, player: 'X' | 'O'): { row: number; win: boolean } {
  const target = columns[col];
  target.push(player);
  const row = target.length - 1;
  return { row, win: !!findConnect4Win(columns, col, row, player) };
}

function evaluateConnect4(columns: Array<Array<'X' | 'O'>>, ai: 'X' | 'O'): number {
  const opp: 'X' | 'O' = ai === 'X' ? 'O' : 'X';
  let score = 0;
  // Center control.
  for (let r = 0; r < C4_ROWS; r++) if (columns[3][r] === ai) score += 5;
  else if (columns[3][r] === opp) score -= 5;
  const windows: Array<Array<'X' | 'O' | null>> = [];
  const at = (c: number, r: number): 'X' | 'O' | null => columns[c][r] ?? null;
  for (let c = 0; c < C4_COLS - 3; c++) for (let r = 0; r < C4_ROWS; r++) windows.push([at(c, r), at(c + 1, r), at(c + 2, r), at(c + 3, r)]);
  for (let c = 0; c < C4_COLS; c++) for (let r = 0; r < C4_ROWS - 3; r++) windows.push([at(c, r), at(c, r + 1), at(c, r + 2), at(c, r + 3)]);
  for (let c = 0; c < C4_COLS - 3; c++)
    for (let r = 0; r < C4_ROWS - 3; r++) {
      windows.push([at(c, r), at(c + 1, r + 1), at(c + 2, r + 2), at(c + 3, r + 3)]);
      windows.push([at(c + 3, r), at(c + 2, r + 1), at(c + 1, r + 2), at(c, r + 3)]);
    }
  for (const w of windows) {
    const a = w.filter((x) => x === ai).length;
    const b = w.filter((x) => x === opp).length;
    if (a > 0 && b === 0) score += [0, 1, 8, 60][a] ?? 0;
    if (b > 0 && a === 0) score -= [0, 1, 8, 60][b] ?? 0;
  }
  return score;
}

function minimaxConnect4(columns: Array<Array<'X' | 'O'>>, turn: 'X' | 'O', ai: 'X' | 'O', depth: number, alpha: number, beta: number): number {
  const opp: 'X' | 'O' = ai === 'X' ? 'O' : 'X';
  // Check terminal states by scanning the last placed cells through full win scan.
  let full = true;
  for (let c = 0; c < C4_COLS; c++) {
    if (columns[c].length < C4_ROWS) full = false;
    for (let r = 0; r < columns[c].length; r++) {
      if (findConnect4Win(columns, c, r, columns[c][r])) {
        return columns[c][r] === ai ? 100000 + depth : -100000 - depth;
      }
    }
  }
  if (full || depth === 0) return evaluateConnect4(columns, ai);
  const order = [3, 2, 4, 1, 5, 0, 6].filter((c) => columns[c].length < C4_ROWS);
  if (turn === ai) {
    let best = -Infinity;
    for (const c of order) {
      const copy = cloneColumns(columns);
      dropOnColumns(copy, c, turn);
      best = Math.max(best, minimaxConnect4(copy, opp, ai, depth - 1, alpha, beta));
      alpha = Math.max(alpha, best);
      if (alpha >= beta) break;
    }
    return best;
  }
  let best = Infinity;
  for (const c of order) {
    const copy = cloneColumns(columns);
    dropOnColumns(copy, c, turn);
    best = Math.min(best, minimaxConnect4(copy, ai, ai, depth - 1, alpha, beta));
    beta = Math.min(beta, best);
    if (alpha >= beta) break;
  }
  return best;
}

export function fallbackConnect4Move(state: Connect4State): { move: number; note: string } {
  const legal = legalConnect4Moves(state);
  if (!legal.length) throw new Error('No legal Connect Four move.');
  const ai = state.turn;
  const opp: 'X' | 'O' = ai === 'X' ? 'O' : 'X';
  const order = [3, 2, 4, 1, 5, 0, 6].filter((c) => legal.includes(c));
  // 1) Win now.
  for (const c of order) {
    const copy = cloneColumns(state.columns);
    if (dropOnColumns(copy, c, ai).win) return { move: c, note: 'local engine: winning drop' };
  }
  // 2) Block immediate opponent win.
  for (const c of order) {
    const copy = cloneColumns(state.columns);
    if (dropOnColumns(copy, c, opp).win) return { move: c, note: 'local engine: blocks a four' };
  }
  // 3) Alpha-beta lookahead.
  let bestScore = -Infinity;
  let bestCol = order[0];
  let alpha = -Infinity;
  for (const c of order) {
    const copy = cloneColumns(state.columns);
    dropOnColumns(copy, c, ai);
    const score = minimaxConnect4(copy, opp, ai, 3, alpha, Infinity);
    if (score > bestScore) {
      bestScore = score;
      bestCol = c;
    }
    alpha = Math.max(alpha, score);
  }
  return { move: bestCol, note: 'local engine: alpha-beta search' };
}

// ---------------------------------------------------------------------------
// 2048
// ---------------------------------------------------------------------------

export type Direction2048 = 'up' | 'down' | 'left' | 'right';
export const DIRECTIONS_2048: Direction2048[] = ['up', 'down', 'left', 'right'];

function nextRand(rng: number): { value: number; next: number } {
  // Mulberry32-style deterministic PRNG stored in the state.
  const next = (rng + 0x6d2b79f5) >>> 0;
  let t = next;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return { value, next };
}

function spawn2048Tile(board: number[][], rng: number): { board: number[][]; rng: number } {
  const empties: Array<[number, number]> = [];
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) if (board[r][c] === 0) empties.push([r, c]);
  if (!empties.length) return { board, rng };
  const pickRand = nextRand(rng);
  const idx = Math.floor(pickRand.value * empties.length) % empties.length;
  const valRand = nextRand(pickRand.next);
  const [r, c] = empties[idx];
  const nextBoard = board.map((row) => [...row]);
  nextBoard[r][c] = valRand.value < 0.9 ? 2 : 4;
  return { board: nextBoard, rng: valRand.next };
}

export function create2048State(seed = Date.now() & 0xffffffff): Game2048State {
  let board = Array.from({ length: 4 }, () => Array<number>(4).fill(0));
  let rng = seed >>> 0;
  for (let i = 0; i < 2; i++) {
    const spawned = spawn2048Tile(board, rng);
    board = spawned.board;
    rng = spawned.rng;
  }
  return { type: '2048', board, score: 0, status: 'playing', moves: 0, seed: seed >>> 0, rng };
}

function slide2048Line(line: number[]): { line: number[]; gain: number; moved: boolean } {
  const compact = line.filter((v) => v !== 0);
  const out: number[] = [];
  let gain = 0;
  for (let i = 0; i < compact.length; i++) {
    if (i + 1 < compact.length && compact[i] === compact[i + 1]) {
      const merged = compact[i] * 2;
      out.push(merged);
      gain += merged;
      i++;
    } else {
      out.push(compact[i]);
    }
  }
  while (out.length < 4) out.push(0);
  const moved = out.some((v, i) => v !== line[i]);
  return { line: out, gain, moved };
}

function apply2048Direction(board: number[][], dir: Direction2048): { board: number[][]; gain: number; moved: boolean } {
  let next = board.map((row) => [...row]);
  let gain = 0;
  let moved = false;
  if (dir === 'left' || dir === 'right') {
    for (let r = 0; r < 4; r++) {
      const row = dir === 'left' ? board[r] : [...board[r]].reverse();
      const res = slide2048Line(row);
      const outRow = dir === 'left' ? res.line : [...res.line].reverse();
      next[r] = outRow;
      gain += res.gain;
      moved = moved || res.moved;
    }
  } else {
    for (let c = 0; c < 4; c++) {
      const col = [0, 1, 2, 3].map((r) => board[r][c]);
      const line = dir === 'up' ? col : [...col].reverse();
      const res = slide2048Line(line);
      const outCol = dir === 'up' ? res.line : [...res.line].reverse();
      for (let r = 0; r < 4; r++) next[r][c] = outCol[r];
      gain += res.gain;
      moved = moved || res.moved;
    }
  }
  return { board: next, gain, moved };
}

export function legal2048Moves(state: Game2048State): Direction2048[] {
  if (state.status !== 'playing') return [];
  return DIRECTIONS_2048.filter((dir) => apply2048Direction(state.board, dir).moved);
}

export function apply2048Move(state: Game2048State, move: Direction2048): { state: Game2048State; notation: string; gain: number } {
  if (state.status !== 'playing') throw new Error('The game is already over.');
  if (!DIRECTIONS_2048.includes(move)) throw new Error('Invalid 2048 direction.');
  const result = apply2048Direction(state.board, move);
  if (!result.moved) throw new Error('That move does not change the board.');
  const spawned = spawn2048Tile(result.board, state.rng);
  const board = spawned.board;
  const hit2048 = board.some((row) => row.some((v) => v >= 2048));
  const nextState: Game2048State = {
    ...state,
    board,
    score: state.score + result.gain,
    moves: state.moves + 1,
    rng: spawned.rng,
    status: hit2048 ? 'won' : 'playing',
  };
  if (nextState.status === 'playing' && legal2048Moves(nextState).length === 0) nextState.status = 'over';
  return { state: nextState, notation: move, gain: result.gain };
}

function evaluate2048Board(board: number[][], scoreGain: number): number {
  let empty = 0;
  let smoothness = 0;
  let monotonicity = 0;
  let maxTile = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const v = board[r][c];
      if (v === 0) empty++;
      if (v > maxTile) maxTile = v;
      if (c < 3) smoothness -= Math.abs(v - board[r][c + 1]);
      if (r < 3) smoothness -= Math.abs(v - board[r + 1][c]);
    }
    const row = board[r];
    for (let c = 0; c < 3; c++) {
      if (row[c] > row[c + 1]) monotonicity += row[c] - row[c + 1];
      else monotonicity -= row[c + 1] - row[c];
    }
  }
  // Keep high tiles in a corner.
  const corners = [board[0][0], board[0][3], board[3][0], board[3][3]];
  const cornerBonus = corners.includes(maxTile) ? maxTile * 2.5 : 0;
  return scoreGain * 1.2 + empty * 140 + smoothness * 2.2 - monotonicity * 0.8 + maxTile * 0.6 + cornerBonus;
}

export function fallback2048Move(state: Game2048State): { move: Direction2048; note: string } {
  const legal = legal2048Moves(state);
  if (!legal.length) throw new Error('No legal 2048 move.');
  let best = legal[0];
  let bestScore = -Infinity;
  for (const dir of legal) {
    try {
      const sim = apply2048Move({ ...state, status: 'playing' }, dir);
      const score = evaluate2048Board(sim.state.board, sim.gain);
      if (score > bestScore) {
        bestScore = score;
        best = dir;
      }
    } catch {
      /* skip invalid */
    }
  }
  return { move: best, note: 'local engine: heuristic lookahead' };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export function createGameState(type: GameType, seed?: number): GameState {
  if (type === 'tictactoe') return createTicTacToeState();
  if (type === 'connect4') return createConnect4State();
  return create2048State(seed);
}

export function legalMoves(state: GameState): Array<number | string> {
  if (state.type === 'tictactoe') return legalTicTacToeMoves(state);
  if (state.type === 'connect4') return legalConnect4Moves(state);
  return legal2048Moves(state);
}

export function fallbackMove(state: GameState): { move: number | string; note: string } {
  if (state.type === 'tictactoe') return fallbackTicTacToeMove(state);
  if (state.type === 'connect4') return fallbackConnect4Move(state);
  return fallback2048Move(state);
}

export function validateMove(state: GameState, raw: unknown): { ok: true; move: number | string } | { ok: false; error: string } {
  if (state.type === 'tictactoe') {
    let n: number | null = null;
    if (typeof raw === 'number' && Number.isFinite(raw)) n = Math.trunc(raw);
    else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) n = Number(raw.trim());
    if (n === null) return { ok: false, error: 'Tic-Tac-Toe move must be a cell index from 0 to 8.' };
    if (!legalTicTacToeMoves(state).includes(n)) return { ok: false, error: `Cell ${n} is not a legal move.` };
    return { ok: true, move: n };
  }
  if (state.type === 'connect4') {
    let n: number | null = null;
    if (typeof raw === 'number' && Number.isFinite(raw)) n = Math.trunc(raw);
    else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) n = Number(raw.trim());
    if (n === null) return { ok: false, error: 'Connect Four move must be a column index from 0 to 6.' };
    if (!legalConnect4Moves(state).includes(n)) return { ok: false, error: `Column ${n} is not a legal move.` };
    return { ok: true, move: n };
  }
  const direction = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!DIRECTIONS_2048.includes(direction as Direction2048)) {
    return { ok: false, error: '2048 move must be one of: up, down, left, right.' };
  }
  if (!legal2048Moves(state).includes(direction as Direction2048)) {
    return { ok: false, error: `Direction "${direction}" does not change the board.` };
  }
  return { ok: true, move: direction };
}

export function applyGameMove(state: GameState, move: number | string): { state: GameState; notation: string; player: string } {
  if (state.type === 'tictactoe') {
    const res = applyTicTacToeMove(state, Number(move));
    return { state: res.state, notation: res.notation, player: res.player };
  }
  if (state.type === 'connect4') {
    const res = applyConnect4Move(state, Number(move));
    return { state: res.state, notation: res.notation, player: res.player };
  }
  const res = apply2048Move(state, move as Direction2048);
  return { state: res.state, notation: res.notation, player: 'ai' };
}

export function stateOutcome(state: GameState): { status: 'playing' | 'won' | 'draw' | 'over'; winner: 'X' | 'O' | null } {
  if (state.type === 'tictactoe' || state.type === 'connect4') {
    if (state.winner === 'draw') return { status: 'draw', winner: null };
    if (state.winner === 'X' || state.winner === 'O') return { status: 'won', winner: state.winner };
    return { status: 'playing', winner: null };
  }
  if (state.status === 'won') return { status: 'won', winner: null };
  if (state.status === 'over') return { status: 'over', winner: null };
  return { status: 'playing', winner: null };
}

export function describeState(state: GameState): string {
  if (state.type === 'tictactoe') {
    const rows: string[] = [];
    for (let r = 0; r < 3; r++) rows.push(state.board.slice(r * 3, r * 3 + 3).map((c, i) => `${r * 3 + i + 1}:${c || '.'}`).join(' | '));
    return `Tic-Tac-Toe board (cells numbered 1-9 / indices 0-8):\n${rows.join('\n')}\nTurn: ${state.turn}`;
  }
  if (state.type === 'connect4') {
    const lines: string[] = [];
    for (let r = C4_ROWS - 1; r >= 0; r--) {
      lines.push(state.columns.map((col) => col[r] || '.').join(' '));
    }
    return `Connect Four board (6 rows top→bottom, 7 columns 0-6):\n${lines.join('\n')}\nTurn: ${state.turn}`;
  }
  return `2048 board (4×4, 0 = empty):\n${state.board.map((row) => row.join('\t')).join('\n')}\nScore: ${state.score} • moves: ${state.moves}`;
}

// re-export for callers that need types without importing shared/types directly.
export type { GameState, GameType, GameMode, TicTacToeState, Connect4State, Game2048State };

// Fast, 100% client-side Scrabble AI powered by the bundled SOWPODS dictionary.
// Uses a compact 26-bit letter bitmask index (~1 MB) + perpendicular cross-check bitmasks
// to evaluate all legal board moves in tens of milliseconds without blocking mobile UI.

import { BOARD_SIZE, CENTER, BINGO_BONUS, MIN_BAG_FOR_SWAP, MAX_SCORELESS_TURNS, PREMIUM, getPremium } from './constants.js';
import { isBoardEmpty } from './rules.js';

const ALL_LETTERS_MASK = (1 << 26) - 1;
const indexCache = new WeakMap();

// Flat 225-cell premium multiplier lookup tables for zero-allocation inline move scoring
const CELL_LMULT = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
const CELL_WMULT = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
for (let r = 0; r < BOARD_SIZE; r++) {
  for (let c = 0; c < BOARD_SIZE; c++) {
    const p = getPremium(r, c);
    const idx = r * BOARD_SIZE + c;
    CELL_LMULT[idx] = p === PREMIUM.DL ? 2 : p === PREMIUM.TL ? 3 : 1;
    CELL_WMULT[idx] = p === PREMIUM.TW ? 3 : (p === PREMIUM.DW || p === PREMIUM.CENTER) ? 2 : 1;
  }
}

// Compact tournament-calibrated Scrabble rack-leave equity values (Quackle/Macondo-inspired)
const LEAVE_VALUES = Object.freeze({
  _: 24.5, S: 7.8, Z: 4.2, X: 3.2, R: 1.8, E: 1.6, N: 1.2, T: 1.0,
  A: 0.8, I: 0.6, H: 0.6, C: 0.5, D: 0.4, M: 0.4, L: 0.3, P: 0.2,
  J: 0.2, O: -0.2, Y: -0.4, K: -0.5, G: -1.2, B: -1.5, F: -1.6,
  W: -2.8, U: -3.4, V: -5.5, Q: -6.8,
});
const VOWEL_SET = new Set(['A', 'E', 'I', 'O', 'U']);

/**
 * Estimate strategic rack-leave equity for the tiles remaining in a player's rack after a play.
 * In the endgame (bagLength === 0), shifts to endgame equity: going out scores a large bonus
 * while leaving heavy deadwood tiles incurs a ~2x point penalty.
 */
export function evaluateLeave(keptTiles, bagLength = 50) {
  if (!Array.isArray(keptTiles)) return 0;
  const n = keptTiles.length;
  if (bagLength <= 0) {
    if (n === 0) return 14; // going out steals opponent's unplayed rack points
    let deadwood = 0;
    for (const t of keptTiles) deadwood += t.points || 0;
    return -deadwood * 1.6;
  }
  if (n === 0) return 0;

  let val = 0;
  let vowels = 0;
  let consonants = 0;
  let hasQ = false;
  let hasU = false;
  let blanks = 0;
  const counts = Object.create(null);

  for (const t of keptTiles) {
    const ch = t.isBlank ? '_' : t.letter;
    val += LEAVE_VALUES[ch] ?? 0;
    counts[ch] = (counts[ch] || 0) + 1;
    if (ch === '_') blanks++;
    else if (VOWEL_SET.has(ch)) vowels++;
    else consonants++;
    if (ch === 'Q') hasQ = true;
    if (ch === 'U') hasU = true;
  }

  // Q-U / Q-blank synergy softens Q penalty
  if (hasQ && (hasU || blanks > 0)) val += 5.0;

  // Duplicate letter penalties (keeping two V's or three I's hurts bingo potential)
  for (const [ch, cnt] of Object.entries(counts)) {
    if (cnt <= 1 || ch === '_') continue;
    const pen = ch === 'S' || ch === 'E' ? 1.1 : 2.6;
    val -= (cnt - 1) * pen;
  }

  // Vowel / consonant balance penalty on 2+ non-blank tiles
  const nonBlank = vowels + consonants;
  if (nonBlank >= 2) {
    const idealVowels = nonBlank * 0.42;
    const diff = Math.abs(vowels - idealVowels);
    if (diff > 1.2) val -= (diff - 1.2) * 2.2;
    if (nonBlank >= 3 && (vowels === 0 || consonants === 0)) val -= 3.5;
  }

  // Taper synergy as the bag empties (pre-endgame)
  const scale = bagLength < 7 ? bagLength / 7 : 1;
  return Math.round(val * scale * 10) / 10;
}

export const AI_DIFFICULTIES = Object.freeze({
  easy: { id: 'easy', name: 'AI · Easy', label: 'Easy' },
  medium: { id: 'medium', name: 'AI · Med', label: 'Med' },
  hard: { id: 'hard', name: 'AI · Hard', label: 'Hard' },
  matched: { id: 'matched', name: 'AI · Match', label: 'Match' },
});

export const DEFAULT_TARGET_PER_TURN = 18;

/**
 * Points per turn the matched AI aims for: the player's level, nudged up when the AI trails by more
 * than 40 and down when it leads by more than 40, with ±20% randomness so it isn't predictable.
 */
export function matchedTarget(state, aiPlayerIndex, targetPerTurn = DEFAULT_TARGET_PER_TURN, rng = Math.random) {
  const lead = state.players[aiPlayerIndex].score - state.players[1 - aiPlayerIndex].score;
  let target = targetPerTurn > 0 ? targetPerTurn : DEFAULT_TARGET_PER_TURN;
  if (lead < -40) target *= 1.15;
  else if (lead > 40) target *= 0.85;
  return target * (0.8 + 0.4 * rng());
}

function wordBitmask(word) {
  let mask = 0;
  for (let i = 0; i < word.length; i++) {
    const bit = word.charCodeAt(i) - 65;
    if (bit >= 0 && bit < 26) mask |= 1 << bit;
  }
  return mask;
}

function getDictionaryIndex(dictionary) {
  if (!dictionary?.words) return null;
  let idx = indexCache.get(dictionary);
  if (idx) return idx;

  // Group words by length (2..15) with parallel Uint32Array letter bitmasks
  const buckets = Array.from({ length: BOARD_SIZE + 1 }, () => []);
  for (const w of dictionary.words) {
    if (w.length >= 2 && w.length <= BOARD_SIZE) {
      buckets[w.length].push(w);
    }
  }

  const byLen = Array.from({ length: BOARD_SIZE + 1 }, (_, len) => {
    const words = buckets[len];
    const masks = new Uint32Array(words.length);
    for (let i = 0; i < words.length; i++) {
      masks[i] = wordBitmask(words[i]);
    }
    return { words, masks };
  });

  idx = { byLen };
  indexCache.set(dictionary, idx);
  return idx;
}

function getTileLetter(tile) {
  if (!tile) return '';
  return tile.isBlank
    ? (tile.assignedLetter || '').toUpperCase()
    : (tile.letter || '').toUpperCase();
}

function popcountLe(n, limit) {
  if (n === 0) return true;
  if (limit === 0) return false;
  let x = n;
  let count = 0;
  while (x) {
    x &= x - 1;
    count++;
    if (count > limit) return false;
  }
  return true;
}

/**
 * For a line direction (dr, dc), compute:
 * - checks[r][c]: 26-bit mask of valid letters at each empty cell based on perpendicular adjacent tiles
 * - crossScores[r*15 + c]: sum of perpendicular tile point values (-1 when no perpendicular neighbors exist)
 */
function computeCrossData(board, dr, dc, dictionary) {
  const pdr = dc; // perpendicular direction
  const pdc = dr;
  const checks = Array.from({ length: BOARD_SIZE }, () => new Int32Array(BOARD_SIZE));
  const crossScores = new Int16Array(BOARD_SIZE * BOARD_SIZE).fill(-1);

  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      if (board[r][c] !== null) continue;

      const hasBefore = board[r - pdr]?.[c - pdc] != null;
      const hasAfter = board[r + pdr]?.[c + pdc] != null;
      if (!hasBefore && !hasAfter) {
        checks[r][c] = ALL_LETTERS_MASK;
        continue;
      }

      // Extract prefix before (r,c) and suffix after (r,c) perpendicularly + accumulate their points
      let pr = r - pdr;
      let pc = c - pdc;
      let prefix = '';
      let perpPts = 0;
      while (pr >= 0 && pr < BOARD_SIZE && pc >= 0 && pc < BOARD_SIZE && board[pr][pc] !== null) {
        const cell = board[pr][pc];
        prefix = getTileLetter(cell) + prefix;
        perpPts += cell.points;
        pr -= pdr;
        pc -= pdc;
      }

      let sr = r + pdr;
      let sc = c + pdc;
      let suffix = '';
      while (sr >= 0 && sr < BOARD_SIZE && sc >= 0 && sc < BOARD_SIZE && board[sr][sc] !== null) {
        const cell = board[sr][sc];
        suffix += getTileLetter(cell);
        perpPts += cell.points;
        sr += pdr;
        sc += pdc;
      }

      crossScores[r * BOARD_SIZE + c] = perpPts;

      let mask = 0;
      for (let bit = 0; bit < 26; bit++) {
        const ch = String.fromCharCode(65 + bit);
        if (dictionary.isValidWord(prefix + ch + suffix)) {
          mask |= 1 << bit;
        }
      }
      checks[r][c] = mask;
    }
  }
  return { checks, crossScores };
}

/**
 * Find all legal moves for `rack` on `board` using SOWPODS `dictionary`.
 * Returns an array of `{ word, score, placements, usedCount, keptBlank, keptS }`.
 */
export function generateAllLegalMoves(board, rack, dictionary, { maxMoves = Infinity, timeBudgetMs = null, bagLength = 50 } = {}) {
  const dictIdx = getDictionaryIndex(dictionary);
  if (!dictIdx || !Array.isArray(rack) || rack.length === 0) return [];

  const rackCounts = new Uint8Array(26);
  let rackMask = 0;
  let blankCount = 0;
  for (const t of rack) {
    if (t.isBlank) {
      blankCount++;
    } else {
      const bit = t.letter.charCodeAt(0) - 65;
      if (bit >= 0 && bit < 26) {
        rackCounts[bit]++;
        rackMask |= 1 << bit;
      }
    }
  }
  const budget = timeBudgetMs ?? (blankCount >= 2 ? 750 : 400);
  const deadline = performance.now() + budget;

  const moves = [];
  const seenSingleMoves = new Set();
  const empty = isBoardEmpty(board);
  const blanksInRack = rack.filter((t) => t.isBlank);
  const realByLetter = new Map();
  for (const t of rack) {
    if (!t.isBlank) {
      let arr = realByLetter.get(t.letter);
      if (!arr) { arr = []; realByLetter.set(t.letter, arr); }
      arr.push(t);
    }
  }

  // Generate placement variants for a candidate word. Normally returns a single placement;
  // when a word repeats a letter for which the rack holds BOTH real tile(s) and a blank,
  // also generates alternate real-vs-blank assignments so higher-scoring DL/TL/cross-word
  // placements are never missed.
  function buildPlacementVariants(word, sr, sc, dr, dc) {
    const slots = [];
    const byChar = new Map();
    for (let i = 0; i < word.length; i++) {
      const r = sr + dr * i;
      const c = sc + dc * i;
      if (board[r][c] !== null) continue;
      const ch = word[i];
      const idx = slots.length;
      slots.push({ row: r, col: c, ch });
      let list = byChar.get(ch);
      if (!list) { list = []; byChar.set(ch, list); }
      list.push(idx);
    }
    if (slots.length === 0) return [];

    // Check if any repeated letter mixes real tiles and blanks
    const ambigChars = [];
    for (const [ch, idxs] of byChar.entries()) {
      const realCount = realByLetter.get(ch)?.length || 0;
      if (realCount > 0 && realCount < idxs.length) ambigChars.push(ch);
    }

    const buildOne = (blankSlotSet) => {
      const usedIds = new Set();
      const placements = [];
      for (let s = 0; s < slots.length; s++) {
        const { row, col, ch } = slots[s];
        let tile = null;
        let assignedLetter;
        if (!blankSlotSet?.has(s)) {
          const reals = realByLetter.get(ch);
          if (reals) tile = reals.find((t) => !usedIds.has(t.id)) || null;
        }
        if (!tile) {
          tile = blanksInRack.find((t) => !usedIds.has(t.id)) || null;
          assignedLetter = ch;
        }
        if (!tile) return null;
        usedIds.add(tile.id);
        placements.push({
          row,
          col,
          tileId: tile.id,
          assignedLetter,
          tile: assignedLetter ? { ...tile, assignedLetter } : tile,
        });
      }
      return { placements, usedIds };
    };

    if (ambigChars.length === 0) {
      const single = buildOne(null);
      return single ? [single] : [];
    }

    // Enumerate which occurrence(s) of each ambiguous letter receive a blank (small: <= 2 blanks total)
    let combos = [new Set()];
    for (const ch of ambigChars) {
      const idxs = byChar.get(ch);
      const blanksNeeded = idxs.length - (realByLetter.get(ch)?.length || 0);
      const nextCombos = [];
      const choose = (start, need, picked) => {
        if (need === 0) {
          for (const base of combos) {
            const s = new Set(base);
            for (const p of picked) s.add(p);
            nextCombos.push(s);
          }
          return;
        }
        for (let j = start; j <= idxs.length - need; j++) {
          picked.push(idxs[j]);
          choose(j + 1, need - 1, picked);
          picked.pop();
        }
      };
      choose(0, blanksNeeded, []);
      combos = nextCombos;
    }

    const variants = [];
    for (const bs of combos) {
      const built = buildOne(bs);
      if (built) variants.push(built);
    }
    return variants;
  }

  function scorePlacementInline(word, sr, sc, dr, dc, placements, crossScores) {
    let mainSum = 0;
    let mainWm = 1;
    let crossTotal = 0;
    let pIdx = 0;
    const len = word.length;
    for (let i = 0; i < len; i++) {
      const r = sr + dr * i;
      const c = sc + dc * i;
      const existing = board[r][c];
      if (existing !== null) {
        mainSum += existing.points;
      } else {
        const p = placements[pIdx++];
        const pts = p.tile.points;
        const idx = r * BOARD_SIZE + c;
        const lm = CELL_LMULT[idx];
        const wm = CELL_WMULT[idx];
        const tileScore = pts * lm;
        mainSum += tileScore;
        mainWm *= wm;
        if (crossScores) {
          const perpBase = crossScores[idx];
          if (perpBase >= 0) {
            crossTotal += (perpBase + tileScore) * wm;
          }
        }
      }
    }
    const isBingo = placements.length === 7;
    return { totalScore: mainSum * mainWm + crossTotal + (isBingo ? BINGO_BONUS : 0), isBingo };
  }

  function recordCandidate(word, sr, sc, dr, dc, crossScores) {
    const variants = buildPlacementVariants(word, sr, sc, dr, dc);
    if (variants.length === 0) return;

    let bestBuilt = null;
    let bestEval = null;
    for (const built of variants) {
      const evalRes = scorePlacementInline(word, sr, sc, dr, dc, built.placements, crossScores);
      if (!bestEval || evalRes.totalScore > bestEval.totalScore) {
        bestBuilt = built;
        bestEval = evalRes;
      }
    }
    if (!bestBuilt || !bestEval) return;

    // Deduplicate single-tile double-hook plays emitted in both row and column passes
    if (bestBuilt.placements.length === 1) {
      const p = bestBuilt.placements[0];
      const key = `${p.row},${p.col}:${p.tileId}:${p.assignedLetter || ''}`;
      if (seenSingleMoves.has(key)) return;
      seenSingleMoves.add(key);
    }

    let keptBlank = 0;
    let keptS = 0;
    const keptTiles = [];
    for (const t of rack) {
      if (bestBuilt.usedIds.has(t.id)) continue;
      keptTiles.push(t);
      if (t.isBlank) keptBlank++;
      else if (t.letter === 'S') keptS++;
    }
    const leave = evaluateLeave(keptTiles, bagLength);

    moves.push({
      word,
      score: bestEval.totalScore,
      leave,
      equity: Math.round((bestEval.totalScore + leave) * 10) / 10,
      isBingo: bestEval.isBingo,
      usedCount: bestBuilt.placements.length,
      keptBlank,
      keptS,
      placements: bestBuilt.placements.map((p) => ({
        row: p.row,
        col: p.col,
        tileId: p.tileId,
        assignedLetter: p.assignedLetter,
      })),
    });
  }

  // Fast path: empty board opening word across center star (7,7)
  if (empty) {
    const maxLen = Math.min(rack.length, 7);
    const needed = new Uint8Array(26);
    // Longest words first so a time-budget cutoff only ever drops short, low-value plays
    for (let len = maxLen; len >= 2; len--) {
      const { words, masks } = dictIdx.byLen[len];
      for (let wi = 0; wi < words.length; wi++) {
        if ((wi & 1023) === 0 && performance.now() > deadline) return moves;
        if (!popcountLe(masks[wi] & ~rackMask, blankCount)) continue;
        const word = words[wi];
        needed.fill(0);
        let blanksLeft = blankCount;
        let ok = true;
        for (let i = 0; i < len; i++) {
          const bit = word.charCodeAt(i) - 65;
          needed[bit]++;
          if (needed[bit] > rackCounts[bit]) {
            if (blanksLeft > 0) blanksLeft--;
            else { ok = false; break; }
          }
        }
        if (!ok) continue;
        // Try horizontal placements covering center (7,7)
        const minC = Math.max(0, CENTER - len + 1);
        const maxC = Math.min(BOARD_SIZE - len, CENTER);
        for (let c = minC; c <= maxC; c++) {
          recordCandidate(word, CENTER, c, 0, 1, null);
        }
        if (moves.length >= maxMoves) return moves;
      }
    }
    return moves;
  }

  // Non-empty board: scan rows (dr=0, dc=1) and cols (dr=1, dc=0) with anchor + cross-check pruning
  const needed = new Uint8Array(26);
  const crossH = computeCrossData(board, 0, 1, dictionary);
  const crossV = computeCrossData(board, 1, 0, dictionary);

  // Interleave rows and columns (center + Triple-Word edges early so time-budget never starves TWs)
  const lineTasks = [];
  const order = [7, 0, 14, 6, 8, 5, 9, 4, 10, 3, 11, 2, 12, 1, 13];
  for (const idx of order) {
    lineTasks.push({ dr: 0, dc: 1, lineIdx: idx, crossChecks: crossH.checks, crossScores: crossH.crossScores });
    lineTasks.push({ dr: 1, dc: 0, lineIdx: idx, crossChecks: crossV.checks, crossScores: crossV.crossScores });
  }

  for (const { dr, dc, lineIdx, crossChecks, crossScores } of lineTasks) {
    if (performance.now() > deadline) break;
    {
      // Extract 15 cells of this line
      const lineChars = new Int8Array(BOARD_SIZE).fill(-1);
      const lineChecks = new Int32Array(BOARD_SIZE);
      const isAnchor = new Uint8Array(BOARD_SIZE);
      let lineExistingMask = 0;
      let anyAnchor = false;

      for (let pos = 0; pos < BOARD_SIZE; pos++) {
        const r = dr === 0 ? lineIdx : pos;
        const c = dr === 0 ? pos : lineIdx;
        const cell = board[r][c];
        if (cell !== null) {
          const bit = getTileLetter(cell).charCodeAt(0) - 65;
          lineChars[pos] = bit;
          if (bit >= 0 && bit < 26) lineExistingMask |= 1 << bit;
        } else {
          lineChecks[pos] = crossChecks[r][c];
          if (
            board[r - 1]?.[c] != null ||
            board[r + 1]?.[c] != null ||
            board[r]?.[c - 1] != null ||
            board[r]?.[c + 1] != null
          ) {
            isAnchor[pos] = 1;
            anyAnchor = true;
          }
        }
      }

      if (!anyAnchor) continue;
      const lineAvailMask = rackMask | lineExistingMask;

      // Enumerate valid candidate spans [start .. start+len-1] on this line
      const spansByLen = Array.from({ length: BOARD_SIZE + 1 }, () => []);
      for (let start = 0; start < BOARD_SIZE; start++) {
        if (start > 0 && lineChars[start - 1] !== -1) continue; // adjacent tile before start
        let empties = 0;
        let touches = false;

        for (let end = start; end < BOARD_SIZE; end++) {
          if (lineChars[end] === -1) {
            if (lineChecks[end] === 0) break; // dead cross-check square
            empties++;
            if (empties > rack.length) break;
            if (isAnchor[end]) touches = true;
          } else {
            touches = true;
          }
          const len = end - start + 1;
          if (len < 2 || empties === 0 || !touches) continue;
          if (end + 1 < BOARD_SIZE && lineChars[end + 1] !== -1) continue; // adjacent tile after end

          let spanFixedMask = 0;
          for (let p = start; p <= end; p++) {
            if (lineChars[p] !== -1) spanFixedMask |= 1 << lineChars[p];
          }
          spansByLen[len].push({ start, spanMask: rackMask | spanFixedMask });
        }
      }

      // Check words only for lengths that have valid spans on this line (longest first)
      for (let len = BOARD_SIZE; len >= 2; len--) {
        const spans = spansByLen[len];
        if (spans.length === 0) continue;
        const { words, masks } = dictIdx.byLen[len];

        for (let wi = 0; wi < words.length; wi++) {
          if ((wi & 1023) === 0 && performance.now() > deadline) return moves;
          const wMask = masks[wi];
          // Quick line-level bitmask reject
          if (!popcountLe(wMask & ~lineAvailMask, blankCount)) continue;
          const word = words[wi];

          for (let si = 0; si < spans.length; si++) {
            const sp = spans[si];
            if (!popcountLe(wMask & ~sp.spanMask, blankCount)) continue;

            // Verify fixed letters, cross-checks, and rack letter multiplicities
            const start = sp.start;
            needed.fill(0);
            let blanksLeft = blankCount;
            let ok = true;

            for (let i = 0; i < len; i++) {
              const bit = word.charCodeAt(i) - 65;
              const fixed = lineChars[start + i];
              if (fixed !== -1) {
                if (fixed !== bit) { ok = false; break; }
              } else {
                if ((lineChecks[start + i] & (1 << bit)) === 0) { ok = false; break; }
                needed[bit]++;
                if (needed[bit] > rackCounts[bit]) {
                  if (blanksLeft > 0) blanksLeft--;
                  else { ok = false; break; }
                }
              }
            }
            if (!ok) continue;

            const sr = dr === 0 ? lineIdx : start;
            const sc = dr === 0 ? start : lineIdx;
            recordCandidate(word, sr, sc, dr, dc, crossScores);
            if (moves.length >= maxMoves) return moves;
          }
        }
      }
    }
  }

  return moves;
}

/**
 * Choose an AI action ({ type: 'play', placements, word, score } | { type: 'swap', tileIds } | { type: 'pass' })
 * tailored to difficulty ('easy' | 'medium' | 'hard').
 */
export function chooseAiAction(state, aiPlayerIndex, dictionary, difficulty = 'medium', rng = Math.random, options = {}) {
  const rack = state.players[aiPlayerIndex]?.rack || [];
  if (rack.length === 0) return { type: 'pass' };

  const bagLength = Array.isArray(state.bag) ? state.bag.length : 50;
  const moves = generateAllLegalMoves(state.board, rack, dictionary, { bagLength });

  if (moves.length > 0) {
    // Sort ascending by raw score (with equity tie-break) for matched/easy/medium bands
    moves.sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      if (a.equity !== b.equity) return a.equity - b.equity;
      return a.usedCount - b.usedCount;
    });

    const canSafeSwap =
      bagLength >= MIN_BAG_FOR_SWAP &&
      rack.length >= 5 &&
      (state.consecutiveScorelessTurns || 0) < MAX_SCORELESS_TURNS - 1;

    if (difficulty === 'hard') {
      // Hard AI optimizes true Scrabble equity (score + strategic rack-leave / endgame value)
      let best = moves[0];
      for (const m of moves) {
        if (m.equity > best.equity || (m.equity === best.equity && m.score > best.score)) {
          best = m;
        }
      }
      // If stuck with a weak play and tiles remain in the bag, swap bad tiles for better leave equity
      if (best.score <= 6 && best.equity < 10 && canSafeSwap) {
        const swapIds = pickTilesToSwap(rack);
        if (swapIds.length > 0) return { type: 'swap', tileIds: swapIds };
      }
      return { type: 'play', ...best };
    }

    if (difficulty === 'matched') {
      const best = moves[moves.length - 1];
      if (best.score <= 5 && canSafeSwap) {
        const swapIds = pickTilesToSwap(rack);
        if (swapIds.length > 0) return { type: 'swap', tileIds: swapIds };
      }
      const target = matchedTarget(state, aiPlayerIndex, options.targetPerTurn, rng);
      // Closest score to the target; among equals, the later (stronger-leave) move in the sorted list
      let pick = moves[0];
      for (const m of moves) {
        if (Math.abs(m.score - target) <= Math.abs(pick.score - target)) pick = m;
      }
      return { type: 'play', ...pick };
    }

    if (difficulty === 'easy') {
      // Friendly casual bot: prefers 2-5 letter words in the lower-mid scoring band
      const gentle = moves.filter((m) => m.score <= 22 && m.word.length <= 6);
      const pool = gentle.length > 0 ? gentle : moves.slice(0, Math.max(1, Math.ceil(moves.length * 0.45)));
      const lo = Math.floor(pool.length * 0.25);
      const hi = Math.max(lo + 1, Math.floor(pool.length * 0.85));
      const pick = pool[lo + Math.floor(rng() * (hi - lo))];
      return { type: 'play', ...pick };
    }

    // Medium: solid competitive play around 65th–88th percentile
    const lo = Math.floor(moves.length * 0.65);
    const hi = Math.max(lo + 1, Math.floor(moves.length * 0.9));
    const pick = moves[lo + Math.floor(rng() * (hi - lo))];
    return { type: 'play', ...pick };
  }

  // No legal play -> swap if allowed, otherwise pass
  if (state.bag.length >= MIN_BAG_FOR_SWAP) {
    const swapIds = pickTilesToSwap(rack);
    if (swapIds.length > 0) return { type: 'swap', tileIds: swapIds };
  }
  return { type: 'pass' };
}

function pickTilesToSwap(rack) {
  // Keep blanks and flexible letters (S, E, R, T, A, N, I); swap clunky letters first
  const KEEP = new Set(['S', 'E', 'R', 'T', 'A', 'N', 'I']);
  const scored = rack.map((t) => ({
    id: t.id,
    keepScore: t.isBlank ? 100 : KEEP.has(t.letter) ? 10 : t.points >= 4 ? 2 : 5,
  }));
  scored.sort((a, b) => a.keepScore - b.keepScore);
  const swapCount = Math.min(4, Math.max(1, scored.filter((s) => s.keepScore < 100).length));
  return scored.slice(0, swapCount).map((s) => s.id);
}

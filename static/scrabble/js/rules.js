// Pure Scrabble rules engine: geometry validation, word extraction, and official scoring

import {
  BOARD_SIZE,
  CENTER,
  RACK_SIZE,
  BINGO_BONUS,
  PREMIUM,
  getPremium,
} from './constants.js';

function cellKey(r, c) {
  return `${r},${c}`;
}

export function isBoardEmpty(board) {
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      if (board[r][c] !== null) return false;
    }
  }
  return true;
}

function getTileLetter(tile) {
  if (!tile) return '';
  if (tile.isBlank) return (tile.assignedLetter || '').toUpperCase();
  return (tile.letter || '').toUpperCase();
}

function getTileBasePoints(tile) {
  if (!tile || tile.isBlank) return 0;
  return tile.points ?? 0;
}

/**
 * Score a contiguous word span given a getter for cells and a Set of newly placed cell keys.
 */
function scoreSpan(cells, newCellKeys) {
  let wordMultiplier = 1;
  let sum = 0;
  let word = '';

  for (const cell of cells) {
    const { row, col, tile } = cell;
    const ch = getTileLetter(tile);
    word += ch;

    let letterScore = getTileBasePoints(tile);
    if (newCellKeys.has(cellKey(row, col))) {
      const prem = getPremium(row, col);
      if (prem === PREMIUM.DL) letterScore *= 2;
      else if (prem === PREMIUM.TL) letterScore *= 3;
      else if (prem === PREMIUM.DW || prem === PREMIUM.CENTER) wordMultiplier *= 2;
      else if (prem === PREMIUM.TW) wordMultiplier *= 3;
    }
    sum += letterScore;
  }

  return {
    word,
    score: sum * wordMultiplier,
    cells: cells.map(({ row, col }) => ({ row, col })),
  };
}

function extractSpan(getCell, startRow, startCol, dr, dc) {
  let r = startRow;
  let c = startCol;
  while (r - dr >= 0 && r - dr < BOARD_SIZE && c - dc >= 0 && c - dc < BOARD_SIZE && getCell(r - dr, c - dc)) {
    r -= dr;
    c -= dc;
  }
  const cells = [];
  while (r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE) {
    const tile = getCell(r, c);
    if (!tile) break;
    cells.push({ row: r, col: c, tile });
    r += dr;
    c += dc;
  }
  return cells;
}

/**
 * Validate placement geometry and calculate official Scrabble score.
 *
 * @param {Array<Array<object|null>>} board 15x15 grid of committed tiles
 * @param {Array<{row: number, col: number, tile: object}>} placements newly placed tiles
 * @returns {{
 *   valid: boolean,
 *   error?: string,
 *   words: Array<{word: string, score: number, cells: Array<{row:number,col:number}>}>,
 *   totalScore: number,
 *   isBingo: boolean
 * }}
 */
export function validateAndScoreMove(board, placements) {
  const fail = (error) => ({
    valid: false,
    error,
    words: [],
    totalScore: 0,
    isBingo: false,
  });

  if (!Array.isArray(placements) || placements.length === 0) {
    return fail('Place at least one tile.');
  }

  const placedMap = new Map();
  const newCellKeys = new Set();

  for (const p of placements) {
    if (!p || typeof p !== 'object') {
      return fail('Invalid tile placement.');
    }
    const { row, col, tile } = p;
    if (
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      row < 0 || row >= BOARD_SIZE ||
      col < 0 || col >= BOARD_SIZE
    ) {
      return fail('Tile placement is out of bounds.');
    }
    const key = cellKey(row, col);
    if (placedMap.has(key)) {
      return fail('Two tiles cannot occupy the same square.');
    }
    if (board[row][col] !== null) {
      return fail('Cannot place a tile on an occupied square.');
    }
    if (!tile) {
      return fail('Invalid tile.');
    }
    if (tile.isBlank) {
      const assigned = (tile.assignedLetter || '').toUpperCase();
      if (!/^[A-Z]$/.test(assigned)) {
        return fail('Choose a letter for the blank tile.');
      }
    }
    placedMap.set(key, tile);
    newCellKeys.add(key);
  }

  const getCell = (r, c) => {
    const placed = placedMap.get(cellKey(r, c));
    if (placed) return placed;
    return board[r][c];
  };

  const rows = placements.map((p) => p.row);
  const cols = placements.map((p) => p.col);
  const sameRow = rows.every((r) => r === rows[0]);
  const sameCol = cols.every((c) => c === cols[0]);

  if (!sameRow && !sameCol) {
    return fail('All tiles must be placed in a single row or column.');
  }

  const boardEmpty = isBoardEmpty(board);

  if (boardEmpty) {
    if (!newCellKeys.has(cellKey(CENTER, CENTER))) {
      return fail('First word must cover the center star.');
    }
    if (placements.length < 2) {
      return fail('First word must be at least 2 letters long.');
    }
  }

  // Contiguity check along placement axis
  if (placements.length > 1) {
    if (sameRow) {
      const r = rows[0];
      const minC = Math.min(...cols);
      const maxC = Math.max(...cols);
      for (let c = minC; c <= maxC; c++) {
        if (!getCell(r, c)) {
          return fail('Tiles must form a continuous word with no gaps.');
        }
      }
    } else {
      const c = cols[0];
      const minR = Math.min(...rows);
      const maxR = Math.max(...rows);
      for (let r = minR; r <= maxR; r++) {
        if (!getCell(r, c)) {
          return fail('Tiles must form a continuous word with no gaps.');
        }
      }
    }
  }

  // Connectivity check for non-first moves
  if (!boardEmpty) {
    let touchesExisting = false;
    const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const { row, col } of placements) {
      for (const [dr, dc] of dirs) {
        const nr = row + dr;
        const nc = col + dc;
        if (
          nr >= 0 && nr < BOARD_SIZE &&
          nc >= 0 && nc < BOARD_SIZE &&
          board[nr][nc] !== null
        ) {
          touchesExisting = true;
          break;
        }
      }
      if (touchesExisting) break;
    }
    if (!touchesExisting) {
      return fail('Word must connect to existing tiles on the board.');
    }
  }

  // Extract all formed words
  const words = [];

  if (placements.length === 1) {
    const { row, col } = placements[0];
    const hSpan = extractSpan(getCell, row, col, 0, 1);
    const vSpan = extractSpan(getCell, row, col, 1, 0);
    if (hSpan.length >= 2) words.push(scoreSpan(hSpan, newCellKeys));
    if (vSpan.length >= 2) words.push(scoreSpan(vSpan, newCellKeys));
  } else if (sameRow) {
    const mainSpan = extractSpan(getCell, rows[0], cols[0], 0, 1);
    if (mainSpan.length >= 2) words.push(scoreSpan(mainSpan, newCellKeys));
    for (const { row, col } of placements) {
      const crossSpan = extractSpan(getCell, row, col, 1, 0);
      if (crossSpan.length >= 2) words.push(scoreSpan(crossSpan, newCellKeys));
    }
  } else {
    const mainSpan = extractSpan(getCell, rows[0], cols[0], 1, 0);
    if (mainSpan.length >= 2) words.push(scoreSpan(mainSpan, newCellKeys));
    for (const { row, col } of placements) {
      const crossSpan = extractSpan(getCell, row, col, 0, 1);
      if (crossSpan.length >= 2) words.push(scoreSpan(crossSpan, newCellKeys));
    }
  }

  if (words.length === 0) {
    return fail('Move must form at least one 2-letter word.');
  }

  const isBingo = placements.length === RACK_SIZE;
  const wordTotal = words.reduce((acc, w) => acc + w.score, 0);
  const totalScore = wordTotal + (isBingo ? BINGO_BONUS : 0);

  return {
    valid: true,
    words,
    totalScore,
    isBingo,
  };
}

/**
 * Validate dictionary membership for words returned by validateAndScoreMove.
 */
export function findInvalidWords(words, dictionary) {
  if (!dictionary || !dictionary.isLoaded()) {
    return words.map((w) => w.word);
  }
  const invalid = [];
  for (const w of words) {
    if (!dictionary.isValidWord(w.word)) {
      invalid.push(w.word);
    }
  }
  return invalid;
}

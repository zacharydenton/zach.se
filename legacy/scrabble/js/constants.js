// Standard English Scrabble constants (15x15 board, 100 tiles)

export const BOARD_SIZE = 15;
export const CENTER = 7;
export const RACK_SIZE = 7;
export const BINGO_BONUS = 50;
export const MAX_SCORELESS_TURNS = 6;
export const MIN_BAG_FOR_SWAP = 7;

export const PREMIUM = Object.freeze({
  NONE: null,
  DL: 'DL',
  TL: 'TL',
  DW: 'DW',
  TW: 'TW',
  CENTER: 'CENTER', // Acts as DW on first move
});

const PREMIUM_COORDS = {
  TW: [
    [0, 0], [0, 7], [0, 14],
    [7, 0], [7, 14],
    [14, 0], [14, 7], [14, 14],
  ],
  DW: [
    [1, 1], [2, 2], [3, 3], [4, 4],
    [1, 13], [2, 12], [3, 11], [4, 10],
    [10, 4], [11, 3], [12, 2], [13, 1],
    [10, 10], [11, 11], [12, 12], [13, 13],
  ],
  TL: [
    [1, 5], [1, 9],
    [5, 1], [5, 5], [5, 9], [5, 13],
    [9, 1], [9, 5], [9, 9], [9, 13],
    [13, 5], [13, 9],
  ],
  DL: [
    [0, 3], [0, 11],
    [2, 6], [2, 8],
    [3, 0], [3, 7], [3, 14],
    [6, 2], [6, 6], [6, 8], [6, 12],
    [7, 3], [7, 11],
    [8, 2], [8, 6], [8, 8], [8, 12],
    [11, 0], [11, 7], [11, 14],
    [12, 6], [12, 8],
    [14, 3], [14, 11],
  ],
  CENTER: [[7, 7]],
};

export const PREMIUM_GRID = (() => {
  const grid = Array.from({ length: BOARD_SIZE }, () =>
    Array(BOARD_SIZE).fill(PREMIUM.NONE)
  );
  for (const [type, coords] of Object.entries(PREMIUM_COORDS)) {
    for (const [r, c] of coords) {
      grid[r][c] = PREMIUM[type];
    }
  }
  return grid;
})();

export function getPremium(row, col) {
  return PREMIUM_GRID[row]?.[col] ?? PREMIUM.NONE;
}

export const TILE_DISTRIBUTION = Object.freeze({
  A: { count: 9, points: 1 },
  B: { count: 2, points: 3 },
  C: { count: 2, points: 3 },
  D: { count: 4, points: 2 },
  E: { count: 12, points: 1 },
  F: { count: 2, points: 4 },
  G: { count: 3, points: 2 },
  H: { count: 2, points: 4 },
  I: { count: 9, points: 1 },
  J: { count: 1, points: 8 },
  K: { count: 1, points: 5 },
  L: { count: 4, points: 1 },
  M: { count: 2, points: 3 },
  N: { count: 6, points: 1 },
  O: { count: 8, points: 1 },
  P: { count: 2, points: 3 },
  Q: { count: 1, points: 10 },
  R: { count: 6, points: 1 },
  S: { count: 4, points: 1 },
  T: { count: 6, points: 1 },
  U: { count: 4, points: 1 },
  V: { count: 2, points: 4 },
  W: { count: 2, points: 4 },
  X: { count: 1, points: 8 },
  Y: { count: 2, points: 4 },
  Z: { count: 1, points: 10 },
  _: { count: 2, points: 0 },
});

export function getLetterPoints(letter) {
  return TILE_DISTRIBUTION[letter]?.points ?? 0;
}

export function createTileBag() {
  const bag = [];
  let id = 0;
  for (const [letter, { count, points }] of Object.entries(TILE_DISTRIBUTION)) {
    for (let i = 0; i < count; i++) {
      bag.push({
        id: id++,
        letter,
        points,
        isBlank: letter === '_',
      });
    }
  }
  return bag;
}

export function createEmptyBoard() {
  return Array.from({ length: BOARD_SIZE }, () =>
    Array(BOARD_SIZE).fill(null)
  );
}

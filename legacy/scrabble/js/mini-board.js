// Small, read-only board renderer for reviews, replays and puzzles. Text-only DOM (no innerHTML).

import { BOARD_SIZE, getPremium, getLetterPoints } from './constants.js';

const LABELS = { TW: 'TW', DW: 'DW', TL: 'TL', DL: 'DL', CENTER: '★' };

/**
 * Create a mini board inside `container`. Returns { el, render(board, overlays) }.
 * overlays: [{ placements: [{row, col, letter, isBlank}], className }] drawn over the board (later wins).
 * highlight: [{row, col, className}] adds a class to cells (e.g. last move).
 */
export function createMiniBoard(container, { onCellTap } = {}) {
  const grid = document.createElement('div');
  grid.className = 'mb-grid';
  const cells = [];
  for (let r = 0; r < BOARD_SIZE; r++) {
    cells.push([]);
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = document.createElement('div');
      const prem = getPremium(r, c);
      cell.className = 'mb-cell' + (prem ? ` prem-${prem}` : '');
      if (prem) {
        const lbl = document.createElement('span');
        lbl.className = 'mb-label';
        lbl.textContent = LABELS[prem];
        cell.appendChild(lbl);
      }
      if (onCellTap) cell.addEventListener('click', () => onCellTap(r, c));
      cells[r].push(cell);
      grid.appendChild(cell);
    }
  }
  container.replaceChildren(grid);

  function setTile(cell, letter, isBlank, className) {
    let tile = cell.querySelector('.mb-tile');
    if (!tile) {
      tile = document.createElement('div');
      cell.appendChild(tile);
    }
    tile.className = 'mb-tile' + (isBlank ? ' is-blank' : '') + (className ? ` ${className}` : '');
    tile.textContent = letter;
    if (!isBlank) {
      const pts = document.createElement('span');
      pts.className = 'mb-pts';
      pts.textContent = String(getLetterPoints(letter));
      tile.appendChild(pts);
    }
    cell.classList.add('has-tile');
  }

  function render(board, overlays = [], highlight = []) {
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        const cell = cells[r][c];
        cell.querySelector('.mb-tile')?.remove();
        cell.classList.remove('has-tile', 'mb-hl', 'mb-hl-alt');
        const t = board?.[r]?.[c];
        if (t) setTile(cell, t.isBlank ? t.assignedLetter || '?' : t.letter, t.isBlank, '');
      }
    }
    for (const { placements = [], className = '' } of overlays) {
      for (const p of placements) {
        const cell = cells[p?.row]?.[p?.col];
        if (cell) setTile(cell, p.letter, p.isBlank, className);
      }
    }
    for (const { row, col, className } of highlight) cells[row]?.[col]?.classList.add(className);
  }

  return { el: grid, render };
}

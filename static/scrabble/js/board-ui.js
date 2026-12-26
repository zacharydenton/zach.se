// Mobile-first Scrabble Board & Rack UI
// Features:
// - Animated 1x <-> 2x smart zoom toggle + pinch-zoom + momentum pan
// - Pointer-captured 1:1 GPU-composited tile dragging (translate3d) with live snapped cell preview,
//   edge auto-pan while zoomed, real-time rack reordering, and smooth fly-back on cancel
// - Tap-to-place + directional cursor typing (→ / ↓) + tap-for-definition inspection

import { BOARD_SIZE, CENTER, PREMIUM, getPremium } from './constants.js';

const PREMIUM_LABELS = {
  [PREMIUM.TW]: 'TW',
  [PREMIUM.DW]: 'DW',
  [PREMIUM.TL]: 'TL',
  [PREMIUM.DL]: 'DL',
  [PREMIUM.CENTER]: '★',
};

const MIN_SCALE = 1;
const MAX_SCALE = 1.85;
const ZOOM_2X = 1.65;
const SNAP_TO_1X = 1.15;
const EDGE_PAN_ZONE = 34;
const EDGE_PAN_MAX_SPEED = 6.5;
const SNAP_PULL = 0.35; // how far the dragged tile is drawn toward the square it will land on
const FLICK_VY = 0.9; // px/ms downward release speed that sends a placed tile back to the rack

const COL_LETTERS = 'ABCDEFGHIJKLMNO';
const PREMIUM_SPOKEN = {
  [PREMIUM.TW]: 'triple word',
  [PREMIUM.DW]: 'double word',
  [PREMIUM.TL]: 'triple letter',
  [PREMIUM.DL]: 'double letter',
  [PREMIUM.CENTER]: 'centre star',
};

// Screen-reader name for a square, e.g. "H8, double letter, empty" or "D4, placed Q"
function cellLabel(r, c, tile, isPending, cursorDir) {
  const where = `${COL_LETTERS[c]}${r + 1}`;
  if (tile) {
    const letter = tile.isBlank ? `${tile.assignedLetter || '?'}, blank` : tile.letter;
    return `${where}, ${isPending ? 'placed ' : ''}${letter}`;
  }
  const prem = PREMIUM_SPOKEN[getPremium(r, c)] || 'empty';
  const typing = cursorDir ? `, typing ${cursorDir === 'H' ? 'across' : 'down'}` : '';
  return `${where}, ${prem}${prem === 'empty' ? '' : ', empty'}${typing}`;
}

// Render a tile face as text nodes only (never HTML) so state from the network can't inject markup.
function setTileFace(el, letter, pts, ptsClass) {
  el.textContent = String(letter ?? '');
  if (pts !== '' && pts !== null && pts !== undefined) {
    const span = document.createElement('span');
    span.className = ptsClass;
    span.textContent = String(pts);
    el.appendChild(span);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// Magnifying glass with + (zoom in) or − (zoom out)
function magnifierIcon(minus) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: '19', height: '19', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(k, v);
  const add = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  };
  add('circle', { cx: '11', cy: '11', r: '7' });
  add('path', { d: 'm20 20-4-4' });
  add('path', { d: 'M8 11h6' });
  if (!minus) add('path', { d: 'M11 8v6' });
  return svg;
}

export class BoardUI {
  constructor({
    viewportEl,
    canvasEl,
    gridEl,
    rackEl,
    ghostEl,
    loupeEl,
    zoomToggleBtn,
    onPendingChange,
    onRequestBlankLetter,
    onRackReorder,
    onTileSound,
    onInspectCell,
    onHaptic,
  }) {
    this.viewportEl = viewportEl;
    this.canvasEl = canvasEl;
    this.gridEl = gridEl;
    this.rackEl = rackEl;
    this.ghostEl = ghostEl;
    this.loupeEl = loupeEl || null;
    this.loupeEnabled = false;
    this.zoomToggleBtn = zoomToggleBtn;

    this.onPendingChange = onPendingChange;
    this.onRequestBlankLetter = onRequestBlankLetter;
    this.onRackReorder = onRackReorder;
    this.onTileSound = onTileSound;
    this.onInspectCell = onInspectCell;
    this.onHaptic = onHaptic || null;

    // View state
    this.board = null;
    this.lastMoveCells = new Set();
    this.inspectedCells = new Set();
    this.lastMoveFocus = null;
    this.myRack = [];
    this.pending = []; // [{ row, col, tile }]
    this.selectedRackTileId = null;
    this.cursor = null; // { row, col, dir: 'H' | 'V' }

    // Board geometry & transform
    this.boardSize = 360;
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.momentumRaf = null;
    this.animTimer = null;

    // Gesture & drag state
    this.pointers = new Map();
    this.pinchStart = null;
    this.pan = null;
    this.lastTap = { time: 0, x: 0, y: 0 };
    this.drag = null;
    this.dragRaf = null;
    this.hoverPreview = null; // { row, col, el }
    this._loupeCells = [];
    this._loupeKey = null;
    this._autoZoomedForCursor = false;

    this.cellEls = [];
    this._buildGrid();
    this._buildLoupe();
    this._bindEvents();
    this._setupResizeObserver();
  }

  setLoupeEnabled(on) {
    this.loupeEnabled = Boolean(on);
    if (!this.loupeEnabled) this._hideLoupe();
  }

  _buildLoupe() {
    if (!this.loupeEl) return;
    this.loupeEl.innerHTML = '';
    this._loupeCells = [];
    for (let i = 0; i < 9; i++) {
      const c = document.createElement('div');
      c.className = 'loupe-cell' + (i === 4 ? ' loupe-center' : '');
      this.loupeEl.appendChild(c);
      this._loupeCells.push(c);
    }
  }

  _updateLoupe(row, col, gx, gy, tile, isValid) {
    if (!this.loupeEl || this._loupeCells.length !== 9) return;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390;
    const lx = Math.max(72, Math.min(vw - 72, gx));
    const ly = Math.max(82, gy - 98);
    this.loupeEl.style.transform = `translate3d(${lx}px, ${ly}px, 0)`;
    this.loupeEl.classList.remove('hidden');
    this.loupeEl.classList.toggle('over-valid', isValid);

    const key = `${row},${col},${tile.id},${isValid ? 1 : 0}`;
    if (this._loupeKey === key) return;
    this._loupeKey = key;

    const dragSrc = this.drag?.source === 'board' ? { row: this.drag.fromRow, col: this.drag.fromCol } : null;
    let idx = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const el = this._loupeCells[idx++];
        const r = row + dr;
        const c = col + dc;
        const isCenter = dr === 0 && dc === 0;
        el.className = 'loupe-cell' + (isCenter ? ' loupe-center' : '');
        el.textContent = '';

        if (r < 0 || r >= BOARD_SIZE || c < 0 || c >= BOARD_SIZE) {
          el.classList.add('loupe-oob');
          continue;
        }
        const prem = getPremium(r, c);
        if (prem) el.classList.add(`prem-${prem}`);

        if (isCenter && isValid) {
          el.classList.add('loupe-preview');
          el.textContent = tile.isBlank ? (tile.assignedLetter || '?') : tile.letter;
          continue;
        }

        const committed = this.board?.[r]?.[c];
        const pendingItem =
          !(dragSrc && dragSrc.row === r && dragSrc.col === c) ? this._pendingAt(r, c) : null;
        if (committed) {
          el.classList.add('loupe-tile');
          el.textContent = committed.isBlank ? (committed.assignedLetter || '?') : committed.letter;
        } else if (pendingItem) {
          el.classList.add('loupe-tile', 'loupe-pending');
          el.textContent = pendingItem.tile.isBlank ? (pendingItem.tile.assignedLetter || '?') : pendingItem.tile.letter;
        } else if (prem) {
          el.textContent = PREMIUM_LABELS[prem];
        }
      }
    }
  }

  _hideLoupe() {
    if (!this.loupeEl) return;
    this.loupeEl.classList.add('hidden');
    this.loupeEl.classList.remove('over-valid');
    this._loupeKey = null;
  }

  _buildGrid() {
    this.gridEl.innerHTML = '';
    this.cellEls = Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE));

    const frag = document.createDocumentFragment();
    for (let r = 0; r < BOARD_SIZE; r++) {
      const rowEl = document.createElement('div');
      rowEl.setAttribute('role', 'row');
      rowEl.style.display = 'contents';
      for (let c = 0; c < BOARD_SIZE; c++) {
        const cell = document.createElement('div');
        cell.className = 'cell';
        cell.dataset.row = r;
        cell.dataset.col = c;
        cell.setAttribute('role', 'gridcell');

        const prem = getPremium(r, c);
        if (prem) {
          cell.classList.add(`prem-${prem}`);
          const lbl = document.createElement('span');
          lbl.className = 'cell-label';
          lbl.textContent = PREMIUM_LABELS[prem];
          cell.appendChild(lbl);
        }

        this.cellEls[r][c] = cell;
        rowEl.appendChild(cell);
      }
      frag.appendChild(rowEl);
    }
    this.gridEl.appendChild(frag);
  }

  _setupResizeObserver() {
    const updateSize = () => {
      const rect = this.viewportEl.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      this.boardSize = Math.floor(Math.min(rect.width, rect.height));
      this.gridEl.style.width = `${this.boardSize}px`;
      this.gridEl.style.height = `${this.boardSize}px`;
      this._clampTransform();
      this._applyTransform(false);
    };

    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(updateSize).observe(this.viewportEl);
    } else {
      window.addEventListener('resize', updateSize);
    }
    requestAnimationFrame(updateSize);
  }

  _stopMomentum() {
    if (this.momentumRaf) {
      cancelAnimationFrame(this.momentumRaf);
      this.momentumRaf = null;
    }
  }

  _clampTransform() {
    const rect = this.viewportEl.getBoundingClientRect();
    const vw = rect.width || this.boardSize;
    const vh = rect.height || this.boardSize;
    const scaled = this.boardSize * this.scale;

    const zoomFactor = Math.min(1, Math.max(0, (this.scale - 1) / 0.35));
    const marginX = Math.round(24 * zoomFactor);
    const marginTop = Math.round(24 * zoomFactor);
    const marginBottom = Math.round(72 * zoomFactor);

    if (scaled + marginX * 2 <= vw) {
      this.tx = (vw - scaled) / 2;
    } else {
      const minTx = vw - scaled - marginX;
      const maxTx = marginX;
      this.tx = Math.min(maxTx, Math.max(minTx, this.tx));
    }

    if (scaled + marginTop + marginBottom <= vh) {
      this.ty = (vh - scaled) / 2;
    } else {
      const minTy = vh - scaled - marginBottom;
      const maxTy = marginTop;
      this.ty = Math.min(maxTy, Math.max(minTy, this.ty));
    }
  }

  _applyTransform(animate = false) {
    if (animate) {
      this.canvasEl.classList.add('animating');
      clearTimeout(this.animTimer);
      this.animTimer = setTimeout(() => {
        this.canvasEl.classList.remove('animating');
      }, 240);
    } else {
      this.canvasEl.classList.remove('animating');
    }

    this.canvasEl.style.transform = `translate3d(${this.tx}px, ${this.ty}px, 0) scale(${this.scale})`;

    if (this.zoomToggleBtn) {
      const isZoomed = this.scale >= 1.35;
      if (this.zoomToggleBtn.classList.contains('zoomed') !== isZoomed || !this.zoomToggleBtn.firstElementChild) {
        this.zoomToggleBtn.classList.toggle('zoomed', isZoomed);
        this.zoomToggleBtn.replaceChildren(magnifierIcon(isZoomed));
        const label = isZoomed ? 'Zoom out' : 'Zoom in';
        this.zoomToggleBtn.setAttribute('aria-label', label);
        this.zoomToggleBtn.title = label;
      }
    }
  }

  _resetGestureState() {
    this.pointers.clear();
    this.pinchStart = null;
    this.safariGesture = null;
    this.pan = null;
  }

  resetZoom(animate = true) {
    this._stopMomentum();
    this._resetGestureState();
    this._autoZoomedForCursor = false;
    this.scale = 1;
    this._clampTransform();
    this._applyTransform(animate);
  }

  /**
   * Toggle cleanly between 1x full-board view and 2x zoomed view centered on the active region.
   */
  toggleZoom() {
    this._stopMomentum();
    this._resetGestureState();
    this._autoZoomedForCursor = false;
    if (this.scale >= 1.35) {
      this.resetZoom(true);
      return;
    }

    // Pick smart focus cell: pending tile -> cursor -> last move -> center star
    let focusR = CENTER;
    let focusC = CENTER;
    if (this.pending.length > 0) {
      const last = this.pending[this.pending.length - 1];
      focusR = last.row;
      focusC = last.col;
    } else if (this.cursor) {
      focusR = this.cursor.row;
      focusC = this.cursor.col;
    } else if (this.lastMoveFocus) {
      focusR = this.lastMoveFocus.row;
      focusC = this.lastMoveFocus.col;
    }

    const rect = this.viewportEl.getBoundingClientRect();
    const vw = rect.width || this.boardSize;
    const vh = rect.height || this.boardSize;
    const cellSize = this.boardSize / BOARD_SIZE;

    const fx = (focusC + 0.5) * cellSize;
    const fy = (focusR + 0.5) * cellSize;

    this.scale = ZOOM_2X;
    this.tx = vw / 2 - fx * this.scale;
    this.ty = vh / 2 - fy * this.scale;
    this._clampTransform();
    this._applyTransform(true);
  }

  _zoomAt(newScale, clientX, clientY, animate = false) {
    this._stopMomentum();
    const rect = this.viewportEl.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;

    const clampedScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, newScale));
    const ratio = clampedScale / this.scale;
    this.tx = vx - (vx - this.tx) * ratio;
    this.ty = vy - (vy - this.ty) * ratio;
    this.scale = clampedScale;
    this._clampTransform();
    this._applyTransform(animate);
  }

  setGameState(view) {
    if (this.drag) this._cancelDrag();
    this.board = view.board;
    this.lastMoveCells = new Set();
    this.lastMoveFocus = null;
    if (view.lastMove?.type === 'play' && Array.isArray(view.lastMove.placements) && view.lastMove.placements.length > 0) {
      for (const p of view.lastMove.placements) {
        this.lastMoveCells.add(`${p.row},${p.col}`);
      }
      const mid = view.lastMove.placements[Math.floor(view.lastMove.placements.length / 2)];
      this.lastMoveFocus = { row: mid.row, col: mid.col };
    }

    const hadRack = this.myRack.length > 0;
    const incomingById = new Map(view.myRack.map((t) => [t.id, t]));
    const kept = [];
    for (const old of this.myRack) {
      if (incomingById.has(old.id)) {
        kept.push(incomingById.get(old.id));
        incomingById.delete(old.id);
      }
    }
    const freshIds = new Set();
    for (const added of incomingById.values()) {
      kept.push(added);
      if (hadRack) freshIds.add(added.id);
    }
    this.myRack = kept;
    this._freshRackIds = freshIds;

    const rackIds = new Set(this.myRack.map((t) => t.id));
    this.pending = this.pending.filter(
      (p) => rackIds.has(p.tile.id) && this.board[p.row][p.col] === null
    );
    if (this.selectedRackTileId !== null && !rackIds.has(this.selectedRackTileId)) {
      this.selectedRackTileId = null;
    }

    this.renderBoard();
    this.renderRack();
    if (freshIds.size > 0) this.onTileSound?.('draw');
    this._freshRackIds = null;
    this.onPendingChange?.(this.pending);
  }

  clearPending() {
    this.pending = [];
    this.selectedRackTileId = null;
    this.cursor = null;
    if (this._autoZoomedForCursor) {
      this.resetZoom(true);
    }
    this.renderBoard();
    this.renderRack();
    this.onPendingChange?.(this.pending);
  }

  getPendingPlacements() {
    return this.pending.slice();
  }

  shuffleRack() {
    const copy = this.myRack.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    this.myRack = copy;
    this.selectedRackTileId = null;
    this.renderRack({ flip: true });
    this.onRackReorder?.(this.myRack);
  }

  /**
   * Sort rack tiles, cycling between Vowels | Consonants ('vc') and A–Z ('az') with blanks last.
   * Returns the applied sort mode ('vc' | 'az').
   */
  sortRack(forceMode = null) {
    const mode = forceMode || (this._rackSortMode === 'vc' ? 'az' : 'vc');
    this._rackSortMode = mode;
    const isVowel = (ch) => ch === 'A' || ch === 'E' || ch === 'I' || ch === 'O' || ch === 'U';
    const copy = this.myRack.slice().sort((a, b) => {
      if (a.isBlank !== b.isBlank) return a.isBlank ? 1 : -1;
      if (a.isBlank && b.isBlank) return a.id - b.id;
      if (mode === 'vc') {
        const av = isVowel(a.letter) ? 0 : 1;
        const bv = isVowel(b.letter) ? 0 : 1;
        if (av !== bv) return av - bv;
      }
      if (a.letter !== b.letter) return a.letter < b.letter ? -1 : 1;
      return a.id - b.id;
    });
    this.myRack = copy;
    this.selectedRackTileId = null;
    this.renderRack({ flip: true });
    this.onRackReorder?.(this.myRack);
    return mode;
  }

  setInspectedCells(cells = []) {
    this.inspectedCells = new Set(cells.map((c) => `${c.row},${c.col}`));
    this.renderBoard();
  }

  /**
   * Gently shake pending tiles on the board when a move is invalid.
   */
  shakePending() {
    for (const p of this.pending) {
      const tileEl = this.cellEls[p.row]?.[p.col]?.querySelector('.board-tile.is-pending');
      if (!tileEl) continue;
      tileEl.classList.remove('invalid-shake');
      void tileEl.offsetWidth;
      tileEl.classList.add('invalid-shake');
    }
  }

  /**
   * Animate a staggered tile settle-wave across the played word and a floating +score burst above it.
   */
  animatePlayFeedback({ placements = [], score = 0, isBingo = false, isMine = true } = {}) {
    if (!Array.isArray(placements) || placements.length === 0) return;

    // Sort placements in reading order (left-to-right or top-to-bottom) for a crisp tile wave
    const ordered = placements.slice().sort((a, b) => (a.row - b.row) || (a.col - b.col));
    const vpRect = this.viewportEl.getBoundingClientRect();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

    ordered.forEach((p, idx) => {
      const cellEl = this.cellEls[p.row]?.[p.col];
      if (!cellEl) return;
      const tileEl = cellEl.querySelector('.board-tile');
      if (tileEl) {
        tileEl.classList.remove('just-committed');
        tileEl.style.animationDelay = `${Math.min(idx * 36, 220)}ms`;
        void tileEl.offsetWidth;
        tileEl.classList.add('just-committed');
      }
      const r = cellEl.getBoundingClientRect();
      minX = Math.min(minX, r.left);
      maxX = Math.max(maxX, r.right);
      minY = Math.min(minY, r.top);
      maxY = Math.max(maxY, r.bottom);
    });

    if (!score || !Number.isFinite(minX)) return;

    // Position burst centered above the word, clamped safely inside viewport
    let cx = (minX + maxX) / 2 - vpRect.left;
    let cy = minY - vpRect.top;
    cx = Math.max(44, Math.min(vpRect.width - 44, cx));
    cy = Math.max(46, Math.min(vpRect.height - 44, cy));

    const el = document.createElement('div');
    el.className = 'score-burst' + (isMine ? '' : ' opponent') + (isBingo ? ' bingo' : '');
    el.textContent = isBingo ? `+${score} ★` : `+${score}`;
    el.style.left = `${cx}px`;
    el.style.top = `${cy}px`;
    this.viewportEl.appendChild(el);
    setTimeout(() => el.remove(), 1250);
  }

  _pendingAt(row, col) {
    return this.pending.find((p) => p.row === row && p.col === col) || null;
  }

  _isOccupied(row, col, ignorePos = null) {
    if (ignorePos && ignorePos.row === row && ignorePos.col === col) return false;
    return (this.board && this.board[row][col] !== null) || this._pendingAt(row, col) !== null;
  }

  renderBoard() {
    if (!this.board) return;

    const pendingMap = new Map();
    for (const p of this.pending) {
      pendingMap.set(`${p.row},${p.col}`, p.tile);
    }
    const draggingBoardKey =
      this.drag?.active && this.drag.source === 'board'
        ? `${this.drag.fromRow},${this.drag.fromCol}`
        : null;

    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        const cell = this.cellEls[r][c];
        const key = `${r},${c}`;
        const existingTileEl = cell.querySelector('.board-tile');
        const committed = this.board[r][c];
        const pendingTile = pendingMap.get(key);
        const tile = committed || pendingTile;

        const isCursor =
          !tile && this.cursor && this.cursor.row === r && this.cursor.col === c;
        cell.classList.toggle('cursor-active', Boolean(isCursor));
        if (isCursor) {
          cell.dataset.cursorArrow = this.cursor.dir === 'H' ? '→' : '↓';
        } else {
          delete cell.dataset.cursorArrow;
        }
        const a11y = cellLabel(r, c, tile, Boolean(pendingTile), isCursor ? this.cursor.dir : null);
        if (cell.dataset.a11y !== a11y) {
          cell.dataset.a11y = a11y;
          cell.setAttribute('aria-label', a11y);
        }

        if (!tile) {
          cell.classList.remove('has-tile');
          if (existingTileEl) existingTileEl.remove();
          continue;
        }

        cell.classList.add('has-tile');

        const displayLetter = tile.isBlank ? (tile.assignedLetter || '?') : tile.letter;
        const ptsText = tile.isBlank ? '' : String(tile.points);
        const isPending = Boolean(pendingTile);
        const isLastMove = !isPending && this.lastMoveCells.has(key);
        const isInspected = !isPending && this.inspectedCells.has(key);
        const isDraggingSrc = isPending && key === draggingBoardKey;

        let tileEl = existingTileEl;
        if (!tileEl) {
          tileEl = document.createElement('div');
          tileEl.className = 'board-tile';
          cell.appendChild(tileEl);
        }

        const renderKey = `${tile.id}:${displayLetter}:${ptsText}`;
        const keepCommitAnim =
          tileEl.dataset.renderKey === renderKey &&
          tileEl.classList.contains('just-committed');

        tileEl.className =
          'board-tile' +
          (tile.isBlank ? ' is-blank' : '') +
          (isPending ? ' is-pending' : '') +
          (isLastMove ? ' is-last-move' : '') +
          (isInspected ? ' is-inspected' : '') +
          (isDraggingSrc ? ' dragging-source' : '') +
          (keepCommitAnim ? ' just-committed' : '');

        if (tileEl.dataset.renderKey !== renderKey) {
          tileEl.dataset.renderKey = renderKey;
          tileEl.dataset.tileId = tile.id;
          setTileFace(tileEl, displayLetter, ptsText, 'tile-pts');
        }
      }
    }
  }

  renderRack(opts = false) {
    const animatePop = opts === true;
    const animateFlip = Boolean(opts && typeof opts === 'object' && opts.flip);
    const pendingIds = new Set(this.pending.map((p) => p.tile.id));
    const available = this.myRack.filter((t) => !pendingIds.has(t.id));
    const draggingRackId =
      this.drag?.active && this.drag.source === 'rack' ? this.drag.tile.id : null;

    // FLIP First: snapshot existing tile positions (X and Y for portrait or vertical landscape rack)
    const prevPos = animateFlip ? new Map() : null;
    if (prevPos) {
      for (const el of this.rackEl.querySelectorAll('.rack-tile')) {
        const id = Number(el.dataset.tileId);
        if (Number.isFinite(id) && typeof el.getBoundingClientRect === 'function') {
          const r = el.getBoundingClientRect();
          prevPos.set(id, { left: r.left, top: r.top });
        }
      }
    }

    this.rackEl.innerHTML = '';
    if (available.length === 0) return;

    const freshIds = this._freshRackIds;
    let freshIdx = 0;
    const frag = document.createDocumentFragment();
    const created = [];
    for (const tile of available) {
      const isFresh = Boolean(freshIds && freshIds.has(tile.id));
      const el = document.createElement('div');
      el.className =
        'rack-tile' +
        (tile.isBlank ? ' is-blank-tile' : '') +
        (this.selectedRackTileId === tile.id ? ' selected' : '') +
        (draggingRackId === tile.id ? ' dragging-source' : '') +
        (animatePop ? ' shuffle-pop' : '') +
        (isFresh ? ' tile-draw' : '');
      if (isFresh) {
        el.style.animationDelay = `${Math.min(freshIdx * 35, 210)}ms`;
        freshIdx += 1;
      }
      el.dataset.tileId = tile.id;
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-label', tile.isBlank ? 'Blank tile, 0 points' : `Letter ${tile.letter}, ${tile.points} points`);
      setTileFace(el, tile.isBlank ? '?' : tile.letter, tile.isBlank ? '' : tile.points, 'rack-pts');
      frag.appendChild(el);
      created.push({ id: tile.id, el });
    }
    this.rackEl.appendChild(frag);

    // FLIP Last -> Invert -> Play: smooth wooden glide across the rack
    if (prevPos && prevPos.size > 0) {
      const moving = [];
      for (const { id, el } of created) {
        if (id === draggingRackId) continue;
        const old = prevPos.get(id);
        if (!old || typeof el.getBoundingClientRect !== 'function') continue;
        const nr = el.getBoundingClientRect();
        const dx = old.left - nr.left;
        const dy = old.top - nr.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        el.style.transition = 'none';
        el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        moving.push(el);
      }
      if (moving.length > 0 && typeof requestAnimationFrame === 'function') {
        void this.rackEl.offsetWidth;
        requestAnimationFrame(() => {
          for (const el of moving) {
            el.style.transition = 'transform 185ms cubic-bezier(0.22, 1, 0.36, 1)';
            el.style.transform = '';
          }
          setTimeout(() => {
            for (const el of moving) {
              el.style.transition = '';
            }
          }, 210);
        });
      }
    }
  }

  _bindEvents() {
    this.zoomToggleBtn?.addEventListener('click', () => this.toggleZoom());

    this.viewportEl.addEventListener('pointerdown', (e) => this._onBoardPointerDown(e));
    this.rackEl.addEventListener('pointerdown', (e) => this._onRackPointerDown(e));
    this.rackEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tileEl = e.target.closest('.rack-tile');
      if (!tileEl) return;
      const tile = this.myRack.find((t) => t.id === Number(tileEl.dataset.tileId));
      if (!tile) return;
      e.preventDefault();
      this._handleRackTileTap(tile);
    });
    window.addEventListener('keydown', (e) => this._onKeyDown(e));

    window.addEventListener('pointermove', (e) => this._onGlobalPointerMove(e), { passive: false });
    window.addEventListener('pointerup', (e) => this._onGlobalPointerUp(e));
    window.addEventListener('pointercancel', (e) => this._onGlobalPointerCancel(e));
    window.addEventListener('blur', () => {
      this._resetGestureState();
      this._cancelDrag();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this._resetGestureState();
        this._cancelDrag();
      }
    });

    // iOS Safari (WebKit-only): drive board pinch-zoom from Apple's native gesture events
    // (UIPinchGestureRecognizer) so WebKit pointercancel quirks can't break pinch, while blocking
    // Safari's own whole-page zoom. Never fires on Android Chrome / desktop browsers.
    // Crucial escape hatch: if Safari ALREADY zoomed the whole page (visualViewport.scale > 1.02),
    // do NOT preventDefault so the user can always pinch the whole page back out to 1x!
    this.safariGesture = null;
    const isPageZoomed = () => (window.visualViewport?.scale ?? 1) > 1.02;
    const syncPageZoomedClass = () => {
      document.documentElement.classList.toggle('page-zoomed', isPageZoomed());
    };
    window.visualViewport?.addEventListener('resize', syncPageZoomedClass);
    syncPageZoomedClass();
    const gesturePoint = (e) => {
      if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY) && (e.clientX !== 0 || e.clientY !== 0)) {
        return { x: e.clientX, y: e.clientY };
      }
      if (this.pointers.size >= 2) {
        const [p1, p2] = [...this.pointers.values()];
        return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      }
      const r = this.viewportEl.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    document.addEventListener(
      'gesturestart',
      (e) => {
        if (isPageZoomed()) {
          this.safariGesture = null;
          return;
        }
        e.preventDefault();
        if (!this.viewportEl.contains(e.target)) return;
        this._stopMomentum();
        this._cancelDrag();
        this.pinchStart = null;
        this.pan = null;
        const pt = gesturePoint(e);
        this.safariGesture = { scale: this.scale, tx: this.tx, ty: this.ty, x: pt.x, y: pt.y };
      },
      { passive: false }
    );
    document.addEventListener(
      'gesturechange',
      (e) => {
        if (isPageZoomed()) {
          this.safariGesture = null;
          return;
        }
        e.preventDefault();
        const g = this.safariGesture;
        if (!g || !Number.isFinite(e.scale)) return;
        const rect = this.viewportEl.getBoundingClientRect();
        const pt = gesturePoint(e);
        const newScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, g.scale * e.scale));
        const ratio = newScale / g.scale;
        this.scale = newScale;
        this.tx = (pt.x - rect.left) - ((g.x - rect.left) - g.tx) * ratio;
        this.ty = (pt.y - rect.top) - ((g.y - rect.top) - g.ty) * ratio;
        this._clampTransform();
        this._applyTransform(false);
      },
      { passive: false }
    );
    document.addEventListener('gestureend', () => {
      if (!this.safariGesture) return;
      this.safariGesture = null;
      if (this.scale < SNAP_TO_1X) this.resetZoom(true);
    });

    // Wheel zoom for desktop
    this.viewportEl.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        this._zoomAt(this.scale * factor, e.clientX, e.clientY, false);
      },
      { passive: false }
    );
  }

  _cellFromClientPoint(clientX, clientY) {
    const rect = this.gridEl.getBoundingClientRect();
    if (
      clientX < rect.left ||
      clientX > rect.right ||
      clientY < rect.top ||
      clientY > rect.bottom
    ) {
      return null;
    }
    const col = Math.floor(((clientX - rect.left) / rect.width) * BOARD_SIZE);
    const row = Math.floor(((clientY - rect.top) / rect.height) * BOARD_SIZE);
    if (row < 0 || row >= BOARD_SIZE || col < 0 || col >= BOARD_SIZE) return null;
    return { row, col };
  }

  // ==================== POINTER HANDLERS ====================

  _onBoardPointerDown(e) {
    if (e.button && e.button !== 0) return;
    if (e.target.closest('button, .move-pill, .challenge-pill, .incoming-call-pill, .call-pip, .zoom-toggle-btn, .next-turn-pill')) {
      return;
    }
    this._stopMomentum();
    const now = Date.now();
    // Standard Pointer Events guard: a new primary touch guarantees all prior touch contacts ended
    if (e.pointerType === 'touch' && e.isPrimary && this.pointers.size > 0) {
      this.pointers.clear();
      this.pinchStart = null;
    }
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, time: now });

    // Pinch-zoom start
    if (this.pointers.size === 2) {
      this._autoZoomedForCursor = false;
      this._cancelDrag();
      const [p1, p2] = [...this.pointers.values()];
      this.pinchStart = {
        dist: Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1,
        midX: (p1.x + p2.x) / 2,
        midY: (p1.y + p2.y) / 2,
        scale: this.scale,
        tx: this.tx,
        ty: this.ty,
      };
      this.pan = null;
      return;
    }

    if (this.pointers.size > 2 || this.drag) return;

    const hit = this._cellFromClientPoint(e.clientX, e.clientY);
    const pendingItem = hit ? this._pendingAt(hit.row, hit.col) : null;

    if (pendingItem) {
      e.preventDefault();
      try { this.viewportEl.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
      const cellRect = this.cellEls[pendingItem.row][pendingItem.col].getBoundingClientRect();
      this._beginPotentialDrag({
        source: 'board',
        originX: cellRect.left + cellRect.width / 2,
        originY: cellRect.top + cellRect.height / 2,
        tile: pendingItem.tile,
        fromRow: pendingItem.row,
        fromCol: pendingItem.col,
        pointerId: e.pointerId,
        isTouch: e.pointerType === 'touch',
        x: e.clientX,
        y: e.clientY,
      });
      return;
    }

    this.pan = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastTime: performance.now(),
      vx: 0,
      vy: 0,
      tx: this.tx,
      ty: this.ty,
      moved: false,
      cell: hit,
    };
  }

  _onRackPointerDown(e) {
    if ((e.button && e.button !== 0) || this.drag) return;
    const tileEl = e.target.closest('.rack-tile');
    if (!tileEl) return;

    const tileId = Number(tileEl.dataset.tileId);
    const tile = this.myRack.find((t) => t.id === tileId);
    if (!tile) return;

    e.preventDefault();
    try { this.rackEl.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    tileEl.classList.add('pressed');
    this.onHaptic?.('snap');

    const rect = tileEl.getBoundingClientRect();
    this._beginPotentialDrag({
      source: 'rack',
      sourceEl: tileEl,
      originX: rect.left + rect.width / 2,
      originY: rect.top + rect.height / 2,
      tile,
      pointerId: e.pointerId,
      isTouch: e.pointerType === 'touch',
      x: e.clientX,
      y: e.clientY,
    });
  }

  _beginPotentialDrag({ source, sourceEl, originX, originY, tile, fromRow, fromCol, pointerId, isTouch, x, y }) {
    const ox = originX ?? x;
    const oy = originY ?? y;
    const drag = {
      source,
      sourceEl,
      originX: ox,
      originY: oy,
      grabDx: ox - x,
      grabDy: oy - y,
      tile,
      fromRow,
      fromCol,
      pointerId,
      isTouch,
      startX: x,
      startY: y,
      curX: x,
      curY: y,
      active: false,
      hoverCell: null,
      holdTimer: null,
    };

    // Short press-and-hold (135ms) also lifts the tile cleanly for tactile feedback
    drag.holdTimer = setTimeout(() => {
      if (this.drag === drag && !drag.active) {
        this._activateDrag(drag);
      }
    }, 135);

    this.drag = drag;
  }

  _activateDrag(drag) {
    if (drag.active) return;
    if (drag.holdTimer) {
      clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
    drag.active = true;
    drag.startedAt = performance.now();
    this.selectedRackTileId = null;

    if (drag.source === 'rack') {
      drag.sourceEl?.classList.remove('pressed');
      drag.sourceEl?.classList.add('dragging-source');
    } else if (drag.source === 'board') {
      this.renderBoard();
    }

    setTileFace(
      this.ghostEl,
      drag.tile.isBlank ? (drag.tile.assignedLetter || '?') : drag.tile.letter,
      drag.tile.isBlank ? '' : drag.tile.points,
      'rack-pts'
    );
    this.ghostEl.classList.remove('hidden', 'returning', 'over-valid');

    this._startDragLoop();
  }

  _startDragLoop() {
    if (this.dragRaf) cancelAnimationFrame(this.dragRaf);
    const tick = () => {
      if (!this.drag || !this.drag.active) {
        this.dragRaf = null;
        return;
      }
      const d = this.drag;

      // Exact 1:1 tracking welded to finger (preserves initial grab offset, zero jump)
      const gx = d.curX + d.grabDx;
      const gy = d.curY + d.grabDy;

      // Edge auto-pan when board is zoomed in and dragging near outer viewport edge
      if (this.scale > 1.05) {
        const vp = this.viewportEl.getBoundingClientRect();
        if (gx >= vp.left && gx <= vp.right && gy >= vp.top && gy <= vp.bottom) {
          let panDx = 0;
          let panDy = 0;
          if (gx - vp.left < EDGE_PAN_ZONE) {
            panDx = ((EDGE_PAN_ZONE - (gx - vp.left)) / EDGE_PAN_ZONE) * EDGE_PAN_MAX_SPEED;
          } else if (vp.right - gx < EDGE_PAN_ZONE) {
            panDx = -((EDGE_PAN_ZONE - (vp.right - gx)) / EDGE_PAN_ZONE) * EDGE_PAN_MAX_SPEED;
          }
          if (gy - vp.top < EDGE_PAN_ZONE) {
            panDy = ((EDGE_PAN_ZONE - (gy - vp.top)) / EDGE_PAN_ZONE) * EDGE_PAN_MAX_SPEED;
          } else if (vp.bottom - gy < EDGE_PAN_ZONE) {
            panDy = -((EDGE_PAN_ZONE - (vp.bottom - gy)) / EDGE_PAN_ZONE) * EDGE_PAN_MAX_SPEED;
          }
          if (panDx !== 0 || panDy !== 0) {
            this.tx += panDx;
            this.ty += panDy;
            this._clampTransform();
            this._applyTransform(false);
          }
        }
      }

      // Target cell directly under tile center (open squares OR another pending tile for drop-to-swap)
      const cell = this._cellFromClientPoint(gx, gy);
      const ignorePos = d.source === 'board' ? { row: d.fromRow, col: d.fromCol } : null;
      const otherPending = cell
        ? this._pendingAt(cell.row, cell.col)
        : null;
      const canSwapPending = Boolean(
        otherPending && !(ignorePos && ignorePos.row === cell.row && ignorePos.col === cell.col)
      );
      const isValidCell = Boolean(cell && (!this._isOccupied(cell.row, cell.col, ignorePos) || canSwapPending));

      if (isValidCell) {
        this._setHoverPreview(cell.row, cell.col, d.tile);
      } else {
        this._clearHoverPreview();
      }

      // Floating 3x3 precision magnifier loupe when touch-dragging on a 1x board (off by default)
      if (this.loupeEnabled && this.loupeEl && d.isTouch && this.scale < 1.35 && cell) {
        this._updateLoupe(cell.row, cell.col, gx, gy, d.tile, isValidCell);
      } else {
        this._hideLoupe();
      }

      // Position ghost on GPU compositor, pulled gently toward the target cell (magnetic snap)
      let sx = gx;
      let sy = gy;
      if (isValidCell) {
        const cr = this.cellEls[cell.row][cell.col].getBoundingClientRect();
        sx += (cr.left + cr.width / 2 - gx) * SNAP_PULL;
        sy += (cr.top + cr.height / 2 - gy) * SNAP_PULL;
      }
      const scale = isValidCell ? 1.02 : 1.06;
      this.ghostEl.classList.toggle('over-valid', isValidCell);
      this.ghostEl.style.transform = `translate3d(${sx}px, ${sy}px, 0) scale(${scale})`;

      // Live rack reordering while dragging inside rack area (horizontal portrait or vertical landscape)
      if (d.source === 'rack' && !cell) {
        const rackRect = this.rackEl.getBoundingClientRect();
        if (
          d.curX >= rackRect.left - 24 &&
          d.curX <= rackRect.right + 24 &&
          d.curY >= rackRect.top - 24 &&
          d.curY <= rackRect.bottom + 32
        ) {
          this._liveReorderRack(d.tile.id, d.curX, d.curY);
        }
      }

      this.dragRaf = requestAnimationFrame(tick);
    };
    this.dragRaf = requestAnimationFrame(tick);
  }

  _setHoverPreview(row, col, tile) {
    if (this.hoverPreview && this.hoverPreview.row === row && this.hoverPreview.col === col) {
      return;
    }
    this._clearHoverPreview();
    const cellEl = this.cellEls[row][col];
    cellEl.classList.add('drop-target');

    const prevEl = document.createElement('div');
    prevEl.className = 'drop-preview-tile';
    prevEl.textContent = tile.isBlank ? (tile.assignedLetter || '?') : tile.letter;
    cellEl.appendChild(prevEl);

    this.hoverPreview = { row, col, el: prevEl };
    if (this.drag) this.drag.hoverCell = { row, col };
    this.onHaptic?.('snap');
  }

  _clearHoverPreview() {
    if (this.hoverPreview) {
      const { row, col, el } = this.hoverPreview;
      this.cellEls[row][col].classList.remove('drop-target');
      el.remove();
      this.hoverPreview = null;
    }
    if (this.drag) this.drag.hoverCell = null;
  }

  _onGlobalPointerMove(e) {
    if (this.pointers.has(e.pointerId)) {
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, time: Date.now() });
    }

    // 1. Pinch-zoom (Pointer Events — skipped while iOS Safari's native gesture handler owns the pinch)
    if (!this.safariGesture && this.pointers.size === 2 && this.pinchStart) {
      e.preventDefault();
      const [p1, p2] = [...this.pointers.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;

      const rect = this.viewportEl.getBoundingClientRect();
      const newScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.pinchStart.scale * (dist / this.pinchStart.dist)));
      const ratio = newScale / this.pinchStart.scale;

      const startMidX = this.pinchStart.midX - rect.left;
      const startMidY = this.pinchStart.midY - rect.top;
      const curMidX = midX - rect.left;
      const curMidY = midY - rect.top;

      this.scale = newScale;
      this.tx = curMidX - (startMidX - this.pinchStart.tx) * ratio;
      this.ty = curMidY - (startMidY - this.pinchStart.ty) * ratio;
      this._clampTransform();
      this._applyTransform(false);
      return;
    }

    // 2. Active/potential tile drag
    if (this.drag && this.drag.pointerId === e.pointerId) {
      e.preventDefault();
      const d = this.drag;
      const now = performance.now();
      const dt = Math.max(1, now - (d.lastMoveAt || now - 16));
      d.vy = 0.65 * ((e.clientY - d.curY) / dt) + 0.35 * (d.vy || 0);
      d.lastMoveAt = now;
      d.curX = e.clientX;
      d.curY = e.clientY;
      if (!this.drag.active && Math.hypot(e.clientX - this.drag.startX, e.clientY - this.drag.startY) > 4) {
        this._activateDrag(this.drag);
      }
      return;
    }

    // 3. One-finger pan when zoomed
    if (this.pan && this.pan.pointerId === e.pointerId) {
      const dx = e.clientX - this.pan.startX;
      const dy = e.clientY - this.pan.startY;
      if (Math.hypot(dx, dy) > 5) {
        this.pan.moved = true;
      }
      if (this.pan.moved && this.scale > 1.02) {
        this._autoZoomedForCursor = false;
        e.preventDefault();
        const now = performance.now();
        const dt = Math.max(8, now - this.pan.lastTime);
        this.pan.vx = ((e.clientX - this.pan.lastX) / dt) * 16;
        this.pan.vy = ((e.clientY - this.pan.lastY) / dt) * 16;
        this.pan.lastX = e.clientX;
        this.pan.lastY = e.clientY;
        this.pan.lastTime = now;

        this.tx = this.pan.tx + dx;
        this.ty = this.pan.ty + dy;
        this._clampTransform();
        this._applyTransform(false);
      }
    }
  }

  _onGlobalPointerCancel(e) {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) {
      this.pinchStart = null;
      if (this.pointers.size === 0 && this.scale < SNAP_TO_1X) {
        this.resetZoom(true);
      }
    }
    if (this.drag && this.drag.pointerId === e.pointerId) {
      this._cancelDrag();
    }
    if (this.pan && this.pan.pointerId === e.pointerId) {
      this.pan = null;
    }
  }

  _onGlobalPointerUp(e) {
    const wasPinching = Boolean(this.pinchStart);
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinchStart = null;
    if (wasPinching) {
      if (this.pointers.size >= 2) {
        // Re-baseline pinch on remaining two pointers so lifting a 3rd finger never jumps
        const [p1, p2] = [...this.pointers.values()];
        this.pinchStart = {
          dist: Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1,
          midX: (p1.x + p2.x) / 2,
          midY: (p1.y + p2.y) / 2,
          scale: this.scale,
          tx: this.tx,
          ty: this.ty,
        };
      } else if (this.pointers.size === 1) {
        // Always hand the remaining finger over to a pan (even near 1x so lifting finger 2 snaps back cleanly)
        const [remId, rem] = [...this.pointers.entries()][0];
        this.pan = {
          pointerId: remId,
          startX: rem.x,
          startY: rem.y,
          lastX: rem.x,
          lastY: rem.y,
          lastTime: performance.now(),
          vx: 0,
          vy: 0,
          tx: this.tx,
          ty: this.ty,
          moved: true,
          cell: null,
          fromPinch: true,
        };
      } else if (this.pointers.size === 0 && this.scale < SNAP_TO_1X) {
        this.resetZoom(true);
      }
      return;
    }

    // 1. Finish tile drag or tap
    if (this.drag && this.drag.pointerId === e.pointerId) {
      const drag = this.drag;
      if (drag.holdTimer) clearTimeout(drag.holdTimer);
      if (this.dragRaf) {
        cancelAnimationFrame(this.dragRaf);
        this.dragRaf = null;
      }
      drag.sourceEl?.classList.remove('pressed', 'dragging-source');
      const targetCell = drag.hoverCell ? { ...drag.hoverCell } : null;
      this._clearHoverPreview();
      this.drag = null;

      if (drag.active) {
        this._finishTileDrop(drag, targetCell, e.clientX, e.clientY);
      } else if (drag.source === 'rack') {
        this._handleRackTileTap(drag.tile);
      } else if (drag.source === 'board') {
        this._handlePendingBoardTileTap(drag.tile, drag.fromRow, drag.fromCol);
      }
      return;
    }

    // 2. Finish board pan (with smooth momentum glide) or tap
    if (this.pan && this.pan.pointerId === e.pointerId) {
      const pan = this.pan;
      this.pan = null;
      if (pan.fromPinch && this.scale < SNAP_TO_1X) {
        this.resetZoom(true);
      } else if (pan.moved && this.scale > 1.02) {
        const speed = Math.hypot(pan.vx, pan.vy);
        if (speed > 1.5 && performance.now() - pan.lastTime < 80) {
          this._startMomentum(pan.vx, pan.vy);
        }
      } else if (!pan.moved && pan.cell) {
        this._handleBoardCellTap(pan.cell.row, pan.cell.col, e.clientX, e.clientY);
      }
    }
  }

  _startMomentum(vx, vy) {
    this._stopMomentum();
    const step = () => {
      vx *= 0.91;
      vy *= 0.91;
      if (Math.hypot(vx, vy) < 0.35) {
        this.momentumRaf = null;
        return;
      }
      this.tx += vx;
      this.ty += vy;
      this._clampTransform();
      this._applyTransform(false);
      this.momentumRaf = requestAnimationFrame(step);
    };
    this.momentumRaf = requestAnimationFrame(step);
  }

  _cancelDrag() {
    if (!this.drag) return;
    if (this.drag.holdTimer) clearTimeout(this.drag.holdTimer);
    if (this.dragRaf) {
      cancelAnimationFrame(this.dragRaf);
      this.dragRaf = null;
    }
    this.drag.sourceEl?.classList.remove('pressed', 'dragging-source');
    this._clearHoverPreview();
    this._hideLoupe();
    this._hideGhostImmediate();
    this.drag = null;
    this.renderBoard();
    this.renderRack();
  }

  _hideGhostImmediate() {
    if (this.ghostReturnTimer) {
      clearTimeout(this.ghostReturnTimer);
      this.ghostReturnTimer = null;
    }
    this._hideLoupe();
    this.ghostEl.classList.add('hidden');
    this.ghostEl.classList.remove('returning', 'over-valid');
  }

  _animateGhostBack(toX, toY) {
    if (this.ghostReturnTimer) {
      clearTimeout(this.ghostReturnTimer);
      this.ghostReturnTimer = null;
    }
    this.ghostEl.classList.add('returning');
    this.ghostEl.style.transform = `translate3d(${toX}px, ${toY}px, 0) scale(0.85)`;
    this.ghostReturnTimer = setTimeout(() => {
      this.ghostReturnTimer = null;
      if (!this.drag?.active) {
        this._hideGhostImmediate();
      }
    }, 155);
  }

  _finishTileDrop(drag, targetCell, clientX, clientY) {
    this._hideLoupe();
    const rackRect = this.rackEl.getBoundingClientRect();
    const droppedOnRack =
      clientX >= rackRect.left - 28 &&
      clientX <= rackRect.right + 28 &&
      clientY >= rackRect.top - 28 &&
      clientY <= rackRect.bottom + 36;

    // 0. A placed tile flicked downward goes back to the rack, wherever it is released
    const flicked = drag.source === 'board' &&
      (drag.vy || 0) > FLICK_VY &&
      performance.now() - (drag.lastMoveAt || 0) < 90 &&
      clientY - drag.startY > 24;
    if (flicked) {
      this._hideGhostImmediate();
      this._removePendingTile(drag.fromRow, drag.fromCol);
      return;
    }

    // 1. Valid board cell drop (including drop-to-swap onto another pending tile)
    if (targetCell) {
      this._hideGhostImmediate();
      const targetPending = this._pendingAt(targetCell.row, targetCell.col);

      if (drag.source === 'board') {
        if (targetCell.row === drag.fromRow && targetCell.col === drag.fromCol) {
          this.renderBoard();
          return;
        }
        if (targetPending) {
          // Swap the two pending board tiles directly
          const srcPending = this._pendingAt(drag.fromRow, drag.fromCol);
          if (srcPending) {
            srcPending.row = targetCell.row;
            srcPending.col = targetCell.col;
            targetPending.row = drag.fromRow;
            targetPending.col = drag.fromCol;
            this.onTileSound?.('place', this.pending.length);
            this.renderBoard();
            this.renderRack();
            this.onPendingChange?.(this.pending);
            return;
          }
        }
        this.pending = this.pending.filter(
          (p) => !(p.row === drag.fromRow && p.col === drag.fromCol)
        );
      } else if (targetPending) {
        // Rack tile dropped onto a pending tile: swap the old pending tile back to the rack
        this.pending = this.pending.filter((p) => p !== targetPending);
      }
      this._placeTileAt(drag.tile, targetCell.row, targetCell.col, false);
      return;
    }

    // 2. Pending board tile dragged back to rack
    if (drag.source === 'board' && droppedOnRack) {
      this._hideGhostImmediate();
      this._removePendingTile(drag.fromRow, drag.fromCol, clientX, clientY);
      return;
    }

    // 2b. Rack tile reordered and released in the rack zone -> snap cleanly with no bounce-back flash
    if (drag.source === 'rack' && droppedOnRack) {
      this._hideGhostImmediate();
      this._liveReorderRack(drag.tile.id, clientX, clientY);
      this.onTileSound?.('select');
      this.renderRack();
      this.onRackReorder?.(this.myRack);
      return;
    }

    // 3. Invalid drop -> spring fly-back animation
    if (drag.source === 'rack') {
      const el = this.rackEl.querySelector(`.rack-tile[data-tile-id="${drag.tile.id}"]`);
      const r = el?.getBoundingClientRect();
      this._animateGhostBack(
        r ? r.left + r.width / 2 : drag.originX,
        r ? r.top + r.height / 2 : drag.originY
      );
      this.renderRack();
    } else {
      const cellRect = this.cellEls[drag.fromRow][drag.fromCol].getBoundingClientRect();
      this._animateGhostBack(
        cellRect.left + cellRect.width / 2,
        cellRect.top + cellRect.height / 2
      );
      this.renderBoard();
    }
  }

  _isRackVertical() {
    try {
      return typeof getComputedStyle === 'function' && getComputedStyle(this.rackEl).flexDirection === 'column';
    } catch {
      return false;
    }
  }

  _liveReorderRack(tileId, clientX, clientY = null) {
    const els = [...this.rackEl.querySelectorAll('.rack-tile')];
    if (els.length < 2) return;

    const pendingIds = new Set(this.pending.map((p) => p.tile.id));
    const visibleTiles = this.myRack.filter((t) => !pendingIds.has(t.id));
    const fromIdx = visibleTiles.findIndex((t) => t.id === tileId);
    if (fromIdx === -1) return;

    const vertical = this._isRackVertical() && clientY !== null;
    let targetIdx = visibleTiles.length - 1;
    for (let i = 0; i < els.length; i++) {
      const r = els[i].getBoundingClientRect();
      if (vertical ? clientY < r.top + r.height / 2 : clientX < r.left + r.width / 2) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === fromIdx) return;

    const [moved] = visibleTiles.splice(fromIdx, 1);
    visibleTiles.splice(targetIdx, 0, moved);
    const placedTiles = this.myRack.filter((t) => pendingIds.has(t.id));
    this.myRack = [...visibleTiles, ...placedTiles];
    this.renderRack({ flip: true });
    this.onRackReorder?.(this.myRack);
  }

  // ==================== TAP INTERACTIONS ====================

  _handleRackTileTap(tile) {
    if (this.cursor && !this._isOccupied(this.cursor.row, this.cursor.col)) {
      this._placeTileAt(tile, this.cursor.row, this.cursor.col, true);
      return;
    }

    if (this.selectedRackTileId === tile.id) {
      this.selectedRackTileId = null;
    } else {
      this.selectedRackTileId = tile.id;
      this.onTileSound?.('select');
    }
    this.renderRack();
  }

  _handlePendingBoardTileTap(tile, row, col) {
    if (tile.isBlank) {
      this.onRequestBlankLetter?.(tile, {
        canReturn: true,
        onPick: (letter) => {
          const item = this._pendingAt(row, col);
          if (item) {
            item.tile = { ...item.tile, assignedLetter: letter };
            this.renderBoard();
            this.onPendingChange?.(this.pending);
          }
        },
        onReturn: () => this._removePendingTile(row, col),
      });
      return;
    }
    this._removePendingTile(row, col);
  }

  _handleBoardCellTap(row, col, clientX, clientY) {
    if (this.selectedRackTileId !== null && !this._isOccupied(row, col)) {
      const tile = this.myRack.find((t) => t.id === this.selectedRackTileId);
      if (tile) {
        this.selectedRackTileId = null;
        this._placeTileAt(tile, row, col, false);
        return;
      }
    }

    // Tapping a committed board tile always opens word definition (never hijacked by double-tap zoom)
    if (this.board && this.board[row][col] !== null) {
      this.lastTap.time = 0;
      if (this.cursor) {
        this.cursor = null;
        this.renderBoard();
      }
      this.onInspectCell?.(row, col);
      return;
    }

    const now = Date.now();
    const isDoubleTap =
      now - this.lastTap.time < 270 &&
      Math.hypot(clientX - this.lastTap.x, clientY - this.lastTap.y) < 30;
    this.lastTap = { time: now, x: clientX, y: clientY };

    if (isDoubleTap) {
      this.lastTap.time = 0;
      this._autoZoomedForCursor = false;
      if (this.cursor) {
        this.cursor = null;
        this.renderBoard();
      }
      if (this.scale >= 1.35) {
        this.resetZoom(true);
      } else {
        this._zoomAt(ZOOM_2X, clientX, clientY, true);
      }
      return;
    }

    if (!this._isOccupied(row, col)) {
      if (this.cursor && this.cursor.row === row && this.cursor.col === col) {
        if (this.cursor.dir === 'H') {
          this.cursor = { row, col, dir: 'V' };
        } else {
          this.cursor = null;
          if (this._autoZoomedForCursor && this.pending.length === 0) {
            this.resetZoom(true);
          }
        }
      } else {
        this.cursor = { row, col, dir: 'H' };
        // Gentle tap-to-type auto-zoom on narrow screens when zoomed out at 1x
        if (this.scale < 1.25 && this.boardSize < 460) {
          this._zoomAt(1.65, clientX, clientY, true);
          this._autoZoomedForCursor = true;
        }
      }
      this.renderBoard();
    } else {
      this.cursor = null;
      if (this._autoZoomedForCursor && this.pending.length === 0) {
        this.resetZoom(true);
      }
      this.renderBoard();
    }
  }

  _advanceCursor(fromRow, fromCol, dir) {
    let r = fromRow;
    let c = fromCol;
    while (true) {
      if (dir === 'H') c++;
      else r++;
      if (r >= BOARD_SIZE || c >= BOARD_SIZE) {
        this.cursor = null;
        return;
      }
      if (!this._isOccupied(r, c)) {
        this.cursor = { row: r, col: c, dir };
        return;
      }
    }
  }

  _placeTileAt(tile, row, col, advanceCursor) {
    const commit = (placedTile) => {
      // Re-verify cell and rack ownership in case an incoming sync arrived while blank modal was open
      if (this._isOccupied(row, col)) return;
      if (!this.myRack.some((t) => t.id === placedTile.id)) return;
      if (this.pending.some((p) => p.tile.id === placedTile.id)) return;
      this.pending.push({ row, col, tile: placedTile });
      if (advanceCursor && this.cursor) {
        this._advanceCursor(row, col, this.cursor.dir);
      }
      this.onTileSound?.('place', this.pending.length);
      this.renderBoard();
      const placedEl = this.cellEls[row]?.[col]?.querySelector('.board-tile.is-pending');
      if (placedEl) {
        placedEl.classList.remove('just-placed');
        void placedEl.offsetWidth;
        placedEl.classList.add('just-placed');
      }
      this.renderRack();
      this.onPendingChange?.(this.pending);
    };

    if (tile.isBlank && !tile.assignedLetter) {
      this.onRequestBlankLetter?.(tile, {
        canReturn: false,
        onPick: (letter) => commit({ ...tile, assignedLetter: letter }),
        onCancel: () => {
          this.renderBoard();
          this.renderRack();
        },
      });
    } else {
      commit({ ...tile });
    }
  }

  /** Take back the most recently placed tile; the typing cursor returns to its square. */
  undoLastPending() {
    const last = this.pending[this.pending.length - 1];
    if (!last) return false;
    if (this.cursor) this.cursor = { row: last.row, col: last.col, dir: this.cursor.dir };
    this._removePendingTile(last.row, last.col);
    return true;
  }

  _removePendingTile(row, col, dropClientX = null, dropClientY = null) {
    const idx = this.pending.findIndex((p) => p.row === row && p.col === col);
    if (idx === -1) return;
    const removed = this.pending.splice(idx, 1)[0];
    this.onTileSound?.('remove');
    this.renderBoard();
    this.renderRack();
    if (dropClientX !== null) {
      this._liveReorderRack(removed.tile.id, dropClientX, dropClientY);
    }
    this.onPendingChange?.(this.pending);
  }

  _onKeyDown(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
    if (this.viewportEl.closest('.hidden')) return;
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return;

    if (e.key === 'Backspace' && this.pending.length > 0) {
      e.preventDefault();
      this.undoLastPending();
      return;
    }

    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const cur = this.cursor || { row: 7, col: 7, dir: 'H' };
      const dr = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      const dc = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      const nr = Math.max(0, Math.min(BOARD_SIZE - 1, cur.row + dr));
      const nc = Math.max(0, Math.min(BOARD_SIZE - 1, cur.col + dc));
      this.cursor = { row: nr, col: nc, dir: dr !== 0 ? 'V' : 'H' };
      this.renderBoard();
      return;
    }

    if (/^[a-zA-Z]$/.test(e.key) && this.cursor && !this._isOccupied(this.cursor.row, this.cursor.col)) {
      const ch = e.key.toUpperCase();
      const avail = this._getAvailableRackTiles();
      const exact = avail.find((t) => !t.isBlank && t.letter === ch);
      const blank = !exact ? avail.find((t) => t.isBlank) : null;
      const picked = exact || blank;
      if (picked) {
        e.preventDefault();
        const tileToPlace = picked.isBlank ? { ...picked, assignedLetter: ch } : picked;
        this._placeTileAt(tileToPlace, this.cursor.row, this.cursor.col, true);
      }
    }
  }
}

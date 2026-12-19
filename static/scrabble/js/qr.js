// Spec-compliant QR Code SVG generator (Byte mode, ECC Level L, Versions 1-12)
// Handles payloads up to 367 UTF-8 bytes cleanly with zero external dependencies.

const VERSION_SPECS = [
  null,
  { size: 21, totalBytes: 26, ecBytes: 7, dataBytes: 19, groups: [[1, 19]], align: [] },
  { size: 25, totalBytes: 44, ecBytes: 10, dataBytes: 34, groups: [[1, 34]], align: [6, 18] },
  { size: 29, totalBytes: 70, ecBytes: 15, dataBytes: 55, groups: [[1, 55]], align: [6, 22] },
  { size: 33, totalBytes: 100, ecBytes: 20, dataBytes: 80, groups: [[1, 80]], align: [6, 26] },
  { size: 37, totalBytes: 134, ecBytes: 26, dataBytes: 108, groups: [[1, 108]], align: [6, 30] },
  { size: 41, totalBytes: 172, ecBytes: 18, dataBytes: 136, groups: [[2, 68]], align: [6, 34] },
  { size: 45, totalBytes: 196, ecBytes: 20, dataBytes: 156, groups: [[2, 78]], align: [6, 22, 38] },
  { size: 49, totalBytes: 242, ecBytes: 24, dataBytes: 194, groups: [[2, 97]], align: [6, 24, 42] },
  { size: 53, totalBytes: 292, ecBytes: 30, dataBytes: 232, groups: [[2, 116]], align: [6, 26, 46] },
  { size: 57, totalBytes: 346, ecBytes: 18, dataBytes: 274, groups: [[2, 68], [2, 69]], align: [6, 28, 50] },
  { size: 61, totalBytes: 404, ecBytes: 20, dataBytes: 324, groups: [[4, 81]], align: [6, 30, 54] },
  { size: 65, totalBytes: 466, ecBytes: 24, dataBytes: 370, groups: [[2, 92], [2, 93]], align: [6, 32, 58] },
];

// GF(256) tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function encodeDataCodewords(bytes, version, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  // Byte mode indicator (0100) + character count (8 bits for v1-9, 16 bits for v10+)
  pushBits(0b0100, 4);
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);

  const capacityBits = spec.dataBytes * 8;
  const term = Math.min(4, capacityBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(spec.dataBytes);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    out[i] = byte;
  }
  let idx = bits.length / 8;
  let toggle = true;
  while (idx < spec.dataBytes) {
    out[idx++] = toggle ? 0xec : 0x11;
    toggle = !toggle;
  }

  // Split into RS blocks according to spec.groups and interleave
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;
  for (const [count, blockLen] of spec.groups) {
    maxDataLen = Math.max(maxDataLen, blockLen);
    for (let b = 0; b < count; b++) {
      const slice = out.subarray(offset, offset + blockLen);
      offset += blockLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, spec.ecBytes));
    }
  }

  const full = new Uint8Array(spec.totalBytes);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) full[pos++] = blk[i];
    }
  }
  for (let i = 0; i < spec.ecBytes; i++) {
    for (const ec of ecBlocks) {
      full[pos++] = ec[i];
    }
  }
  return full;
}

function computeFormatBits(mask) {
  // ECC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let runH = 1;
    let runV = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) runH++;
      else {
        if (runH >= 5) score += 3 + (runH - 5);
        runH = 1;
      }
      if (grid[c][r] === grid[c - 1][r]) runV++;
      else {
        if (runV >= 5) score += 3 + (runV - 5);
        runV = 1;
      }
    }
    if (runH >= 5) score += 3 + (runH - 5);
    if (runV >= 5) score += 3 + (runV - 5);
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  return score;
}

export function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (version < VERSION_SPECS.length) {
    const overhead = version >= 10 ? 3 : 2;
    if (bytes.length <= VERSION_SPECS[version].dataBytes - overhead) break;
    version++;
  }
  if (version >= VERSION_SPECS.length) {
    throw new Error('Text too long for compact QR encoder');
  }

  const spec = VERSION_SPECS[version];
  const n = spec.size;
  const codewords = encodeDataCodewords(bytes, version, spec);

  const isFunc = Array.from({ length: n }, () => Array(n).fill(false));
  const base = Array.from({ length: n }, () => Array(n).fill(0));

  const setFunc = (r, c, val) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    base[r][c] = val ? 1 : 0;
    isFunc[r][c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns (all pairs except those overlapping the 3 finders)
  if (spec.align.length >= 2) {
    const last = spec.align.length - 1;
    for (let i = 0; i < spec.align.length; i++) {
      for (let j = 0; j < spec.align.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
        const ar = spec.align[i];
        const ac = spec.align[j];
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(ar + dr, ac + dc, dist !== 1);
          }
        }
      }
    }
  }

  // Dark module & reserve format info strips
  setFunc(n - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, false);
    setFunc(n - 1 - i, 8, false);
  }

  // Version information blocks for Version 7+
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const r = Math.floor(i / 3);
      const c = n - 11 + (i % 3);
      setFunc(r, c, bit);
      setFunc(c, r, bit);
    }
  }

  // Place data bits in upward/downward zig-zag columns
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((n - 1 - right) >> 1) % 2 === 0;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
        }
        bitIdx++;
        base[r][c] = bit;
      }
    }
  }

  const applyFormat = (grid, mask) => {
    const fmt = computeFormatBits(mask);
    const coords1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> (14 - i)) & 1;
      const [r, c] = coords1[i];
      grid[r][c] = bit;
    }
    for (let i = 0; i < 7; i++) {
      grid[n - 1 - i][8] = (fmt >> (14 - i)) & 1;
    }
    for (let i = 7; i < 15; i++) {
      grid[8][n - 15 + i] = (fmt >> (14 - i)) & 1;
    }
  };

  let bestGrid = null;
  let bestScore = Infinity;

  for (let mask = 0; mask < 8; mask++) {
    const fn = MASK_FNS[mask];
    const grid = base.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : val ^ (fn(r, c) ? 1 : 0)))
    );
    applyFormat(grid, mask);
    const s = penaltyScore(grid);
    if (s < bestScore) {
      bestScore = s;
      bestGrid = grid;
    }
  }

  return bestGrid;
}

export function renderQrSvg(text, { size = 180, quietZone = 3 } = {}) {
  const matrix = generateQrMatrix(text);
  const n = matrix.length;
  const total = n + quietZone * 2;
  const rects = [];

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        rects.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="Room QR Code"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${rects.join('')}" fill="#1a1714"/></svg>`;
}

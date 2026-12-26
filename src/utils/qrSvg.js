import { HttpError } from "./httpError.js";

/**
 * Pure-JS, zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, ECC Level M, Versions 1..10).
 * Converts any UTF-8 string (up to ~213 bytes) into a boolean matrix, crisp SVG, or SVG data URI.
 */

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const res = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j += 1) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

// Version specs for ECC Level M (Versions 1..10):
// [totalDataCodewords, eccPerBlock, group1Blocks, group1Data, group2Blocks, group2Data, alignCoords]
const VERSION_SPECS_M = [
  null,
  [16, 10, 1, 16, 0, 0, []],
  [28, 16, 1, 28, 0, 0, [6, 18]],
  [44, 26, 1, 44, 0, 0, [6, 22]],
  [64, 18, 2, 32, 0, 0, [6, 26]],
  [86, 24, 2, 43, 0, 0, [6, 30]],
  [108, 16, 4, 27, 0, 0, [6, 34]],
  [124, 18, 4, 31, 0, 0, [6, 22, 38]],
  [154, 22, 2, 38, 2, 39, [6, 24, 42]],
  [182, 22, 3, 36, 2, 37, [6, 26, 46]],
  [216, 26, 4, 43, 1, 44, [6, 28, 50]],
];

function selectVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS_M.length; v += 1) {
    const capBytes = VERSION_SPECS_M[v][0] - (v <= 9 ? 2 : 3);
    if (byteLen <= capBytes) return v;
  }
  throw new HttpError(400, "QR payload is too long (maximum ~213 bytes)");
}

function encodeDataCodewords(bytes, version) {
  const [totalData] = VERSION_SPECS_M[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }

  let padIdx = 0;
  while (codewords.length < totalData) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx += 1;
  }
  return Uint8Array.from(codewords);
}

function interleaveBlocks(dataCodewords, version) {
  const [, eccLen, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_SPECS_M[version];
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i += 1) {
    const block = dataCodewords.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, eccLen));
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const block = dataCodewords.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, eccLen));
  }

  const out = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) out.push(block[col]);
    }
  }
  for (let col = 0; col < eccLen; col += 1) {
    for (const block of eccBlocks) {
      out.push(block[col]);
    }
  }
  return out;
}

function createMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));
  return { size, modules, isFunction };
}

function setFunctionModule(grid, r, c, val) {
  grid.modules[r][c] = val ? 1 : 0;
  grid.isFunction[r][c] = 1;
}

function drawFinderPattern(grid, topR, leftC) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = topR + dr;
      const c = leftC + dc;
      if (r < 0 || r >= grid.size || c < 0 || c >= grid.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const inBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setFunctionModule(grid, r, c, inOuter && (inBorder || inCenter));
    }
  }
}

function drawAlignmentPattern(grid, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunctionModule(grid, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function drawFunctionPatterns(grid, version) {
  const { size } = grid;
  drawFinderPattern(grid, 0, 0);
  drawFinderPattern(grid, 0, size - 7);
  drawFinderPattern(grid, size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    setFunctionModule(grid, 6, i, i % 2 === 0);
    setFunctionModule(grid, i, 6, i % 2 === 0);
  }

  const align = VERSION_SPECS_M[version][6];
  for (const r of align) {
    for (const c of align) {
      const overlapsFinder =
        (r <= 8 && c <= 8) ||
        (r <= 8 && c >= size - 9) ||
        (r >= size - 9 && c <= 8);
      if (!overlapsFinder) drawAlignmentPattern(grid, r, c);
    }
  }

  // Dark module
  setFunctionModule(grid, 4 * version + 9, 8, true);

  // Reserve format info & version info cells
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      setFunctionModule(grid, 8, i, false);
      setFunctionModule(grid, i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunctionModule(grid, 8, i, false);
    setFunctionModule(grid, i, 8, false);
  }

  if (version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        setFunctionModule(grid, i, size - 11 + j, false);
        setFunctionModule(grid, size - 11 + j, i, false);
      }
    }
  }
}

function drawDataBits(grid, codewords) {
  const { size, modules, isFunction } = grid;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunction[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
  }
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

function applyMask(grid, maskId) {
  const fn = MASK_FNS[maskId];
  for (let r = 0; r < grid.size; r += 1) {
    for (let c = 0; c < grid.size; c += 1) {
      if (!grid.isFunction[r][c] && fn(r, c)) {
        grid.modules[r][c] ^= 1;
      }
    }
  }
}

function drawFormatBits(grid, maskId) {
  // ECC M = 00 -> 5-bit data = maskId
  let rem = maskId << 10;
  const poly = 0x537;
  for (let i = 4; i >= 0; i -= 1) {
    if ((rem >>> (i + 10)) & 1) rem ^= poly << i;
  }
  const bits = ((maskId << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) setFunctionModule(grid, 8, i, (bits >>> i) & 1);
  setFunctionModule(grid, 8, 7, (bits >>> 6) & 1);
  setFunctionModule(grid, 8, 8, (bits >>> 7) & 1);
  setFunctionModule(grid, 7, 8, (bits >>> 8) & 1);
  for (let i = 9; i < 15; i += 1) setFunctionModule(grid, 14 - i, 8, (bits >>> i) & 1);

  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(grid, grid.size - 1 - i, 8, (bits >>> i) & 1);
  }
  for (let i = 8; i < 15; i += 1) {
    setFunctionModule(grid, 8, grid.size - 15 + i, (bits >>> i) & 1);
  }
}

function drawVersionBits(grid, version) {
  if (version < 7) return;
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 5; i >= 0; i -= 1) {
    if ((rem >>> (i + 12)) & 1) rem ^= poly << i;
  }
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i += 1) {
    const bit = (bits >>> i) & 1;
    const a = grid.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(grid, a, b, bit);
    setFunctionModule(grid, b, a, bit);
  }
}

function penaltyScore(grid) {
  const { size, modules } = grid;
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules in row or column
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        score += 3;
      }
    }
  }

  // Rule 4: dark module ratio
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) darkCount += modules[r][c];
  }
  const percent = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

/**
 * Generates a QR code boolean matrix (size x size) from a UTF-8 string.
 * @param {string} text
 * @returns {boolean[][]}
 */
export function generateQrMatrix(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new HttpError(400, "QR text must be a non-empty string");
  }

  const bytes = Buffer.from(text, "utf8");
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const data = encodeDataCodewords(bytes, version);
  const interleaved = interleaveBlocks(data, version);

  let bestGrid = null;
  let bestScore = Infinity;

  for (let maskId = 0; maskId < 8; maskId += 1) {
    const grid = createMatrix(size);
    drawFunctionPatterns(grid, version);
    drawDataBits(grid, interleaved);
    applyMask(grid, maskId);
    drawFormatBits(grid, maskId);
    drawVersionBits(grid, version);

    const score = penaltyScore(grid);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = grid;
    }
  }

  return bestGrid.modules.map((row) => Array.from(row, (v) => v === 1));
}

/**
 * Converts a QR string into a crisp, scalable SVG image string.
 * @param {string} text
 * @param {{ size?: number, margin?: number, darkColor?: string, lightColor?: string }} [options]
 * @returns {string}
 */
export function renderQrSvg(
  text,
  { size = 256, margin = 4, darkColor = "#000000", lightColor = "#ffffff" } = {}
) {
  const matrix = generateQrMatrix(text);
  const modulesCount = matrix.length;
  const totalUnits = modulesCount + margin * 2;

  const paths = [];
  for (let r = 0; r < modulesCount; r += 1) {
    for (let c = 0; c < modulesCount; c += 1) {
      if (matrix[r][c]) {
        paths.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalUnits} ${totalUnits}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR Code">`,
    `<rect width="${totalUnits}" height="${totalUnits}" fill="${lightColor}"/>`,
    `<path d="${paths.join("")}" fill="${darkColor}"/>`,
    `</svg>`,
  ].join("");
}

/**
 * Converts a QR string into an SVG data URI (`data:image/svg+xml;base64,...`).
 * @param {string} text
 * @param {{ size?: number, margin?: number, darkColor?: string, lightColor?: string }} [options]
 * @returns {string}
 */
export function renderQrSvgDataUri(text, options) {
  const svg = renderQrSvg(text, options);
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

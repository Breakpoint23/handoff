/**
 * Zero-dependency ISO/IEC 18004 QR Code (Byte mode, EC Level M, Versions 1-10)
 * SVG renderer for TOTP otpauth:// enrollment URIs.
 */

// GF(256) lookup tables using primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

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
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ISO/IEC 18004 EC Level M parameters for Versions 1 through 10
const VERSION_SPEC_M = {
  1: { totalCodewords: 26, dataCodewords: 16, ecPerBlock: 10, blocks: [[1, 16]], align: [] },
  2: { totalCodewords: 44, dataCodewords: 28, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18] },
  3: { totalCodewords: 70, dataCodewords: 44, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22] },
  4: { totalCodewords: 100, dataCodewords: 64, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26] },
  5: { totalCodewords: 134, dataCodewords: 86, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30] },
  6: { totalCodewords: 172, dataCodewords: 108, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34] },
  7: { totalCodewords: 196, dataCodewords: 124, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38] },
  8: {
    totalCodewords: 242,
    dataCodewords: 154,
    ecPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    align: [6, 24, 42],
  },
  9: {
    totalCodewords: 292,
    dataCodewords: 182,
    ecPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    align: [6, 26, 46],
  },
  10: {
    totalCodewords: 346,
    dataCodewords: 216,
    ecPerBlock: 26,
    blocks: [
      [4, 43],
      [1, 44],
    ],
    align: [6, 28, 50],
  },
};

function chooseVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const spec = VERSION_SPEC_M[v];
    const countBits = v <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + countBits + byteLength * 8;
    if (totalBitsNeeded <= spec.dataCodewords * 8) {
      return v;
    }
  }
  throw new Error(`QR payload too large (${byteLength} bytes; max supported is 213 bytes).`);
}

function encodeDataCodewords(bytes, version) {
  const spec = VERSION_SPEC_M[version];
  const bits = [];
  const pushBits = (value, length) => {
    for (let i = length - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // Payload bytes
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = spec.dataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, maxBits - bits.length);
  pushBits(0, terminatorLen);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | bits[i + j];
    }
    codewords.push(byte);
  }

  // Pad codewords alternating 0xEC and 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.dataCodewords) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  return codewords;
}

function interleaveCodewords(dataCodewords, version) {
  const spec = VERSION_SPEC_M[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (const [blockCount, dataLen] of spec.blocks) {
    for (let i = 0; i < blockCount; i++) {
      const slice = dataCodewords.slice(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
    }
  }

  const result = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      result.push(ec[i]);
    }
  }
  return result;
}

function computeFormatBits(maskPattern) {
  // EC Level M = 0b00
  const data = (0b00 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= gen << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const gen = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= gen << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createEmptyGrid(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { modules, reserved };
}

function placeFinderPattern(modules, reserved, size, top, left) {
  for (let dr = -1; dr <= 7; dr++) {
    const r = top + dr;
    if (r < 0 || r >= size) continue;
    for (let dc = -1; dc <= 7; dc++) {
      const c = left + dc;
      if (c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const isDark =
        inOuter &&
        (dr === 0 ||
          dr === 6 ||
          dc === 0 ||
          dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      modules[r][c] = isDark ? 1 : 0;
      reserved[r][c] = 1;
    }
  }
}

function placeAlignmentPattern(modules, reserved, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      modules[centerR + dr][centerC + dc] = dist === 0 || dist === 2 ? 1 : 0;
      reserved[centerR + dr][centerC + dc] = 1;
    }
  }
}

function placeFunctionPatterns(modules, reserved, version) {
  const size = modules.length;

  // 3 Finder patterns + separators
  placeFinderPattern(modules, reserved, size, 0, 0);
  placeFinderPattern(modules, reserved, size, 0, size - 7);
  placeFinderPattern(modules, reserved, size, size - 7, 0);

  // Alignment patterns (place before timing patterns; skip only the 3 finder corners)
  const centers = VERSION_SPEC_M[version].align;
  const lastIdx = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isFinderCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === lastIdx) ||
        (i === lastIdx && j === 0);
      if (isFinderCorner) continue;
      placeAlignmentPattern(modules, reserved, centers[i], centers[j]);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const bit = i % 2 === 0 ? 1 : 0;
    if (!reserved[6][i]) {
      modules[6][i] = bit;
      reserved[6][i] = 1;
    }
    if (!reserved[i][6]) {
      modules[i][6] = bit;
      reserved[i][6] = 1;
    }
  }

  // Reserve format info strips
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = size - 8; i < size; i++) {
    reserved[8][i] = 1;
  }
  for (let i = size - 7; i < size; i++) {
    reserved[i][8] = 1;
  }

  // Dark module
  modules[4 * version + 9][8] = 1;
  reserved[4 * version + 9][8] = 1;

  // Version info blocks (versions >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      modules[a][b] = bit;
      reserved[a][b] = 1;
      modules[b][a] = bit;
      reserved[b][a] = 1;
    }
  }
}

function placeFormatInfo(modules, maskPattern) {
  const size = modules.length;
  const bits = computeFormatBits(maskPattern);

  // Copy 1: top-left
  const row8Cols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < row8Cols.length; i++) {
    modules[8][row8Cols[i]] = (bits >>> (14 - i)) & 1;
  }
  const col8Rows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < col8Rows.length; i++) {
    modules[col8Rows[i]][8] = (bits >>> (6 - i)) & 1;
  }

  // Copy 2: bottom-left and top-right
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i][8] = (bits >>> (14 - i)) & 1;
  }
  for (let i = 0; i < 8; i++) {
    modules[8][size - 8 + i] = (bits >>> (7 - i)) & 1;
  }
}

function placeDataBits(modules, reserved, codewords) {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[row][c]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        modules[row][c] = bit;
      }
    }
    upward = !upward;
  }
}

function shouldFlipMask(maskPattern, r, c) {
  switch (maskPattern) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(baseModules, reserved, maskPattern) {
  const size = baseModules.length;
  const out = Array.from({ length: size }, (_, r) => {
    const row = new Uint8Array(size);
    for (let c = 0; c < size; c++) {
      const val = baseModules[r][c];
      row[c] = !reserved[r][c] && shouldFlipMask(maskPattern, r, c) ? val ^ 1 : val;
    }
    return row;
  });
  placeFormatInfo(out, maskPattern);
  return out;
}

function evaluatePenalty(modules) {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in rows/cols
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      let matchA = true;
      let matchB = true;
      for (let k = 0; k < 11; k++) {
        if (modules[r][c + k] !== patA[k]) matchA = false;
        if (modules[r][c + k] !== patB[k]) matchB = false;
      }
      if (matchA) penalty += 40;
      if (matchB) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      let matchA = true;
      let matchB = true;
      for (let k = 0; k < 11; k++) {
        if (modules[r + k][c] !== patA[k]) matchA = false;
        if (modules[r + k][c] !== patB[k]) matchB = false;
      }
      if (matchA) penalty += 40;
      if (matchB) penalty += 40;
    }
  }

  // Rule 4: balance of dark modules
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      dark += modules[r][c];
    }
  }
  const pct = (dark * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export function generateQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  if (bytes.length === 0) {
    throw new Error('QR content must be non-empty.');
  }
  const version = chooseVersion(bytes.length);
  const size = version * 4 + 17;
  const dataCodewords = encodeDataCodewords(bytes, version);
  const finalCodewords = interleaveCodewords(dataCodewords, version);

  const { modules, reserved } = createEmptyGrid(size);
  placeFunctionPatterns(modules, reserved, version);
  placeDataBits(modules, reserved, finalCodewords);

  let bestMask = 0;
  let bestModules = null;
  let bestPenalty = Infinity;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(modules, reserved, mask);
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version,
    size,
    mask: bestMask,
    modules: bestModules,
  };
}

export function renderQrSvg(
  text,
  { size = 220, margin = 4, darkColor = '#111827', lightColor = '#ffffff' } = {}
) {
  const { modules, size: gridSize } = generateQrMatrix(text);
  const quiet = Math.max(0, Math.floor(Number(margin) || 0));
  const viewSize = gridSize + quiet * 2;
  const pxSize = Math.max(64, Math.floor(Number(size) || 220));

  const pathParts = [];
  for (let r = 0; r < gridSize; r++) {
    for (let c = 0; c < gridSize; c++) {
      if (modules[r][c]) {
        pathParts.push(`M${c + quiet} ${r + quiet}h1v1h-1z`);
      }
    }
  }

  const safeDark = /^#[0-9a-f]{3,8}$/i.test(String(darkColor || '')) ? darkColor : '#111827';
  const safeLight = /^#[0-9a-f]{3,8}$/i.test(String(lightColor || '')) ? lightColor : '#ffffff';

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" ` +
    `width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges" role="img" aria-label="TOTP QR code">` +
    `<rect width="100%" height="100%" fill="${safeLight}"/>` +
    `<path d="${pathParts.join('')}" fill="${safeDark}"/>` +
    `</svg>`
  );
}

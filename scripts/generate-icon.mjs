import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '..', 'apps', 'desktop', 'build');
fs.mkdirSync(outDir, { recursive: true });

/**
 * Generates a crisp 256x256 PNG + valid multi-entry Windows .ico for Hexwright:
 * Translucent obsidian-charcoal glass hexagon with specular top rim and restrained oxblood core.
 */
function renderHexwrightRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const outerR = size * 0.45;
  const innerR = size * 0.28;

  const hexDist = (px, py) => {
    const x = Math.abs(px - cx);
    const y = Math.abs(py - cy);
    return Math.max(x * 0.8660254 + y * 0.5, y);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const d = hexDist(x + 0.5, y + 0.5);
      if (d > outerR) {
        buf[idx] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = 0;
        continue;
      }

      const aa = Math.max(0, Math.min(1, outerR - d));
      const ny = (y - cy) / outerR;
      const nx = (x - cx) / outerR;

      // Base charcoal obsidian glass gradient
      let r = 20 + Math.max(0, -ny) * 26;
      let g = 23 + Math.max(0, -ny) * 28;
      let b = 31 + Math.max(0, -ny) * 34;

      // Specular outer glass bevel
      if (d > outerR - size * 0.032) {
        const rimBoost = ny < 0 ? 70 : 22;
        r += rimBoost;
        g += rimBoost;
        b += rimBoost + 10;
      }

      // Inner luminous oxblood core hexagon
      if (d < innerR) {
        const innerMix = Math.max(0, Math.min(1, innerR - d));
        const oxR = 178 + Math.max(0, -ny) * 34;
        const oxG = 48 + Math.max(0, -ny) * 22;
        const oxB = 68 + Math.max(0, -ny) * 26;
        r = r * (1 - innerMix) + oxR * innerMix;
        g = g * (1 - innerMix) + oxG * innerMix;
        b = b * (1 - innerMix) + oxB * innerMix;
      }

      // Crisp geometric "H" monogram cutout inside core
      const barW = size * 0.048;
      const halfSpan = size * 0.115;
      const halfH = size * 0.14;
      const inLeftBar = Math.abs(x - (cx - halfSpan)) <= barW / 2 && Math.abs(y - cy) <= halfH;
      const inRightBar = Math.abs(x - (cx + halfSpan)) <= barW / 2 && Math.abs(y - cy) <= halfH;
      const inCross = Math.abs(y - cy) <= barW / 2.2 && Math.abs(x - cx) <= halfSpan;
      if (inLeftBar || inRightBar || inCross) {
        r = 248;
        g = 246;
        b = 249;
      }

      // Subtle diagonal glass refraction sheen
      if (ny + nx * 0.4 < -0.15 && d < outerR - size * 0.03) {
        r += 14;
        g += 15;
        b += 20;
      }

      buf[idx] = Math.min(255, Math.max(0, Math.round(r)));
      buf[idx + 1] = Math.min(255, Math.max(0, Math.round(g)));
      buf[idx + 2] = Math.min(255, Math.max(0, Math.round(b)));
      buf[idx + 3] = Math.min(255, Math.max(0, Math.round(aa * 255)));
    }
  }
  return buf;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    rawRows[rowOff] = 0;
    rgba.copy(rawRows, rowOff + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(rawRows, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

// ICO with embedded PNG frames (supported by Windows Vista/7/10/11 and NSIS)
function encodeIco(pngBuffers, sizes) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (let i = 0; i < count; i++) {
    const size = sizes[i];
    const png = pngBuffers[i];
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngBuffers]);
}

const sizes = [256, 128, 64, 48, 32, 16];
const pngs = sizes.map((s) => encodePng(s, s, renderHexwrightRgba(s)));
fs.writeFileSync(path.join(outDir, 'icon.png'), pngs[0]);
fs.writeFileSync(path.join(outDir, 'icon.ico'), encodeIco(pngs, sizes));
console.log('[icon] Generated apps/desktop/build/icon.png and apps/desktop/build/icon.ico');

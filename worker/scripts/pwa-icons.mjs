import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function distToSegmentSq(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  let t = lenSq > 0 ? (wx * vx + wy * vy) / lenSq : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

function roundedRectSdf(x, y, cx, cy, halfSize, radius) {
  const qx = Math.abs(x - cx) - (halfSize - radius);
  const qy = Math.abs(y - cy) - (halfSize - radius);
  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - radius;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function sampleBrandGradient(u, v) {
  const t = Math.max(0, Math.min(1, (u + v - 0.18) / 1.64));
  if (t <= 0.55) {
    const k = t / 0.55;
    return [lerp(0x10, 0x06, k), lerp(0xb9, 0xb6, k), lerp(0x81, 0xd4, k)];
  }
  const k = (t - 0.55) / 0.45;
  return [lerp(0x06, 0x63, k), lerp(0xb6, 0x66, k), lerp(0xd4, 0xf1, k)];
}

// Matches worker/web/favicon.svg pulse polyline in 64x64 viewBox coordinates
const PULSE_PTS = [
  [14, 34],
  [23, 34],
  [28, 21],
  [36, 45],
  [42, 29],
  [46, 34],
  [50, 34],
];

/**
 * Renders a crisp, zero-dependency PNG icon matching QuietPulse's brand SVG.
 */
export function renderBrandPngBuffer(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const strokeHalf = 2.15;
  const aaWidth = 64 / size;

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0; // Filter type 0 (None)
    const vy = ((y + 0.5) / size) * 64;

    for (let x = 0; x < size; x++) {
      const vx = ((x + 0.5) / size) * 64;
      const sdf = roundedRectSdf(vx, vy, 32, 32, 28, 14);
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - sdf / aaWidth));

      const pxOff = rowOffset + 1 + x * 4;
      if (bgAlpha <= 0) {
        raw[pxOff] = 0;
        raw[pxOff + 1] = 0;
        raw[pxOff + 2] = 0;
        raw[pxOff + 3] = 0;
        continue;
      }

      const [gr, gg, gb] = sampleBrandGradient(vx / 64, vy / 64);

      let minDistSq = Infinity;
      for (let i = 0; i + 1 < PULSE_PTS.length; i++) {
        const [ax, ay] = PULSE_PTS[i];
        const [bx, by] = PULSE_PTS[i + 1];
        const dSq = distToSegmentSq(vx, vy, ax, ay, bx, by);
        if (dSq < minDistSq) minDistSq = dSq;
      }
      const lineDist = Math.sqrt(minDistSq) - strokeHalf;
      const strokeMix = Math.max(0, Math.min(1, 0.5 - lineDist / aaWidth));

      raw[pxOff] = Math.round(lerp(gr, 255, strokeMix));
      raw[pxOff + 1] = Math.round(lerp(gg, 255, strokeMix));
      raw[pxOff + 2] = Math.round(lerp(gb, 255, strokeMix));
      raw[pxOff + 3] = Math.round(bgAlpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function emitPwaIconsToDir(outDir) {
  writeFileSync(resolve(outDir, "apple-touch-icon.png"), renderBrandPngBuffer(180));
  writeFileSync(resolve(outDir, "icon-192.png"), renderBrandPngBuffer(192));
  writeFileSync(resolve(outDir, "icon-512.png"), renderBrandPngBuffer(512));
}

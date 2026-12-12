#!/usr/bin/env node
/**
 * Generate the web app icons — the ones a phone asks for when it offers to
 * install ClipForge on the home screen.
 *
 * They are PNGs, and PNGs are binary, so they cannot live in the repository
 * as text. This script draws the same mark as the Android launcher icon and
 * writes the exact files `apps/dashboard/public/manifest.webmanifest` asks
 * for. Run it after a fresh checkout, or whenever the brand changes:
 *
 *   node scripts/generate-pwa-icons.mjs
 *
 * No image library: the PNG encoder below is ~40 lines of zlib and CRC.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'apps/dashboard/public');

/* ---------- a very small PNG encoder ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- the mark ---------- */

const INK = [0x11, 0x18, 0x23, 255];
const SIGNAL = [0xe0, 0x45, 0x1f, 255];

/** Anti-aliased coverage of a rounded rectangle, sampled 3×3 per pixel. */
function roundedRectCoverage(px, py, x0, y0, x1, y1, radius) {
  let hits = 0;
  for (let sy = 0; sy < 3; sy++) {
    for (let sx = 0; sx < 3; sx++) {
      const x = px + (sx + 0.5) / 3;
      const y = py + (sy + 0.5) / 3;
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      const cx = Math.min(Math.max(x, x0 + radius), x1 - radius);
      const cy = Math.min(Math.max(y, y0 + radius), y1 - radius);
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= radius * radius) hits++;
    }
  }
  return hits / 9;
}

/** Coverage of a thick line segment. */
function segmentCoverage(px, py, x0, y0, x1, y1, halfWidth) {
  let hits = 0;
  for (let sy = 0; sy < 3; sy++) {
    for (let sx = 0; sx < 3; sx++) {
      const x = px + (sx + 0.5) / 3;
      const y = py + (sy + 0.5) / 3;
      const dx = x1 - x0;
      const dy = y1 - y0;
      const lenSq = dx * dx + dy * dy;
      let t = lenSq === 0 ? 0 : ((x - x0) * dx + (y - y0) * dy) / lenSq;
      t = Math.max(0, Math.min(1, t));
      const qx = x0 + t * dx;
      const qy = y0 + t * dy;
      const ddx = x - qx;
      const ddy = y - qy;
      if (ddx * ddx + ddy * ddy <= halfWidth * halfWidth) hits++;
    }
  }
  return hits / 9;
}

function blend(dst, offset, colour, alpha) {
  if (alpha <= 0) return;
  const a = Math.min(1, alpha);
  for (let i = 0; i < 3; i++) {
    dst[offset + i] = Math.round(dst[offset + i] * (1 - a) + colour[i] * a);
  }
  dst[offset + 3] = Math.round(dst[offset + 3] * (1 - a) + colour[3] * a);
}

/**
 * The mark: a dark tile with a signal-orange chevron and two nodes — the
 * same shape as docs/assets/logo.svg.
 *
 * `scale` shrinks the mark about the middle; a maskable icon needs it inside
 * the safe circle, so it is drawn smaller on a full-bleed square.
 */
function drawIcon(size, { background = INK, radius = 0.22, scale = 1 } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const u = size / 100;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const cov = roundedRectCoverage(x, y, 0, 0, size, size, size * radius);
      blend(rgba, o, background, cov);
    }
  }

  // The mark lives in a 100×100 space; `scale` pulls it in towards the middle.
  const at = (v) => (50 + (v - 50) * scale) * u;
  const stroke = 4.2 * u * scale;
  const segments = [
    [22, 68, 40, 44],
    [40, 44, 53, 58],
    [53, 58, 76, 28],
  ];
  for (const [ax, ay, bx, by] of segments) {
    const x0 = at(ax);
    const y0 = at(ay);
    const x1 = at(bx);
    const y1 = at(by);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const cov = segmentCoverage(x, y, x0, y0, x1, y1, stroke / 2);
        if (cov > 0) blend(rgba, (y * size + x) * 4, SIGNAL, cov);
      }
    }
  }

  // The two nodes on the chevron.
  for (const [nx, ny] of [
    [40, 44],
    [53, 58],
  ]) {
    const r = 4.6 * u * scale;
    const cx = at(nx);
    const cy = at(ny);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const cov = roundedRectCoverage(x, y, cx - r, cy - r, cx + r, cy + r, r);
        if (cov > 0) blend(rgba, (y * size + x) * 4, SIGNAL, cov);
      }
    }
  }

  return rgba;
}

/* ---------- write the files ---------- */

mkdirSync(out, { recursive: true });

const files = [
  ['icon-192.png', 192, {}],
  ['icon-512.png', 512, {}],
  ['icon-maskable-512.png', 512, { radius: 0, scale: 0.78 }],
  ['apple-touch-icon.png', 180, { radius: 0 }],
];

for (const [name, size, opts] of files) {
  writeFileSync(path.join(out, name), encodePng(size, size, drawIcon(size, opts)));
  console.log('wrote', name, size + '×' + size);
}

#!/usr/bin/env node
/**
 * Generate the Android launcher icons and splash screens.
 *
 * The Capacitor template ships pre-rendered PNGs. Those are binary, so they
 * cannot be committed as text — instead this script draws the ClipForge mark
 * and writes the exact files the Gradle project expects. Run it after a
 * fresh checkout, or whenever the brand colours change.
 *
 *   node scripts/generate-android-icons.mjs
 *
 * No image library: the PNG encoder below is ~40 lines of zlib and CRC.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const res = path.join(root, 'apps/android/android/app/src/main/res');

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
const PAPER = [0xec, 0xef, 0xf4, 255];
const CLEAR = [0, 0, 0, 0];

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
 * Draw the ClipForge mark: a dark rounded tile with a signal-orange
 * chevron and two nodes — the same shape as docs/assets/logo.svg.
 */
function drawIcon(size, { background = INK, radius = 0.22 } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const u = size / 100;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const cov = roundedRectCoverage(x, y, 0, 0, size, size, size * radius);
      blend(rgba, o, background, cov);
    }
  }

  const stroke = 4.2 * u;
  const segments = [
    [22 * u, 68 * u, 40 * u, 44 * u],
    [40 * u, 44 * u, 53 * u, 58 * u],
    [53 * u, 58 * u, 76 * u, 28 * u],
  ];
  for (const [x0, y0, x1, y1] of segments) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const cov = segmentCoverage(x, y, x0, y0, x1, y1, stroke / 2);
        if (cov > 0) blend(rgba, (y * size + x) * 4, SIGNAL, cov);
      }
    }
  }

  // The two nodes on the chevron.
  for (const [nx, ny] of [
    [40 * u, 44 * u],
    [53 * u, 58 * u],
  ]) {
    const r = 4.6 * u;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const cov = roundedRectCoverage(x, y, nx - r, ny - r, nx + r, ny + r, r);
        if (cov > 0) blend(rgba, (y * size + x) * 4, SIGNAL, cov);
      }
    }
  }

  return rgba;
}

/** A plain splash: the mark centred on the ink background. */
function drawSplash(width, height) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = INK[0];
    rgba[i * 4 + 1] = INK[1];
    rgba[i * 4 + 2] = INK[2];
    rgba[i * 4 + 3] = 255;
  }
  const size = Math.round(Math.min(width, height) * 0.32);
  const icon = drawIcon(size);
  const ox = Math.round((width - size) / 2);
  const oy = Math.round((height - size) / 2);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const si = (y * size + x) * 4;
      const alpha = icon[si + 3] / 255;
      if (alpha <= 0) continue;
      const di = ((y + oy) * width + (x + ox)) * 4;
      blend(rgba, di, [255, 255, 255, 255], alpha);
    }
  }
  return rgba;
}

/* ---------- write the files ---------- */

const MIPMAPS = [
  ['mipmap-mdpi', 48],
  ['mipmap-hdpi', 72],
  ['mipmap-xhdpi', 96],
  ['mipmap-xxhdpi', 144],
  ['mipmap-xxxhdpi', 192],
];

let written = 0;

for (const [dir, size] of MIPMAPS) {
  const target = path.join(res, dir);
  mkdirSync(target, { recursive: true });

  const icon = encodePng(size, size, drawIcon(size));
  writeFileSync(path.join(target, 'ic_launcher.png'), icon);
  writeFileSync(path.join(target, 'ic_launcher_round.png'), icon);
  written += 2;

  // The adaptive foreground is the same mark on a transparent tile.
  const fg = encodePng(size, size, drawIcon(size, { background: CLEAR, radius: 0 }));
  writeFileSync(path.join(target, 'ic_launcher_foreground.png'), fg);
  written += 1;

  for (const orientation of ['drawable', 'drawable-land', 'drawable-port']) {
    const splashDir = path.join(res, orientation);
    mkdirSync(splashDir, { recursive: true });
    writeFileSync(path.join(splashDir, 'splash.png'), encodePng(480, 320, drawSplash(480, 320)));
    written += 1;
  }
}

console.log(`generated ${written} Android asset(s) under ${path.relative(root, res)}`);

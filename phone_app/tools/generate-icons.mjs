import { deflateSync } from "node:zlib";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const parent = dirname(here);

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const crcData = Buffer.concat([name, data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(crcData));
  return Buffer.concat([length, crcData, crc]);
}

function insideEllipse(x, y, cx, cy, rx, ry, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const dx = x - cx, dy = y - cy;
  const u = dx * c + dy * s, v = -dx * s + dy * c;
  return (u * u) / (rx * rx) + (v * v) / (ry * ry) <= 1;
}

function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function createPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const scale = size / 512;
  const colors = {
    bg: [20, 61, 42, 255], cream: [232, 242, 215, 255], leaf: [110, 172, 108, 255],
  };
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1); raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const px = (x + .5) / scale, py = (y + .5) / scale;
      let color = colors.bg;
      // Two leaves and a sturdy stalk form a simple sprout mark.
      if (insideEllipse(px, py, 207, 225, 97, 47, -.54) || insideEllipse(px, py, 311, 185, 81, 39, .52)) color = colors.leaf;
      if (distanceToSegment(px, py, 250, 369, 256, 198) < 13) color = colors.cream;
      if (distanceToSegment(px, py, 218, 251, 254, 267) < 7 || distanceToSegment(px, py, 281, 215, 255, 230) < 7) color = colors.cream;
      const at = row + 1 + x * 4; raw[at] = color[0]; raw[at + 1] = color[1]; raw[at + 2] = color[2]; raw[at + 3] = color[3];
    }
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [192, 512]) await writeFile(join(parent, "icons", `greenguard-${size}.png`), createPng(size));
console.log("Created 192px and 512px GreenGuard PNG icons.");

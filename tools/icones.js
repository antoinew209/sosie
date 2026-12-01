// Dessine les icones de l'app (deux cintres decales = un article et son sosie), sans dependance.
// usage : node tools/icones.js   (ecrit icon-180/192/512.png a la racine du depot)
const fs = require("fs"), path = require("path"), zlib = require("zlib");

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, px) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = px(x / size, y / size);
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
// distance d'un point au segment [a,b]
function seg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
// cintre : crochet (arc), tige, triangle
function cintre(x, y, cx, cy, s) {
  const e = 0.028 * s;
  const hx = cx, hy = cy - 0.20 * s;
  const crochet = Math.abs(Math.hypot(x - hx, y - (hy - 0.06 * s)) - 0.06 * s) < e && !(y > hy - 0.06 * s && x < hx);
  const tige = seg(x, y, hx, hy, hx, hy + 0.06 * s) < e;
  const g = seg(x, y, hx, hy + 0.06 * s, cx - 0.30 * s, cy + 0.12 * s) < e;
  const d = seg(x, y, hx, hy + 0.06 * s, cx + 0.30 * s, cy + 0.12 * s) < e;
  const b = seg(x, y, cx - 0.30 * s, cy + 0.12 * s, cx + 0.30 * s, cy + 0.12 * s) < e;
  return crochet || tige || g || d || b;
}
const FOND = [43, 35, 64], BLANC = [255, 255, 255], ROSE = [232, 170, 150];
const px = (x, y) => {
  if (cintre(x, y, 0.57, 0.62, 1.0)) return ROSE;
  if (cintre(x, y, 0.43, 0.52, 1.0)) return BLANC;
  return FOND;
};
const racine = path.join(__dirname, "..");
for (const s of [180, 192, 512]) fs.writeFileSync(path.join(racine, `icon-${s}.png`), png(s, px));
console.log("icones ecrites");

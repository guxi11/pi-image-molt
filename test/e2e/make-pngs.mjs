// Writes N distinct valid 48x48 RGB PNGs (noisy, so they are not tiny) to dir: img1.png ...
import { deflateSync, crc32 } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
const [dir, n] = [process.argv[2], Number(process.argv[3] ?? 5)];
mkdirSync(dir, { recursive: true });
const chunk = (t, d) => { const b = Buffer.alloc(8 + d.length + 4); b.writeUInt32BE(d.length, 0); b.write(t, 4, "latin1"); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)) >>> 0, 8 + d.length); return b; };
for (let i = 1; i <= n; i++) {
	const w = 48, h = 48, raw = Buffer.alloc((w * 3 + 1) * h);
	let s = i * 7919;
	for (let y = 0; y < h; y++) for (let x = 0; x < w * 3; x++) { s = (s * 1103515245 + 12345) & 0x7fffffff; raw[y * (w * 3 + 1) + 1 + x] = (s >> 16) & 255; }
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
	writeFileSync(`${dir}/img${i}.png`, Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

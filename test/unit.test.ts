// Run: node --test test/unit.test.ts   (node >= 22.18, strips types natively)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import imageMolt, { estImageTokens, imageSize, replaceReadImages } from "../src/image-molt.ts";

const png = (tag: string) => Buffer.from(`\x89PNG-fake-${tag}-`.repeat(40), "latin1");
const img = (tag: string) => ({ type: "image", data: png(tag).toString("base64"), mimeType: "image/png" });
const sha = (tag: string) => createHash("sha256").update(png(tag)).digest("hex");
const call = (id: string, path: string) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] });
const result = (id: string, tag: string) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: `Read image file ${tag}.png [image/png]` }, img(tag)] });
const say = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] });
const store = () => join(mkdtempSync(join(tmpdir(), "ip-store-")), "image-molt");

/** user, then n x (assistant call, toolResult with image); optionally a final assistant reply */
function session(n: number, tailReplied = true) {
	const m: any[] = [{ role: "user", content: [{ type: "text", text: "look at all" }], timestamp: 1 }];
	for (let i = 1; i <= n; i++) m.push(call(`c${i}`, `img${i}.png`), result(`c${i}`, `img${i}`));
	if (tailReplied) m.push(say("seen"));
	return m;
}
const pruneOf = (m: any[], s: string) => replaceReadImages(m, s)!;
const blocks = (ms: any[]) => ms.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
const imageCount = (ms: any[]) => blocks(ms).filter((b: any) => b.type === "image").length;
const texts = (ms: any[]) => blocks(ms).filter((b: any) => b.type === "text").map((b: any) => b.text);

test("in-flight image (no assistant after it) is untouched; earlier ones are replaced", () => {
	const out = replaceReadImages(session(5, false), store())!;
	assert.equal(imageCount(out), 1, "only the last, unanswered image stays");
	assert.ok(JSON.stringify(out[10]).includes("base64") === false && imageCount([out[10]]) === 1);
	assert.equal(replaceReadImages(session(1, false), store()), undefined, "nothing to do -> undefined (request untouched)");
	assert.equal(replaceReadImages([{ role: "user", content: [img("u")], timestamp: 1 }], store()), undefined);
});

test("every answered image is replaced at once (no count/batch): path, hash, type, bytes, re-read hint; siblings kept", () => {
	const m = session(5);
	const snapshot = structuredClone(m);
	const out = replaceReadImages(m, store())!;
	assert.deepEqual(m, snapshot, "input not mutated");
	assert.equal(imageCount(out), 0);
	assert.equal(out.length, m.length);
	assert.deepEqual(out.map((x) => x.role), m.map((x) => x.role));
	assert.deepEqual(out.map((x: any) => x.toolCallId), m.map((x: any) => x.toolCallId), "toolCall/toolResult ids and order unchanged");
	const t = texts(out);
	for (let i = 1; i <= 5; i++) {
		assert.ok(t.includes(`Read image file img${i}.png [image/png]`), "read result text kept verbatim");
		const ph = t.find((x) => x.includes(`sha256:${sha(`img${i}`).slice(0, 8)}`))!;
		assert.ok(ph, `placeholder for img${i} carries the hash`);
		assert.equal(ph, `[image omitted: already viewed (sha256:${sha(`img${i}`).slice(0, 8)})]`, "one short line: hash only (fake bytes have no parsable size)");
		assert.ok(ph.length <= 60, `read placeholder is short (${ph.length} chars)`);
		assert.ok(!ph.includes(`img${i}.png`) && !ph.includes("re-read"), "read placeholder does not repeat the path (it is in the toolCall above)");
	}
	assert.ok(!JSON.stringify(out).includes(png("img1").toString("base64")), "old base64 gone from the copy");
});

test("determinism: same history -> byte-identical output, with no state carried between calls", () => {
	const s = store();
	const a = JSON.stringify(replaceReadImages(session(4), s));
	const b = JSON.stringify(replaceReadImages(session(4), s));
	const c = JSON.stringify(replaceReadImages(session(4), store())); // different (empty) store, as after a restart
	assert.equal(a, b);
	assert.equal(a, c);
});

test("prefix stability: over a growing session, the already-replaced part is byte-identical in every later request", () => {
	const s = store();
	let prev: string[] | undefined;
	for (let n = 1; n <= 8; n++) {
		const full = session(n, false); // request n = history so far, ending with the in-flight toolResult
		const out = (replaceReadImages(full, s) ?? full).map((m) => JSON.stringify(m));
		if (prev) {
			// every message that existed in the previous request must be unchanged, EXCEPT the one image that
			// became answered in between (the last toolResult of the previous request), which is allowed to change once.
			const changedAllowed = prev.length - 1; // the previous request's in-flight toolResult
			for (let i = 0; i < prev.length; i++) if (i !== changedAllowed) assert.equal(out[i], prev[i], `request ${n}: message ${i} differs from previous request`);
		}
		prev = out;
	}
});

test("each image is replaced exactly once: the only change between consecutive requests is the newly answered image", () => {
	const s = store();
	const r1 = replaceReadImages(session(3, false), s)!; // img3 in flight
	const r2 = replaceReadImages(session(3, true), s)!; // img3 now answered
	const diff = r1.map((m, i) => (JSON.stringify(m) === JSON.stringify(r2[i]) ? -1 : i)).filter((i) => i >= 0);
	assert.deepEqual(diff, [6], "only the img3 toolResult changes");
});

test("user image without a path is persisted first (content-addressed, 0700/0600) and referenced", () => {
	const s = store();
	const m: any[] = [{ role: "user", content: [{ type: "text", text: "see" }, img("u")], timestamp: 42 }, say("ok"), { role: "user", content: [{ type: "text", text: "next" }], timestamp: 43 }];
	const out = replaceReadImages(m, s)!;
	assert.equal(imageCount(out), 0);
	const file = join(s, `${sha("u").slice(0, 32)}.png`);
	assert.ok(readFileSync(file).equals(png("u")), "stored bytes == image bytes");
	assert.equal(statSync(s).mode & 0o777, 0o700);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const ph = texts(out).find((t) => t.includes("sha256:"))!;
	assert.equal(ph, `[image omitted: already viewed (sha256:${sha("u").slice(0, 8)}). re-read: ${JSON.stringify(file)}]`);
	// dedup: same bytes again -> same file, file not rewritten
	const mtime = statSync(file).mtimeMs;
	const again = replaceReadImages([{ role: "user", content: [img("u")], timestamp: 99 }, say("x"), { role: "user", content: [], timestamp: 100 }], s)!;
	assert.equal(statSync(file).mtimeMs, mtime);
	assert.ok(texts(again).join("").includes(file));
});

test("persist failure keeps the image (never replaced without a secured copy)", () => {
	const dir = mkdtempSync(join(tmpdir(), "ip-bad-"));
	const blocker = join(dir, "not-a-dir");
	writeFileSync(blocker, "x"); // store path is a file -> mkdir fails
	const m: any[] = [{ role: "user", content: [img("u")], timestamp: 1 }, say("ok"), { role: "user", content: [], timestamp: 2 }];
	assert.equal(replaceReadImages(m, blocker), undefined, "nothing replaced, request untouched");
	// a read image does not need the store, so it is still replaced when another image failed to persist
	const mixed: any[] = [{ role: "user", content: [img("u")], timestamp: 1 }, call("c1", "a.png"), result("c1", "a"), say("ok")];
	const out = replaceReadImages(mixed, blocker)!;
	assert.equal(imageCount(out), 1, "user image kept");
	assert.ok(texts(out).some((t) => t.includes("already viewed") && !t.includes("re-read")), "read image replaced");
});

test("image from a tool other than read, with no path, is also stored", () => {
	const s = store();
	const m: any[] = [{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "screenshot", arguments: {} }] }, { role: "toolResult", toolCallId: "t1", toolName: "screenshot", content: [img("shot")] }, say("ok")];
	const out = replaceReadImages(m, s)!;
	assert.equal(imageCount(out), 0);
	assert.ok(readFileSync(join(s, `${sha("shot").slice(0, 32)}.png`)).equals(png("shot")));
});

// --- `pi @file` attachments: pi writes <file name="ABS"></file> into the user text next to the image block ---
const attach = (paths: string[], extra: any[] = [], tail = "describe them") => ({
	role: "user",
	content: [{ type: "text", text: `${paths.map((p) => `<file name="${p}"></file>\n`).join("")}${tail}` }, ...extra],
	timestamp: 5,
});

test("@file attachment: placeholder points at the original path, nothing is stored", () => {
	const s = store();
	const m: any[] = [attach(["/data/a.png"], [img("a")]), say("ok"), { role: "user", content: [], timestamp: 6 }];
	const out = pruneOf(m, s);
	assert.equal(imageCount(out), 0);
	const ph = texts(out).find((t) => t.includes("sha256:"))!;
	assert.equal(ph, `[image omitted: already viewed (sha256:${sha("a").slice(0, 8)}). re-read: "/data/a.png"]`);
	assert.throws(() => statSync(s), "store directory is not even created");
	assert.deepEqual(JSON.stringify(out), JSON.stringify(pruneOf(m, store())), "deterministic");
});

test("@file attachments: several images map in order and skip text-file tags", () => {
	const s = store();
	const user = { role: "user", content: [{ type: "text", text: '<file name="/d/one.png"></file>\n<file name="/d/notes.txt">\nhello\n</file>\n<file name="/d/two.png">resized</file>\ngo' }, img("one"), img("two")], timestamp: 5 };
	const out = pruneOf([user, say("ok"), { role: "user", content: [], timestamp: 6 }], s);
	const t = texts(out);
	assert.ok(t.find((x) => x.includes(`sha256:${sha("one").slice(0, 8)}`))!.includes('re-read: "/d/one.png"'));
	assert.ok(t.find((x) => x.includes(`sha256:${sha("two").slice(0, 8)}`))!.includes('re-read: "/d/two.png"'));
	assert.ok(t.some((x) => x.includes("hello")), "text file content untouched");
});

test("@file attachment with an ambiguous mapping falls back to the store (never a guessed path)", () => {
	const s = store();
	// two image tags but only one image block (the other attachment failed to process in pi)
	const m: any[] = [attach(["/d/x.png", "/d/y.png"], [img("x")]), say("ok"), { role: "user", content: [], timestamp: 6 }];
	const out = pruneOf(m, s);
	const ph = texts(out).find((x) => x.includes("sha256:"))!;
	assert.ok(ph.includes(join(s, sha("x").slice(0, 32))) && !ph.includes("/d/x.png"), "ambiguous: store path, never a guessed one");
	assert.ok(readFileSync(join(s, `${sha("x").slice(0, 32)}.png`)).equals(png("x")));
});

// --- dimensions, records, log, stats ---
const realPng = (w: number, h: number) => {
	const b = Buffer.alloc(40, 0);
	Buffer.from("\x89PNG\r\n\x1a\n", "latin1").copy(b, 0);
	b.writeUInt32BE(13, 8); b.write("IHDR", 12, "latin1"); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
	return b;
};
const imgOf = (b: Buffer, mimeType = "image/png") => ({ type: "image", data: b.toString("base64"), mimeType });

test("imageSize: PNG / GIF / JPEG / WebP headers; garbage -> undefined", () => {
	assert.deepEqual(imageSize(realPng(640, 480)), { w: 640, h: 480 });
	const gif = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([0x20, 0x01, 0x10, 0x00]), Buffer.alloc(8)]);
	assert.deepEqual(imageSize(gif), { w: 288, h: 16 });
	const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x02, 0x00]), Buffer.alloc(16)]);
	assert.deepEqual(imageSize(jpg), { w: 512, h: 256 });
	const vp8x = Buffer.alloc(40, 0);
	vp8x.write("RIFF", 0, "latin1"); vp8x.write("WEBP", 8, "latin1"); vp8x.write("VP8X", 12, "latin1"); vp8x.writeUIntLE(799, 24, 3); vp8x.writeUIntLE(599, 27, 3);
	assert.deepEqual(imageSize(vp8x), { w: 800, h: 600 });
	assert.equal(imageSize(Buffer.from("not an image at all, just text")), undefined);
	assert.equal(imageSize(Buffer.alloc(3)), undefined);
	assert.equal(imageSize(Buffer.from("\x89PNG-fake-".repeat(40), "latin1")), undefined, "PNG-looking junk without a real header is not parsed");
	assert.equal(imageSize(realPng(0, 5)), undefined, "implausible sizes are dropped");
	assert.equal(estImageTokens({ w: 750, h: 100 }), 100);
	assert.equal(estImageTokens(undefined), undefined);
});

test("placeholder carries WxH when the header is valid; records describe each replaced image; output is the same with or without records", () => {
	const b = realPng(512, 512);
	const m: any[] = [{ role: "user", content: [{ type: "text", text: "x" }], timestamp: 1 }, call("c1", "p.png"), { role: "toolResult", toolCallId: "c1", toolName: "read", content: [imgOf(b)] }, say("ok")];
	const rec: any[] = [];
	const out = replaceReadImages(m, store(), rec)!;
	assert.equal(JSON.stringify(out), JSON.stringify(replaceReadImages(m, store())), "records do not change the output");
	const ph = texts(out).find((t) => t.includes("sha256:"))!;
	assert.equal(ph, `[image omitted: already viewed (sha256:${createHash("sha256").update(b).digest("hex").slice(0, 8)}, 512x512)]`);
	assert.equal(rec.length, 1);
	assert.deepEqual({ src: rec[0].src, w: rec[0].w, h: rec[0].h, bytes: rec[0].bytes, b64Chars: rec[0].b64Chars, phChars: rec[0].phChars, imgTokEst: rec[0].imgTokEst }, { src: "read", w: 512, h: 512, bytes: 40, b64Chars: b.toString("base64").length, phChars: ph.length, imgTokEst: Math.ceil((512 * 512) / 750) });
});

function runExtension(env: Record<string, string | undefined>, messages: any[]) {
	const old: Record<string, string | undefined> = {};
	for (const k of Object.keys(env)) { old[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
	try {
		let handler: any;
		imageMolt({ on: (_e: string, f: any) => (handler = f) } as any);
		return handler?.({ messages }, { sessionManager: { getSessionId: () => "sess-1" } });
	} finally {
		for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
	}
}

test("log: one JSON line per request, also when nothing is replaced; no base64, no paths; off switch; unwritable log never breaks the request", () => {
	const dir = mkdtempSync(join(tmpdir(), "ip-log-"));
	const logFile = join(dir, "molt.jsonl"), st = join(dir, "store");
	const b = realPng(100, 75);
	const m1: any[] = [{ role: "user", content: [{ type: "text", text: "x" }], timestamp: 1 }, call("c1", "secret-dir/p.png"), { role: "toolResult", toolCallId: "c1", toolName: "read", content: [imgOf(b)] }];
	assert.equal(runExtension({ PI_IMAGE_MOLT_LOG: logFile, PI_IMAGE_MOLT_STORE: st }, m1), undefined, "in flight: request untouched");
	const r2 = runExtension({ PI_IMAGE_MOLT_LOG: logFile, PI_IMAGE_MOLT_STORE: st }, [...m1, say("ok")]);
	assert.equal(imageCount(r2.messages), 0);
	const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(lines.length, 2);
	assert.deepEqual([lines[0].turn, lines[0].images], [2, { total: 1, replaced: 0, kept: 1 }], "turn = assistant messages so far + 1 (the request that produces reply #turn)");
	assert.deepEqual([lines[1].turn, lines[1].images, lines[1].session, lines[1].v], [3, { total: 1, replaced: 1, kept: 0 }, "sess-1", 1]);
	assert.equal(lines[1].items[0].src, "read");
	assert.equal(lines[0].jsonBytes.after, lines[0].jsonBytes.before, "nothing replaced: same size");
	assert.equal(lines[1].est.imgTokens, Math.ceil((100 * 75) / 750));
	assert.equal(lines[1].est.savedTokens, lines[1].est.imgTokens - lines[1].est.phTokens);
	const raw = readFileSync(logFile, "utf8");
	assert.ok(!raw.includes(b.toString("base64")) && !raw.includes("secret-dir"), "no base64 and no paths in the log");
	assert.equal(existsSync(st), false, "read image: nothing stored");
	// off switch
	const off = join(dir, "off.jsonl");
	runExtension({ PI_IMAGE_MOLT_LOG: "off", PI_CODING_AGENT_DIR: dir, PI_IMAGE_MOLT_STORE: st }, [...m1, say("ok")]);
	assert.equal(existsSync(off) || existsSync(join(dir, "image-molt.log.jsonl")), false);
	// unwritable log: path under a regular file
	const blocker = join(dir, "blocker"); writeFileSync(blocker, "x");
	const r3 = runExtension({ PI_IMAGE_MOLT_LOG: join(blocker, "x.jsonl"), PI_IMAGE_MOLT_STORE: st }, [...m1, say("ok")]);
	assert.equal(imageCount(r3.messages), 0, "request still processed");
	// disabled entirely
	assert.equal(runExtension({ PI_IMAGE_MOLT: "0", PI_IMAGE_MOLT_LOG: logFile }, [...m1, say("ok")]), undefined);
	assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 2, "PI_IMAGE_MOLT=0 logs nothing");
});

test("molt-stats: table + totals from a log, and real usage joined from a session file", () => {
	const dir = mkdtempSync(join(tmpdir(), "ip-stats-"));
	const mk = (turn: number, replaced: number) => ({ v: 1, ts: "t", session: "S", turn, messages: 3, images: { total: replaced + 1, replaced, kept: 1 }, jsonBytes: { before: 3000 * turn, after: 1000 * turn }, est: { imgTokens: 100 * replaced, phTokens: 30 * replaced, savedTokens: 70 * replaced, unknownDims: 0 }, items: Array.from({ length: replaced }, (_, i) => ({ src: "read", sha: `h${i}`, mime: "image/png", bytes: 10, b64Chars: 1000, phChars: 120, imgTokEst: 100, phTokEst: 30 })) });
	const logFile = join(dir, "l.jsonl");
	writeFileSync(logFile, [mk(1, 0), mk(2, 1), mk(3, 2)].map((l) => JSON.stringify(l)).join("\n") + "\n");
	const sess = join(dir, "s.jsonl");
	const asst = (i: number) => ({ type: "message", id: `a${i}`, message: { role: "assistant", content: [], usage: { input: 100 * i, output: 5, cacheRead: 1000 * i, cacheWrite: 0, cost: { total: 0.001 * i } } } });
	writeFileSync(sess, [{ type: "session", id: "S" }, asst(1), asst(2), asst(3)].map((l) => JSON.stringify(l)).join("\n") + "\n");
	const run = (...a: string[]) => spawnSync(process.execPath, [new URL("../src/molt-stats.mjs", import.meta.url).pathname, ...a], { encoding: "utf8" });
	const j = JSON.parse(run("--log", logFile, "--json").stdout);
	assert.equal(j.rows.length, 3);
	assert.equal(j.totals.estSavedTokens, 70 * 3);
	assert.equal(j.totals.replacedImageSlots, 3);
	assert.equal(j.totals.distinctImages, 2);
	const t = run("--log", logFile, "--session", sess);
	assert.equal(t.status, 0, t.stderr);
	assert.match(t.stdout, /ESTIMATED image tokens not sent 300 - placeholder tokens 90 = 210/);
	assert.match(t.stdout, /real usage over the session: in=600 cacheRead=6000/);
	assert.equal(run("--log", join(dir, "missing.jsonl")).status, 1);
	assert.equal(run("--help").status, 0);
});

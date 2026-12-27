// Run: node --test test/unit.test.ts   (node >= 22.18, strips types natively)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replaceReadImages } from "../src/image-molt.ts";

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
		const ph = t.find((x) => x.includes(`sha256:${sha(`img${i}`).slice(0, 12)}`))!;
		assert.ok(ph, `placeholder for img${i} carries the hash`);
		assert.ok(ph.includes('Source: "img' + i + '.png"') && ph.includes(`To see it again: read "img${i}.png"`) && ph.includes("image/png") && ph.includes(`${png(`img${i}`).length} bytes`));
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
	assert.ok(ph.includes(JSON.stringify(file)) && ph.includes(`To see it again: read ${JSON.stringify(file)}`) && ph.includes("Stored copy"));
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
	assert.ok(texts(out).some((t) => t.includes('read "a.png"')), "read image replaced");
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
	assert.ok(ph.includes('Source: "/data/a.png".') && ph.includes('To see it again: read "/data/a.png"'));
	assert.ok(!ph.includes("Stored copy"));
	assert.throws(() => statSync(s), "store directory is not even created");
	assert.deepEqual(JSON.stringify(out), JSON.stringify(pruneOf(m, store())), "deterministic");
});

test("@file attachments: several images map in order and skip text-file tags", () => {
	const s = store();
	const user = { role: "user", content: [{ type: "text", text: '<file name="/d/one.png"></file>\n<file name="/d/notes.txt">\nhello\n</file>\n<file name="/d/two.png">resized</file>\ngo' }, img("one"), img("two")], timestamp: 5 };
	const out = pruneOf([user, say("ok"), { role: "user", content: [], timestamp: 6 }], s);
	const t = texts(out);
	assert.ok(t.find((x) => x.includes(`sha256:${sha("one").slice(0, 12)}`))!.includes('Source: "/d/one.png"'));
	assert.ok(t.find((x) => x.includes(`sha256:${sha("two").slice(0, 12)}`))!.includes('Source: "/d/two.png"'));
	assert.ok(t.some((x) => x.includes("hello")), "text file content untouched");
});

test("@file attachment with an ambiguous mapping falls back to the store (never a guessed path)", () => {
	const s = store();
	// two image tags but only one image block (the other attachment failed to process in pi)
	const m: any[] = [attach(["/d/x.png", "/d/y.png"], [img("x")]), say("ok"), { role: "user", content: [], timestamp: 6 }];
	const out = pruneOf(m, s);
	const ph = texts(out).find((x) => x.includes("sha256:"))!;
	assert.ok(ph.includes("Stored copy") && !ph.includes("/d/x.png\"."));
	assert.ok(readFileSync(join(s, `${sha("x").slice(0, 32)}.png`)).equals(png("x")));
});

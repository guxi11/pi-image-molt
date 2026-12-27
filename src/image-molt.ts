/**
 * image-molt — pi extension (tested against pi 1.12.0). Full docs: README.md.
 *
 * RULE (one): in what is SENT to the model, an image that already has an assistant reply after it is replaced
 * by a text placeholder; an image with no assistant message after it yet (in flight) is left alone. The session
 * file / in-memory history are never modified. Every image has a path somewhere before it is replaced:
 *
 *   source of the image                      path                                 placeholder
 *   `read` tool result                       in the read toolCall just above      short, NO path repeated
 *   `pi @file.png` (user message)            `<file name="..">` tag pi writes     carries that path
 *   pasted / SDK / other tools (no path)     content-addressed store copy         carries the store path
 *
 *   read:   [image replaced after it was read: sha256:<12 hex>, image/png, 512x512, 7168 bytes. Already seen;
 *            omitted. To see it again, read it again using the path in the read call above.]
 *   other:  [image replaced after it was read: sha256:<12 hex>, image/png, 512x512, 7168 bytes. Source: "<path>".
 *            To see it again: read "<path>"]  (+ ` Stored copy (no original file).` when the path is a store copy)
 *
 *   - sha256 is over the decoded bytes AS SENT TO THE MODEL (pi may have resized the image), so it is not
 *     necessarily the hash of the file on disk. Use it to recognise "same image", not to verify a file.
 *   - Width x height are parsed from the PNG / JPEG / GIF / WebP header; omitted when unknown.
 *   - Sibling text blocks (e.g. pi's "Read image file x.png [image/png]") are untouched.
 *   - Only `read` calls are mapped to a path from the toolCall (arguments.path / file_path).
 *
 * PERSISTENCE (only images without any path): <store>/<sha256-first-32-hex>.<ext>, store = $PI_IMAGE_MOLT_STORE, else
 *   <agent dir>/image-molt (agent dir = $PI_CODING_AGENT_DIR or ~/.pi/agent). Dir 0700, files 0600, atomic write
 *   (temp + rename), size checked. The write happens BEFORE the replacement and must succeed; if it fails the image
 *   is KEPT in the request. No cleanup, no encryption. No copy is made of images that already have a path (a
 *   temporary path, e.g. pi's pi-clipboard-*.png, may be deleted by the OS later: then re-reading fails).
 *
 * OBSERVABILITY (log, default ON): one JSON line per request (every request, also when nothing is replaced) to
 *   $PI_IMAGE_MOLT_LOG, default <agent dir>/image-molt.log.jsonl; PI_IMAGE_MOLT_LOG=off disables. No base64, no paths.
 *   Fields: v, ts, session, turn (= assistant messages so far + 1), messages, images{total,replaced,kept},
 *   jsonBytes{before,after} (JSON size of the message list this hook saw, NOT the final provider body),
 *   est{imgTokens,phTokens,savedTokens} (ESTIMATES: image ~ w*h/750 tokens, placeholder ~ chars/4), items[] (per image:
 *   src read|attached|stored, sha, mime, w, h, bytes, b64Chars, phChars, imgTokEst, phTokEst). Summary: src/molt-stats.mjs.
 *
 * HOW (pi hook `context`): fires before every LLM call with a deep copy of the messages (no system messages). We return a
 *   new list only when something changed. Only image blocks are swapped for a text block: no message is added,
 *   dropped or reordered, so toolCall <-> toolResult pairing is preserved.
 *
 * PROMPT CACHE: replacing an image changes the request from that message onward; the prefix before it is unchanged. Each
 *   image is replaced exactly once, on the request right after the model answered it. It is only cheap because the output is
 *   DETERMINISTIC (a pure function of the messages: same hash -> same placeholder, no counters/timestamps/state). The log is
 *   write-only and never feeds back into the output. Tests: test/unit.test.ts.
 *
 * CONFIG (env): PI_IMAGE_MOLT=0 disables; PI_IMAGE_MOLT_STORE=<dir>; PI_IMAGE_MOLT_LOG=<file>|off.
 *
 * KNOWN LIMITS: "assistant message after it" is a proxy for "the model saw it" (an errored/aborted reply also counts);
 *   store never cleaned / not encrypted; only the openai-completions wire path was exercised end to end; token numbers in
 *   the log are estimates, not provider usage.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Block = { type: string; text?: string; data?: string; mimeType?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Msg = { role: string; content?: unknown; toolCallId?: string; timestamp?: number };
export type ImageRecord = {
	src: "read" | "attached" | "stored";
	sha: string; // first 12 hex of sha256 over the decoded bytes
	mime: string;
	w?: number;
	h?: number;
	bytes: number; // decoded bytes
	b64Chars: number; // length of the base64 string removed from the request
	phChars: number; // length of the placeholder text put in its place
	imgTokEst?: number; // ESTIMATE: w*h/750 (unknown without dimensions)
	phTokEst: number; // ESTIMATE: chars/4
};

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" };

const agentDir = () => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
export const defaultStore = () => process.env.PI_IMAGE_MOLT_STORE ?? join(agentDir(), "image-molt");
export const defaultLog = (): string | undefined => {
	const v = process.env.PI_IMAGE_MOLT_LOG;
	return v === "off" || v === "0" ? undefined : (v ?? join(agentDir(), "image-molt.log.jsonl"));
};

const asBlocks = (m: Msg): Block[] | undefined =>
	(m.role === "user" || m.role === "toolResult") && Array.isArray(m.content) ? (m.content as Block[]) : undefined;

/** Path of the `read` call that produced a tool result, by toolCall id. */
function readPaths(messages: Msg[]): Map<string, string> {
	const paths = new Map<string, string>();
	for (const m of messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content as Block[]) {
			if (b.type !== "toolCall" || !b.id || b.name !== "read") continue;
			const p = b.arguments?.path ?? b.arguments?.file_path;
			if (typeof p === "string") paths.set(b.id, p);
		}
	}
	return paths;
}

/** Width x height from the file header of PNG / GIF / JPEG / WebP; undefined when unknown or malformed. */
export function imageSize(b: Buffer): { w: number; h: number } | undefined {
	try {
		if (b.length >= 24 && b.toString("latin1", 1, 4) === "PNG") return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
		if (b.length >= 10 && b.toString("latin1", 0, 4) === "GIF8") return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
		if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
			const kind = b.toString("latin1", 12, 16);
			if (kind === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
			if (kind === "VP8L") {
				const v = b.readUInt32LE(21);
				return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 };
			}
			if (kind === "VP8X") return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
		}
		if (b[0] === 0xff && b[1] === 0xd8) {
			for (let i = 2; i + 9 < b.length; ) {
				if (b[i] !== 0xff) { i++; continue; }
				const m = b[i + 1]!;
				if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
				if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
				i += 2 + b.readUInt16BE(i + 2);
			}
		}
	} catch {
		/* fall through */
	}
	return undefined;
}

/** ESTIMATES, not provider numbers: an image costs about w*h/750 tokens (public formula of some providers), text about chars/4. */
export const estImageTokens = (s?: { w: number; h: number }) => (s && s.w > 0 && s.h > 0 ? Math.ceil((s.w * s.h) / 750) : undefined);
export const estTextTokens = (chars: number) => Math.ceil(chars / 4);

/**
 * Original file paths of the image blocks in a user message that came from `pi @file.png` (CLI attachments).
 * pi writes one `<file name="ABS_PATH">BODY</file>` per attached file into the message text: BODY is empty (or
 * processing hints) for an image and starts with "\n" for a text file. The i-th image block maps to the i-th
 * non-text-file tag, but only when the counts are equal; otherwise (an attachment that failed to process, hand-typed
 * tags, ...) the mapping is ambiguous and we return undefined rather than point at a wrong file.
 */
export function attachedImagePaths(blocks: Block[]): string[] | undefined {
	const nImages = blocks.filter((b) => b.type === "image").length;
	if (nImages === 0) return undefined;
	const text = blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
	const tags = [...text.matchAll(/<file name="([^"\n]+)">([\s\S]*?)<\/file>/g)].filter((m) => !m[2]!.startsWith("\n")).map((m) => m[1]!);
	return tags.length === nImages ? tags : undefined;
}

/** Writes bytes to <store>/<hash32>.<ext> if not there yet. Returns the absolute path, or undefined on any failure. */
export function persist(store: string, hash: string, mime: string | undefined, bytes: Buffer): string | undefined {
	try {
		mkdirSync(store, { recursive: true, mode: 0o700 });
		const file = join(store, `${hash.slice(0, 32)}.${EXT[mime ?? ""] ?? "bin"}`);
		if (existsSync(file) && statSync(file).size === bytes.length) return file; // content-addressed: same name = same bytes
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, bytes, { mode: 0o600 });
		renameSync(tmp, file);
		return statSync(file).size === bytes.length ? file : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Pure of hidden state. Returns a new message list, or undefined if nothing changes. `records`, when given, receives one
 * entry per replaced image (log data only; it never influences the output).
 */
export function replaceReadImages(messages: Msg[], store: string, records?: ImageRecord[]): Msg[] | undefined {
	const lastAssistant = messages.reduce((acc, m, i) => (m.role === "assistant" ? i : acc), -1);
	if (lastAssistant < 0) return undefined;
	const paths = readPaths(messages);
	let out: Msg[] | undefined;
	for (let mi = 0; mi < lastAssistant; mi++) {
		const m = messages[mi]!;
		const blocks = asBlocks(m);
		if (!blocks) continue;
		let content: Block[] | undefined;
		const attached = m.role === "user" ? attachedImagePaths(blocks) : undefined;
		let imageNo = -1;
		blocks.forEach((b, bi) => {
			if (b.type === "image") imageNo++;
			if (b.type !== "image" || typeof b.data !== "string") return;
			const bytes = Buffer.from(b.data, "base64");
			const hash = createHash("sha256").update(bytes).digest("hex");
			const size = imageSize(bytes);
			const mime = b.mimeType ?? "image";
			const head = `[image replaced after it was read: sha256:${hash.slice(0, 12)}, ${mime}, ${size ? `${size.w}x${size.h}, ` : ""}${bytes.length} bytes.`;
			const readPath = m.role === "toolResult" && m.toolCallId ? paths.get(m.toolCallId) : undefined;
			let text: string;
			let src: ImageRecord["src"];
			if (readPath) {
				src = "read"; // the path is in the read toolCall right above: do not repeat it
				text = `${head} Already seen; omitted. To see it again, read it again using the path in the read call above.]`;
			} else {
				let source = attached?.[imageNo];
				let note = "";
				src = "attached";
				if (!source) {
					source = persist(store, hash, b.mimeType, bytes);
					if (!source) return; // could not secure a copy: keep the image
					note = " Stored copy (no original file).";
					src = "stored";
				}
				text = `${head} Source: ${JSON.stringify(source)}.${note} To see it again: read ${JSON.stringify(source)}]`;
			}
			records?.push({ src, sha: hash.slice(0, 12), mime, ...(size ?? {}), bytes: bytes.length, b64Chars: b.data.length, phChars: text.length, imgTokEst: estImageTokens(size), phTokEst: estTextTokens(text.length) });
			content ??= [...blocks];
			content[bi] = { type: "text", text };
		});
		if (content) {
			out ??= [...messages];
			out[mi] = { ...m, content };
		}
	}
	return out;
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

export default function imageMolt(pi: ExtensionAPI) {
	if (process.env.PI_IMAGE_MOLT === "0") return;
	pi.on("context", (event, ctx) => {
		const msgs = event.messages as unknown as Msg[];
		const records: ImageRecord[] = [];
		const next = replaceReadImages(msgs, defaultStore(), records);
		const log = defaultLog();
		if (log) {
			try {
				const total = msgs.reduce((n, m) => n + (asBlocks(m)?.filter((b) => b.type === "image").length ?? 0), 0);
				const sum = (f: (r: ImageRecord) => number | undefined) => records.reduce((n, r) => n + (f(r) ?? 0), 0);
				const imgTokens = sum((r) => r.imgTokEst), phTokens = sum((r) => r.phTokEst);
				mkdirSync(join(log, ".."), { recursive: true });
				appendFileSync(log, `${JSON.stringify({
					v: 1,
					ts: new Date().toISOString(),
					session: (ctx as any)?.sessionManager?.getSessionId?.(),
					turn: msgs.filter((m) => m.role === "assistant").length + 1,
					messages: msgs.length,
					images: { total, replaced: records.length, kept: total - records.length },
					jsonBytes: { before: jsonBytes(msgs), after: next ? jsonBytes(next) : jsonBytes(msgs) },
					est: { imgTokens, phTokens, savedTokens: imgTokens - phTokens, unknownDims: records.filter((r) => r.imgTokEst === undefined).length },
					items: records,
				})}\n`);
			} catch {
				/* the log must never break a request */
			}
		}
		return next ? { messages: next as never } : undefined;
	});
}

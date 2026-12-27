/**
 * image-molt — pi extension (tested against pi 1.12.0). Full docs: README.md.
 *
 * WHAT
 *   As soon as the model has replied to a request that carried an image, that image's base64 is replaced by
 *   a short text placeholder in what is SENT to the model. No count / batch / threshold: one rule.
 *     image is followed (later in the list) by an assistant message  -> replace it
 *     image has no assistant message after it yet (in flight)        -> leave it alone
 *   The session file / in-memory history are NOT modified (contrast Don-Yin/pi-image-compact `prune.ts`,
 *   which rewrites the session file).
 *
 * PLACEHOLDER (deterministic: a pure function of the image bytes + its source path)
 *   [image replaced after it was read: sha256:<12 hex>, image/png, 7168 bytes. Source: "img1.png".
 *    To see it again: read "img1.png"]
 *   - sha256 is over the decoded bytes of the image AS SENT TO THE MODEL (pi may have resized it, so it is not
 *     necessarily the hash of the file on disk). Use it to recognise "same image", not to verify the file.
 *   - `read` results: path comes from the matching assistant toolCall arguments (`path`).
 *   - `pi @file.png` attachments (user message): path from the `<file name="...">` tag pi writes next to the image
 *     (see attachedImagePaths); nothing is stored.
 *   - Images with no file source (user paste / upload / SDK or RPC images): the bytes are first
 *     written to a content-addressed store, <store>/<sha256-first-32-hex>.<ext>, and the placeholder points
 *     there, so "read <store path>" gets the image back. Same bytes -> same file (dedup).
 *   - "read result" (the text pi puts next to the image in a read tool result, e.g. "Read image file x.png
 *     [image/png]") stays as it is: only the image block is swapped, the sibling text blocks are untouched.
 *     What the model said about the image lives in its own assistant message and is also untouched.
 *
 * PERSISTENCE (read this: it is a durable write)
 *   Store = $PI_IMAGE_MOLT_STORE, else <agent dir>/image-molt where agent dir = $PI_CODING_AGENT_DIR or
 *   ~/.pi/agent. Dir mode 0700, files 0600, atomic write (temp + rename), size checked after write.
 *   Images stay on disk until you delete them: sensitive screenshots/pastes persist there. The write happens
 *   BEFORE the replacement and must succeed; if it fails the image is KEPT in the request (never lose an image
 *   that has no other copy). No cleanup/GC is implemented.
 *
 * HOW (pi hook `context`)
 *   Fires before every LLM call with a deep copy of the messages, without system messages. We return a new list
 *   only when something changed; undefined leaves the request untouched. Only the content of image blocks is
 *   swapped for a text block: no message is added, dropped or reordered, so toolCall <-> toolResult pairing
 *   is preserved.
 *
 * PROMPT CACHE
 *   Replacing an image changes the request from that message onward; the prefix BEFORE it is unchanged. With the
 *   immediate rule each image is replaced exactly once, on the request right after the model answered it, so
 *   the cache cost is one recompute of the suffix after that image (Anthropic: adding/removing images in the
 *   prompt invalidates the messages cache from that point; pi has `notices.cacheMisses` for the same reason).
 *   It is only cheap if the result is DETERMINISTIC: the replaced part must be byte-identical on every later
 *   request (same hash -> same placeholder, no counters/timestamps/state), otherwise the prefix would change on
 *   every turn and nothing would ever hit the cache. There is no hidden state in this extension for that reason;
 *   after /resume or a restart the same history yields the same bytes. Tests: test/unit.test.ts "determinism".
 *   Trade-off vs a "keep newest N" rule: the model cannot look at an image again without a re-read, even the one
 *   it just looked at; each re-read costs a tool call plus image tokens.
 *
 * CONFIG (env): PI_IMAGE_MOLT=0 disables; PI_IMAGE_MOLT_STORE=<dir> store path;
 *   PI_IMAGE_MOLT_LOG=<file> appends one JSON line per request that changed (for tests).
 *
 * RUN: pi -e ./src/image-molt.ts   (or .pi/extensions/, or `pi install` this package)
 *
 * KNOWN LIMITS
 *   - "assistant message after it" is the only signal that the model has seen the image; an errored/aborted
 *     reply also counts.
 *   - Only `read` calls are mapped to a path; images from other tools without a path are stored in the store too
 *     (treated like user images) so they stay recoverable.
 *   - Image dimensions are not parsed; media type and byte size are given.
 *   - Store is never cleaned; images are not encrypted.
 *   - Only the openai-completions wire path was exercised end to end.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Block = { type: string; text?: string; data?: string; mimeType?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Msg = { role: string; content?: unknown; toolCallId?: string; timestamp?: number };

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" };

export const defaultStore = () => process.env.PI_IMAGE_MOLT_STORE ?? join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "image-molt");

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

/** Pure of hidden state. Returns a new message list, or undefined if nothing changes. */
export function replaceReadImages(messages: Msg[], store: string): Msg[] | undefined {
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
			let source = m.role === "toolResult" && m.toolCallId ? paths.get(m.toolCallId) : attached?.[imageNo];
			let note = "";
			if (!source) {
				source = persist(store, hash, b.mimeType, bytes);
				if (!source) return; // could not secure a copy: keep the image
				note = " Stored copy (no original file).";
			}
			const text = `[image replaced after it was read: sha256:${hash.slice(0, 12)}, ${b.mimeType ?? "image"}, ${bytes.length} bytes. Source: ${JSON.stringify(source)}.${note} To see it again: read ${JSON.stringify(source)}]`;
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

export default function imageMolt(pi: ExtensionAPI) {
	if (process.env.PI_IMAGE_MOLT === "0") return;
	const logFile = process.env.PI_IMAGE_MOLT_LOG;
	pi.on("context", (event) => {
		const next = replaceReadImages(event.messages as unknown as Msg[], defaultStore());
		if (!next) return undefined;
		if (logFile) appendFileSync(logFile, `${JSON.stringify({ replaced: next.filter((m, i) => m !== (event.messages as unknown as Msg[])[i]).length })}\n`);
		return { messages: next as never };
	});
}

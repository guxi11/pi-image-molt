// Usage: node analyze.mjs <reqDir> <sessionDir>
// Per request: image parts sent to the provider + image-molt placeholders; then image blocks kept in the session file.
import { readdirSync, readFileSync } from "node:fs";
const [reqDir, sessDir] = process.argv.slice(2);
const files = readdirSync(reqDir).filter((f) => /^req-\d+\.json$/.test(f)).sort((a, b) => parseInt(a.slice(4)) - parseInt(b.slice(4)));
const count = (o, pred) => (o && typeof o === "object" ? (pred(o) ? 1 : 0) + Object.values(o).reduce((s, v) => s + count(v, pred), 0) : 0);
let prev = null, last = null;
files.forEach((f) => {
	const raw = readFileSync(`${reqDir}/${f}`, "utf8");
	const j = JSON.parse(raw);
	const imgs = count(j, (o) => o.type === "image_url");
	const ph = (JSON.stringify(j).match(/\[image (?:replaced after it was read|omitted: already viewed)/g) ?? []).length;
	// longest common prefix (in messages) with the previous request = how much a prompt cache could reuse
	let lcp = 0; if (prev) while (lcp < prev.length && lcp < j.messages.length && JSON.stringify(prev[lcp]) === JSON.stringify(j.messages[lcp])) lcp++;
	const reuse = prev ? ` prefix_reused=${lcp}/${prev.length}` : "";
	prev = j.messages; last = j;
	const roles = j.messages.map((m) => m.role[0]).join("");
	const tc = count(j, (o) => Array.isArray(o.tool_calls)), tr = j.messages.filter((m) => m.role === "tool").length;
	console.log(`${f}: messages=${j.messages.length} roles=${roles} images=${imgs} placeholders=${ph} tool_calls_msgs=${tc} tool_msgs=${tr}${reuse}`);
});
const flat = (m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));
const sampleMsg = last.messages.map(flat).find((t) => /\[image (?:replaced after it was read|omitted: already viewed)/.test(t));
const sample = sampleMsg && [sampleMsg.replace(/\\"/g, '"')];
console.log(`sample placeholder in last request: ${sample ? sample[0] : "(none)"}`);
if (sessDir) {
	const sess = readdirSync(sessDir, { recursive: true }).filter((f) => String(f).endsWith(".jsonl"));
	for (const s of sess) {
		const txt = readFileSync(`${sessDir}/${s}`, "utf8");
		const n = (txt.match(/"type":"image"/g) ?? []).length;
		const ph = (txt.match(/image (?:replaced after it was read|omitted: already viewed)/g) ?? []).length;
		console.log(`session ${s}: image blocks=${n} placeholder strings=${ph}`);
	}
}

#!/usr/bin/env node
// molt-stats — "before vs after" table from the pi-image-molt log. Single file, no dependencies (node >= 18).
//
//   node molt-stats.mjs [--log <file>] [--session <session.jsonl>] [--sid <session id>] [--json]
//   npx pi-image-molt-stats ...        (same thing, once the package is installed / linked)
//
// --log      default: $PI_IMAGE_MOLT_LOG, else <agent dir>/image-molt.log.jsonl (agent dir = $PI_CODING_AGENT_DIR or ~/.pi/agent)
// --session  a pi session file: selects that session in the log (by its id) and adds the REAL usage of each reply
// --sid      pick a session id from the log (default: the session of the last log line)
//
// One row per request (turn k = the request that produced assistant reply k). Each request re-replaces every answered
// image still in the history, so numbers are per request and the totals add up what was NOT sent over the session:
//   img   total in history / replaced in this request / kept (in flight or no copy could be made)
//   b64   base64 characters taken out   ->   ph  placeholder characters put in
//   estTok  ESTIMATED image tokens (w*h/750)  ->  placeholder tokens (chars/4)  and the saved difference
//   KB    JSON size of the message list the hook saw, before -> after (NOT the final provider request body)
//   with --session: in / cacheR / cacheW / out / cost$ = usage the provider reported for that reply (as recorded by pi)
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (f) => { const i = args.indexOf(f); if (i < 0) return undefined; const v = f === "--json" ? true : args[i + 1]; args.splice(i, f === "--json" ? 1 : 2); return v; };
if (args.includes("--help") || args.includes("-h")) {
	console.log("usage: node molt-stats.mjs [--log <file>] [--session <session.jsonl>] [--sid <id>] [--json]\nsee the header comment of this file for the columns");
	process.exit(0);
}
const asJson = opt("--json") === true;
const sessionFile = opt("--session");
let sid = opt("--sid");
const logFile = opt("--log") ?? process.env.PI_IMAGE_MOLT_LOG ?? join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "image-molt.log.jsonl");
if (!existsSync(logFile)) { console.error(`no log at ${logFile} (extension not loaded, PI_IMAGE_MOLT=0, PI_IMAGE_MOLT_LOG=off, or no request yet)`); process.exit(1); }

const parse = (f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l, i) => { try { return JSON.parse(l); } catch { throw new Error(`${f}:${i + 1}: invalid JSON`); } });
const log = parse(logFile);
let session = sessionFile ? parse(sessionFile) : undefined;
if (session && !sid) sid = session[0]?.id;
if (!sid) sid = [...log].reverse().find((l) => l.session)?.session;
const lines = log.filter((l) => (sid ? l.session === sid : true));
if (!lines.length) { console.error(`no log lines for session ${sid}`); process.exit(1); }

// last line per turn wins (a retried request logs the same turn twice)
const byTurn = new Map(lines.map((l) => [l.turn, l]));
const replies = session ? session.filter((e) => e.type === "message" && e.message?.role === "assistant").map((e) => e.message) : [];
const rows = [...byTurn.values()].sort((a, b) => a.turn - b.turn).map((l) => {
	const u = replies[l.turn - 1]?.usage;
	const items = l.items ?? [];
	return {
		turn: l.turn, total: l.images.total, replaced: l.images.replaced, kept: l.images.kept,
		b64: items.reduce((n, i) => n + i.b64Chars, 0), ph: items.reduce((n, i) => n + i.phChars, 0),
		imgTok: l.est.imgTokens, phTok: l.est.phTokens, savedTok: l.est.savedTokens, unknownDims: l.est.unknownDims ?? 0,
		kbBefore: l.jsonBytes.before / 1e3, kbAfter: l.jsonBytes.after / 1e3,
		...(u ? { in: u.input, cacheR: u.cacheRead, cacheW: u.cacheWrite, out: u.output, cost: u.cost?.total } : {}),
	};
});
const sum = (k) => rows.reduce((n, r) => n + (r[k] ?? 0), 0);
const distinct = new Set(lines.flatMap((l) => (l.items ?? []).map((i) => i.sha)));
const bySrc = {};
for (const l of byTurn.values()) for (const i of l.items ?? []) bySrc[i.src] = (bySrc[i.src] ?? 0) + 1;
const totals = { requests: rows.length, replacedImageSlots: sum("replaced"), distinctImages: distinct.size, b64Removed: sum("b64"), phAdded: sum("ph"), estImgTokens: sum("imgTok"), estPhTokens: sum("phTok"), estSavedTokens: sum("savedTok"), kbSaved: sum("kbBefore") - sum("kbAfter"), ...(replies.length ? { in: sum("in"), cacheR: sum("cacheR"), cacheW: sum("cacheW"), out: sum("out"), cost: sum("cost") } : {}) };
if (asJson) { console.log(JSON.stringify({ log: logFile, session: sid, rows, totals, bySrc }, null, 1)); process.exit(0); }

const cols = [["turn", "#"], ["total", "img"], ["replaced", "repl"], ["kept", "kept"], ["b64", "b64"], ["ph", "ph"], ["imgTok", "estImgTok"], ["phTok", "estPhTok"], ["savedTok", "estSaved"], ["kbBefore", "KBbefore"], ["kbAfter", "KBafter"],
	...(replies.length ? [["in", "in"], ["cacheR", "cacheR"], ["cacheW", "cacheW"], ["out", "out"], ["cost", "cost$"]] : [])];
const fmt = (k, v) => (v == null ? "-" : k === "kbBefore" || k === "kbAfter" ? v.toFixed(1) : k === "cost" ? v.toFixed(5) : String(v));
const table = rows.map((r) => cols.map(([k]) => fmt(k, r[k])));
const w = cols.map(([, h], i) => Math.max(h.length, ...table.map((t) => t[i].length)));
console.log(`log: ${logFile}\nsession: ${sid ?? "(unknown)"}${sessionFile ? `  (usage from ${sessionFile})` : ""}`);
console.log(cols.map(([, h], i) => h.padStart(w[i])).join("  "));
for (const t of table) console.log(t.map((c, i) => c.padStart(w[i])).join("  "));
console.log(`\ntotal: ${totals.requests} requests; ${totals.replacedImageSlots} image replacements over ${totals.distinctImages} distinct image(s) (by source: ${Object.entries(bySrc).map(([k, v]) => `${k}=${v}`).join(", ") || "none"})`);
console.log(`       base64 chars removed ${totals.b64Removed}, placeholder chars added ${totals.phAdded}, message-JSON KB saved ${totals.kbSaved.toFixed(1)}`);
console.log(`       ESTIMATED image tokens not sent ${totals.estImgTokens} - placeholder tokens ${totals.estPhTokens} = ${totals.estSavedTokens}${sum("unknownDims") ? `  (${sum("unknownDims")} replacement(s) had unknown dimensions: counted as 0)` : ""}`);
if (replies.length) console.log(`       real usage over the session: in=${totals.in} cacheRead=${totals.cacheR} cacheWrite=${totals.cacheW} out=${totals.out} cost=$${totals.cost.toFixed(5)}`);
console.log(`
How to read this / verify it:
 - "repl" counts images swapped in THAT request; an image answered at turn 3 is swapped again in every later request, so the
   estimate sums what would otherwise have been re-sent each time. The log only proves the swap happened and its size.
 - The token columns are ESTIMATES (image ~ w*h/750, text ~ chars/4), not provider numbers; providers count images differently
   (DeepSeek's rule is not documented here), and cache hits are billed far below normal input tokens, so estSaved overstates money.
 - Real check = A/B: run the same prompt twice, PI_IMAGE_MOLT=0 vs 1, and compare the real usage of the two sessions
   (in + cacheR + cacheW per turn, total cost$) and the request size; the expected pattern with molt on is a flatter in+cacheR curve.
   Real usage varies with model replies and cache state: repeat before trusting a small difference.`);

// Mock OpenAI-compatible /v1/chat/completions. Scripted: asks the model client to `read img1..imgN.png`
// one per turn (N = MOCK_IMAGES, default 5), then answers "done". Every request body is saved to OUT/req-<n>.json.
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
const [port, out] = [Number(process.argv[2]), process.argv[3]];
const N = Number(process.env.MOCK_IMAGES ?? 5);
mkdirSync(out, { recursive: true });
let n = 0;
createServer((req, res) => {
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		if (req.method !== "POST" || !req.url.includes("/chat/completions")) { res.writeHead(404).end(); return; }
		const parsed = JSON.parse(body);
		writeFileSync(`${out}/req-${++n}.json`, JSON.stringify(parsed, null, 1));
		const toolMsgs = (parsed.messages ?? []).filter((m) => m.role === "tool").length;
		const chunk = (delta, finish = null, extra = {}) =>
			`data: ${JSON.stringify({ id: `mock-${n}`, object: "chat.completion.chunk", created: 0, model: "mock-vision", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
		if (toolMsgs < N) {
			const args = JSON.stringify({ path: `img${toolMsgs + 1}.png` });
			res.write(chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${toolMsgs + 1}`, type: "function", function: { name: "read", arguments: args } }] }));
			res.write(chunk({}, "tool_calls", { usage }));
		} else {
			res.write(chunk({ role: "assistant", content: "done" }));
			res.write(chunk({}, "stop", { usage }));
		}
		res.end("data: [DONE]\n\n");
	});
}).listen(port, "127.0.0.1", () => console.log(`mock listening ${port}`));

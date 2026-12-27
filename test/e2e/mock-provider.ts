// Test-only extension: registers provider "mock" (OpenAI chat-completions API, vision-capable) pointing at mock-server.mjs.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
	pi.registerProvider("mock", {
		name: "Mock",
		baseUrl: process.env.MOCK_URL ?? "http://127.0.0.1:18765/v1",
		apiKey: "mock-key",
		api: "openai-completions",
		models: [{ type: "chat", id: "mock-vision", name: "Mock Vision", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 4096 }],
	});
}

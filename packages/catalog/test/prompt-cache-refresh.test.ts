import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { promptCacheRefresh } from "@oh-my-pi/pi-catalog/compat/prompt-cache-refresh";
import { spec } from "./helpers/ucatalog2";

test("prompt-cache refresh method per endpoint", () => {
	const anthropic = buildModel(
		spec("anthropic-messages", "anthropic", "claude-sonnet-5", {
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		}),
	);
	const bedrock = buildModel(
		spec("bedrock-converse-stream", "amazon-bedrock", "eu.anthropic.claude-opus-5-5", {
			baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com",
			reasoning: true,
		}),
	);
	const openrouter = buildModel(
		spec("openai-completions", "openrouter", "anthropic/claude-sonnet-5", {
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
		}),
	);
	const codex = buildModel(
		spec("openai-codex-responses", "openai-codex", "gpt-6.3-astra", {
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
		}),
	);
	const antigravity = buildModel(
		spec("antigravity-acp", "antigravity-cli", "gemini-4-neon", {
			baseUrl: "https://antigravity.google",
			reasoning: true,
		}),
	);
	expect(promptCacheRefresh(anthropic)).toBe("prewarm");
	expect(promptCacheRefresh({ ...anthropic, baseUrl: "https://claude-proxy.example" })).toBeUndefined();
	expect(promptCacheRefresh(bedrock)).toBe("replay");
	expect(promptCacheRefresh(openrouter)).toBeUndefined();
	// Both transports omit/reject caller output caps on the wire, so neither can safely declare replay refresh.
	expect(promptCacheRefresh(codex)).toBeUndefined();
	expect(supportsOutputTokenLimit(codex)).toBe(false);
	expect(promptCacheRefresh(antigravity)).toBeUndefined();
	expect(supportsOutputTokenLimit(antigravity)).toBe(false);
});

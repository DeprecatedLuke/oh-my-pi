import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	decodeProviderStream,
	encodeContextForLanguage,
	LanguageCodec,
	type LanguageSpec,
	matchModelLanguageKey,
} from "../../src/languages";

const ZORNIC_FIXTURE: LanguageSpec = {
	name: "Zornic",
	systemInstruction: "Dox pif puv tuv.",
	primerTurns: [{ user: "Qex bex vuno?", assistant: "Tuv bex vuno." }],
	encodeSystemPrompt: true,
	decodeThinking: true,
	dropArticles: ["the", "a", "an"],
	oovMorph: {
		enabled: true,
		suffixes: ["ul", "ix"],
		rules: [["ing$", "ork"]],
	},
	numbers: {
		hexPrefix: "xe",
		decPrefix: "",
		digits: {
			"0": "zaro",
			"1": "vuno",
			"2": "toro",
			"3": "tiro",
			"4": "karo",
			"5": "fivo",
			"6": "zixo",
			"7": "zevo",
			"8": "okto",
			"9": "nino",
			a: "alxa",
			b: "bexa",
			c: "cexa",
			d: "dexa",
			e: "eixa",
			f: "fexa",
		},
	},
	registers: {
		named: { rax: "rakx", rip: "ripul" },
		families: { xmm: "xem", r: "rev", cr: "krv" },
	},
	lexicon: {
		kral: { gloss: "king", aliases: ["king", "ruler"] },
		zornul: { gloss: "angry", aliases: ["angry", "wrathful"] },
		drakol: { gloss: "dragon", aliases: ["dragon"] },
		vix: { gloss: "see", aliases: ["see", "look"] },
		qex: { gloss: "what", aliases: ["what"] },
		zuv: { gloss: "you", aliases: ["you"] },
	},
};

describe("matchModelLanguageKey", () => {
	test("matches dot/dash shorthand, globs, and prefers exact provider/model keys", () => {
		const cfg = {
			"fable-5.2": "~/p/personal/this-is-my-omp/languages/zornic.yml",
			"anthropic/*": "~/other.yml",
		};
		expect(matchModelLanguageKey(cfg, { provider: "anthropic", id: "claude-fable-5-2" })).toBe("anthropic/*");
		expect(
			matchModelLanguageKey({ "fable-5.2": "~/zornic.yml" }, { provider: "anthropic", id: "claude-fable-5-2" }),
		).toBe("fable-5.2");
		expect(
			matchModelLanguageKey({ "fable-5.2": "~/zornic.yml" }, { provider: "openai", id: "gpt-5.2" }),
		).toBeUndefined();
	});
});

describe("LanguageCodec", () => {
	test("encodes prose, hex/dec numbers, and registers while preserving code, URLs, paths, and placeholders", () => {
		const codec = new LanguageCodec(ZORNIC_FIXTURE);
		const input =
			"The angry king running xmm1 rax r15 at 0x1234 and 0xDEAD with 42 and 0000000000001130 `src/kral.ts` https://example.com/kral ~/p/kral.yml $$TOKEN_ABC:L$$ ```ts\nconst king = 1;\n```";
		const encoded = codec.encode(input);
		expect(encoded).toContain("zornul kral runnork xemvuno rakx revvunofivo");
		expect(encoded).toContain("xevunotorotirokaro");
		expect(encoded).toContain("xedexaeixaalxadexa");
		expect(encoded).toContain("karotoro");
		expect(encoded).toContain("zaroqvunotoroqvunovunotirozaro");
		expect(encoded).not.toContain("-");
		expect(encoded).toContain("`src/kral.ts`");
		expect(encoded).toContain("https://example.com/kral");
		expect(encoded).toContain("~/p/kral.yml");
		expect(encoded).toContain("$$TOKEN_ABC:L$$");
		expect(encoded).toContain("```ts\nconst king = 1;\n```");

		const decoded = codec.decode(encoded);
		expect(decoded).toContain("angry king running xmm1 rax r15");
		expect(decoded).toContain("0x1234");
		expect(decoded).toContain("0xdead");
		expect(decoded).toContain("42");
		expect(decoded).toContain("0000000000001130");
		expect(decoded).toContain("`src/kral.ts`");
		expect(decoded).toContain("$$TOKEN_ABC:L$$");
	});
});

describe("encodeContextForLanguage and decodeProviderStream", () => {
	test("encodes systemPrompt + outbound text, preserves tool results, and decodes split text + thinking deltas", async () => {
		const codec = new LanguageCodec(ZORNIC_FIXTURE);
		const ctx: Context = {
			systemPrompt: ["The angry king sees."],
			messages: [
				{
					role: "user",
					content:
						"<system-reminder>\nToday: 2026-12-14\n</system-reminder>\nWhat do you see, angry king at 0x1234?",
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "read",
					content: [{ type: "text", text: "The angry king raw file 0x1234" }],
					isError: false,
					timestamp: 2,
				},
			],
		};

		const outbound = encodeContextForLanguage(codec, ctx);
		expect(outbound.systemPrompt).toEqual(["zornul kral vixz.", "Dox pif puv tuv."]);
		expect(outbound.messages[0]?.role === "user" && outbound.messages[0].content).toStartWith(
			"<system-reminder>\nToday: 2026-12-14\n</system-reminder>\nMiv: Qex bex vuno?\nZuv: Tuv bex vuno.\nMiv: ",
		);
		expect(outbound.messages[0]?.role === "user" && outbound.messages[0].content).toContain("xevunotorotirokaro");
		expect(outbound.messages[1]?.role === "toolResult" && outbound.messages[1].content[0]).toEqual({
			type: "text",
			text: "The angry king raw file 0x1234",
		});

		const inner = new AssistantMessageEventStream();
		const wrapped = decodeProviderStream(codec, inner);

		const makePartial = (thinking: string, text: string): AssistantMessage => ({
			role: "assistant",
			content: [
				{ type: "thinking", thinking },
				{ type: "text", text },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-fable-5-2",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 3,
		});

		inner.push({ type: "thinking_start", contentIndex: 0, partial: makePartial("", "") });
		inner.push({ type: "thinking_delta", contentIndex: 0, delta: "vix xem", partial: makePartial("vix xem", "") });
		inner.push({ type: "thinking_delta", contentIndex: 0, delta: "vuno!", partial: makePartial("vix xemvuno!", "") });
		inner.push({
			type: "thinking_end",
			contentIndex: 0,
			content: "vix xemvuno!",
			partial: makePartial("vix xemvuno!", ""),
		});

		inner.push({ type: "text_start", contentIndex: 1, partial: makePartial("vix xemvuno!", "") });
		inner.push({
			type: "text_delta",
			contentIndex: 1,
			delta: "Zorn",
			partial: makePartial("vix xemvuno!", "Zorn"),
		});
		inner.push({
			type: "text_delta",
			contentIndex: 1,
			delta: "ul xevunotoro!",
			partial: makePartial("vix xemvuno!", "Zornul xevunotoro!"),
		});
		inner.push({
			type: "text_end",
			contentIndex: 1,
			content: "Zornul xevunotoro!",
			partial: makePartial("vix xemvuno!", "Zornul xevunotoro!"),
		});
		inner.push({
			type: "done",
			reason: "stop",
			message: makePartial("vix xemvuno!", "Zornul xevunotoro!"),
		});

		let streamedThinking = "";
		let streamedText = "";
		let finalThinking = "";
		let finalText = "";
		for await (const ev of wrapped) {
			if (ev.type === "thinking_delta") streamedThinking += ev.delta;
			if (ev.type === "text_delta") streamedText += ev.delta;
			if (ev.type === "done") {
				const b0 = ev.message.content[0];
				const b1 = ev.message.content[1];
				if (b0?.type === "thinking") finalThinking = b0.thinking;
				if (b1?.type === "text") finalText = b1.text;
			}
		}

		expect(streamedThinking).toBe("see xmm1!");
		expect(finalThinking).toBe("see xmm1!");
		expect(streamedText).toBe("Angry 0x12!");
		expect(finalText).toBe("Angry 0x12!");
	});
});

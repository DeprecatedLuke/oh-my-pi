import type { AssistantMessage, Context, Message } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { LanguageCodec } from "./codec";

const TRAILING_WORD_RE = /[A-Za-z0-9]+(?:[-'][A-Za-z0-9]*)*$/;
const LEADING_SYSTEM_REMINDERS_RE = /^((?:\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*)+)/;

function wrapWithPrimer(text: string, primerBlock: string): string {
	const match = LEADING_SYSTEM_REMINDERS_RE.exec(text);
	if (match) {
		const prefix = match[1]!;
		const body = text.slice(prefix.length);
		return `${prefix}${primerBlock}\nMiv: ${body}\nZuv:`;
	}
	return `${primerBlock}\nMiv: ${text}\nZuv:`;
}

function encodeMessage(codec: LanguageCodec, message: Message): Message {
	if (message.role === "user") {
		if (typeof message.content === "string") {
			return { ...message, content: codec.encode(message.content) };
		}
		return {
			...message,
			content: message.content.map(block =>
				block.type === "text" ? { ...block, text: codec.encode(block.text) } : block,
			),
		};
	}
	if (message.role === "assistant") {
		return {
			...message,
			content: message.content.map(block =>
				block.type === "text" ? { ...block, text: codec.encode(block.text) } : block,
			),
		};
	}
	// Tool results keep raw tool output intact so file contents/JSON/diffs aren't mangled.
	return message;
}

function decodeAssistantMessage(codec: LanguageCodec, message: AssistantMessage): AssistantMessage {
	return {
		...message,
		content: message.content.map(block => {
			if (block.type === "text") {
				return { ...block, text: codec.decode(block.text) };
			}
			if (codec.decodeThinking && block.type === "thinking") {
				return { ...block, thinking: codec.decode(block.thinking) };
			}
			return block;
		}),
	};
}

/**
 * Encodes outbound user/assistant text blocks (and optionally `systemPrompt`),
 * prepends any pure target-language `primerTurns` as in-message dialogue examples
 * on the first user message so the model replies natively in the language without
 * English instructions, and appends `systemInstruction` if configured.
 */
export function encodeContextForLanguage(codec: LanguageCodec, context: Context): Context {
	const messages = context.messages.map(msg => encodeMessage(codec, msg));
	if (codec.primerTurns.length > 0) {
		const firstUserIdx = messages.findIndex(m => m.role === "user");
		if (firstUserIdx !== -1) {
			const primerBlock = codec.primerTurns.map(t => `Miv: ${t.user}\nZuv: ${t.assistant}`).join("\n");
			const first = messages[firstUserIdx]!;
			if (first.role === "user") {
				if (typeof first.content === "string") {
					messages[firstUserIdx] = {
						...first,
						content: wrapWithPrimer(first.content, primerBlock),
					};
				} else {
					let injected = false;
					messages[firstUserIdx] = {
						...first,
						content: first.content.map(block => {
							if (!injected && block.type === "text") {
								injected = true;
								return { ...block, text: wrapWithPrimer(block.text, primerBlock) };
							}
							return block;
						}),
					};
				}
			}
		}
	}
	let systemPrompt = context.systemPrompt;
	if (codec.encodeSystemPrompt && systemPrompt) {
		systemPrompt = systemPrompt.map(part => codec.encode(part));
	}
	if (codec.systemInstruction) {
		systemPrompt = [...(systemPrompt ?? []), codec.systemInstruction];
	}
	return {
		...context,
		systemPrompt,
		messages,
	};
}

/**
 * Wraps an inbound `AssistantMessageEventStream` and decodes text deltas (and
 * optionally thinking deltas when `codec.decodeThinking` is enabled) back into English.
 */
export function decodeProviderStream(
	codec: LanguageCodec,
	inner: AssistantMessageEventStream,
): AssistantMessageEventStream {
	const out = new AssistantMessageEventStream();
	out.forwardLocalWorkFrom(inner);

	const pendingText = new Map<number, string>();
	const pendingThinking = new Map<number, string>();

	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done") {
					out.push({ ...event, message: decodeAssistantMessage(codec, event.message) });
					return;
				}
				if (event.type === "error") {
					out.push({ ...event, error: decodeAssistantMessage(codec, event.error) });
					return;
				}
				if (event.type === "text_start") {
					pendingText.set(event.contentIndex, "");
					out.push({ ...event, partial: decodeAssistantMessage(codec, event.partial) });
					continue;
				}
				if (event.type === "text_delta") {
					const idx = event.contentIndex;
					const combined = (pendingText.get(idx) ?? "") + event.delta;
					const trailing = TRAILING_WORD_RE.exec(combined);
					const cut = trailing ? trailing.index : combined.length;
					const settled = combined.slice(0, cut);
					pendingText.set(idx, combined.slice(cut));
					if (settled) {
						out.push({
							...event,
							delta: codec.decode(settled),
							partial: decodeAssistantMessage(codec, event.partial),
						});
					}
					continue;
				}
				if (event.type === "text_end") {
					const idx = event.contentIndex;
					const leftover = pendingText.get(idx) ?? "";
					pendingText.delete(idx);
					const partial = decodeAssistantMessage(codec, event.partial);
					if (leftover) {
						out.push({
							type: "text_delta",
							contentIndex: idx,
							delta: codec.decode(leftover),
							partial,
						});
					}
					out.push({
						...event,
						content: codec.decode(event.content),
						partial,
					});
					continue;
				}
				if (codec.decodeThinking && event.type === "thinking_start") {
					pendingThinking.set(event.contentIndex, "");
					out.push({ ...event, partial: decodeAssistantMessage(codec, event.partial) });
					continue;
				}
				if (codec.decodeThinking && event.type === "thinking_delta") {
					const idx = event.contentIndex;
					const combined = (pendingThinking.get(idx) ?? "") + event.delta;
					const trailing = TRAILING_WORD_RE.exec(combined);
					const cut = trailing ? trailing.index : combined.length;
					const settled = combined.slice(0, cut);
					pendingThinking.set(idx, combined.slice(cut));
					if (settled) {
						out.push({
							...event,
							delta: codec.decode(settled),
							partial: decodeAssistantMessage(codec, event.partial),
						});
					}
					continue;
				}
				if (codec.decodeThinking && event.type === "thinking_end") {
					const idx = event.contentIndex;
					const leftover = pendingThinking.get(idx) ?? "";
					pendingThinking.delete(idx);
					const partial = decodeAssistantMessage(codec, event.partial);
					if (leftover) {
						out.push({
							type: "thinking_delta",
							contentIndex: idx,
							delta: codec.decode(leftover),
							partial,
						});
					}
					out.push({
						...event,
						content: codec.decode(event.content),
						partial,
					});
					continue;
				}
				out.push(event);
			}
			out.end(decodeAssistantMessage(codec, await inner.result()));
		} catch (error) {
			out.fail(error);
		} finally {
			out.forwardLocalWorkFrom(undefined);
		}
	})();

	return out;
}

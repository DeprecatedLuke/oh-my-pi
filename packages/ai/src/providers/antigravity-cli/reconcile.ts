/** Maps omp's per-step transcript onto one stateful agy turn. */
import { createHash } from "node:crypto";
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { PROVIDER_IMAGE_OMISSION_TEXT, parseProviderImageOmission } from "../../images/shared";
import type {
	AntigravityCliCheckpoint,
	AntigravityCliToolCall,
	DeveloperMessage,
	ImageContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "../../types";
import inputChunkTemplate from "./input-chunk.md" with { type: "text" };
import inputFinalTemplate from "./input-final.md" with { type: "text" };
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import toolResultImagesTemplate from "./tool-result-images.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };
import transcriptChunkTemplate from "./transcript-chunk.md" with { type: "text" };
import transcriptFinalTemplate from "./transcript-final.md" with { type: "text" };

type ClampedPart = { type: "text"; text: string } | { type: "image"; digest: string };

interface ImageClampingState {
	metaDigest: string;
	parts: ClampedPart[];
	imageCount: number;
	omittedImages: number | "all";
}

/** What the live conversation received for one transcript message. */
export interface LedgerEntry {
	digest: string;
	/** Set for tool results: omp may prune them later while agy keeps the original. */
	toolCallId: string | undefined;
	/** Set when the message carried images: provider image-budget clamping may omit them later. */
	imageClamping?: ImageClampingState;
}
/** The leading transcript represented by the live conversation, one entry per message. */
export interface Ledger {
	entries: LedgerEntry[];
	pendingToolCallId?: string;
}

/** New user-side input for agy. */
export type InputMessage = UserMessage | DeveloperMessage;

export type TurnPlan =
	| { kind: "resume"; toolResult?: ToolResultMessage; input: InputMessage[] }
	| {
			kind: "restore";
			conversationId: string;
			digest: string;
			checkpoint: AntigravityCliCheckpoint;
			replay: Message[];
	  }
	| { kind: "fresh"; replay: Message[] };

/** Reuse only a visible prefix the live conversation holds; otherwise fork a recorded turn end or reseed. */
export function planTurn(messages: readonly Message[], ledger: Ledger | undefined): TurnPlan {
	if (
		ledger &&
		messages.length > ledger.entries.length &&
		ledger.entries.every((entry, index) => holds(entry, messages[index]!))
	) {
		// A user-interrupted step stays in agy's own trajectory; omp keeps only its partial text.
		const tail = messages
			.slice(ledger.entries.length)
			.filter(message => !(message.role === "assistant" && message.stopReason === "aborted"));
		const first = tail[0];
		const toolResult =
			ledger.pendingToolCallId !== undefined &&
			first?.role === "toolResult" &&
			first.toolCallId === ledger.pendingToolCallId
				? first
				: undefined;
		const input = toolResult ? tail.slice(1) : tail;
		if ((ledger.pendingToolCallId === undefined || toolResult) && input.every(isInputMessage)) {
			return { kind: "resume", toolResult, input };
		}
	}
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		if (transcriptDigest(messages.slice(0, index + 1)) !== payload.digest) continue;
		return {
			kind: "restore",
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint: payload.checkpoint,
			replay: messages.slice(index + 1),
		};
	}
	return { kind: "fresh", replay: [...messages] };
}

/**
 * Fingerprint the transcript's shape: user and developer content, tool call ids and names,
 * and which call each tool result answers. agy keeps its own copy of tool results, tool
 * arguments and its own steps, while omp rewrites those in place per request (secret
 * redaction, imaging, pruning), so their bytes would break continuation of a live turn.
 * Assistant messages from other providers keep their full content.
 */
export function transcriptDigest(messages: readonly Message[]): string {
	const hash = createHash("sha256");
	for (const message of messages) {
		hash.update(stableStringifyJson(messageContent(message)));
		hash.update("\n");
	}
	return hash.digest("hex");
}

/** Record `messages` as the transcript the live conversation now holds. */
export function ledgerEntries(messages: readonly Message[]): LedgerEntry[] {
	return messages.map(message => {
		const clamping = extractImageClampingState(message);
		return {
			digest: transcriptDigest([message]),
			toolCallId: message.role === "toolResult" ? message.toolCallId : undefined,
			...(clamping?.imageCount ? { imageClamping: clamping } : {}),
		};
	});
}

/**
 * Whether the live conversation still represents `message`. Tool-result pruning and provider
 * image-budget clamping only elide content agy already received, so those elisions keep the
 * live conversation intact instead of forcing a fresh full-history replay.
 */
function holds(entry: LedgerEntry, message: Message): boolean {
	if (message.role === "toolResult" && message.prunedAt !== undefined && message.toolCallId === entry.toolCallId)
		return true;
	if (entry.digest === transcriptDigest([message])) return true;
	const prior = entry.imageClamping;
	if (!prior) return false;
	const current = extractImageClampingState(message);
	if (!current || current.metaDigest !== prior.metaDigest) return false;
	const dropped = countRemovedImages(current.parts, prior.parts);
	if (dropped === undefined || dropped <= 0) return false;
	if (current.omittedImages === "all") return current.imageCount === 0;
	return typeof prior.omittedImages === "number" && current.omittedImages === prior.omittedImages + dropped;
}

/** agy truncates one prompt's text at this many UTF-8 bytes, keeping the start. */
export const AGY_PROMPT_BYTES = 192_000;
// agy wraps the prompt in `<USER_REQUEST>` and appends request metadata inside the same limit.
const PROMPT_RESERVE_BYTES = 4_096;
/** Maximum safe payload bytes for one ACP `session/prompt` call. */
export const SINGLE_PROMPT_BUDGET = AGY_PROMPT_BYTES - PROMPT_RESERVE_BYTES;
// Headroom for chunk headers/footers rendered from the static prompt templates.
const CHUNK_FRAMING_RESERVE = 512;
const MIN_SPLIT_SLICE_BYTES = 4_096;
// Images travel as separate media parts outside `<USER_REQUEST>` text; charge a small marker cost.
const IMAGE_BLOCK_BYTES = 256;
// Reserve 30% of the model context window for agy's system prompt, tools, output, and headroom.
const REPLAY_CONTEXT_FRACTION = 0.7;
const CONSERVATIVE_BYTES_PER_TOKEN = 3;

export interface ReplayBudgetOptions {
	/** Hard upper bound across all chunks; exceeding it throws a context-overflow error instead of truncating. */
	maxBytes?: number;
	/** Per-prompt UTF-8 byte ceiling (defaults to {@link SINGLE_PROMPT_BUDGET}). */
	chunkBytes?: number;
}

/**
 * Maximum total UTF-8 bytes to replay verbatim into a model with `contextWindow` tokens.
 * Above this ceiling, replay fails with a context-overflow error so omp compacts instead
 * of silently dropping history.
 */
export function maxReplayBytes(contextWindow: number | null | undefined): number | undefined {
	if (!contextWindow || contextWindow <= 0) return undefined;
	return Math.max(
		SINGLE_PROMPT_BUDGET,
		Math.floor(contextWindow * REPLAY_CONTEXT_FRACTION * CONSERVATIVE_BYTES_PER_TOKEN),
	);
}

/**
 * Split standalone prompt blocks (e.g. an oversized live user message or late tool result)
 * into sequential ACP prompts that each stay under {@link AGY_PROMPT_BYTES}, losing zero bytes.
 */
export function chunkInputBlocks(blocks: readonly ContentBlock[], options?: ReplayBudgetOptions): ContentBlock[][] {
	if (blocks.length === 0) return [];
	const limit = options?.chunkBytes ?? SINGLE_PROMPT_BUDGET;
	const totalBytes = blockBytes(blocks);
	if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
		throw contextOverflowError("input", totalBytes, options.maxBytes);
	}
	if (totalBytes <= limit) return [[...blocks]];
	const bodyLimit = Math.max(256, limit - CHUNK_FRAMING_RESERVE);
	const parts = packBlocks(blocks, bodyLimit);
	if (parts.length <= 1) return parts;
	const total = parts.length;
	return parts.map((partBlocks, index) => {
		const header =
			index < total - 1
				? prompt.render(inputChunkTemplate, { part: index + 1, total })
				: prompt.render(inputFinalTemplate, { part: total, total });
		return [{ type: "text", text: header }, ...partBlocks];
	});
}

/**
 * Replay earlier turns as labelled text and image blocks, then send trailing input directly.
 * Everything is preserved verbatim without silent clipping or middle-dropping:
 * - When the full transcript fits in one ACP prompt ({@link SINGLE_PROMPT_BUDGET}), returns
 *   a single prompt with zero overhead.
 * - When it exceeds one prompt but fits in the model's context budget (`options.maxBytes`),
 *   splits losslessly across sequential prompts (`<= chunkBytes` each) so agy never silently
 *   cuts the tail at {@link AGY_PROMPT_BYTES}.
 * - When it exceeds `options.maxBytes`, throws a `prompt is too long` context-overflow error
 *   so omp triggers compaction rather than silently discarding messages.
 * Tool calls appear in the agy-facing form recorded on their step.
 */
export function replayPrompts(replay: readonly Message[], options?: ReplayBudgetOptions): ContentBlock[][] {
	let split = replay.length;
	while (split > 0 && isInputMessage(replay[split - 1]!)) split--;
	const input = replay.slice(split).flatMap(message => (isInputMessage(message) ? inputBlocks(message) : []));
	if (split === 0) return chunkInputBlocks(input, options);
	const calls = new Map<string, AntigravityCliToolCall>();
	for (const message of replay) {
		if (message.role !== "assistant" || message.providerPayload?.type !== "antigravityCli") continue;
		const call = message.providerPayload.call;
		const id = message.content.find(part => part.type === "toolCall")?.id;
		if (call && id) calls.set(id, call);
	}
	const history = replay.slice(0, split).flatMap(message => historyBlocks(message, calls));
	const open: ContentBlock = { type: "text", text: prompt.render(transcriptTemplate) };
	const close: ContentBlock = { type: "text", text: "## End of earlier conversation" };
	const limit = options?.chunkBytes ?? SINGLE_PROMPT_BUDGET;
	const totalBytes = blockBytes([open, ...history, close, ...input]);
	if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
		throw contextOverflowError("replayed transcript", totalBytes, options.maxBytes);
	}
	if (totalBytes <= limit) return [[open, ...history, close, ...input]];

	const bodyLimit = Math.max(256, limit - CHUNK_FRAMING_RESERVE);
	const historyParts = packBlocks(history, bodyLimit);
	const totalHistory = historyParts.length;
	const lastHistory = historyParts[totalHistory - 1]!;
	const finalHeader: ContentBlock =
		totalHistory > 1
			? {
					type: "text",
					text: prompt.render(transcriptFinalTemplate, { part: totalHistory, total: totalHistory }),
				}
			: open;
	if (
		input.length === 0 ||
		(totalHistory > 1 && blockBytes([finalHeader, ...lastHistory, close, ...input]) <= limit)
	) {
		const prompts: ContentBlock[][] = [];
		for (let index = 0; index < totalHistory - 1; index++) {
			prompts.push([
				{
					type: "text",
					text: prompt.render(transcriptChunkTemplate, { part: index + 1, total: totalHistory, multi: true }),
				},
				...historyParts[index]!,
			]);
		}
		prompts.push([finalHeader, ...lastHistory, close, ...input]);
		return prompts;
	}

	const prompts: ContentBlock[][] = [];
	for (let index = 0; index < totalHistory; index++) {
		const header: ContentBlock = {
			type: "text",
			text: prompt.render(transcriptChunkTemplate, {
				part: index + 1,
				total: totalHistory,
				multi: totalHistory > 1,
			}),
		};
		const tail = index === totalHistory - 1 ? [close] : [];
		prompts.push([header, ...historyParts[index]!, ...tail]);
	}
	return [...prompts, ...chunkInputBlocks(input, { chunkBytes: limit })];
}

function contextOverflowError(kind: string, totalBytes: number, maxBytes: number): Error {
	return new Error(
		`prompt is too long: ${kind} (${totalBytes} bytes) exceeds Antigravity CLI context budget (${maxBytes} bytes)`,
	);
}

/** One message as labelled blocks; `calls` maps a tool call id to the form agy received it in. */
function historyBlocks(message: Message, calls: ReadonlyMap<string, AntigravityCliToolCall>): ContentBlock[] {
	const tag = message.role === "toolResult" ? "tool_result" : message.role;
	const attrs =
		message.role === "toolResult"
			? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(calls.get(message.toolCallId)?.name ?? message.toolName)} error=${message.isError}`
			: "";
	const blocks: ContentBlock[] = [{ type: "text", text: `<${tag}${attrs}>` }];
	if (typeof message.content === "string") blocks.push({ type: "text", text: message.content });
	else
		for (const part of message.content) {
			switch (part.type) {
				case "text":
					blocks.push({ type: "text", text: part.text });
					break;
				case "image":
					blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
					break;
				case "thinking":
					blocks.push({ type: "text", text: `<thinking>${part.thinking}</thinking>` });
					break;
				case "toolCall": {
					const call = calls.get(part.id) ?? part;
					blocks.push({
						type: "text",
						text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(call.name)}>${stableStringifyJson(call.arguments)}</tool_call>`,
					});
					break;
				}
			}
		}
	blocks.push({ type: "text", text: `</${tag}>` });
	return blocks;
}

/** Pack blocks sequentially into chunks `<= maxBytes`, splitting oversized text blocks on UTF-8 boundaries. */
function packBlocks(blocks: readonly ContentBlock[], maxBytes: number): ContentBlock[][] {
	const chunks: ContentBlock[][] = [];
	let current: ContentBlock[] = [];
	let currentBytes = 0;
	const minSlice = Math.min(MIN_SPLIT_SLICE_BYTES, Math.max(4, Math.floor(maxBytes / 4)));
	const flush = () => {
		if (current.length === 0) return;
		chunks.push(current);
		current = [];
		currentBytes = 0;
	};
	for (const block of blocks) {
		if (block.type !== "text") {
			if (current.length > 0 && currentBytes + IMAGE_BLOCK_BYTES > maxBytes) flush();
			current.push(block);
			currentBytes += IMAGE_BLOCK_BYTES;
			continue;
		}
		const buf = Buffer.from(block.text, "utf8");
		if (currentBytes + buf.length <= maxBytes) {
			current.push(block);
			currentBytes += buf.length;
			continue;
		}
		if (buf.length <= maxBytes) {
			flush();
			current.push(block);
			currentBytes = buf.length;
			continue;
		}
		let offset = 0;
		while (offset < buf.length) {
			let room = maxBytes - currentBytes;
			if (current.length > 0 && room < minSlice && buf.length - offset > room) {
				flush();
				room = maxBytes;
			}
			if (buf.length - offset <= room) {
				current.push({ type: "text", text: buf.subarray(offset).toString("utf8") });
				currentBytes += buf.length - offset;
				break;
			}
			const end = splitUtf8Head(buf, offset, room);
			current.push({ type: "text", text: buf.subarray(offset, end).toString("utf8") });
			flush();
			offset = end;
		}
	}
	flush();
	return chunks;
}

/** Find a valid UTF-8 split point in `(offset, offset + maxBytes]`, preferring a trailing newline. */
function splitUtf8Head(buf: Buffer, offset: number, maxBytes: number): number {
	let end = Math.min(offset + maxBytes, buf.length);
	if (end >= buf.length) return buf.length;
	while (end > offset && (buf[end]! & 0xc0) === 0x80) end--;
	if (end <= offset) {
		end = offset + 1;
		while (end < buf.length && (buf[end]! & 0xc0) === 0x80) end++;
		return end;
	}
	const minNewline = offset + Math.floor((end - offset) * 0.75);
	for (let index = end - 1; index >= minNewline; index--) {
		if (buf[index] === 0x0a) return index + 1;
	}
	return end;
}

export function blockBytes(blocks: readonly ContentBlock[]): number {
	let total = 0;
	for (const block of blocks) total += block.type === "text" ? Buffer.byteLength(block.text) : IMAGE_BLOCK_BYTES;
	return total;
}

/**
 * Supply the actual delayed result only after agy's old prompt has confirmed cancellation.
 * `name` is the tool name agy called.
 */
export function lateToolResultPrompt(result: ToolResultMessage, name: string): ContentBlock[] {
	return [
		{ type: "text", text: prompt.render(lateToolResultTemplate, { toolName: name, isError: result.isError }) },
		...contentBlocks(result.content),
		{ type: "text", text: "</tool_result>" },
	];
}

/**
 * Deliver MCP tool-result images as ACP prompt blocks because agy offloads MCP media to unexposed files.
 * `name` is the tool name agy called.
 */
export function toolResultImagesPrompt(result: ToolResultMessage, name: string): ContentBlock[] {
	const images = result.content.filter((part): part is ImageContent => part.type === "image");
	if (images.length === 0) return [];
	return [
		{ type: "text", text: prompt.render(toolResultImagesTemplate, { toolName: name, isError: result.isError }) },
		...contentBlocks(images),
		{ type: "text", text: "</tool_result>" },
	];
}

/** ACP input preserves text/image ordering and the complete image bytes. */
export function inputBlocks(message: InputMessage): ContentBlock[] {
	return contentBlocks(message.content);
}

/** Whether a transcript message can be sent directly as ACP user input. */
export function isInputMessage(message: Message): message is InputMessage {
	return message.role === "user" || message.role === "developer";
}

function contentBlocks(content: string | readonly (TextContent | ImageContent)[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map(part =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", data: part.data, mimeType: part.mimeType },
	);
}

function messageContent(message: Message): unknown {
	switch (message.role) {
		case "toolResult":
			return { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName };
		case "assistant":
			if (message.api === "antigravity-acp")
				return {
					role: message.role,
					toolCalls: message.content.flatMap(part =>
						part.type === "toolCall" ? [{ id: part.id, name: part.name }] : [],
					),
				};
			break;
	}
	const content =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content.flatMap((part): unknown[] => {
					switch (part.type) {
						case "text":
							return [{ type: part.type, text: part.text }];
						case "image":
							return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
						case "thinking":
							return [{ type: part.type, thinking: part.thinking }];
						case "toolCall":
							return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
						// Opaque blocks from other providers are not sent to agy.
						default:
							return [];
					}
				});
	return { role: message.role, content };
}
function extractImageClampingState(message: Message): ImageClampingState | undefined {
	if (message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") return undefined;
	if (!Array.isArray(message.content)) return undefined;
	let imageCount = 0;
	const parts: ClampedPart[] = [];
	for (const part of message.content) {
		if (part.type === "image") {
			imageCount++;
			parts.push({
				type: "image",
				digest: createHash("sha256")
					.update(stableStringifyJson({ data: part.data, mimeType: part.mimeType }))
					.digest("hex"),
			});
		} else if (part.type === "text") {
			parts.push({ type: "text", text: part.text });
		}
	}
	let start = 0;
	let end = parts.length;
	let omittedImages: number | "all" = 0;
	const last = parts[end - 1];
	if (imageCount === 0 && last?.type === "text" && last.text === PROVIDER_IMAGE_OMISSION_TEXT) {
		omittedImages = "all";
		end--;
	} else {
		let summed = 0;
		while (end > start) {
			const tail = parts[end - 1]!;
			const count = tail.type === "text" ? parseProviderImageOmission(tail.text) : undefined;
			if (count === undefined) break;
			summed += count;
			end--;
		}
		while (start < end) {
			const head = parts[start]!;
			const count = head.type === "text" ? parseProviderImageOmission(head.text) : undefined;
			if (count === undefined) break;
			summed += count;
			start++;
		}
		omittedImages = summed;
	}
	const meta =
		message.role === "toolResult"
			? { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }
			: { role: message.role };
	return {
		metaDigest: createHash("sha256").update(stableStringifyJson(meta)).digest("hex"),
		parts: start === 0 && end === parts.length ? parts : parts.slice(start, end),
		imageCount,
		omittedImages,
	};
}

/** Count images removed from `original` to reach `candidate`, or `undefined` if any text or retained image moved/changed. */
function countRemovedImages(candidate: readonly ClampedPart[], original: readonly ClampedPart[]): number | undefined {
	let c = 0;
	let dropped = 0;
	for (const orig of original) {
		const cur = candidate[c];
		if (orig.type === "text") {
			if (cur?.type !== "text" || cur.text !== orig.text) return undefined;
			c++;
		} else if (cur?.type === "image" && cur.digest === orig.digest) {
			c++;
		} else {
			dropped++;
		}
	}
	return c === candidate.length ? dropped : undefined;
}

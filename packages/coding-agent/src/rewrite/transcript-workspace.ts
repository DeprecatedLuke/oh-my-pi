import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	ToolResultMessage,
	UserContentBlock,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import {
	type BashExecutionMessage,
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	type CustomMessage,
	type FileMentionMessage,
	type PythonExecutionMessage,
	sanitizeAssistantForReparentedHistory,
} from "../session/messages";

const MESSAGES_SUBDIR = "messages";
const INDEX_FILENAME = "INDEX.md";
const PREVIEW_MAX_CHARS = 120;
const NEW_MESSAGE_FILE_RE = /^(\d+)-(user|assistant)(?:-[^.]+)?\.(?:md|txt)$/i;

type StagedBlockRef =
	| { kind: "text"; file: string; original: string }
	| { kind: "image"; file: string; original: string; image: ImageContent }
	| { kind: "thinking"; file: string; original: string; summary?: boolean; narration?: true }
	| { kind: "toolCall"; file: string; original: string; id: string; originalName: string };

type StagedMessageRecord =
	| { kind: "user"; index: number; template: UserMessage; stringContent: boolean; blocks: StagedBlockRef[] }
	| {
			kind: "developer";
			index: number;
			template: Extract<AgentMessage, { role: "developer" }>;
			stringContent: boolean;
			blocks: StagedBlockRef[];
	  }
	| { kind: "assistant"; index: number; template: AssistantMessage; blocks: StagedBlockRef[] }
	| { kind: "toolResult"; index: number; template: ToolResultMessage; blocks: StagedBlockRef[] }
	| {
			kind: "bashExecution";
			index: number;
			template: BashExecutionMessage;
			commandFile: string;
			originalCommand: string;
			outputFile: string;
			originalOutput: string;
			images: Array<{ file: string; original: string; image: ImageContent }>;
	  }
	| {
			kind: "pythonExecution";
			index: number;
			template: PythonExecutionMessage;
			codeFile: string;
			originalCode: string;
			outputFile: string;
			originalOutput: string;
	  }
	| {
			kind: "custom";
			index: number;
			template: CustomMessage;
			stringContent: boolean;
			blocks: StagedBlockRef[];
	  }
	| {
			kind: "compactionSummary";
			index: number;
			template: CompactionSummaryMessage;
			file: string;
			original: string;
	  }
	| {
			kind: "branchSummary";
			index: number;
			template: BranchSummaryMessage;
			file: string;
			original: string;
	  }
	| {
			kind: "fileMention";
			index: number;
			template: FileMentionMessage;
			files: Array<{
				file: string;
				original: string;
				entry: FileMentionMessage["files"][number];
				imageOnly: boolean;
			}>;
	  };

/** Host-owned staging metadata kept out of the agent's workspace so ids and metadata cannot be corrupted. */
export interface StagedTranscript {
	readonly dir: string;
	readonly messagesDir: string;
	readonly indexPath: string;
	readonly records: readonly StagedMessageRecord[];
	readonly trackedFiles: ReadonlySet<string>;
	readonly originalMessageCount: number;
	readonly stagedFileCount: number;
}

export interface TranscriptRewriteStats {
	readonly originalMessages: number;
	readonly rewrittenMessages: number;
	readonly modifiedFiles: number;
	readonly deletedFiles: number;
	readonly addedFiles: number;
}

export interface ReconstructTranscriptResult {
	readonly messages: AgentMessage[];
	readonly errors: string[];
	readonly stats: TranscriptRewriteStats;
	readonly changed: boolean;
}

interface IndexEntry {
	readonly messageIndex: number;
	readonly role: string;
	readonly relPath: string;
	readonly chars: number;
	readonly lines: number;
	readonly preview: string;
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function sanitizeSlug(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return cleaned || "item";
}

function oneLinePreview(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= PREVIEW_MAX_CHARS) return collapsed;
	return `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}

function countLines(text: string): number {
	if (!text) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count++;
	}
	return count;
}

function imageMarkerText(image: ImageContent): string {
	return `[image: ${image.mimeType}]`;
}

function flattenCompactionSummary(message: CompactionSummaryMessage): string {
	const parts: string[] = [];
	if (message.summary.trim()) parts.push(message.summary);
	for (const promptBlock of message.retainedPrompts ?? []) {
		if (promptBlock.text.trim()) parts.push(promptBlock.text);
	}
	for (const block of message.blocks ?? []) {
		if (block.type === "text" && block.text.trim()) parts.push(block.text);
	}
	return parts.join("\n\n");
}

async function readOptionalText(filePath: string): Promise<string | null> {
	try {
		return await Bun.file(filePath).text();
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

function normalizeUserTextContent(
	blocks: readonly (TextContent | ImageContent)[],
	preferString: boolean,
): string | (TextContent | ImageContent)[] {
	if (preferString && blocks.length === 1 && blocks[0]?.type === "text") {
		return blocks[0].text;
	}
	return [...blocks];
}

function normalizeErrorAssistant(message: AssistantMessage, modified: boolean): AssistantMessage {
	const sanitized = sanitizeAssistantForReparentedHistory(message);
	const base: AssistantMessage = {
		...sanitized,
		providerPayload: undefined,
		responseId: undefined,
		retryRecovery: undefined,
	};
	if (modified && base.stopReason === "error" && base.content.length > 0) {
		return { ...base, stopReason: "stop", errorMessage: undefined };
	}
	return base;
}

/**
 * Materialize an active context's messages into an isolated directory of plain
 * editable files (`messages/*`) plus a concise `INDEX.md`, returning host-side
 * metadata to reconstruct valid `AgentMessage[]` after editing.
 */
export async function stageTranscriptWorkspace(
	messages: readonly AgentMessage[],
	dir: string,
): Promise<StagedTranscript> {
	const messagesDir = path.join(dir, MESSAGES_SUBDIR);
	await fs.mkdir(messagesDir, { recursive: true });

	const records: StagedMessageRecord[] = [];
	const trackedFiles = new Set<string>();
	const indexEntries: IndexEntry[] = [];
	const pendingWrites: Array<Promise<unknown>> = [];

	const addFile = (messageIndex: number, role: string, filename: string, content: string): string => {
		const relPath = `${MESSAGES_SUBDIR}/${filename}`;
		const absPath = path.join(messagesDir, filename);
		trackedFiles.add(filename);
		indexEntries.push({
			messageIndex,
			role,
			relPath,
			chars: content.length,
			lines: countLines(content),
			preview: oneLinePreview(content),
		});
		pendingWrites.push(Bun.write(absPath, content));
		return filename;
	};

	const stageMixedContent = (
		messageIndex: number,
		roleLabel: string,
		prefix: string,
		content: string | readonly UserContentBlock[],
	): { stringContent: boolean; blocks: StagedBlockRef[] } => {
		if (typeof content === "string") {
			const file = addFile(messageIndex, roleLabel, `${prefix}.md`, content);
			return { stringContent: true, blocks: [{ kind: "text", file, original: content }] };
		}
		const blocks: StagedBlockRef[] = [];
		const textCount = content.filter(b => b.type === "text").length;
		let textIdx = 0;
		let imgIdx = 0;
		for (const block of content) {
			if (block.type === "text") {
				textIdx++;
				const suffix = textCount === 1 ? "" : `-${pad2(textIdx)}`;
				const file = addFile(messageIndex, roleLabel, `${prefix}${suffix}.md`, block.text);
				blocks.push({ kind: "text", file, original: block.text });
			} else if (block.type === "image") {
				imgIdx++;
				const marker = imageMarkerText(block);
				const file = addFile(messageIndex, `${roleLabel}:image`, `${prefix}-image-${pad2(imgIdx)}.txt`, marker);
				blocks.push({ kind: "image", file, original: marker, image: block });
			}
		}
		return { stringContent: false, blocks };
	};

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		const msgNum = i + 1;
		const p = String(msgNum).padStart(4, "0");

		switch (message.role) {
			case "user": {
				const { stringContent, blocks } = stageMixedContent(msgNum, "user", `${p}-user`, message.content);
				records.push({ kind: "user", index: msgNum, template: message, stringContent, blocks });
				break;
			}
			case "developer": {
				const { stringContent, blocks } = stageMixedContent(msgNum, "developer", `${p}-developer`, message.content);
				records.push({ kind: "developer", index: msgNum, template: message, stringContent, blocks });
				break;
			}
			case "assistant": {
				const blocks: StagedBlockRef[] = [];
				let partIdx = 0;
				for (const block of message.content) {
					if (block.type === "thinking") {
						partIdx++;
						const file = addFile(
							msgNum,
							"assistant:thinking",
							`${p}-assistant-${pad2(partIdx)}-thinking.md`,
							block.thinking,
						);
						blocks.push({
							kind: "thinking",
							file,
							original: block.thinking,
							summary: block.summary,
							narration: block.narration ? true : undefined,
						});
					} else if (block.type === "text") {
						partIdx++;
						const file = addFile(msgNum, "assistant:text", `${p}-assistant-${pad2(partIdx)}-text.md`, block.text);
						blocks.push({ kind: "text", file, original: block.text });
					} else if (block.type === "toolCall") {
						partIdx++;
						const json = `${JSON.stringify({ name: block.name, arguments: block.arguments }, null, 2)}\n`;
						const file = addFile(
							msgNum,
							`assistant:toolCall(${block.name})`,
							`${p}-assistant-${pad2(partIdx)}-toolcall-${sanitizeSlug(block.name)}.json`,
							json,
						);
						blocks.push({
							kind: "toolCall",
							file,
							original: json,
							id: block.id,
							originalName: block.name,
						});
					}
					// Replay-bound blocks (redactedThinking, anthropicServerTool) cannot move to an independent session.
				}
				if (blocks.length > 0) {
					records.push({ kind: "assistant", index: msgNum, template: message, blocks });
				}
				break;
			}
			case "toolResult": {
				const slug = sanitizeSlug(message.toolName);
				const { blocks } = stageMixedContent(
					msgNum,
					`toolResult(${message.toolName})`,
					`${p}-toolresult-${slug}`,
					message.content,
				);
				records.push({ kind: "toolResult", index: msgNum, template: message, blocks });
				break;
			}
			case "bashExecution": {
				const commandFile = addFile(msgNum, "bash:command", `${p}-bash-command.txt`, message.command);
				const outputFile = addFile(msgNum, "bash:output", `${p}-bash-output.txt`, message.output);
				const images: Array<{ file: string; original: string; image: ImageContent }> = [];
				for (let imgIdx = 0; imgIdx < (message.images?.length ?? 0); imgIdx++) {
					const image = message.images![imgIdx]!;
					const marker = imageMarkerText(image);
					const file = addFile(msgNum, "bash:image", `${p}-bash-image-${pad2(imgIdx + 1)}.txt`, marker);
					images.push({ file, original: marker, image });
				}
				records.push({
					kind: "bashExecution",
					index: msgNum,
					template: message,
					commandFile,
					originalCommand: message.command,
					outputFile,
					originalOutput: message.output,
					images,
				});
				break;
			}
			case "pythonExecution": {
				const codeFile = addFile(msgNum, "python:code", `${p}-python-code.txt`, message.code);
				const outputFile = addFile(msgNum, "python:output", `${p}-python-output.txt`, message.output);
				records.push({
					kind: "pythonExecution",
					index: msgNum,
					template: message,
					codeFile,
					originalCode: message.code,
					outputFile,
					originalOutput: message.output,
				});
				break;
			}
			case "custom":
			case "hookMessage": {
				const customTemplate: CustomMessage =
					message.role === "custom"
						? message
						: {
								role: "custom",
								customType: message.customType,
								content: message.content,
								display: message.display,
								details: message.details,
								attribution: message.attribution,
								timestamp: message.timestamp,
							};
				const slug = sanitizeSlug(customTemplate.customType);
				const { stringContent, blocks } = stageMixedContent(
					msgNum,
					`custom(${customTemplate.customType})`,
					`${p}-custom-${slug}`,
					customTemplate.content,
				);
				records.push({ kind: "custom", index: msgNum, template: customTemplate, stringContent, blocks });
				break;
			}
			case "compactionSummary": {
				const flattened = flattenCompactionSummary(message);
				const file = addFile(msgNum, "compactionSummary", `${p}-compaction-summary.md`, flattened);
				records.push({ kind: "compactionSummary", index: msgNum, template: message, file, original: flattened });
				break;
			}
			case "branchSummary": {
				const file = addFile(msgNum, "branchSummary", `${p}-branch-summary.md`, message.summary);
				records.push({ kind: "branchSummary", index: msgNum, template: message, file, original: message.summary });
				break;
			}
			case "fileMention": {
				const stagedFiles: Array<{
					file: string;
					original: string;
					entry: FileMentionMessage["files"][number];
					imageOnly: boolean;
				}> = [];
				for (let fIdx = 0; fIdx < message.files.length; fIdx++) {
					const entry = message.files[fIdx]!;
					const baseSlug = sanitizeSlug(path.basename(entry.path));
					if (entry.image && !entry.content) {
						const marker = `${entry.path}\n${imageMarkerText(entry.image)}`;
						const file = addFile(
							msgNum,
							`fileMention(${entry.path})`,
							`${p}-file-mention-${pad2(fIdx + 1)}-${baseSlug}.txt`,
							marker,
						);
						stagedFiles.push({ file, original: marker, entry, imageOnly: true });
					} else {
						const file = addFile(
							msgNum,
							`fileMention(${entry.path})`,
							`${p}-file-mention-${pad2(fIdx + 1)}-${baseSlug}.md`,
							entry.content,
						);
						stagedFiles.push({ file, original: entry.content, entry, imageOnly: false });
					}
				}
				records.push({ kind: "fileMention", index: msgNum, template: message, files: stagedFiles });
				break;
			}
		}
	}

	const indexLines: string[] = [
		"# Transcript Index",
		"",
		`Messages: ${messages.length} | Files: ${indexEntries.length}`,
		"",
		"| Msg | Role | File | Lines | Chars | Preview |",
		"| --- | --- | --- | ---: | ---: | --- |",
	];
	for (const entry of indexEntries) {
		const safePreview = entry.preview.replace(/\|/g, "\\|");
		indexLines.push(
			`| ${String(entry.messageIndex).padStart(4, "0")} | ${entry.role} | \`${entry.relPath}\` | ${entry.lines} | ${entry.chars} | ${safePreview} |`,
		);
	}
	indexLines.push("");
	const indexPath = path.join(dir, INDEX_FILENAME);
	pendingWrites.push(Bun.write(indexPath, indexLines.join("\n")));
	await Promise.all(pendingWrites);

	return {
		dir,
		messagesDir,
		indexPath,
		records,
		trackedFiles,
		originalMessageCount: messages.length,
		stagedFileCount: indexEntries.length,
	};
}

/**
 * Re-read the staged transcript workspace, validate any edited tool-call JSON,
 * sanitize replay-bound provider state, and enforce ToolCall ↔ ToolResult
 * pairing so the resulting messages are safe to seed a fresh independent session.
 */
export async function readRewrittenTranscript(staged: StagedTranscript): Promise<ReconstructTranscriptResult> {
	const errors: string[] = [];
	let modifiedFiles = 0;
	let deletedFiles = 0;
	let addedFiles = 0;

	const trackFileState = (current: string | null, original: string): { text: string | null; modified: boolean } => {
		if (current === null || current.trim().length === 0) {
			if (original.trim().length > 0 || current === null) {
				deletedFiles++;
			}
			return { text: null, modified: current !== original };
		}
		const modified = current !== original;
		if (modified) modifiedFiles++;
		return { text: current, modified };
	};

	interface OrderedMessage {
		readonly sortKey: number;
		readonly tieBreaker: number;
		readonly message: AgentMessage;
	}

	const ordered: OrderedMessage[] = [];

	const readMixedBlocks = async (
		blocks: readonly StagedBlockRef[],
	): Promise<{ content: (TextContent | ImageContent)[]; anyModified: boolean }> => {
		const content: (TextContent | ImageContent)[] = [];
		let anyModified = false;
		for (const block of blocks) {
			const current = await readOptionalText(path.join(staged.messagesDir, block.file));
			const state = trackFileState(current, block.original);
			if (state.modified) anyModified = true;
			if (state.text === null) continue;
			if (block.kind === "text") {
				content.push({ type: "text", text: state.text });
			} else if (block.kind === "image") {
				content.push(block.image);
			}
		}
		return { content, anyModified };
	};

	for (const record of staged.records) {
		switch (record.kind) {
			case "user": {
				const { content, anyModified } = await readMixedBlocks(record.blocks);
				if (content.length === 0) break;
				const next: UserMessage = {
					...record.template,
					content: normalizeUserTextContent(content, record.stringContent),
					// Drop stale richText whenever the plain content changed so display and LLM stay aligned.
					...(anyModified ? { richText: undefined } : {}),
				};
				ordered.push({ sortKey: record.index, tieBreaker: 0, message: next });
				break;
			}
			case "developer": {
				const { content } = await readMixedBlocks(record.blocks);
				if (content.length === 0) break;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						...record.template,
						content: normalizeUserTextContent(content, record.stringContent),
					},
				});
				break;
			}
			case "assistant": {
				const content: AssistantMessage["content"] = [];
				let anyModified = false;
				for (const block of record.blocks) {
					const current = await readOptionalText(path.join(staged.messagesDir, block.file));
					const state = trackFileState(current, block.original);
					if (state.modified) anyModified = true;
					if (state.text === null) continue;
					if (block.kind === "thinking") {
						content.push({
							type: "thinking",
							thinking: state.text,
							...(block.summary !== undefined && !state.modified ? { summary: block.summary } : {}),
							...(block.narration ? { narration: true } : {}),
						});
					} else if (block.kind === "text") {
						content.push({ type: "text", text: state.text });
					} else if (block.kind === "toolCall") {
						let parsed: unknown;
						try {
							parsed = JSON.parse(state.text);
						} catch (err) {
							errors.push(
								`${MESSAGES_SUBDIR}/${block.file}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
							);
							continue;
						}
						if (!isRecord(parsed)) {
							errors.push(
								`${MESSAGES_SUBDIR}/${block.file}: expected a JSON object with "name" and "arguments"`,
							);
							continue;
						}
						const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "";
						if (!name) {
							errors.push(`${MESSAGES_SUBDIR}/${block.file}: "name" must be a non-empty string`);
							continue;
						}
						if (!isRecord(parsed.arguments)) {
							errors.push(`${MESSAGES_SUBDIR}/${block.file}: "arguments" must be a JSON object`);
							continue;
						}
						content.push({
							type: "toolCall",
							id: block.id,
							name,
							arguments: parsed.arguments,
						});
					}
				}
				if (content.length === 0) break;
				const next = normalizeErrorAssistant({ ...record.template, content }, anyModified);
				ordered.push({ sortKey: record.index, tieBreaker: 0, message: next });
				break;
			}
			case "toolResult": {
				const { content, anyModified } = await readMixedBlocks(record.blocks);
				if (content.length === 0) break;
				const next: ToolResultMessage = {
					...record.template,
					content,
					// Clear cached tool details and prune markers if the content changed so stale text never leaks.
					...(anyModified ? { details: undefined, prunedAt: undefined } : {}),
				};
				ordered.push({ sortKey: record.index, tieBreaker: 0, message: next });
				break;
			}
			case "bashExecution": {
				const cmdState = trackFileState(
					await readOptionalText(path.join(staged.messagesDir, record.commandFile)),
					record.originalCommand,
				);
				const outState = trackFileState(
					await readOptionalText(path.join(staged.messagesDir, record.outputFile)),
					record.originalOutput,
				);
				const keptImages: ImageContent[] = [];
				let imageChanged = false;
				for (const img of record.images) {
					const state = trackFileState(
						await readOptionalText(path.join(staged.messagesDir, img.file)),
						img.original,
					);
					if (state.modified) imageChanged = true;
					if (state.text !== null) keptImages.push(img.image);
				}
				if (cmdState.text === null && outState.text === null && keptImages.length === 0) break;
				const anyModified = cmdState.modified || outState.modified || imageChanged;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						...record.template,
						command: cmdState.text ?? "",
						output: outState.text ?? "",
						images: keptImages.length > 0 ? keptImages : undefined,
						...(anyModified ? { meta: undefined } : {}),
					},
				});
				break;
			}
			case "pythonExecution": {
				const codeState = trackFileState(
					await readOptionalText(path.join(staged.messagesDir, record.codeFile)),
					record.originalCode,
				);
				const outState = trackFileState(
					await readOptionalText(path.join(staged.messagesDir, record.outputFile)),
					record.originalOutput,
				);
				if (codeState.text === null && outState.text === null) break;
				const anyModified = codeState.modified || outState.modified;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						...record.template,
						code: codeState.text ?? "",
						output: outState.text ?? "",
						...(anyModified ? { meta: undefined } : {}),
					},
				});
				break;
			}
			case "custom": {
				const { content, anyModified } = await readMixedBlocks(record.blocks);
				if (content.length === 0) break;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						...record.template,
						content: normalizeUserTextContent(content, record.stringContent),
						...(anyModified ? { details: undefined } : {}),
					},
				});
				break;
			}
			case "compactionSummary": {
				const state = trackFileState(
					await readOptionalText(path.join(staged.messagesDir, record.file)),
					record.original,
				);
				if (state.text === null) break;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						role: "compactionSummary",
						summary: state.text,
						tokensBefore: record.template.tokensBefore,
						timestamp: record.template.timestamp,
					},
				});
				break;
			}
			case "branchSummary": {
				const state = trackFileState(
					await readOptionalText(path.join(staged.messagesDir, record.file)),
					record.original,
				);
				if (state.text === null) break;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						...record.template,
						summary: state.text,
					},
				});
				break;
			}
			case "fileMention": {
				const keptFiles: FileMentionMessage["files"] = [];
				for (const item of record.files) {
					const state = trackFileState(
						await readOptionalText(path.join(staged.messagesDir, item.file)),
						item.original,
					);
					if (state.text === null) continue;
					if (item.imageOnly) {
						keptFiles.push(item.entry);
					} else {
						keptFiles.push({
							...item.entry,
							content: state.text,
							...(state.modified
								? { lineCount: countLines(state.text), byteSize: Buffer.byteLength(state.text, "utf8") }
								: {}),
						});
					}
				}
				if (keptFiles.length === 0) break;
				ordered.push({
					sortKey: record.index,
					tieBreaker: 0,
					message: {
						...record.template,
						files: keptFiles,
					},
				});
				break;
			}
		}
	}

	// Pick up newly created message files (`NNNN-user.md`, `NNNN-assistant.md`) if the agent inserted any.
	let dirEntries: string[] = [];
	try {
		dirEntries = (await fs.readdir(staged.messagesDir)).sort();
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	const now = Date.now();
	let addedTie = 1;
	for (const name of dirEntries) {
		if (staged.trackedFiles.has(name)) continue;
		const match = NEW_MESSAGE_FILE_RE.exec(name);
		if (!match) continue;
		const raw = await readOptionalText(path.join(staged.messagesDir, name));
		if (raw === null || raw.trim().length === 0) continue;
		addedFiles++;
		const sortKey = Number(match[1]);
		const role = match[2]!.toLowerCase();
		if (role === "user") {
			ordered.push({
				sortKey,
				tieBreaker: addedTie++,
				message: {
					role: "user",
					content: raw,
					attribution: "user",
					timestamp: now + addedTie,
				},
			});
		} else {
			ordered.push({
				sortKey,
				tieBreaker: addedTie++,
				message: {
					role: "assistant",
					content: [{ type: "text", text: raw }],
					api: "openai-completions",
					provider: "rewrite",
					model: "rewrite",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: now + addedTie,
				},
			});
		}
	}

	ordered.sort((a, b) => a.sortKey - b.sortKey || a.tieBreaker - b.tieBreaker);
	const paired = enforceToolCallPairing(ordered.map(item => item.message));

	const changed =
		modifiedFiles > 0 || deletedFiles > 0 || addedFiles > 0 || paired.length !== staged.originalMessageCount;
	return {
		messages: paired,
		errors,
		changed,
		stats: {
			originalMessages: staged.originalMessageCount,
			rewrittenMessages: paired.length,
			modifiedFiles,
			deletedFiles,
			addedFiles,
		},
	};
}

/**
 * Keep only 1:1 matched toolCall ↔ toolResult pairs and drop any assistant
 * message emptied by stripping orphaned toolCalls.
 */
function enforceToolCallPairing(messages: readonly AgentMessage[]): AgentMessage[] {
	const callIds = new Set<string>();
	const resultIds = new Set<string>();
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const block of msg.content) {
				if (block.type === "toolCall") callIds.add(block.id);
			}
		} else if (msg.role === "toolResult") {
			resultIds.add(msg.toolCallId);
		}
	}
	const pairedIds = new Set<string>();
	for (const id of callIds) {
		if (resultIds.has(id)) pairedIds.add(id);
	}

	const out: AgentMessage[] = [];
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			if (!pairedIds.has(msg.toolCallId)) continue;
			out.push(msg);
			continue;
		}
		if (msg.role === "assistant") {
			const filtered = msg.content.filter(block => block.type !== "toolCall" || pairedIds.has(block.id));
			if (filtered.length === 0) continue;
			out.push(filtered.length === msg.content.length ? msg : { ...msg, content: filtered });
			continue;
		}
		out.push(msg);
	}
	return out;
}

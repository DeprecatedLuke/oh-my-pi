import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { errorMessage, logger, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString, resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { ResolvedModelRoleValue } from "../modes/view-model/overlays/model-browser";
import rewriteRepairPrompt from "../prompts/rewrite/repair.md" with { type: "text" };
import rewriteSystemPrompt from "../prompts/rewrite/system.md" with { type: "text" };
import rewriteUserPrompt from "../prompts/rewrite/user.md" with { type: "text" };
import { createAgentSession } from "../sdk";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { SessionManager } from "../session/session-manager";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	type ReconstructTranscriptResult,
	readRewrittenTranscript,
	type StagedTranscript,
	stageTranscriptWorkspace,
	type TranscriptRewriteStats,
} from "./transcript-workspace";

const REWRITE_TOOL_NAMES = ["read", "grep", "find", "edit", "write", "bash"] as const;
const MAX_JSON_REPAIR_ROUNDS = 2;

/** Thrown when a `/rewrite` run is cancelled by the operator's AbortSignal. */
export class RewriteAbort extends Error {
	constructor() {
		super("Rewrite cancelled");
		this.name = "RewriteAbort";
	}
}

export interface ContextRewriteResult {
	readonly messages: AgentMessage[];
	readonly stats: TranscriptRewriteStats;
	readonly changed: boolean;
	readonly summary?: string;
}

export interface RunContextRewriteOptions {
	readonly instructions: string;
	readonly messages: readonly AgentMessage[];
	readonly uncensoredModel: Model;
	readonly thinkingLevel?: ConfiguredThinkingLevel;
	readonly settings: Settings;
	readonly modelRegistry: ModelRegistry;
	readonly signal?: AbortSignal;
	readonly onStep?: (line: string) => void;
	readonly onWorking?: (message: string) => void;
	/** Test seam: override how the independent rewrite session edits the staged workspace. */
	readonly editWorkspace?: (staged: StagedTranscript, instructions: string) => Promise<string | undefined>;
}

/** Resolve the configured `uncensored` model role pattern from settings. */
export function resolveUncensoredModelPattern(settings: Settings): string | undefined {
	return settings.getModelRole("uncensored")?.trim() || undefined;
}

/** Resolve the `uncensored` role against currently available models (supporting aliases and `:effort` suffixes). */
export function resolveUncensoredModel(settings: Settings, registry: ModelRegistry): ResolvedModelRoleValue {
	const pattern = resolveUncensoredModelPattern(settings);
	return resolveModelRoleValue(pattern, registry.getAvailable(), { settings });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new RewriteAbort();
}

function extractLastAssistantSummary(session: AgentSession): string | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "assistant") continue;
		const parts: string[] = [];
		for (const block of msg.content) {
			if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
		}
		if (parts.length > 0) return parts.join("\n").trim();
	}
	return undefined;
}

function formatToolProgress(toolName: string, args: unknown): string {
	if (args && typeof args === "object") {
		const record = args as Record<string, unknown>;
		const target =
			typeof record.path === "string"
				? record.path
				: typeof record.pattern === "string"
					? record.pattern
					: typeof record.command === "string"
						? record.command.slice(0, 60)
						: undefined;
		if (target) return `${toolName} ${target}`;
	}
	return toolName;
}

/**
 * Run an independent agent session on the `uncensored` model to edit the staged
 * transcript workspace using normal file/search/edit tools, validate the edited
 * files, and return the sanitized reconstructed messages.
 */
export async function runContextRewrite(options: RunContextRewriteOptions): Promise<ContextRewriteResult> {
	const {
		instructions,
		messages,
		uncensoredModel,
		thinkingLevel,
		settings,
		modelRegistry,
		signal,
		onStep,
		onWorking,
		editWorkspace,
	} = options;
	throwIfAborted(signal);

	const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rewrite-"));
	try {
		onWorking?.("Staging transcript workspace");
		const staged = await stageTranscriptWorkspace(messages, workspaceDir);
		throwIfAborted(signal);

		let summary: string | undefined;
		let reconstructed: ReconstructTranscriptResult;

		if (editWorkspace) {
			summary = await editWorkspace(staged, instructions);
			throwIfAborted(signal);
			reconstructed = await readRewrittenTranscript(staged);
			if (reconstructed.errors.length > 0) {
				throw new Error(`Rewritten transcript has invalid tool-call JSON:\n${reconstructed.errors.join("\n")}`);
			}
		} else {
			const agentId = `Rewrite-${Snowflake.next()}`;
			onWorking?.(`Rewriting transcript with ${formatModelString(uncensoredModel)}`);
			const { session: rewriteSession } = await createAgentSession({
				cwd: workspaceDir,
				sessionManager: SessionManager.inMemory(workspaceDir),
				settings,
				authStorage: modelRegistry.authStorage,
				modelRegistry,
				model: uncensoredModel,
				...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
				cacheWarming: "off",
				disableModelFallback: true,
				disableServerSideFallback: true,
				toolNames: [...REWRITE_TOOL_NAMES],
				restrictToolNames: true,
				appendSystemPrompt: rewriteSystemPrompt.trim(),
				noContextFiles: true,
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableIrc: false,
				enableLsp: false,
				hasUI: false,
				autoApprove: true,
				agentId,
				agentDisplayName: "rewrite",
			});

			const onAbort = () => {
				void rewriteSession.abort();
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			const unsubscribe = rewriteSession.subscribe((event: AgentSessionEvent) => {
				if (event.type === "tool_execution_start") {
					const label = formatToolProgress(event.toolName, event.args);
					onWorking?.(`Rewriting (${label})`);
					onStep?.(`• ${label}`);
				}
			});

			try {
				throwIfAborted(signal);
				const initialPrompt = prompt.render(rewriteUserPrompt, {
					instructions,
					messageCount: staged.originalMessageCount,
					fileCount: staged.stagedFileCount,
				});
				await rewriteSession.prompt(initialPrompt);
				throwIfAborted(signal);

				reconstructed = await readRewrittenTranscript(staged);
				for (let round = 0; round < MAX_JSON_REPAIR_ROUNDS && reconstructed.errors.length > 0; round++) {
					onStep?.(`Repairing ${reconstructed.errors.length} invalid tool-call JSON file(s)...`);
					onWorking?.("Repairing edited tool-call JSON");
					const repairPrompt = prompt.render(rewriteRepairPrompt, { errors: reconstructed.errors });
					await rewriteSession.prompt(repairPrompt);
					throwIfAborted(signal);
					reconstructed = await readRewrittenTranscript(staged);
				}

				if (reconstructed.errors.length > 0) {
					throw new Error(`Rewritten transcript has invalid tool-call JSON:\n${reconstructed.errors.join("\n")}`);
				}
				summary = extractLastAssistantSummary(rewriteSession);
			} finally {
				unsubscribe();
				signal?.removeEventListener("abort", onAbort);
				try {
					await rewriteSession.dispose();
				} catch (err) {
					logger.warn("Failed to dispose rewrite session", { error: errorMessage(err) });
				}
			}
		}

		return {
			messages: reconstructed.messages,
			stats: reconstructed.stats,
			changed: reconstructed.changed,
			summary,
		};
	} finally {
		try {
			await fs.rm(workspaceDir, { recursive: true, force: true });
		} catch (err) {
			logger.warn("Failed to clean up rewrite workspace", { workspaceDir, error: errorMessage(err) });
		}
	}
}

/** Append rewritten `AgentMessage[]` to a fresh `SessionManager` using its native entry types. */
export function appendRewrittenMessages(manager: SessionManager, messages: readonly AgentMessage[]): void {
	for (const message of messages) {
		switch (message.role) {
			case "compactionSummary":
				manager.appendCompaction(message.summary, message.shortSummary, "", message.tokensBefore);
				break;
			case "branchSummary":
				manager.appendCustomMessageEntry(
					"branch-summary",
					message.summary,
					true,
					undefined,
					"agent",
					message.timestamp,
				);
				break;
			case "custom":
				manager.appendCustomMessageEntry(
					message.customType,
					message.content,
					message.display,
					message.details,
					message.attribution,
					message.timestamp,
					message.excludeFromContext,
				);
				break;
			case "hookMessage":
				manager.appendCustomMessageEntry(
					message.customType,
					message.content,
					message.display,
					message.details,
					message.attribution,
					message.timestamp,
				);
				break;
			default:
				manager.appendMessage(message);
				break;
		}
	}
}

export interface CreateRewrittenSessionOptions {
	readonly cwd: string;
	readonly sessionDir: string;
	readonly additionalDirectories?: readonly string[];
	readonly model?: Model;
	readonly thinkingLevel?: string;
	readonly configuredThinkingLevel?: string;
	readonly serviceTier?: ServiceTierByFamily | null;
	readonly messages: readonly AgentMessage[];
}

/**
 * Persist a brand-new, independent session containing the rewritten transcript
 * (fresh session id, no `parentSession`, no inherited prompt-cache key).
 */
export async function createRewrittenSessionFile(
	options: CreateRewrittenSessionOptions,
): Promise<{ sessionFile: string; sessionId: string }> {
	const manager = SessionManager.create(options.cwd, options.sessionDir);
	try {
		if (options.additionalDirectories && options.additionalDirectories.length > 0) {
			await manager.newSession({ additionalDirectories: [...options.additionalDirectories] });
		} else {
			await manager.ensureOnDisk();
		}
		if (options.model) {
			manager.appendModelChange(formatModelString(options.model), "default");
		}
		if (options.thinkingLevel !== undefined || options.configuredThinkingLevel !== undefined) {
			manager.appendThinkingLevelChange(options.thinkingLevel, options.configuredThinkingLevel);
		}
		if (options.serviceTier !== undefined) {
			manager.appendServiceTierChange(options.serviceTier);
		}
		appendRewrittenMessages(manager, options.messages);
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) {
			throw new Error("Failed to materialize rewritten session file");
		}
		return { sessionFile, sessionId: manager.getSessionId() };
	} finally {
		await manager.close();
	}
}

import { jsx, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatModelString } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import { resolveUncensoredModel, resolveUncensoredModelPattern } from "../../config/uncensored-model";
import type { InteractiveModeContext } from "../../modes/types";
import {
	appendRewrittenMessages,
	createRewrittenSessionFile,
	RewriteAbort,
	runContextRewrite,
	type StagedTranscript,
	type TranscriptRewriteStats,
} from "../../rewrite";
import type { AgentSession } from "../../session/agent-session";
import { ansiTextRows } from "../../ui/transcript/ansi-text";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";
import { formatElapsedClock } from "./find-refusal";

/** Progress sink so `/rewrite` renders cleanly in TUI and ACP/headless modes. */
export interface RewriteUi {
	step(line: string): void;
	working(message?: string): void;
}

export interface TuiRewriteUi extends RewriteUi {
	done(): void;
}

export interface RewriteDeps {
	session: AgentSession;
	settings: Settings;
	instructions: string;
	signal?: AbortSignal;
	ui: RewriteUi;
	/** Called right before switching to the newly written session so live TUI panels settle first. */
	beforeSwitch?: () => void;
	/** Switch to a persisted session file; returns true when the switch committed. */
	switchToSession: (sessionFile: string) => Promise<boolean>;
	/** Called after an in-memory session's messages are replaced in a fresh session. */
	onInMemoryReplaced?: () => Promise<void> | void;
	/** Test seam for deterministic workspace edits without a live LLM. */
	editWorkspace?: (staged: StagedTranscript, instructions: string) => Promise<string | undefined>;
}

export type RewriteOutcome =
	| { switched: false; status?: string }
	| {
			switched: true;
			sessionId: string;
			sessionFile?: string;
			stats: TranscriptRewriteStats;
			summary?: string;
			status: string;
	  };

/**
 * Parse `/rewrite` argument text into concrete instructions.
 * Unwraps a single pair of outer double or single quotes when the entire
 * argument is a single quoted string (e.g. `/rewrite "remove all references of X"`).
 */
export function parseRewriteInstructions(args: string): string | undefined {
	const trimmed = args.trim();
	if (!trimmed) return undefined;
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	if ((first === '"' || first === "'") && last === first && trimmed.length >= 2) {
		// Unwrap only if there is no unescaped matching quote before the closing one.
		let hasInnerUnescaped = false;
		let escaped = false;
		for (let i = 1; i < trimmed.length - 1; i++) {
			const ch = trimmed[i];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === first) {
				hasInnerUnescaped = true;
				break;
			}
		}
		if (!hasInnerUnescaped) {
			const unescaped = trimmed.slice(1, -1).replaceAll(`\\${first}`, first).replaceAll("\\\\", "\\").trim();
			return unescaped || undefined;
		}
	}
	return trimmed;
}

/** Human-readable one-line summary of transcript rewrite changes. */
export function formatRewriteSummary(stats: TranscriptRewriteStats): string {
	const parts: string[] = [];
	if (stats.modifiedFiles > 0) parts.push(`${stats.modifiedFiles} edited`);
	if (stats.deletedFiles > 0) parts.push(`${stats.deletedFiles} removed`);
	if (stats.addedFiles > 0) parts.push(`${stats.addedFiles} added`);
	const detail = parts.length > 0 ? parts.join(", ") : "updated";
	const msgNoun = stats.rewrittenMessages === 1 ? "message" : "messages";
	return `Started rewritten session (${detail}; ${stats.rewrittenMessages} ${msgNoun})`;
}

/**
 * Resolve the `uncensored` model role, run an independent rewrite session that
 * edits the staged transcript with normal operations, write a fresh independent
 * session with the updated context, and switch to it.
 */
export async function executeRewrite(deps: RewriteDeps): Promise<RewriteOutcome> {
	const {
		session,
		settings,
		instructions,
		signal,
		ui,
		beforeSwitch,
		switchToSession,
		onInMemoryReplaced,
		editWorkspace,
	} = deps;

	if (session.isStreaming) {
		ui.step("Wait for the current response to finish or abort it before running /rewrite.");
		return { switched: false };
	}

	const cleanedInstructions = parseRewriteInstructions(instructions);
	if (!cleanedInstructions) {
		ui.step('Usage: /rewrite "<instructions>"');
		return { switched: false };
	}

	const currentMessages = session.messages;
	if (currentMessages.length === 0) {
		ui.step("Nothing to rewrite — the current session has no messages.");
		return { switched: false };
	}

	const registry = session.modelRegistry;
	const available = registry.getAvailable();
	if (available.length === 0) {
		ui.step("No models are available.");
		return { switched: false };
	}

	const pattern = resolveUncensoredModelPattern(settings);
	if (!pattern) {
		ui.step(
			"No uncensored model configured for /rewrite. Set the `uncensored` model role via the model-role selector.",
		);
		return { switched: false };
	}

	const resolvedRole = resolveUncensoredModel(settings, registry);
	const uncensoredModel = resolvedRole.model;
	if (!uncensoredModel) {
		ui.step(`Could not resolve uncensored model "${pattern}".`);
		return { switched: false };
	}

	if (!editWorkspace && !(await registry.getApiKey(uncensoredModel))) {
		ui.step(`No API key for ${formatModelString(uncensoredModel)}.`);
		return { switched: false };
	}

	ui.step(
		`Rewriting ${currentMessages.length} context message${currentMessages.length === 1 ? "" : "s"} in an independent session with ${formatModelString(uncensoredModel)}...`,
	);

	let result;
	try {
		result = await runContextRewrite({
			instructions: cleanedInstructions,
			messages: currentMessages,
			uncensoredModel,
			thinkingLevel: resolvedRole.explicitThinkingLevel ? resolvedRole.thinkingLevel : undefined,
			settings,
			modelRegistry: registry,
			inheritedSecrets: session.obfuscator?.inheritable(),
			inheritedNamedSecrets: session.obfuscator?.getNamedSecrets(),
			signal,
			onStep: line => ui.step(line),
			onWorking: message => ui.working(message),
			editWorkspace,
		});
	} catch (err) {
		if (err instanceof RewriteAbort) {
			ui.step("Cancelled.");
			return { switched: false };
		}
		throw err;
	}

	if (!result.changed) {
		const status = "No changes were made to the transcript — current session unchanged.";
		ui.step(status);
		return { switched: false, status };
	}

	const status = formatRewriteSummary(result.stats);
	const sessionManager = session.sessionManager;

	if (sessionManager.getSessionFile()) {
		ui.working("Creating updated session");
		const created = await createRewrittenSessionFile({
			cwd: sessionManager.getCwd(),
			sessionDir: sessionManager.getSessionDir(),
			additionalDirectories: sessionManager.getAdditionalDirectories(),
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			configuredThinkingLevel: session.configuredThinkingLevel(),
			serviceTier: session.serviceTierByFamily,
			messages: result.messages,
		});
		beforeSwitch?.();
		const switched = await switchToSession(created.sessionFile);
		if (!switched) {
			ui.step(`Created rewritten session ${created.sessionId}, but switching to it was cancelled.`);
			return { switched: false };
		}
		return {
			switched: true,
			sessionId: created.sessionId,
			sessionFile: created.sessionFile,
			stats: result.stats,
			summary: result.summary,
			status,
		};
	}

	beforeSwitch?.();
	const started = await session.newSession();
	if (!started) {
		ui.step("Starting the rewritten session was cancelled.");
		return { switched: false };
	}
	appendRewrittenMessages(session.sessionManager, result.messages);
	const rebuilt = session.sessionManager.buildSessionContext({ model: session.model });
	session.agent.replaceMessages(rebuilt.messages);
	await onInMemoryReplaced?.();
	return {
		switched: true,
		sessionId: session.sessionManager.getSessionId(),
		stats: result.stats,
		summary: result.summary,
		status,
	};
}

/**
 * Live TUI progress panel + maintenance working row for `/rewrite`, sanitized
 * for safe terminal rendering.
 */
export function createTuiRewriteUi(ctx: InteractiveModeContext, now: () => number = Date.now): TuiRewriteUi {
	const lines = signal<readonly string[]>([]);
	let settled = false;
	const body = () => {
		const theme = currentTheme();
		return [theme.fg("accent", "Rewrite context"), ...lines().map(line => theme.fg("dim", `  ${line}`))].join("\n");
	};
	const panel = ctx.present(
		() => jsx("canvas", { paint: (width: number) => ["", ...ansiTextRows(body(), width, 1)] }),
		{ live: true },
	);
	return {
		step(line: string) {
			const clean = line.split("\n").map(part => truncateToWidth(replaceTabs(part), TRUNCATE_LENGTHS.LONG));
			lines.set([...lines.peek(), ...clean]);
		},
		working(message?: string) {
			if (!message) return;
			const safeMessage = truncateToWidth(replaceTabs(message), TRUNCATE_LENGTHS.SHORT);
			const startedAt = now();
			const label = () => {
				const suffix = ctx.shell.native() ? "" : formatElapsedClock(now() - startedAt);
				return suffix ? `${safeMessage} · ${suffix}` : safeMessage;
			};
			ctx.showWorking("maintenance", { label, startedAt, interruptKey: ctx.maintenanceInterruptKey() });
		},
		done() {
			if (settled) return;
			settled = true;
			ctx.clearWorking("maintenance");
			ctx.shell.transcript.settle(panel);
		},
	};
}

/**
 * `task.isolation.merge: "patch-tool"`: an isolated run's changes are stored as
 * native patches (`patch://<id>`), one per git repository in its workspace, and
 * applied to the repositories that are clean. A failed or aborted run's changes
 * are stored too, as recovery patches nothing applies on its own.
 *
 * The run itself goes through {@link runIsolatedSubprocess} like every other
 * isolated run; {@link NativePatchIsolation} supplies the workspace and stores
 * the changes once the run settled.
 */
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { sessionShellEnv } from "../exec/bash-executor";
import {
	type ApplyNativePatchOptions,
	applyNativePatch,
	createNativePatch,
	defaultPatchStore,
	describeNativePatch,
	detectGitRepos,
	dropNativePatch,
	formatRepoLabel,
	type NativePatchManifest,
	type PatchStore,
	validateNativePatch,
} from "../patches";
import { pathExists } from "../patches/utils";
import nativePatchSummaryTemplate from "../prompts/tools/native-patch-summary.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { owningSessionId } from "../tools/session-id";
import { makeIsolationCommitMessage, nativeWorkspace, type OpenWorkspace } from "./isolation-runner";
import { cfgIsolationBackend } from "./settings";
import type { SingleResult } from "./task-details";
import type { TaskPatchConflict, TaskPatchResultMetadata, TaskPatchStatus, TaskPatchSummary } from "./types";
import { captureIsolationBaseline, parseIsolationBackend } from "./worktree";

/** A repository (or plain folder) an isolated run's changes go back to. */
export interface PatchTarget {
	repoPath: string;
	repoLabel: string;
	/** Path of the target inside the isolated workspace; empty for its root. */
	relativePath: string;
	git: boolean;
}

/** A stored patch and the target it is meant for. */
export interface TaskNativePatch {
	manifest: NativePatchManifest;
	target: PatchTarget;
}

/** One target per git repository (root and nested), or a single non-git target when there is none. */
export function buildPatchTargets(cwd: string, sourceRoot: string, repos: readonly string[] | null): PatchTarget[] {
	if (!repos || repos.length === 0) {
		return [{ repoPath: sourceRoot, repoLabel: formatRepoLabel(cwd, sourceRoot), relativePath: "", git: false }];
	}
	return [...new Set(repos.map(repo => path.resolve(repo)))].map(repoPath => ({
		repoPath,
		repoLabel: formatRepoLabel(cwd, repoPath),
		relativePath: path.relative(sourceRoot, repoPath),
		git: true,
	}));
}

export function patchSummaryFromManifest(
	manifest: NativePatchManifest,
	target: PatchTarget,
	status: TaskPatchStatus,
	options: { commit?: string; error?: string; recovery?: boolean } = {},
): TaskPatchSummary {
	return {
		patchId: manifest.id,
		status,
		repoPath: target.repoPath,
		repoLabel: target.repoLabel,
		uri: `patch://${manifest.id}`,
		message: manifest.message,
		commit: options.commit,
		error: options.error,
		conflicts: manifest.conflicts?.map(({ path, reason, expectedHash, actualHash }): TaskPatchConflict => ({
			path,
			reason,
			expectedHash,
			actualHash,
		})),
		recovery: options.recovery,
	};
}

/** Store what differs between `baselineRoot` and `changedRoot` as one patch per target; unchanged targets get none. */
export async function createTaskNativePatches(options: {
	store: PatchStore;
	baselineRoot: string;
	changedRoot: string;
	targets: readonly PatchTarget[];
	taskId: string;
	description?: string;
	/** Limits the patch to files it returns true for (paths relative to the target, POSIX). */
	pathFilter?: (relativePath: string) => boolean;
}): Promise<TaskNativePatch[]> {
	const patches: TaskNativePatch[] = [];
	for (const target of options.targets) {
		const { manifest, empty } = await createNativePatch({
			store: options.store,
			baselineRoot: path.join(options.baselineRoot, target.relativePath),
			changedRoot: path.join(options.changedRoot, target.relativePath),
			targetRoot: target.repoPath,
			repoRoot: target.git ? target.repoPath : undefined,
			taskId: options.taskId,
			description: options.description,
			pathFilter: options.pathFilter,
		});
		if (empty) await dropNativePatch(options.store, manifest.id);
		else patches.push({ manifest, target });
	}
	return patches;
}

/**
 * Apply stored patches to their targets. A dirty repository keeps its patch
 * pending; conflicts and failures are reported per patch, never thrown.
 */
export async function applyTaskNativePatches(
	store: PatchStore,
	patches: readonly TaskNativePatch[],
	generateMessage: (manifest: NativePatchManifest) => Promise<string>,
	hookSession?: ApplyNativePatchOptions["hookSession"],
): Promise<TaskPatchSummary[]> {
	const summaries: TaskPatchSummary[] = [];
	for (const { manifest, target } of patches) {
		const options = {
			cwd: target.repoPath,
			targetRoot: target.repoPath,
			...(target.git ? { repoRoot: target.repoPath, repoLabel: target.repoLabel } : {}),
		};
		try {
			const validation = await validateNativePatch(store, manifest.id, options);
			if (validation.dirty) {
				summaries.push(patchSummaryFromManifest(manifest, target, "pending", { error: validation.message }));
				continue;
			}
			const result = await applyNativePatch(store, manifest.id, { ...options, generateMessage, hookSession });
			summaries.push(
				result.applied
					? patchSummaryFromManifest(result.manifest, target, "applied", { commit: result.commit })
					: patchSummaryFromManifest(result.manifest, target, "conflicted", {
							error: (result.manifest.conflicts ?? [])
								.map(conflict => `${conflict.path}: ${conflict.reason}`)
								.join("; "),
						}),
			);
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			summaries.push(patchSummaryFromManifest(manifest, target, "failed", { error }));
		}
	}
	return summaries;
}

export interface NativePatchIsolationOptions {
	session: ToolSession;
	agentId: string;
	/** Root of the checkout the run is isolated from. */
	repoRoot: string;
	/** Stored on each patch, and the commit message when none is generated. */
	description: string;
	/** Apply the patches to clean targets instead of leaving them pending. */
	apply: boolean;
}

/** The workspace and the patches of one `patch-tool` run. */
export class NativePatchIsolation {
	/** What {@link store} left in the patch store. */
	metadata: TaskPatchResultMetadata = {};
	#baselineDir = "";

	constructor(private readonly options: NativePatchIsolationOptions) {}

	/**
	 * Opens the run's workspace as a copy of a second, untouched one: patches
	 * hold whole files (binary ones included), so both sides must stay on disk.
	 */
	readonly openWorkspace: OpenWorkspace = async (repoRoot, agentId) => {
		const open = nativeWorkspace(parseIsolationBackend(cfgIsolationBackend.get(this.options.session.settings)));
		const baseline = await open(repoRoot, `${agentId}-baseline`);
		try {
			const run = await open(baseline.dir, agentId);
			this.#baselineDir = baseline.dir;
			return {
				dir: run.dir,
				start: {
					rootPatch: async () => undefined,
					baseline: () => captureIsolationBaseline(baseline.dir, repoRoot),
				},
				// The run's git objects and mount may lead into the baseline, so it stays where it is.
				retain: () => run.retain(),
				cleanup: async () => {
					try {
						await run.cleanup();
					} finally {
						await baseline.cleanup();
					}
				},
			};
		} catch (err) {
			await baseline.cleanup();
			throw err;
		}
	};

	/** Store the settled run's changes and, unless it failed or `apply` is off, apply them. */
	readonly store = async (worktree: string, result: SingleResult): Promise<SingleResult> => {
		const { session, agentId, repoRoot, description, apply } = this.options;
		const store = defaultPatchStore(session.cwd);
		const repos = await detectGitRepos(session.cwd);
		const recovery = result.aborted === true || result.exitCode !== 0 || result.error !== undefined;
		const patches: TaskPatchSummary[] = [];
		const unstored: string[] = [];
		for (const target of buildPatchTargets(session.cwd, repoRoot, repos?.repos ?? null)) {
			// Some backends copy no gitignored repositories: the run had no such checkout to change.
			const held = [this.#baselineDir, worktree].map(root => pathExists(path.join(root, target.relativePath)));
			if (!(await Promise.all(held)).includes(true)) continue;
			try {
				const stored = await createTaskNativePatches({
					store,
					baselineRoot: this.#baselineDir,
					changedRoot: worktree,
					targets: [target],
					taskId: agentId,
					description,
				});
				if (apply && !recovery) {
					patches.push(
						...(await applyTaskNativePatches(
							store,
							stored,
							manifest => this.#commitMessage(manifest),
							sessionShellEnv({ id: owningSessionId(session), file: session.getSessionFile() }),
						)),
					);
				} else {
					for (const { manifest } of stored) {
						patches.push(
							patchSummaryFromManifest(manifest, target, "pending", recovery ? { recovery } : undefined),
						);
					}
				}
			} catch (err) {
				unstored.push(`${target.repoLabel}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		this.metadata = { patches: patches.length > 0 ? patches : undefined };
		if (recovery) {
			if (unstored.length > 0) {
				this.metadata.recoveryCaptureStatus = "failed";
				this.metadata.recoveryCaptureError = unstored.join("; ");
			} else {
				this.metadata.recoveryCaptureStatus = patches.length > 0 ? "preserved" : "empty";
			}
			return result;
		}
		const errors = [...patches.flatMap(patch => patch.error ?? []), ...unstored];
		return errors.length > 0 ? { ...result, error: errors.join("; ") } : result;
	};

	/** Whether any patch reached its target; `null` when the run left none or `apply` is off. */
	get changesApplied(): boolean | null {
		if (!this.options.apply) return null;
		return this.metadata.patches?.some(patch => patch.status === "applied") ?? null;
	}

	/** Model-facing suffix for the task result, like `renderIsolationSummary` for the git merge modes. */
	summary(result: SingleResult): string {
		const { patches = [], recoveryCaptureStatus, recoveryCaptureError } = this.metadata;
		const withStatus = (status: TaskPatchStatus) =>
			patches.filter(patch => patch.status === status && !patch.recovery);
		const text = prompt.render(nativePatchSummaryTemplate, {
			applied: withStatus("applied"),
			pending: withStatus("pending"),
			conflicted: withStatus("conflicted"),
			failed: withStatus("failed"),
			recovered: patches.filter(patch => patch.recovery),
			unchanged: patches.length === 0 && recoveryCaptureStatus === undefined && !result.error,
			recoveryEmpty: recoveryCaptureStatus === "empty",
			recoveryFailed: recoveryCaptureStatus === "failed",
			recoveryError: recoveryCaptureError,
			outcome: result.aborted ? "aborted" : "failed",
			task: result.description ? `${result.id} — ${result.description}` : result.id,
		});
		return text.trim() ? `\n\n${text}` : "";
	}

	async #commitMessage(manifest: NativePatchManifest): Promise<string> {
		const generated = await makeIsolationCommitMessage(this.options.session)()?.(describeNativePatch(manifest));
		return generated?.trim() || this.options.description;
	}
}

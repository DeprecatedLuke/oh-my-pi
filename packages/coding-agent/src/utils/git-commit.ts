import type { VcsCommitHookSession, VcsGitRepo } from "@oh-my-pi/pi-natives";

export interface GitCommitOptions {
	/** Commit only these paths; everything staged when omitted. */
	files?: string[];
	/** Session the commit hooks see in their environment; missing values are blank. */
	hookSession?: Partial<VcsCommitHookSession>;
}

/**
 * The whitespace cleanup of `git commit -m`: no trailing blanks, no blank lines
 * at either end or repeated in between, and one final newline.
 */
function cleanCommitMessage(message: string): string {
	return `${message
		.replace(/[ \t\r\f\v]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/^\n+|\n+$/g, "")}\n`;
}

/**
 * Commit like `git commit -m <message>` and return the new commit's id.
 * `commitCreate` alone skips `prepare-commit-msg` and stores the message as
 * given; without a final newline, the first line a `commit-msg` hook appends
 * ends up on the message's last line.
 */
export function commitLikeGit(
	repo: VcsGitRepo,
	message: string,
	{ files, hookSession }: GitCommitOptions = {},
	signal?: AbortSignal,
): Promise<string> {
	return repo.commitCreate(
		cleanCommitMessage(message),
		{ files, hookSession: { PI_SESSION_ID: "", PI_SESSION_FILE: "", PI_TOOL_CALL_ID: "", ...hookSession } },
		signal,
	);
}

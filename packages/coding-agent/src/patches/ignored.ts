import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, isEnotdir } from "@oh-my-pi/pi-utils";

/** Config that changes how git matches ignore rules. */
const IGNORE_CONFIG = ["core.excludesFile", "core.ignoreCase"];

/** Copy a regular file when it exists; git reads no ignore rules through a symlink. */
async function copyRules(from: string, to: string): Promise<void> {
	try {
		if ((await fs.lstat(from)).isFile()) await fs.copyFile(from, to);
	} catch (err) {
		if (!isEnoent(err) && !isEnotdir(err)) throw err;
	}
}

/**
 * The files among `paths` (relative to `repoRoot`, POSIX) that git ignores
 * there. As with `git check-ignore`, a file need not exist, and a tracked file
 * is never ignored.
 *
 * The vcs API only lists ignored files that are on disk, and a patch asks about
 * files it has yet to add. So the paths are created, empty, in a scratch
 * repository with the same ignore rules; those git does not list there as
 * untracked are ignored.
 */
export async function ignoredPaths(
	repoRoot: string,
	paths: readonly string[],
	signal?: AbortSignal,
): Promise<Set<string>> {
	const repo = vcs.requireGit(repoRoot);
	const tracked = new Set(await repo.lsFiles(false, false, signal));
	const untracked = paths.filter(file => !tracked.has(file));
	if (untracked.length === 0) return new Set();

	const dirs = new Set([""]);
	for (const file of untracked) {
		for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
			dirs.add(file.slice(0, slash));
		}
	}
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-patch-ignore-"));
	try {
		const gitDir = path.join(scratch, ".git");
		await Promise.all(["objects", "refs", "info"].map(dir => fs.mkdir(path.join(gitDir, dir), { recursive: true })));
		await Bun.write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
		await Bun.write(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
		await copyRules(path.join(repo.info().commonDir, "info", "exclude"), path.join(gitDir, "info", "exclude"));
		const scratchRepo = vcs.requireGit(scratch);
		for (const key of IGNORE_CONFIG) {
			const value = await repo.configGet(key, signal);
			if (value) await scratchRepo.configSet(key, value, signal);
		}
		for (const dir of dirs) {
			await fs.mkdir(path.join(scratch, dir), { recursive: true });
			await copyRules(path.join(repoRoot, dir, ".gitignore"), path.join(scratch, dir, ".gitignore"));
		}
		// Appending keeps the rules of a `.gitignore` that is itself among the paths.
		const files = untracked.filter(file => !dirs.has(file));
		for (const file of files) await fs.appendFile(path.join(scratch, file), "");
		const visible = new Set(await scratchRepo.lsFiles(true, true, signal));
		const ignored = new Set(files.filter(file => !visible.has(file)));
		// A patch may replace file `a` with folder `a/`; both cannot exist in one scratch tree.
		const replaced = untracked.filter(file => dirs.has(file));
		for (const file of await ignoredPaths(repoRoot, replaced, signal)) ignored.add(file);
		return ignored;
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

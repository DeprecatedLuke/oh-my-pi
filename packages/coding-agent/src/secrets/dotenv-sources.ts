import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import { type ReadToolDetails, readDetailsLinkPath } from "../tools/details/read";
import { collectDotenvSecrets, isDotenvSecretsFile } from "./index";
import type { SecretEntry } from "./obfuscator";
import { PLACEHOLDER_RE } from "./placeholder";

/** Session custom entry naming the dotenv files whose values the session redacts: paths, never values. */
export const DOTENV_SOURCES_CUSTOM_TYPE = "dotenv-secret-sources";

/** Largest file read again on load; the read tool buffers, and so registers, files up to the same size. */
const MAX_DOTENV_BYTES = 4 * 1024 * 1024;

/** The header a hashline read puts above a file's rows: `[path#TAG]`. */
const FILE_HEADER_RE = /^\[(.+)#[0-9A-F]{4}\]$/;
/** Line-number prefix of a saved read row. A dotenv name never starts with a digit. */
const ROW_PREFIX_RE = /^\s*\*?\d+(?:-\d+)?[:|]/;

/** Where a session keeps the paths of its dotenv sources. */
export interface DotenvSourceJournal {
	/** The active branch, root first. */
	branch(): readonly SessionEntry[];
	record(paths: readonly string[]): void;
}

/** Keeps the paths as custom entries on the session's branch, so a fork or resume reads the right set. */
export function createDotenvSourceJournal(sessionManager: {
	getBranchView(): readonly SessionEntry[];
	appendCustomEntry(customType: string, data?: unknown): string;
}): DotenvSourceJournal {
	return {
		branch: () => sessionManager.getBranchView(),
		record: paths => {
			try {
				sessionManager.appendCustomEntry(DOTENV_SOURCES_CUSTOM_TYPE, { paths });
			} catch (error) {
				// The values stay redacted in this process, and a failed write must stop neither a read nor a resume.
				logger.warn("Dotenv sources could not be saved with the session", { error: String(error) });
			}
		},
	};
}

/** Paths recorded on `branch`. */
export function recordedDotenvSources(branch: readonly SessionEntry[]): Set<string> {
	const paths = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== DOTENV_SOURCES_CUSTOM_TYPE) continue;
		const data = entry.data as { paths?: unknown } | undefined;
		if (!Array.isArray(data?.paths)) continue;
		for (const source of data.paths) if (typeof source === "string") paths.add(source);
	}
	return paths;
}

/** Dotenv files a saved read result shows. */
function dotenvPathsOf(details: ReadToolDetails | undefined): string[] {
	const links = [readDetailsLinkPath(details), ...(details?.displayReadTargetLinks ?? [])];
	return links.filter((link): link is string => link !== null && isDotenvSecretsFile(path.basename(link)));
}

/** File text of a saved read result: rows without their prefixes, other files of a path list left out. */
function savedDotenvText(text: string): string {
	let inDotenv = true;
	const rows: string[] = [];
	for (const line of text.split("\n")) {
		const header = FILE_HEADER_RE.exec(line);
		if (header) inDotenv = isDotenvSecretsFile(path.basename(header[1]!));
		else if (inDotenv) rows.push(line.replace(ROW_PREFIX_RE, ""));
	}
	return rows.join("\n");
}

async function readDotenvFile(source: string): Promise<SecretEntry[]> {
	if (!path.isAbsolute(source) || !isDotenvSecretsFile(path.basename(source))) return [];
	try {
		const stat = await fs.stat(source);
		if (!stat.isFile() || stat.size > MAX_DOTENV_BYTES) return [];
		return collectDotenvSecrets(await fs.readFile(source, "utf8"));
	} catch (error) {
		logger.debug("Dotenv file of a saved session could not be read again", { path: source, error: String(error) });
		return [];
	}
}

/**
 * Dotenv values the session on `branch` read. Its files hold them all, also the ones a child session
 * found. A read saved while Hide Secrets was off holds them raw and outlives its file. Covers entries
 * compacted out of context.
 */
export async function recoverDotenvSecrets(
	branch: readonly SessionEntry[],
): Promise<{ entries: SecretEntry[]; sources: string[] }> {
	const entries: SecretEntry[] = [];
	const found = new Set<string>();
	const paths = recordedDotenvSources(branch);
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "read")
			continue;
		const shown = dotenvPathsOf(entry.message.details as ReadToolDetails | undefined);
		if (shown.length === 0) continue;
		for (const source of shown) paths.add(source);
		for (const block of entry.message.content) {
			if (block.type !== "text") continue;
			// A result saved while its values were redacted holds their placeholders instead.
			const saved = collectDotenvSecrets(savedDotenvText(block.text)).filter(
				({ content }) => content.search(PLACEHOLDER_RE) === -1,
			);
			if (saved.length === 0) continue;
			entries.push(...saved);
			for (const source of shown) found.add(source);
		}
	}
	const sources = [...paths];
	const files = await Promise.all(sources.map(readDotenvFile));
	files.forEach((values, index) => {
		if (values.length === 0) return;
		entries.push(...values);
		found.add(sources[index]!);
	});
	return { entries, sources: [...found] };
}

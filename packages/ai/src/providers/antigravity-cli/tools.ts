/**
 * agy-shaped tool surface over omp's tools. Each MCP tool keeps agy's own tool name, argument
 * names and description style, and runs as the matching omp tool call; tools agy has no
 * counterpart for are listed unchanged.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Tool } from "../../types";
import { normalizeSchemaForMCP, toolWireSchema } from "../../utils/schema";
import type { McpToolDefinition } from "./mcp-bridge";
import editFileDescription from "./tools/edit-file.md" with { type: "text" };
import findByNameDescription from "./tools/find-by-name.md" with { type: "text" };
import grepSearchDescription from "./tools/grep-search.md" with { type: "text" };
import listDirDescription from "./tools/list-dir.md" with { type: "text" };
import readFileDescription from "./tools/read-file.md" with { type: "text" };
import readUrlContentDescription from "./tools/read-url-content.md" with { type: "text" };
import runCommandDescription from "./tools/run-command.md" with { type: "text" };
import searchWebDescription from "./tools/search-web.md" with { type: "text" };
import writeFileDescription from "./tools/write-file.md" with { type: "text" };

/** One MCP tool as agy sees it, and the omp tool its calls run as. */
export interface BridgedTool {
	definition: McpToolDefinition;
	/** omp tool name the call is emitted as. */
	target: string;
	/** Maps validated agy-shaped arguments onto the target's arguments. */
	translate(args: Record<string, unknown>): Record<string, unknown>;
}

interface Translation {
	name: string;
	target: string;
	/** Target properties the mapping writes; a target schema without them is listed unchanged. */
	requires: readonly string[];
	description: string;
	properties: Record<string, Record<string, unknown>>;
	required: readonly string[];
	translate(args: Record<string, unknown>): Record<string, unknown>;
}

const TRANSLATIONS: readonly Translation[] = [
	{
		name: "read_file",
		target: "read",
		requires: ["path"],
		description: readFileDescription,
		properties: {
			AbsolutePath: { type: "string", description: "Path to file to view. Must be an absolute path." },
			StartLine: {
				type: "integer",
				description:
					"Optional. Startline to view, 1-indexed, inclusive. When specified, this value must be less than or equal to EndLine.",
			},
			EndLine: {
				type: "integer",
				description:
					"Optional. Endline to view, 1-indexed, inclusive. When specified, this value must be greater than or equal to StartLine.",
			},
		},
		required: ["AbsolutePath"],
		translate: args => ({ path: `${args.AbsolutePath}${lineSelector(args.StartLine, args.EndLine)}` }),
	},
	{
		name: "list_dir",
		target: "read",
		requires: ["path"],
		description: listDirDescription,
		properties: {
			DirectoryPath: {
				type: "string",
				description: "Path to list contents of, should be absolute path to a directory",
			},
		},
		required: ["DirectoryPath"],
		translate: args => ({ path: args.DirectoryPath }),
	},
	{
		name: "read_url_content",
		target: "read",
		requires: ["path"],
		description: readUrlContentDescription,
		properties: { Url: { type: "string", description: "URL to read content from" } },
		required: ["Url"],
		translate: args => ({ path: args.Url }),
	},
	{
		name: "grep_search",
		target: "grep",
		requires: ["pattern", "path", "case"],
		description: grepSearchDescription,
		properties: {
			SearchPath: { type: "string", description: "The path to search. This can be a directory or a file." },
			Query: { type: "string", description: "The search term or pattern to look for within files." },
			IsRegex: {
				type: "boolean",
				description:
					"If true, treats Query as a regular expression pattern. If false, treats Query as a literal string.",
			},
			CaseInsensitive: { type: "boolean", description: "If true, performs a case-insensitive search." },
			Includes: {
				type: "array",
				items: { type: "string" },
				description:
					"Glob patterns to filter files found within the 'SearchPath', if 'SearchPath' is a directory. For example, '*.go' to only include Go files, or '!**/vendor/*' to exclude vendor directories. Leave empty if no glob filtering is needed or if 'SearchPath' is a single file.",
			},
		},
		required: ["SearchPath", "Query"],
		translate: args => {
			const query = String(args.Query);
			const out: Record<string, unknown> = {
				pattern: args.IsRegex === true ? query : escapeRegex(query),
				path: searchPaths(
					String(args.SearchPath),
					Array.isArray(args.Includes)
						? args.Includes.filter((glob): glob is string => typeof glob === "string" && glob !== "")
						: [],
				),
			};
			if (args.CaseInsensitive === true) out.case = false;
			return out;
		},
	},
	{
		name: "find_by_name",
		target: "glob",
		requires: ["path"],
		description: findByNameDescription,
		properties: {
			SearchDirectory: { type: "string", description: "The directory to search within" },
			Pattern: { type: "string", description: "Pattern to search for, supports glob format" },
		},
		required: ["SearchDirectory", "Pattern"],
		translate: args => ({ path: under(String(args.SearchDirectory), String(args.Pattern)) }),
	},
	{
		name: "write_file",
		target: "write",
		requires: ["path", "content"],
		description: writeFileDescription,
		properties: {
			TargetFile: { type: "string", description: "The target file to create and write code to." },
			CodeContent: { type: "string", description: "The code contents to write to the file." },
		},
		required: ["TargetFile", "CodeContent"],
		translate: args => ({ path: args.TargetFile, content: args.CodeContent }),
	},
	{
		name: "edit_file",
		target: "edit",
		requires: ["path", "old_string", "new_string", "replace_all"],
		description: editFileDescription,
		properties: {
			TargetFile: { type: "string", description: "The target file to modify. Must be an absolute path." },
			Target: { type: "string", description: "The exact existing text to replace, including whitespace." },
			Replacement: { type: "string", description: "The complete drop-in replacement for Target." },
			AllowMultiple: {
				type: "boolean",
				description: "If true, replaces every occurrence of Target instead of requiring exactly one.",
			},
		},
		required: ["TargetFile", "Target", "Replacement"],
		translate: args => {
			const out: Record<string, unknown> = {
				path: args.TargetFile,
				old_string: args.Target,
				new_string: args.Replacement,
			};
			if (args.AllowMultiple === true) out.replace_all = true;
			return out;
		},
	},
	{
		name: "run_command",
		target: "bash",
		requires: ["command"],
		description: runCommandDescription,
		properties: {
			CommandLine: { type: "string", description: "The exact command line string to execute." },
			Cwd: { type: "string", description: "The current working directory for the command" },
		},
		required: ["CommandLine"],
		translate: args => {
			const command = String(args.CommandLine);
			return {
				// Grouped so a top-level `||`/`;` in the command never runs outside Cwd when `cd` fails.
				command:
					typeof args.Cwd === "string" && args.Cwd ? `cd ${shellQuote(args.Cwd)} && {\n${command}\n}` : command,
			};
		},
	},
	{
		name: "search_web",
		target: "web_search",
		requires: ["query"],
		description: searchWebDescription,
		properties: {
			query: { type: "string" },
			domain: { type: "string", description: "Optional domain to recommend the search prioritize" },
		},
		required: ["query"],
		translate: args => ({
			query: typeof args.domain === "string" && args.domain ? `${args.query} site:${args.domain}` : args.query,
		}),
	},
];

/**
 * agy-shaped MCP tools for `tools`. A tool with a translation is replaced by its agy
 * counterparts when its schema has the properties the mapping writes; every other tool is
 * listed under its own name and schema.
 */
export function bridgeTools(tools: readonly Tool[]): BridgedTool[] {
	const byName = new Map(tools.map(tool => [tool.name, tool]));
	const bridged: BridgedTool[] = [];
	const replaced = new Set<string>();
	for (const translation of TRANSLATIONS) {
		const target = byName.get(translation.target);
		const properties = target ? toolWireSchema(target).properties : undefined;
		if (!isRecord(properties) || !translation.requires.every(name => Object.hasOwn(properties, name))) continue;
		replaced.add(translation.target);
		bridged.push({
			definition: {
				name: translation.name,
				description: translation.description.trim(),
				inputSchema: {
					type: "object",
					properties: translation.properties,
					required: [...translation.required],
				},
			},
			target: translation.target,
			translate: translation.translate,
		});
	}
	const taken = new Set(bridged.map(tool => tool.definition.name));
	for (const tool of tools) {
		if (replaced.has(tool.name) || taken.has(tool.name)) continue;
		const schema: unknown = normalizeSchemaForMCP(toolWireSchema(tool));
		if (!isRecord(schema)) throw new Error(`Invalid schema for Antigravity CLI tool ${tool.name}`);
		bridged.push({
			definition: { name: tool.name, description: tool.description, inputSchema: schema },
			target: tool.name,
			translate: args => args,
		});
	}
	return bridged;
}

/** omp tool name → the agy names its calls arrive under, for the instructions' name note. */
export function toolAliases(tools: readonly BridgedTool[]): { from: string; to: string[] }[] {
	const aliases = new Map<string, string[]>();
	for (const tool of tools) {
		if (tool.target === tool.definition.name) continue;
		const names = aliases.get(tool.target);
		if (names) names.push(tool.definition.name);
		else aliases.set(tool.target, [tool.definition.name]);
	}
	return [...aliases].map(([from, to]) => ({ from, to }));
}

function lineSelector(start: unknown, end: unknown): string {
	const first = typeof start === "number" ? start : undefined;
	const last = typeof end === "number" ? end : undefined;
	if (first === undefined && last === undefined) return "";
	return `:${first ?? 1}-${last ?? ""}`;
}

/** `;`-joined grep scope: include globs under `root` (or `root` itself), then exclusions. */
function searchPaths(root: string, includes: readonly string[]): string {
	const positive = includes.filter(glob => !glob.startsWith("!")).map(glob => under(root, glob));
	const negative = includes.filter(glob => glob.startsWith("!"));
	return [...(positive.length > 0 ? positive : [root]), ...negative].join(";");
}

/** A bare glob matches at any depth below `root`, as ripgrep's `-g` does; a glob with a slash is rooted there. */
function under(root: string, glob: string): string {
	return glob.includes("/") ? path.join(root, glob) : path.join(root, "**", glob);
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellQuote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

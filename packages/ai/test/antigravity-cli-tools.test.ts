import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type BridgedTool, bridgeTools } from "@oh-my-pi/pi-ai/providers/antigravity-cli/tools";
import type { Tool } from "@oh-my-pi/pi-ai/types";

function tool(name: string, parameters: Tool["parameters"]): Tool {
	return { name, description: `omp ${name}`, parameters };
}

// The argument shapes omp's own tools expose; `edit` is the `replace` edit mode.
const read = tool("read", type({ path: "string" }));
const grep = tool("grep", type({ pattern: "string", "path?": "string", "case?": "boolean", "skip?": "number" }));
const glob = tool("glob", type({ "path?": "string", "limit?": "number" }));
const write = tool("write", type({ path: "string", content: "string" }));
const replaceEdit = tool(
	"edit",
	type({ path: "string", old_string: "string", new_string: "string", "replace_all?": "boolean" }),
);
const hashlineEdit = tool("edit", type({ input: "string" }));
const bash = tool("bash", type({ command: "string", "timeout?": "number" }));
const webSearch = tool("web_search", type({ query: "string" }));
const todo = tool("todo", type({ items: "string[]" }));

const ALL = [read, grep, glob, write, replaceEdit, bash, webSearch, todo];

function routes(tools: readonly BridgedTool[]): Record<string, string> {
	return Object.fromEntries(tools.map(bridged => [bridged.definition.name, bridged.target]));
}

function bridged(name: string, tools: readonly Tool[] = ALL): BridgedTool {
	const found = bridgeTools(tools).find(candidate => candidate.definition.name === name);
	if (!found) throw new Error(`${name} was not bridged`);
	return found;
}

describe("antigravity-cli bridgeTools routing", () => {
	it("lists omp's tools under agy's names and routes each to the omp tool that runs it", () => {
		// A wrong target here runs agy's call as a different omp tool; an omp name listed beside its
		// agy counterpart gives agy two tools for the same job.
		expect(routes(bridgeTools(ALL))).toEqual({
			read_file: "read",
			list_dir: "read",
			read_url_content: "read",
			grep_search: "grep",
			find_by_name: "glob",
			write_file: "write",
			edit_file: "edit",
			run_command: "bash",
			search_web: "web_search",
			todo: "todo",
		});
	});

	it("keeps a tool whose schema the mapping cannot write under its own name and arguments", () => {
		// Hashline `edit` takes `{input}`: translating edit_file onto it would send arguments it rejects.
		const tools = bridgeTools([read, hashlineEdit, todo]);
		expect(routes(tools)).toEqual({
			read_file: "read",
			list_dir: "read",
			read_url_content: "read",
			edit: "edit",
			todo: "todo",
		});

		const edit = tools.find(candidate => candidate.definition.name === "edit")!;
		expect(edit.definition.inputSchema.properties).toHaveProperty("input");
		// The host records agy's own call only when translation changed the arguments.
		const args = { input: "*** Begin Patch" };
		expect(edit.translate(args)).toBe(args);
		const todoArgs = { items: ["a"] };
		expect(tools.find(candidate => candidate.target === "todo")!.translate(todoArgs)).toBe(todoArgs);
	});
});

describe("antigravity-cli read_file", () => {
	it.each([
		["no range reads the whole file", {}, "/repo/a.ts"],
		["a full range becomes a line selector", { StartLine: 5, EndLine: 9 }, "/repo/a.ts:5-9"],
		["an open end reads to the end of the file", { StartLine: 5 }, "/repo/a.ts:5-"],
		["an end alone starts at line 1", { EndLine: 9 }, "/repo/a.ts:1-9"],
	])("%s", (_name, range, expected) => {
		expect(bridged("read_file").translate({ AbsolutePath: "/repo/a.ts", ...range })).toEqual({ path: expected });
	});
});

describe("antigravity-cli grep_search", () => {
	const grepSearch = (args: Record<string, unknown>) =>
		bridged("grep_search").translate({ SearchPath: "/repo", Query: "needle", ...args });

	it.each([
		["no includes searches SearchPath itself", {}, "/repo"],
		["empty includes searches SearchPath itself", { Includes: [] }, "/repo"],
		["a bare glob matches at any depth below SearchPath", { Includes: ["*.ts"] }, "/repo/**/*.ts"],
		["a glob with a slash is rooted at SearchPath", { Includes: ["src/*.ts"] }, "/repo/src/*.ts"],
		["several includes are ;-joined", { Includes: ["*.ts", "lib/*.go"] }, "/repo/**/*.ts;/repo/lib/*.go"],
		["exclusions alone keep SearchPath as the scope", { Includes: ["!**/vendor/*"] }, "/repo;!**/vendor/*"],
		[
			"exclusions follow the rooted includes verbatim",
			{ Includes: ["!**/vendor/*", "*.go"] },
			"/repo/**/*.go;!**/vendor/*",
		],
		["empty globs are ignored", { Includes: ["", "*.md"] }, "/repo/**/*.md"],
	])("%s", (_name, args, expected) => {
		expect(grepSearch(args).path).toBe(expected);
	});

	it.each(["a.b", "fn(x)", "[a-z]+", "$HOME^", "a|b", "x{2}", "c:\\dir", "1+1=2?", "*.ts"])(
		"searches literal Query %j for exactly that text",
		query => {
			const pattern = new RegExp(String(grepSearch({ Query: query }).pattern));
			expect(pattern.test(query)).toBe(true);
			// Unescaped, a metacharacter would match text the literal does not contain.
			expect(pattern.test(query.replace(/[^\w]/g, "Z"))).toBe(false);
		},
	);

	it("passes an IsRegex Query through as the pattern", () => {
		expect(grepSearch({ Query: "fo+\\(", IsRegex: true }).pattern).toBe("fo+\\(");
	});

	it("searches case-insensitively only when CaseInsensitive is set", () => {
		expect(grepSearch({ CaseInsensitive: true }).case).toBe(false);
		// omp grep is case-sensitive by default; `case: true` or any explicit value would override that.
		expect(grepSearch({ CaseInsensitive: false })).not.toHaveProperty("case");
		expect(grepSearch({})).not.toHaveProperty("case");
	});
});

describe("antigravity-cli find_by_name, write_file, edit_file, search_web", () => {
	it.each([
		["*.ts", "/repo/**/*.ts"],
		["src/**/*.ts", "/repo/src/**/*.ts"],
	])("roots Pattern %j under SearchDirectory", (pattern, expected) => {
		expect(bridged("find_by_name").translate({ SearchDirectory: "/repo", Pattern: pattern })).toEqual({
			path: expected,
		});
	});

	it("writes CodeContent to TargetFile", () => {
		expect(bridged("write_file").translate({ TargetFile: "/repo/a.ts", CodeContent: "x\n" })).toEqual({
			path: "/repo/a.ts",
			content: "x\n",
		});
	});

	it("replaces every occurrence only when AllowMultiple is set", () => {
		const edit = bridged("edit_file");
		const args = { TargetFile: "/repo/a.ts", Target: "old", Replacement: "new" };
		expect(edit.translate(args)).toEqual({ path: "/repo/a.ts", old_string: "old", new_string: "new" });
		expect(edit.translate({ ...args, AllowMultiple: false })).not.toHaveProperty("replace_all");
		expect(edit.translate({ ...args, AllowMultiple: true })).toEqual({
			path: "/repo/a.ts",
			old_string: "old",
			new_string: "new",
			replace_all: true,
		});
	});

	it("scopes a search to domain only when one is given", () => {
		const search = bridged("search_web");
		expect(search.translate({ query: "bun test", domain: "bun.sh" })).toEqual({ query: "bun test site:bun.sh" });
		expect(search.translate({ query: "bun test", domain: "" })).toEqual({ query: "bun test" });
		expect(search.translate({ query: "bun test" })).toEqual({ query: "bun test" });
	});
});

describe("antigravity-cli run_command", () => {
	it("runs CommandLine verbatim without Cwd", () => {
		const run = bridged("run_command");
		expect(run.translate({ CommandLine: "ls -la | head" })).toEqual({ command: "ls -la | head" });
		expect(run.translate({ CommandLine: "ls", Cwd: "" })).toEqual({ command: "ls" });
	});

	it("runs in Cwd even when the directory name holds shell metacharacters", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy it's $HOME `x` "));
		try {
			const { command } = bridged("run_command").translate({ CommandLine: "pwd", Cwd: dir });
			const result = Bun.spawnSync(["sh", "-c", String(command)], { cwd: os.tmpdir() });
			expect(result.exitCode).toBe(0);
			expect(result.stdout.toString().trimEnd()).toBe(dir);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

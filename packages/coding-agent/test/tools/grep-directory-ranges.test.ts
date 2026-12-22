import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { GrepTool } from "../../src/tools/grep";
import { toolSession } from "../helpers/ucodingagen7";

describe("grep line ranges on a directory", () => {
	let cwd: string;
	let tool: GrepTool;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-grep-directory-ranges-"));
		tool = new GrepTool(toolSession(cwd, { getSessionSpawns: () => "*" }));
		for (const [name, tag] of [
			["src/a.ts", "a"],
			["src/deep/b.ts", "b"],
			["srcs/c.ts", "c"],
		]) {
			await Bun.write(path.join(cwd, name!), [1, 2, 3, 4, 5].map(line => `needle ${tag}${line}\n`).join(""));
		}
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
	});

	/** The tags of every line the result shows, matches and context alike. */
	const shown = async (target: string) => {
		const result = await tool.execute("ranged", { pattern: "needle", path: target });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		return Array.from(text.matchAll(/needle ([abc]\d)/g), match => match[1]!).sort();
	};

	it("applies the range to each file below it, at any depth", async () => {
		expect(await shown("src:2-3")).toEqual(["a2", "a3", "b2", "b3"]);
	});

	it("leaves a searched sibling whose name starts the same unlimited", async () => {
		expect(await shown("src:1-1;srcs")).toEqual(["a1", "b1", "c1", "c2", "c3", "c4", "c5"]);
	});

	it("adds the range of a file inside it", async () => {
		expect(await shown("src:1-1;src/a.ts:4-4")).toEqual(["a1", "a4", "b1"]);
	});
});

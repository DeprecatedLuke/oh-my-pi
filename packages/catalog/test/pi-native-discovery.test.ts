import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { resolvePiNativeModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { piNativeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const bundled = getBundledModel("openai-codex", "gpt-5.6-luna");
if (!bundled) throw new Error("expected bundled openai-codex/gpt-5.6-luna");
const row = toPiNativeModelSpec(bundled);

test("a gateway's Codex compaction mark survives the bundled merge and the roster cache", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-discovery-"));
	try {
		const scope = { baseUrl: "http://gateway.test:4000", apiKey: "gateway-token" };
		const rows = [
			{ ...row, gatewayCodexCompaction: true },
			// An older gateway sends no mark; anything but `true` is no mark either.
			{ ...row, id: "gpt-unmarked", name: "Unmarked" },
			{ ...row, id: "gpt-odd", name: "Odd", gatewayCodexCompaction: "yes" },
		];
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests++;
			return Response.json({ models: rows });
		};
		const options = {
			...piNativeModelManagerOptions({
				providerId: "openai-codex",
				...scope,
				cacheProviderId: resolvePiNativeModelCacheProviderId("openai-codex", scope),
				fetch,
			}),
			cacheDbPath: path.join(dir, "models.db"),
		};
		const marks = async (strategy: "online" | "offline") => {
			const { models } = await resolveProviderModels(options, strategy);
			// The bundled image model is not roster-managed, so it stays listed; only the gateway's rows matter here.
			return models
				.filter(model => rows.some(listed => listed.id === model.id))
				.map(model => [model.id, model.gatewayCodexCompaction === true])
				.sort();
		};
		const expected = [
			["gpt-5.6-luna", true],
			["gpt-odd", false],
			["gpt-unmarked", false],
		];

		expect(await marks("online")).toEqual(expected);
		expect(await marks("offline")).toEqual(expected);
		expect(requests).toBe(1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

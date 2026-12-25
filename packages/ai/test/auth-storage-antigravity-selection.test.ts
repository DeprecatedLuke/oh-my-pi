import { beforeEach, describe, expect, it } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { parseAgyUsageRows } from "@oh-my-pi/pi-ai/usage/antigravity-cli";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const PROVIDER = "antigravity-cli";
const GEMINI_MODEL = "gemini-4-neon";
const CLAUDE_MODEL = "claude-opus-5-5";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Session ids hash onto a starting account, so one id alone can pick the right account by luck.
const SESSIONS = Array.from({ length: 20 }, (_, index) => `agy-session-${index}`);

type Account = "drained" | "healthy";

async function addAccounts(auth: AuthStorage): Promise<Record<Account, number>> {
	const accounts: Account[] = ["drained", "healthy"];
	await auth.credentials.set(
		PROVIDER,
		accounts.map(account => oauthCredential(account, { accountId: account, email: `${account}@example.com` })),
	);
	// Credential rows keep insertion order.
	const [drained, healthy] = auth.limits.credentialBlocks(PROVIDER, undefined, GEMINI_MODEL);
	return { drained: drained.credentialId, healthy: healthy.credentialId };
}

/** The credential id each session resolves to, in session order. */
async function resolveAll(auth: AuthStorage, modelId: string): Promise<Array<number | undefined>> {
	const picked: Array<number | undefined> = [];
	for (const sessionId of SESSIONS) {
		picked.push((await auth.keys.getWithCredential(PROVIDER, sessionId, { modelId }))?.credentialId);
	}
	return picked;
}

function everySession(credentialId: number): number[] {
	return SESSIONS.map(() => credentialId);
}

describe("AuthStorage selection without a ranking strategy", () => {
	const fixture = diskAuthFixture({
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
	});

	it("sends every session to the account that unblocks first when all are blocked", async () => {
		const { auth } = fixture;
		const ids = await addAccounts(auth);
		// Unblocked, these sessions spread over both accounts: both hash positions are covered.
		expect(new Set(await resolveAll(auth, GEMINI_MODEL))).toEqual(new Set([ids.drained, ids.healthy]));

		await auth.limits.markReached(PROVIDER, undefined, { credentialId: ids.drained, retryAfterMs: 89 * HOUR_MS });
		await auth.limits.markReached(PROVIDER, undefined, { credentialId: ids.healthy, retryAfterMs: MINUTE_MS });

		expect(await resolveAll(auth, GEMINI_MODEL)).toEqual(everySession(ids.healthy));
	});
});

describe("AuthStorage antigravity-cli selection by quota group", () => {
	/** `agy -p /usage` output per account. */
	const usageOutput = new Map<string, string>();
	const usageProvider: UsageProvider = {
		id: PROVIDER,
		async fetchUsage({ provider, credential }) {
			const output = usageOutput.get(credential.accountId ?? "");
			return output ? { provider, fetchedAt: Date.now(), limits: parseAgyUsageRows(output) } : null;
		},
	};
	const fixture = diskAuthFixture({
		usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
	});

	function setWeeklyRemaining(
		account: Account,
		remaining: { gemini: number; claudeAndGpt: number },
		resetsAtMs: number,
	): void {
		const reset = new Date(resetsAtMs).toISOString();
		usageOutput.set(
			account,
			[
				`Gemini Models\tWeekly\t${remaining.gemini}%\t${reset}`,
				`Claude and GPT models\tWeekly\t${remaining.claudeAndGpt}%\t${reset}`,
			].join("\n"),
		);
	}

	beforeEach(() => usageOutput.clear());

	it("routes Gemini requests away from an account whose weekly Gemini quota is spent", async () => {
		const { auth } = fixture;
		const ids = await addAccounts(auth);
		setWeeklyRemaining("drained", { gemini: 0, claudeAndGpt: 80 }, Date.now() + 4 * DAY_MS);
		setWeeklyRemaining("healthy", { gemini: 90, claudeAndGpt: 80 }, Date.now() + 4 * DAY_MS);

		expect(await resolveAll(auth, GEMINI_MODEL)).toEqual(everySession(ids.healthy));
	});

	it("keeps serving Claude from an account that only spent its Gemini quota", async () => {
		const { auth } = fixture;
		const ids = await addAccounts(auth);
		const geminiReset = Date.now() + 4 * DAY_MS;
		setWeeklyRemaining("drained", { gemini: 0, claudeAndGpt: 80 }, geminiReset);
		// Spent for Claude but resetting sooner: were `drained` blocked for Claude too, this account would win.
		setWeeklyRemaining("healthy", { gemini: 90, claudeAndGpt: 0 }, Date.now() + DAY_MS);

		const gemini = { credentialId: ids.drained, modelId: GEMINI_MODEL };
		expect((await auth.limits.markReached(PROVIDER, undefined, gemini)).blockedUntilMs).toBe(geminiReset);

		expect(auth.limits.credentialBlocks(PROVIDER, undefined, CLAUDE_MODEL)).toContainEqual({
			credentialId: ids.drained,
			blockedUntilMs: undefined,
			providerTimed: false,
		});
		expect(await resolveAll(auth, CLAUDE_MODEL)).toEqual(everySession(ids.drained));
	});
});

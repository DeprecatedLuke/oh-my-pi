import { completeSimple } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { Settings } from "../../../../config/settings";
import type { CustomCommandContext } from "../../../../extensibility/custom-commands/types";
import { buildSecretObfuscator } from "../../../../secrets";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../../../../secrets/settings";
import { journalCompletion } from "../../../../session/model-usage-journal";
import summaryPrompt from "./prompts/text-summary.md" with { type: "text" };
import { normalizeTextReviewContextSummary } from "./text-review";

type SummaryContext = Pick<CustomCommandContext, "model" | "modelRegistry" | "sessionManager" | "cwd">;

/** Generate grounding context with the selected session model, never a hidden fallback model. */
export async function generateTextReviewContextSummary(
	ctx: SummaryContext,
	sourceText: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const model = ctx.model;
	if (!model) return undefined;

	// The reviewed text is arbitrary user content and can carry configured secrets;
	// redact before the request and restore placeholders in the grounded summary.
	const settings = await Settings.init({ cwd: ctx.cwd });
	const obfuscator = isSecretsScannerEnabled(cfgSecretsEnabled.get(settings))
		? await buildSecretObfuscator({ cwd: ctx.cwd, agentDir: settings.getAgentDir(), includeScanner: true })
		: undefined;
	const timeout = AbortSignal.timeout(60_000);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	// The command context types its manager read-only; the session manager behind it journals, any other is skipped.
	const journal = journalCompletion(ctx.sessionManager, { purpose: "annotate-summary" });
	const message = await completeSimple(
		model,
		{
			systemPrompt: [prompt.render(summaryPrompt)],
			messages: [
				{
					role: "user",
					content: obfuscator ? obfuscator.obfuscate(sourceText) : sourceText,
					timestamp: Date.now(),
				},
			],
		},
		{
			apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
			disableReasoning: true,
			maxTokens: 512,
			signal: requestSignal,
			// A one-off summary, not a turn of the live chat.
			oneOff: true,
		},
	);
	journal?.(message, sourceText);
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	const completion = message.content
		.filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
		.map(part => part.text)
		.join("");
	const summary = obfuscator ? obfuscator.deobfuscate(completion) : completion;
	return normalizeTextReviewContextSummary(summary) || undefined;
}

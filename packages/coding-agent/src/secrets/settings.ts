/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { configureCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { effect, register } from "../config/registry";

// ────────────────────────────────────────────────────────────────────────
// Providers
// ────────────────────────────────────────────────────────────────────────

export const SECRETS_MODES = ["auto", "on", "off"] as const;
export type SecretsMode = (typeof SECRETS_MODES)[number];

export function isSecretsScannerEnabled(mode: SecretsMode): boolean {
	return mode === "on";
}

export function isSecretsPasteEnabled(mode: SecretsMode): boolean {
	return mode !== "off";
}

export const cfgSecretsEnabled = register({
	id: "secrets.enabled",
	type: "enum",
	values: SECRETS_MODES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Hide Secrets",
		description:
			"auto: obfuscate pasted and @s: secrets; on: also scan env vars, secrets.yml, and built-in credential patterns; off: disabled",
	},
});
// Process-wide fallback for requests outside a session; a session's own requests redact per its
// settings (`withCredentialRedaction` in `sdk.ts`), whichever instance holds the effects.
effect(cfgSecretsEnabled, mode => configureCredentialRedaction(isSecretsScannerEnabled(mode)));

/** Model glob → secrets file path(s); see {@link cfgSecretsModelFiles}. */
export type SecretsModelFiles = Record<string, string | readonly string[]>;
const EMPTY_SECRETS_MODEL_FILES: SecretsModelFiles = {};

export const cfgSecretsModelFiles = register({
	id: "secrets.modelFiles",
	type: "record",
	default: EMPTY_SECRETS_MODEL_FILES,
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Per-Model Secrets Files",
		description:
			'JSON object mapping a model glob to the secrets file(s) used for that model INSTEAD of the global agent-dir secrets.yml and secrets-managed.yml, e.g. {"*opus-*":"~/.omp/agent/secrets-anthropic.yml","openai-codex/*":[]}. Keys match the model id, or "provider/model-id" when the key contains "/"; "*" is the only wildcard; an exact key beats a glob and the longest literal part wins. Relative paths resolve against the agent dir. Environment, dotenv, project .omp/secrets*.yml and built-in patterns still apply.',
	},
});

export const cfgSecretsRevealInTranscript = register({
	id: "secrets.revealInTranscript",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Reveal Masked Words in Transcript",
		description:
			"Show configured and detected masked words as the original text in this terminal only. The model, the saved session and exports keep the masked form; saved @s: secrets stay masked.",
	},
});

/**
 * Settings declared by this domain (see `config/registry.ts`).
 */
import { register } from "../config/registry";

/** Model glob or shorthand → language file path (`.yml` / `.yaml` / `.json`). */
export type ModelLanguagesConfig = Record<string, string>;
const EMPTY_MODEL_LANGUAGES: ModelLanguagesConfig = {};

export const cfgModelLanguage = register({
	id: "modelLanguage",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Model Language",
		description: "Enable per-model language encoding/decoding configured in modelLanguages.",
	},
});

export const cfgModelLanguages = register({
	id: "modelLanguages",
	type: "record",
	default: EMPTY_MODEL_LANGUAGES,
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Per-Model Languages",
		description:
			'JSON object mapping a model glob or shorthand to a language pack file (e.g. {"fable-5.2":"~/p/personal/this-is-my-omp/languages/zornic.yml"}). Outbound user/assistant text is encoded into that language on the wire and inbound assistant text is decoded back on the stream.',
	},
});

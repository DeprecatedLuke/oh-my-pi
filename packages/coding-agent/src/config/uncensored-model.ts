import type { ModelRegistry } from "./model-registry";
import { resolveModelRoleValue } from "./model-resolver";
import type { Settings } from "./settings";
import type { ResolvedModelRoleValue } from "../modes/view-model/overlays/model-browser";

/** Resolve the configured `uncensored` model role pattern from settings. */
export function resolveUncensoredModelPattern(settings: Settings): string | undefined {
	return settings.getModelRole("uncensored")?.trim() || undefined;
}

/** Resolve the `uncensored` role against currently available models (supporting aliases and `:effort` suffixes). */
export function resolveUncensoredModel(settings: Settings, registry: ModelRegistry): ResolvedModelRoleValue {
	const pattern = resolveUncensoredModelPattern(settings);
	return resolveModelRoleValue(pattern, registry.getAvailable(), { settings });
}

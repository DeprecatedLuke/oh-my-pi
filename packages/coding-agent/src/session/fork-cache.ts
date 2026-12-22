import type { Model } from "@oh-my-pi/pi-ai";

/** Only automatic side requests depend on shared prefill. Explicit asides always get their own session. */
export function canForkPromptCache(model: Pick<Model, "api" | "sharesPromptCacheAcrossForks">): boolean {
	// Older ACP catalogs predate the capability. Their forks always allocate a new conversation.
	return model.api !== "antigravity-acp" && model.sharesPromptCacheAcrossForks !== false;
}

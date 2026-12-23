/**
 * Who may call Spotlight, in one place: the auxiliary-model policy gate, clients built on it, and what is known of a
 * session's access without the network. Shaping, `find`, compaction, and `omp spot` all go through these.
 */
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import type { AuthStorage } from "../session/auth-storage";
import { peekStencilAuth, StencilCredential, stencilKeyBaseUrl } from "../stencil/credential";
import { SpotlightClient, spotlightAccess } from "./client";
import { cfgSpotlightExperimentEnabled, cfgSpotlightModel, cfgSpotlightTimeoutMs, cfgSpotlightUrl } from "./settings";

/**
 * The ranking endpoint: `spotlight.url` when it names one, else `/v1/spotlight` where the session's Stencil key is
 * valid ({@link stencilKeyBaseUrl}): the gateway a `models.yml` key was configured with, or Stencil Cloud.
 */
function spotlightUrl(settings: Settings, authStorage?: AuthStorage, env?: Record<string, string | undefined>): string {
	const configured = cfgSpotlightUrl.get(settings);
	return configured === stencilCloudUrl("/v1/spotlight")
		? stencilCloudUrl("/v1/spotlight", undefined, stencilKeyBaseUrl(authStorage, env))
		: configured;
}

/**
 * Whether settings permit Spotlight requests. Nothing calls Spotlight unless `spotlight.experiment.enabled`;
 * `models.noSpotlight` / `models.offline` forbid it too, except without a custom `spotlight.url` for a session whose
 * model the same Stencil deployment serves (`sessionProvider` is `stencil`).
 */
export function spotlightAllowed(settings: Settings, sessionProvider?: string): boolean {
	return (
		cfgSpotlightExperimentEnabled.get(settings) &&
		((!cfgNoSpotlight.get(settings) && !cfgOffline.get(settings)) ||
			(sessionProvider === "stencil" && cfgSpotlightUrl.get(settings) === stencilCloudUrl("/v1/spotlight")))
	);
}

/** Options for {@link createSpotlightClient}. */
export interface CreateSpotlightClientOptions {
	/** Provider of the session's model, read per request; omitted outside a session. */
	sessionProvider?: () => string | undefined;
	/** The agent session id, read per request; omitted outside a session. */
	sessionId?: () => string | undefined;
	/** The auth store whose Stencil key, and the endpoint it is for, are used; defaults to the stored stencil.so login. */
	authStorage?: AuthStorage;
	/** Defaults to `spotlight.timeoutMs`. */
	timeoutMs?: number;
}

/**
 * A {@link SpotlightClient} on `settings`' endpoint and model, gated per request by {@link spotlightAllowed}, sharing
 * access verdicts with every omp process through agent.db.
 */
export function createSpotlightClient(settings: Settings, options: CreateSpotlightClientOptions = {}): SpotlightClient {
	const { authStorage } = options;
	const storage = settings.getStorage();
	return new SpotlightClient({
		url: () => spotlightUrl(settings, authStorage),
		model: cfgSpotlightModel.get(settings),
		timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		credential: authStorage && new StencilCredential(authStorage),
		allowRequest: () => spotlightAllowed(settings, options.sessionProvider?.()),
		sessionId: options.sessionId,
		storage,
		...(storage && { probeLockPath: `${getAgentDbPath(settings.getAgentDir())}.spotlight-access` }),
	});
}

/** What is known, without the network, of whether Spotlight serves a session; see {@link spotlightSessionAccess}. */
export type SpotlightSessionAccess = "granted" | "unknown" | "unavailable";

/**
 * What is known, without hitting the network, of whether Spotlight serves this session:
 * - `unavailable`: {@link spotlightAllowed} forbids it, no Stencil credential exists (`STENCIL_API_KEY`,
 *   `authStorage`, or Tern), or Cloud refused the account (403 `waitlisted`/`forbidden`, or a 402).
 * - `granted`: permitted, and the account's verdict ({@link spotlightAccess}, shared through agent.db) grants it.
 * - `unknown`: permitted and credentialed, but no verdict for the account stands.
 */
export function spotlightSessionAccess(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
): SpotlightSessionAccess {
	if (!spotlightAllowed(settings, sessionProvider)) return "unavailable";
	const auth = peekStencilAuth(authStorage, env);
	if (auth.status === "missing") return "unavailable";
	if (auth.status === "unknown" || !auth.token) return "unknown";
	const access = spotlightAccess(spotlightUrl(settings, authStorage, env), auth.token, settings.getStorage());
	return access === "denied" ? "unavailable" : access;
}

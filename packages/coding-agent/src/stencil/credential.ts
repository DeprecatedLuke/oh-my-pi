import { STREAM_AUTH_ENV, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import type { AuthStorage } from "../session/auth-storage";
import { ternStencilToken, ternStencilTokenState } from "./tern";

/** Synchronous view of whether a Stencil credential is available without performing I/O. */
export type StencilAuthPeek = { status: "present"; token?: string } | { status: "unknown" } | { status: "missing" };

/**
 * The token each store last resolved. A `models.yml` or `--api-key` key can only be resolved asynchronously, so
 * {@link peekStencilAuth} reads it here once a request or access check has used it.
 */
const lastResolved = new WeakMap<AuthStorage, string>();

/**
 * Synchronously inspect whether Stencil auth exists (`STENCIL_API_KEY`, an
 * active `stencil` credential in `authStorage`, or a Tern pane token).
 *
 * Returns `token` when synchronously readable so callers can check per-account
 * Spotlight denials without hitting the network.
 */
export function peekStencilAuth(
	authStorage?: AuthStorage,
	env: Record<string, string | undefined> = process.env,
): StencilAuthPeek {
	const fromEnv = env[STREAM_AUTH_ENV]?.trim();
	if (fromEnv) return { status: "present", token: fromEnv };
	if (authStorage) {
		const source = authStorage.keys.source(STREAM_AUTH_PROVIDER);
		// A configured key outranks a stored login, so the login's token is not the one requests send.
		if (source?.kind === "config" || source?.kind === "runtime") {
			return { status: "present", token: lastResolved.get(authStorage) };
		}
		if (source) {
			const cred = authStorage.credentials.get(STREAM_AUTH_PROVIDER);
			const token = cred?.type === "oauth" ? cred.access : cred?.type === "api_key" ? cred.key : undefined;
			return { status: "present", token };
		}
	}
	const tern = ternStencilTokenState(env);
	if (tern.state === "token") return { status: "present", token: tern.token };
	if (tern.state === "unknown") return { status: "unknown" };
	return { status: "missing" };
}

/**
 * The `baseUrl` configured for `stencil` in `models.yml`, often a gateway: Stencil Cloud requests with the key
 * {@link StencilCredential} resolves from `authStorage` go there, as `stencil/*` model requests do. Undefined when none
 * is configured, and for `STENCIL_API_KEY`, which is Stencil Cloud's.
 */
export function stencilKeyBaseUrl(
	authStorage?: AuthStorage,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (env[STREAM_AUTH_ENV]?.trim()) return undefined;
	return authStorage?.keys.source(STREAM_AUTH_PROVIDER)?.baseUrl;
}

/**
 * Bearer credential presented to Stencil services (`omp stream`, `omp clip`,
 * `omp skill`, Spotlight).
 *
 * `STENCIL_API_KEY` wins outright (debug and CI: `STENCIL_API_KEY=test omp
 * stream …`); otherwise the store's `stencil` key is used: a session store's
 * `models.yml` key, which is only valid at {@link stencilKeyBaseUrl}, before the
 * stencil.so credential stored by `/login`; else, in a Tern pane, the account
 * Tern is signed in to ({@link ternStencilToken}).
 * Re-resolved on every call so a refreshed access token is sent after a
 * reconnect. `resolve()` returns null when none exists.
 */
export class StencilCredential {
	/** Borrowed session store (never closed by {@link close}). */
	readonly #borrowed?: AuthStorage;
	/**
	 * The store every call shares when no store was supplied, held while it is still being opened: concurrent first
	 * calls must not each open one, since only the store kept here is released by {@link close}, and any other keeps
	 * its broker stream, and the process, alive until it idles out.
	 */
	#storage?: Promise<AuthStorage>;

	constructor(authStorage?: AuthStorage) {
		this.#borrowed = authStorage;
	}

	async resolve(): Promise<string | null> {
		const fromEnv = process.env[STREAM_AUTH_ENV]?.trim();
		if (fromEnv) return fromEnv;
		let storage = this.#borrowed;
		if (!storage) {
			const opening = (this.#storage ??= discoverAuthStorage());
			try {
				storage = await opening;
			} catch (error) {
				// A failed open is not kept: the next call tries again.
				if (this.#storage === opening) this.#storage = undefined;
				throw error;
			}
		}
		const token = (await storage.keys.get(STREAM_AUTH_PROVIDER))?.trim();
		if (token) {
			lastResolved.set(storage, token);
			return token;
		}
		// Tern's account is Stencil Cloud's: it must not be sent to a configured gateway whose own key is unset.
		return stencilKeyBaseUrl(storage) ? null : await ternStencilToken();
	}

	/** Human guidance for a missing credential. */
	static get missingMessage(): string {
		return `a stencil.so account is required: run omp and use /login → Stencil, sign in to Stencil in Tern, or set ${STREAM_AUTH_ENV}`;
	}

	/** Releases an owned auth store, once it has opened if a call is still opening it. */
	close(): void {
		const opening = this.#storage;
		this.#storage = undefined;
		opening?.then(
			storage => storage.close(),
			() => {},
		);
	}
}

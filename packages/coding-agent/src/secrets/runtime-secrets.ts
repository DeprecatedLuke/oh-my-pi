import type { SecretEntry } from "./obfuscator";

/** Receives entries new to the sender; a promise when it lives on another thread. */
export type RuntimeSecretsListener = (added: readonly SecretEntry[]) => void | Promise<void>;

/**
 * A {@link RuntimeSecrets} as seen from another session: plain data and
 * functions, so it also crosses to a subagent worker thread.
 */
export interface RuntimeSecretsPort {
	/** Entries known when the port was made. */
	readonly entries: readonly SecretEntry[];
	add(entries: readonly SecretEntry[]): void | Promise<void>;
	/** Sends the entries known now, then every later addition until `signal` aborts. */
	subscribe(listener: RuntimeSecretsListener, signal: AbortSignal): void | Promise<void>;
}

/**
 * Plain secrets found while a session runs (values of dotenv files it read).
 * A child session links its set to its parent's, so a value found anywhere in a
 * spawn tree is redacted by every session in it.
 */
export class RuntimeSecrets {
	readonly #entries = new Map<string, SecretEntry>();
	readonly #listeners = new Set<RuntimeSecretsListener>();

	get entries(): SecretEntry[] {
		return [...this.#entries.values()];
	}

	/** Record entries and pass the new ones on. Known values stop here, so linked sets never echo. */
	add(entries: readonly SecretEntry[]): void {
		const added: SecretEntry[] = [];
		for (const entry of entries) {
			if (entry.type !== "plain" || this.#entries.has(entry.content)) continue;
			this.#entries.set(entry.content, entry);
			added.push(entry);
		}
		if (added.length === 0) return;
		for (const listener of this.#listeners) this.#send(listener, added);
	}

	subscribe(listener: RuntimeSecretsListener, signal?: AbortSignal): void {
		if (signal?.aborted) return;
		this.#listeners.add(listener);
		signal?.addEventListener("abort", () => this.#listeners.delete(listener), { once: true });
		if (this.#entries.size > 0) this.#send(listener, this.entries);
	}

	/** Share additions with the parent's set, both ways, until `signal` aborts. */
	link(parent: RuntimeSecretsPort, signal: AbortSignal): void {
		this.add(parent.entries);
		this.subscribe(added => parent.add(added), signal);
		// Rejects only when the parent's thread is gone, and then there is nothing left to share.
		void Promise.resolve(parent.subscribe(added => this.add(added), signal)).catch(() => {});
	}

	port(): RuntimeSecretsPort {
		return {
			entries: this.entries,
			add: entries => this.add(entries),
			subscribe: (listener, signal) => this.subscribe(listener, signal),
		};
	}

	/** Only a listener on another thread returns a promise; it rejects once that thread is gone. */
	#send(listener: RuntimeSecretsListener, added: readonly SecretEntry[]): void {
		void listener(added)?.catch(() => this.#listeners.delete(listener));
	}
}

/** What a child session needs to redact its parent's secrets with an instance of its own. */
export interface InheritedSecrets {
	/** The parent's configured entries, for models no `secrets.modelFiles` glob matches. */
	readonly entries: readonly SecretEntry[];
	/** The parent's configured entries per `secrets.modelFiles` glob. */
	readonly byModel: Readonly<Record<string, readonly SecretEntry[]>>;
	/** Directory of the parent's placeholder key, so both mint the same placeholders. */
	readonly keyDir?: string;
	readonly runtime: RuntimeSecretsPort;
}

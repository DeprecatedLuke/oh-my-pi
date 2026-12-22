import type { SecretEntry } from "./obfuscator";

/** What sessions of a spawn tree tell each other while they run. */
export interface RuntimeFindings {
	/** Plain secrets found, such as values of dotenv files; every session also restores their placeholders. */
	readonly entries: readonly SecretEntry[];
	/** Absolute paths of the dotenv files the entries came from. */
	readonly sources: readonly string[];
	/**
	 * Values the user granted one session by name or by pasting. The others redact them, but only a
	 * session holding the grant may substitute them into its tool calls.
	 */
	readonly redacted: readonly string[];
}

/** Receives findings new to the sender; a promise when it lives on another thread. */
export type RuntimeSecretsListener = (added: RuntimeFindings) => void | Promise<void>;

/**
 * A {@link RuntimeSecrets} as seen from another session: plain data and
 * functions, so it also crosses to a subagent worker thread.
 */
export interface RuntimeSecretsPort {
	/** What was known when the port was made. */
	readonly known: RuntimeFindings;
	add(findings: RuntimeFindings): void | Promise<void>;
	/** Sends what is known now, then every later addition until `signal` aborts. */
	subscribe(listener: RuntimeSecretsListener, signal: AbortSignal): void | Promise<void>;
}

/**
 * Secrets learned while a session runs. A child session links its set to its
 * parent's, so a value found or granted anywhere in a spawn tree is redacted by
 * every session in it. Nothing is ever removed: when a session's user withdraws a
 * grant, only that session stops redacting the value.
 */
export class RuntimeSecrets {
	readonly #entries = new Map<string, SecretEntry>();
	readonly #sources = new Set<string>();
	readonly #redacted = new Set<string>();
	/** The redacted values this session was the first to be granted. */
	readonly #grantedHere = new Set<string>();
	readonly #listeners = new Set<RuntimeSecretsListener>();

	get known(): RuntimeFindings {
		return { entries: [...this.#entries.values()], sources: [...this.#sources], redacted: [...this.#redacted] };
	}

	/** Record findings and pass the new ones on. Known ones stop here, so linked sets never echo. */
	add({ entries = [], sources = [], redacted = [] }: Partial<RuntimeFindings>): void {
		const added = {
			entries: entries.filter(entry => entry.type === "plain" && !this.#entries.has(entry.content)),
			sources: sources.filter(source => !this.#sources.has(source)),
			redacted: redacted.filter(value => !this.#redacted.has(value)),
		};
		for (const entry of added.entries) this.#entries.set(entry.content, entry);
		for (const source of added.sources) this.#sources.add(source);
		for (const value of added.redacted) this.#redacted.add(value);
		if (isEmpty(added)) return;
		for (const listener of this.#listeners) this.#send(listener, added);
	}

	/** Have the other sessions redact values granted to this one, whose own grants redact them here. */
	grant(values: readonly string[]): void {
		for (const value of values) if (!this.#redacted.has(value)) this.#grantedHere.add(value);
		this.add({ redacted: values });
	}

	/** Whether this session redacts `value` only for as long as it holds the grant. */
	isGrantedHere(value: string): boolean {
		return this.#grantedHere.has(value);
	}

	subscribe(listener: RuntimeSecretsListener, signal?: AbortSignal): void {
		if (signal?.aborted) return;
		this.#listeners.add(listener);
		signal?.addEventListener("abort", () => this.#listeners.delete(listener), { once: true });
		const { known } = this;
		if (!isEmpty(known)) this.#send(listener, known);
	}

	/** Share additions with the parent's set, both ways, until `signal` aborts. */
	link(parent: RuntimeSecretsPort, signal: AbortSignal): void {
		this.add(parent.known);
		this.subscribe(added => parent.add(added), signal);
		// Rejects only when the parent's thread is gone, and then there is nothing left to share.
		void Promise.resolve(parent.subscribe(added => this.add(added), signal)).catch(() => {});
	}

	port(): RuntimeSecretsPort {
		return {
			known: this.known,
			add: findings => this.add(findings),
			subscribe: (listener, signal) => this.subscribe(listener, signal),
		};
	}

	/** Only a listener on another thread returns a promise; it rejects once that thread is gone. */
	#send(listener: RuntimeSecretsListener, added: RuntimeFindings): void {
		void listener(added)?.catch(() => this.#listeners.delete(listener));
	}
}

function isEmpty({ entries, sources, redacted }: RuntimeFindings): boolean {
	return entries.length === 0 && sources.length === 0 && redacted.length === 0;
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

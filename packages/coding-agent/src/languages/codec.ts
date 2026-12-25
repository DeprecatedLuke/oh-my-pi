import * as path from "node:path";
import { expandTilde, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { matchModelGlob } from "../config/model-glob";
import type { ModelLanguagesConfig } from "./settings";

export interface LanguageLexiconEntry {
	gloss: string;
	pos?: string;
	aliases?: readonly string[];
}

export interface LanguageOovMorphSpec {
	enabled?: boolean;
	suffixes?: readonly string[];
	rules?: ReadonlyArray<readonly [string, string]>;
}

export interface LanguageNumbersSpec {
	hexPrefix: string;
	/** Optional prefix for decimal literals. Omit or set `""` for prefix-free numeral words (e.g. `42` -> `karotoro`). */
	decPrefix?: string;
	/** Separator between prefix and digit syllables. Defaults to `""` (concatenated natural-looking words, no hyphens). */
	separator?: string;
	/** Hex digits `"0"`..`"9"`, `"a"`..`"f"` → conlang digit syllables. */
	digits: Record<string, string>;
}

export interface LanguageRegistersSpec {
	/** Exact register names (`rax` → `rakx`, `rip` → `ripul`). */
	named?: Record<string, string>;
	/** Numbered register families (`xmm` → `xmv`, `r` → `rvk`) encoded with `numbers.digits`. */
	families?: Record<string, string>;
}

export interface LanguagePrimerTurn {
	user: string;
	assistant: string;
}

export interface LanguageSpec {
	name: string;
	description?: string;
	systemInstruction?: string;
	/** Pure target-language few-shot user/assistant turns prepended to `context.messages` (zero English needed). */
	primerTurns?: readonly LanguagePrimerTurn[];
	/** Encode `context.systemPrompt` into the target language so the model treats it as native source language. */
	encodeSystemPrompt?: boolean;
	/** Decode inbound `thinking` blocks/deltas back into English. */
	decodeThinking?: boolean;
	dropArticles?: readonly string[];
	oovMorph?: LanguageOovMorphSpec;
	numbers?: LanguageNumbersSpec;
	registers?: LanguageRegistersSpec;
	lexicon: Record<string, LanguageLexiconEntry>;
}

// Segments that must NEVER be mangled by language encoding/decoding:
// system reminders, fenced code blocks, inline code spans, secret placeholders ($$...$$), URLs, and Unix/tilde paths.
const PROTECTED_SEGMENT_RE =
	/(<system-reminder>[\s\S]*?<\/system-reminder>|```[\s\S]*?```|`[^`\n]+`|\$\$[A-Z0-9_]+(?::[A-Za-z0-9_-]+)?\$\$|https?:\/\/\S+|(?:~\/|\/)[A-Za-z0-9._/-]+)/g;

const WORD_SPLIT_RE = /([A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*)/;
const WORD_TEST_RE = /^[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*$/;
const HEX_LITERAL_RE = /^0x([0-9a-f]+)$/i;
const DEC_LITERAL_RE = /^([0-9]+)$/;
const NUMBERED_REG_RE = /^([a-z]+)([0-9]+)$/;

function hashWord(word: string): number {
	let h = 2166136261;
	for (let i = 0; i < word.length; i++) {
		h ^= word.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function preserveCase(source: string, target: string): string {
	if (!source || !target) return target;
	if (source === source.toUpperCase() && source !== source.toLowerCase()) {
		return target.toUpperCase();
	}
	const first = source[0];
	if (first && first === first.toUpperCase() && first !== first.toLowerCase()) {
		return target[0].toUpperCase() + target.slice(1);
	}
	return target;
}

/**
 * Bidirectional text codec for a YAML-defined constructed/obfuscation language.
 * Encodes outbound prose, numbers, and register names into the target language
 * (preserving code, URLs, paths, and `$$...$$` redaction placeholders) and decodes
 * inbound prose back to English.
 */
export class LanguageCodec {
	readonly name: string;
	readonly systemInstruction: string | undefined;
	readonly primerTurns: readonly LanguagePrimerTurn[];
	readonly encodeSystemPrompt: boolean;
	readonly decodeThinking: boolean;

	readonly #dropArticles: ReadonlySet<string>;
	readonly #engToLang = new Map<string, string>();
	readonly #langToEng = new Map<string, string>();
	readonly #oovEnabled: boolean;
	readonly #oovSuffixes: readonly string[];
	readonly #oovRules: ReadonlyArray<readonly [RegExp, string]>;
	readonly #oovForward = new Map<string, string>();
	readonly #oovReverse = new Map<string, string>();

	// Number system (`0x1234` <-> `xevunotorotirokaro`, `42` <-> `karotoro`)
	readonly #hexPrefix: string | undefined;
	readonly #decPrefix: string | undefined;
	readonly #numSep: string = "";
	readonly #digitToLang = new Map<string, string>();
	readonly #langToDigit = new Map<string, string>();
	readonly #digitSylsDesc: string[] = [];

	// Register mapping (`xmm1` <-> `xemvuno`, `rax` <-> `rakx`)
	readonly #regNamedToLang = new Map<string, string>();
	readonly #langToRegNamed = new Map<string, string>();
	readonly #regFamilyToLang = new Map<string, string>();
	readonly #langToRegFamily = new Map<string, string>();
	readonly #regFamilyPrefixesDesc: string[] = [];

	constructor(spec: LanguageSpec) {
		this.name = spec.name;
		this.systemInstruction = spec.systemInstruction?.trim() || undefined;
		this.primerTurns = spec.primerTurns ?? [];
		this.encodeSystemPrompt = spec.encodeSystemPrompt ?? false;
		this.decodeThinking = spec.decodeThinking ?? false;
		this.#dropArticles = new Set((spec.dropArticles ?? []).map(a => a.toLowerCase()));

		for (const [langWord, entry] of Object.entries(spec.lexicon)) {
			const normLang = langWord.toLowerCase();
			this.#langToEng.set(normLang, entry.gloss);
			const aliases = entry.aliases && entry.aliases.length > 0 ? entry.aliases : [entry.gloss];
			for (const alias of aliases) {
				const normAlias = alias.toLowerCase();
				if (!this.#engToLang.has(normAlias)) {
					this.#engToLang.set(normAlias, normLang);
				}
			}
		}

		if (spec.numbers) {
			this.#hexPrefix = spec.numbers.hexPrefix.toLowerCase();
			this.#decPrefix = spec.numbers.decPrefix !== undefined ? spec.numbers.decPrefix.toLowerCase() : "";
			this.#numSep = spec.numbers.separator ?? "";
			for (const [digit, syl] of Object.entries(spec.numbers.digits)) {
				const d = digit.toLowerCase();
				const s = syl.toLowerCase();
				this.#digitToLang.set(d, s);
				this.#langToDigit.set(s, d);
			}
			this.#digitSylsDesc.push(...[...this.#langToDigit.keys()].sort((a, b) => b.length - a.length));
		}

		if (spec.registers) {
			for (const [reg, lang] of Object.entries(spec.registers.named ?? {})) {
				const r = reg.toLowerCase();
				const l = lang.toLowerCase();
				this.#regNamedToLang.set(r, l);
				this.#langToRegNamed.set(l, r);
			}
			for (const [fam, prefix] of Object.entries(spec.registers.families ?? {})) {
				const f = fam.toLowerCase();
				const p = prefix.toLowerCase();
				this.#regFamilyToLang.set(f, p);
				this.#langToRegFamily.set(p, f);
			}
			this.#regFamilyPrefixesDesc.push(...[...this.#langToRegFamily.keys()].sort((a, b) => b.length - a.length));
		}

		this.#oovEnabled = spec.oovMorph?.enabled ?? false;
		this.#oovSuffixes =
			spec.oovMorph?.suffixes && spec.oovMorph.suffixes.length > 0
				? spec.oovMorph.suffixes
				: ["ul", "ix", "el", "orx", "ak", "uv"];
		const compiled: Array<readonly [RegExp, string]> = [];
		for (const [pattern, replacement] of spec.oovMorph?.rules ?? []) {
			try {
				compiled.push([new RegExp(pattern, "g"), replacement]);
			} catch {
				logger.warn("Ignoring invalid language oovMorph regex", { language: spec.name, pattern });
			}
		}
		this.#oovRules = compiled;
	}

	encode(text: string): string {
		if (!text) return text;
		return this.#mapUnprotected(text, segment => this.#encodeSegment(segment));
	}

	decode(text: string): string {
		if (!text) return text;
		return this.#mapUnprotected(text, segment => this.#decodeSegment(segment));
	}

	#encodeDigits(digits: string): string | undefined {
		if (this.#digitToLang.size === 0) return undefined;
		const lower = digits.toLowerCase();
		const parts: string[] = [];
		let i = 0;
		while (i < lower.length) {
			const ch = lower[i]!;
			const syl = this.#digitToLang.get(ch);
			if (!syl) return undefined;
			let run = 1;
			while (i + run < lower.length && lower[i + run] === ch) {
				run++;
			}
			// Compress runs of 3+ identical digits so long zero-padded numbers stay compact.
			if (run >= 3) {
				const countParts: string[] = [];
				for (const d of String(run)) {
					const cs = this.#digitToLang.get(d);
					if (!cs) return undefined;
					countParts.push(cs);
				}
				if (this.#numSep) {
					parts.push(`${syl}'${countParts.join("'")}`);
				} else {
					parts.push(`${syl}q${countParts.join("")}q`);
				}
			} else {
				for (let k = 0; k < run; k++) parts.push(syl);
			}
			i += run;
		}
		return parts.join(this.#numSep);
	}

	#decodeDigits(parts: readonly string[]): string | undefined {
		if (parts.length === 0 || this.#langToDigit.size === 0) return undefined;
		let out = "";
		for (const p of parts) {
			if (p.includes("'")) {
				const [syl, ...countSyls] = p.split("'");
				const d = syl ? this.#langToDigit.get(syl) : undefined;
				if (!d || countSyls.length === 0) return undefined;
				let countStr = "";
				for (const cs of countSyls) {
					const cd = this.#langToDigit.get(cs);
					if (!cd || cd < "0" || cd > "9") return undefined;
					countStr += cd;
				}
				const count = Number.parseInt(countStr, 10);
				if (!Number.isFinite(count) || count <= 0 || count > 128) return undefined;
				out += d.repeat(count);
				continue;
			}
			const d = this.#langToDigit.get(p);
			if (!d) return undefined;
			out += d;
		}
		return out;
	}

	#decodeDigitsConcat(str: string): string | undefined {
		if (!str || this.#digitSylsDesc.length === 0) return undefined;
		let out = "";
		let i = 0;
		while (i < str.length) {
			let matchedDigit: string | undefined;
			let matchedLen = 0;
			for (const syl of this.#digitSylsDesc) {
				if (str.startsWith(syl, i)) {
					matchedDigit = this.#langToDigit.get(syl);
					matchedLen = syl.length;
					break;
				}
			}
			if (!matchedDigit) return undefined;
			i += matchedLen;
			if (str[i] === "q") {
				const end = str.indexOf("q", i + 1);
				if (end <= i + 1) return undefined;
				const countDigits = this.#decodeDigitsConcat(str.slice(i + 1, end));
				if (!countDigits || !/^[0-9]+$/.test(countDigits)) return undefined;
				const count = Number.parseInt(countDigits, 10);
				if (!Number.isFinite(count) || count <= 0 || count > 128) return undefined;
				out += matchedDigit.repeat(count);
				i = end + 1;
			} else {
				out += matchedDigit;
			}
		}
		return out;
	}

	#mapUnprotected(text: string, transform: (segment: string) => string): string {
		let out = "";
		let lastIndex = 0;
		PROTECTED_SEGMENT_RE.lastIndex = 0;
		for (const match of text.matchAll(PROTECTED_SEGMENT_RE)) {
			const idx = match.index ?? 0;
			if (idx > lastIndex) {
				out += transform(text.slice(lastIndex, idx));
			}
			out += match[0];
			lastIndex = idx + match[0].length;
		}
		if (lastIndex < text.length) {
			out += transform(text.slice(lastIndex));
		}
		return out;
	}

	#encodeSegment(segment: string): string {
		const parts = segment.split(WORD_SPLIT_RE);
		const out: string[] = [];
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			if (!part) continue;
			if (!WORD_TEST_RE.test(part)) {
				out.push(part);
				continue;
			}
			const lower = part.toLowerCase();
			if (this.#dropArticles.has(lower)) {
				const next = parts[i + 1];
				if (next?.startsWith(" ")) {
					parts[i + 1] = next.slice(1);
				}
				continue;
			}
			const encoded = this.#encodeToken(lower);
			out.push(encoded.preserveCase ? preserveCase(part, encoded.value) : encoded.value);
		}
		return out.join("");
	}

	#encodeToken(lower: string): { value: string; preserveCase: boolean } {
		const sep = this.#numSep;
		// 1. Hex literals (`0x1234` -> `xevunotorotirokaro` or `hxv-vun-tvo-tri-kvr`)
		if (this.#hexPrefix) {
			const hexMatch = HEX_LITERAL_RE.exec(lower);
			if (hexMatch) {
				const encoded = this.#encodeDigits(hexMatch[1]!);
				if (encoded) return { value: `${this.#hexPrefix}${sep}${encoded}`, preserveCase: false };
			}
		}

		// 2. Decimal literals (`42` -> `karotoro` or `dkv-kvr-tvo`)
		if (this.#decPrefix !== undefined) {
			const decMatch = DEC_LITERAL_RE.exec(lower);
			if (decMatch) {
				const encoded = this.#encodeDigits(decMatch[1]!);
				if (encoded) {
					const value = this.#decPrefix ? `${this.#decPrefix}${sep}${encoded}` : encoded;
					return { value, preserveCase: false };
				}
			}
		}

		// 3. Named CPU registers (`rax` -> `rakx`)
		const namedReg = this.#regNamedToLang.get(lower);
		if (namedReg) return { value: namedReg, preserveCase: false };

		// 4. Numbered register families (`xmm1` -> `xemvuno` or `xmv-vun`)
		if (this.#regFamilyToLang.size > 0) {
			const regMatch = NUMBERED_REG_RE.exec(lower);
			if (regMatch) {
				const famPrefix = this.#regFamilyToLang.get(regMatch[1]!);
				if (famPrefix) {
					const encodedDigits = this.#encodeDigits(regMatch[2]!);
					if (encodedDigits) return { value: `${famPrefix}${sep}${encodedDigits}`, preserveCase: false };
				}
			}
		}

		// Purely numeric tokens without a number system stay untouched.
		if (DEC_LITERAL_RE.test(lower) || HEX_LITERAL_RE.test(lower)) {
			return { value: lower, preserveCase: false };
		}

		return { value: this.#encodeWord(lower), preserveCase: true };
	}

	#encodeWord(lower: string): string {
		const direct = this.#engToLang.get(lower);
		if (direct) return direct;

		if (lower.endsWith("s") && lower.length > 3) {
			const singular = this.#engToLang.get(lower.slice(0, -1));
			if (singular) return `${singular}z`;
		}

		if (!this.#oovEnabled) return lower;

		const cached = this.#oovForward.get(lower);
		if (cached) return cached;

		let morphed = lower;
		for (const [re, replacement] of this.#oovRules) {
			re.lastIndex = 0;
			morphed = morphed.replace(re, replacement);
		}
		if (morphed === lower) {
			const suffix = this.#oovSuffixes[hashWord(lower) % this.#oovSuffixes.length];
			morphed = `${lower.replace(/[aeiou]$/, "")}${suffix}`;
		}
		if (this.#langToEng.has(morphed) || (this.#oovReverse.has(morphed) && this.#oovReverse.get(morphed) !== lower)) {
			morphed = `${morphed}v`;
		}
		this.#oovForward.set(lower, morphed);
		this.#oovReverse.set(morphed, lower);
		return morphed;
	}

	#decodeSegment(segment: string): string {
		const parts = segment.split(WORD_SPLIT_RE);
		const out: string[] = [];
		for (const part of parts) {
			if (!part) continue;
			if (!WORD_TEST_RE.test(part)) {
				out.push(part);
				continue;
			}
			const lower = part.toLowerCase();
			const decoded = this.#decodeToken(lower);
			if (!decoded) {
				out.push(part);
			} else {
				out.push(decoded.preserveCase ? preserveCase(part, decoded.value) : decoded.value);
			}
		}
		return out.join("");
	}

	#decodeToken(lower: string): { value: string; preserveCase: boolean } | undefined {
		// 1. Separated compound tokens (when `separator` is configured, e.g. `hxv-vun-tvo`)
		if (this.#numSep && lower.includes(this.#numSep)) {
			const segs = lower.split(this.#numSep);
			const head = segs[0]!;
			const rest = segs.slice(1);
			if (this.#hexPrefix && head === this.#hexPrefix) {
				const digits = this.#decodeDigits(rest);
				if (digits) return { value: `0x${digits}`, preserveCase: false };
			}
			if (this.#decPrefix && head === this.#decPrefix) {
				const digits = this.#decodeDigits(rest);
				if (digits) return { value: digits, preserveCase: false };
			}
			const regFamily = this.#langToRegFamily.get(head);
			if (regFamily) {
				const digits = this.#decodeDigits(rest);
				if (digits) return { value: `${regFamily}${digits}`, preserveCase: false };
			}
		}

		// 2. Concatenated hyphen-free tokens (`xevunotorotirokaro`, `xemvuno`, `karotoro`)
		if (!this.#numSep && this.#digitSylsDesc.length > 0) {
			for (const prefix of this.#regFamilyPrefixesDesc) {
				if (lower.startsWith(prefix) && lower.length > prefix.length) {
					const digits = this.#decodeDigitsConcat(lower.slice(prefix.length));
					if (digits && /^[0-9]+$/.test(digits)) {
						return { value: `${this.#langToRegFamily.get(prefix)!}${digits}`, preserveCase: false };
					}
				}
			}
			if (this.#hexPrefix && lower.startsWith(this.#hexPrefix) && lower.length > this.#hexPrefix.length) {
				const digits = this.#decodeDigitsConcat(lower.slice(this.#hexPrefix.length));
				if (digits) return { value: `0x${digits}`, preserveCase: false };
			}
			if (this.#decPrefix && lower.startsWith(this.#decPrefix) && lower.length > this.#decPrefix.length) {
				const digits = this.#decodeDigitsConcat(lower.slice(this.#decPrefix.length));
				if (digits && /^[0-9]+$/.test(digits)) return { value: digits, preserveCase: false };
			}
		}

		// 3. Named registers
		const regNamed = this.#langToRegNamed.get(lower);
		if (regNamed) return { value: regNamed, preserveCase: false };

		// 4. OOV reverse table
		const oov = this.#oovReverse.get(lower);
		if (oov) return { value: oov, preserveCase: true };

		// 5. Direct lexicon lookup
		const direct = this.#langToEng.get(lower);
		if (direct) return { value: direct, preserveCase: true };

		if (lower.endsWith("z") && lower.length > 3) {
			const base = this.#langToEng.get(lower.slice(0, -1));
			if (base) return { value: `${base}s`, preserveCase: true };
		}

		// 6. Prefix-free concatenated decimal numerals (`tiro` -> `3`, `karotoro` -> `42`)
		if (!this.#numSep && this.#decPrefix === "" && this.#digitSylsDesc.length > 0) {
			const digits = this.#decodeDigitsConcat(lower);
			if (digits && /^[0-9]+$/.test(digits)) return { value: digits, preserveCase: false };
		}
		return undefined;
	}
}

function normalizeModelToken(s: string): string {
	return s.toLowerCase().replace(/\./g, "-");
}

/**
 * Matches a model against `modelLanguages` keys.
 * First uses standard `matchModelGlob` (exact / `*` globs on `model.id` or `provider/model.id`),
 * then falls back to dot/dash-normalized shorthand matching so `fable-5.2` matches `claude-fable-5-2`.
 */
export function matchModelLanguageKey(
	modelLanguages: ModelLanguagesConfig,
	model: { provider: string; id: string },
): string | undefined {
	const keys = Object.keys(modelLanguages).filter(k => Boolean(modelLanguages[k]?.trim()));
	if (keys.length === 0) return undefined;

	const globHit = matchModelGlob(keys, model);
	if (globHit) return globHit;

	const normId = normalizeModelToken(model.id);
	const normFull = normalizeModelToken(`${model.provider}/${model.id}`);
	let bestKey: string | undefined;
	let bestLen = -1;
	for (const key of keys) {
		if (key.includes("*")) continue;
		const normKey = normalizeModelToken(key);
		const subject = key.includes("/") ? normFull : normId;
		if (subject === normKey || subject.includes(normKey)) {
			if (normKey.length > bestLen) {
				bestKey = key;
				bestLen = normKey.length;
			}
		}
	}
	return bestKey;
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
	if (!isRecord(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === "string" || typeof v === "number") {
			out[String(k)] = String(v);
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function parseLanguageSpec(raw: unknown, filePath: string): LanguageSpec | undefined {
	if (!isRecord(raw)) {
		logger.warn("Language file must be a YAML/JSON object", { filePath });
		return undefined;
	}
	const name =
		typeof raw.name === "string" && raw.name.trim()
			? raw.name.trim()
			: path.basename(filePath, path.extname(filePath));
	const rawLexicon = raw.lexicon;
	if (!isRecord(rawLexicon)) {
		logger.warn("Language file is missing a lexicon mapping", { filePath });
		return undefined;
	}
	const lexicon: Record<string, LanguageLexiconEntry> = {};
	for (const [word, value] of Object.entries(rawLexicon)) {
		if (typeof value === "string") {
			lexicon[word] = { gloss: value };
		} else if (isRecord(value) && typeof value.gloss === "string") {
			lexicon[word] = {
				gloss: value.gloss,
				pos: typeof value.pos === "string" ? value.pos : undefined,
				aliases: Array.isArray(value.aliases)
					? value.aliases.filter((a): a is string => typeof a === "string")
					: undefined,
			};
		}
	}
	let oovMorph: LanguageOovMorphSpec | undefined;
	if (isRecord(raw.oovMorph)) {
		const rules: Array<readonly [string, string]> = [];
		if (Array.isArray(raw.oovMorph.rules)) {
			for (const pair of raw.oovMorph.rules) {
				if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === "string" && typeof pair[1] === "string") {
					rules.push([pair[0], pair[1]]);
				}
			}
		}
		oovMorph = {
			enabled: typeof raw.oovMorph.enabled === "boolean" ? raw.oovMorph.enabled : true,
			suffixes: Array.isArray(raw.oovMorph.suffixes)
				? raw.oovMorph.suffixes.filter((s): s is string => typeof s === "string")
				: undefined,
			rules,
		};
	}

	let numbers: LanguageNumbersSpec | undefined;
	if (isRecord(raw.numbers) && typeof raw.numbers.hexPrefix === "string") {
		const digits = parseStringRecord(raw.numbers.digits);
		if (digits) {
			numbers = {
				hexPrefix: raw.numbers.hexPrefix,
				decPrefix: typeof raw.numbers.decPrefix === "string" ? raw.numbers.decPrefix : undefined,
				separator: typeof raw.numbers.separator === "string" ? raw.numbers.separator : undefined,
				digits,
			};
		}
	}

	let registers: LanguageRegistersSpec | undefined;
	if (isRecord(raw.registers)) {
		const named = parseStringRecord(raw.registers.named);
		const families = parseStringRecord(raw.registers.families);
		if (named || families) {
			registers = { named, families };
		}
	}

	let primerTurns: LanguagePrimerTurn[] | undefined;
	if (Array.isArray(raw.primerTurns)) {
		const parsedTurns: LanguagePrimerTurn[] = [];
		for (const item of raw.primerTurns) {
			if (isRecord(item) && typeof item.user === "string" && typeof item.assistant === "string") {
				parsedTurns.push({ user: item.user, assistant: item.assistant });
			}
		}
		if (parsedTurns.length > 0) primerTurns = parsedTurns;
	}

	return {
		name,
		description: typeof raw.description === "string" ? raw.description : undefined,
		systemInstruction: typeof raw.systemInstruction === "string" ? raw.systemInstruction : undefined,
		primerTurns,
		encodeSystemPrompt: typeof raw.encodeSystemPrompt === "boolean" ? raw.encodeSystemPrompt : undefined,
		decodeThinking: typeof raw.decodeThinking === "boolean" ? raw.decodeThinking : undefined,
		dropArticles: Array.isArray(raw.dropArticles)
			? raw.dropArticles.filter((a): a is string => typeof a === "string")
			: undefined,
		oovMorph,
		numbers,
		registers,
		lexicon,
	};
}

interface CachedLanguage {
	mtimeMs: number;
	spec: LanguageSpec;
}

const specCache = new Map<string, CachedLanguage>();

export async function loadLanguageSpec(rawPath: string, baseDir: string): Promise<LanguageSpec | undefined> {
	const expanded = expandTilde(rawPath.trim());
	const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
	const file = Bun.file(resolved);
	try {
		const stat = await file.stat();
		const cached = specCache.get(resolved);
		if (cached && cached.mtimeMs === stat.mtimeMs) {
			return cached.spec;
		}
		const text = await file.text();
		const parsed = resolved.endsWith(".json") ? JSON.parse(text) : YAML.parse(text);
		const spec = parseLanguageSpec(parsed, resolved);
		if (spec) {
			specCache.set(resolved, { mtimeMs: stat.mtimeMs, spec });
		}
		return spec;
	} catch (err) {
		if (isEnoent(err)) {
			logger.warn("Language file not found", { path: resolved });
			return undefined;
		}
		logger.warn("Failed to load language file", { path: resolved, error: String(err) });
		return undefined;
	}
}

export async function resolveModelLanguageCodec(
	modelLanguages: ModelLanguagesConfig | undefined,
	model: { provider: string; id: string },
	baseDir: string,
	sessionCodecs?: Map<string, LanguageCodec>,
): Promise<LanguageCodec | undefined> {
	if (!modelLanguages) return undefined;
	const key = matchModelLanguageKey(modelLanguages, model);
	if (!key) return undefined;
	const rawPath = modelLanguages[key];
	if (!rawPath?.trim()) return undefined;
	const spec = await loadLanguageSpec(rawPath, baseDir);
	if (!spec) return undefined;
	const cacheKey = `${key}:${rawPath}`;
	const existing = sessionCodecs?.get(cacheKey);
	if (existing) return existing;
	const codec = new LanguageCodec(spec);
	sessionCodecs?.set(cacheKey, codec);
	return codec;
}

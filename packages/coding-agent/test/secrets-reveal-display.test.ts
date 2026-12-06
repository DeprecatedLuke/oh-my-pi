import { describe, expect, it } from "bun:test";
import { obfuscateRichText, revealRichText } from "../src/atoms";
import { SecretObfuscator } from "../src/secrets/obfuscator";

const KEY = "R".repeat(43);
const word = "hunter-two";

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[{ type: "regex", content: "hunter-two", flags: "i", mode: "obfuscate", friendlyName: "title" }],
		KEY,
	);
}

describe("revealForDisplay", () => {
	it("restores an anonymous mask but keeps a saved named secret masked", () => {
		const obf = obfuscator();
		const named = obf.registerNamedSecret("vault", "saved-value-123");
		const masked = obf.obfuscate(`a ${word} b ${"saved-value-123"}`);
		expect(masked).not.toContain(word);
		expect(obf.revealForDisplay(masked)).toBe(`a ${word} b ${named}`);
	});

	it("restores masked words of a prompt's rich text without touching the stored parts", () => {
		const obf = obfuscator();
		const parts = obfuscateRichText(`"${word}" now`, obf);
		const shown = revealRichText(obf, parts);
		expect(shown).toEqual([`"`, word, `" now`]);
		expect(parts.some(part => typeof part !== "string")).toBe(true);
	});

	it("leaves unmasked text alone", () => {
		const obf = obfuscator();
		expect(revealRichText(obf, ["plain text"])).toEqual(["plain text"]);
	});
});

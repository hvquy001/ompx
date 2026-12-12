/**
 * The streaming reveal renders a growing assistant message ~30fps. The renderer
 * reuses the rows of every settled top-level block (and the lexed settled head)
 * across frames and only re-renders the growing tail.
 *
 * This guard proves the reuse is a pure equivalent: for every streamed prefix
 * sequence ending at `doc`, the final incremental frame MUST equal a fresh full
 * render of `doc` (a new theme object, so no row cache entry can hit), styles
 * included. It exercises the spacing between reused blocks, the per-block
 * padding and default text style, code-fence reuse, the reference-definition
 * full-lex fallback, and the OSC 66 (text-sizing) heading rows.
 */
import { describe, expect, it } from "bun:test";
import { type MarkdownOptions, renderMarkdown } from "../src/text/markdown";
import { loadThemeSync } from "../src/theme";

// Multi-block documents (each \n\n seals a block) so settled-block reuse actually fires.
const CORPUS: Record<string, string> = {
	headingsAndProse:
		"# Title\n\nFirst paragraph with **bold** and `code`.\n\n## Section\n\nSecond paragraph that\nsoft-wraps across two source lines.\n\n",
	tightList: "Intro paragraph.\n\n- one\n- two\n- three\n\nOutro paragraph.\n",
	looseList: "- alpha\n\n- beta\n\n- gamma\n\nAfter the list.\n",
	orderedNested: "1. first\n2. second\n   - nested a\n   - nested b\n3. third\n\ntail\n",
	fencedCode: "Before code.\n\n```ts\nconst x = 1;\nfunction f() {\n  return x;\n}\n```\n\nAfter code.\n",
	blockquote: "> quoted line one\n> quoted line two\n\nplain paragraph follows\n\n",
	table: "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\ntrailing paragraph\n",
	thematicBreak: "Section A text\n\n---\n\nSection B text\n\n",
	setext: "Setext Title\n============\n\nbody paragraph\n\nAnother\n-------\n\ntail paragraph\n",
	mixed: "# Doc\n\nIntro **para**.\n\n```py\nprint('hi')\n```\n\n- list item\n- another item\n\n> a quote\n\nDone.\n",
	// A ref-def forces the full-lex fallback (no head reuse); equivalence must still hold.
	refDef: "[ref]: https://example.com\n\nSee [ref] here.\n\nMore text with [ref] again.\n",
	// Paragraph -> list: the list follows a paragraph that may or may not be blank-separated.
	paraThenList: "Lead paragraph here.\n\n- item one\n- item two\n\nClosing paragraph.\n",
};

type Options = Omit<MarkdownOptions, "theme" | "stream">;

const THEMES = ["dark", "light"] as const;
const CONFIGS: Array<[string, Options]> = [
	["px0py0", { paddingX: 0, paddingY: 0 }],
	["px2py1", { paddingX: 2, paddingY: 1 }],
	["plain", { paddingX: 1, colorful: false }],
	["links", { paddingX: 1, hyperlinks: true, linkUrls: false }],
	["codeFrame", { paddingX: 1, codeFrame: true, codeIndent: 0 }],
];

/** Fresh render: a new theme object keys every row cache entry apart from earlier frames. */
function fullRender(doc: string, width: number, themeName: string, options: Options): string[] {
	return renderMarkdown(doc, width, { ...options, theme: loadThemeSync(themeName) });
}

/** Stream growing prefixes through one theme (so reuse fires), then return the final frame. */
function streamRender(doc: string, width: number, themeName: string, options: Options, step = 2): string[] {
	const theme = loadThemeSync(themeName);
	for (let n = 1; n < doc.length; n += step) {
		renderMarkdown(doc.slice(0, n), width, { ...options, theme, stream: true });
	}
	return renderMarkdown(doc, width, { ...options, theme, stream: true });
}

describe("incremental markdown render == full render", () => {
	for (const [docName, doc] of Object.entries(CORPUS)) {
		for (const width of [40, 80]) {
			for (const themeName of THEMES) {
				for (const [cfgName, options] of CONFIGS) {
					it(`${docName} @${width} ${themeName} ${cfgName}`, () => {
						expect(streamRender(doc, width, themeName, options)).toEqual(
							fullRender(doc, width, themeName, options),
						);
					});
				}
			}
		}
	}

	it("stays equivalent under a default text style on every prose run", () => {
		const options: Options = { paddingX: 1, textStyle: "muted em" };
		for (const doc of Object.values(CORPUS)) {
			expect(streamRender(doc, 60, "dark", options)).toEqual(fullRender(doc, 60, "dark", options));
		}
	});

	it("a reference defined after its use stays as streamed: each block resolves only earlier definitions", () => {
		const doc = "See [ref] here.\n\n[ref]: https://example.com\n\nMore text with [ref] again.\n";
		const theme = loadThemeSync("dark");
		for (let n = 1; n < doc.length; n += 2) renderMarkdown(doc.slice(0, n), 60, { theme, stream: true });
		const streamed = renderMarkdown(doc, 60, { theme, stream: true });
		expect(streamed).toEqual(renderMarkdown(doc, 60, { theme: loadThemeSync("dark"), stream: true }));
		// Rows a streaming frame already showed never change when the definition arrives.
		expect(streamed[0]).toContain("[ref]");
		expect(streamed.join("\n")).toContain("(https://example.com)");
	});

	it("a stream that restarts on a different document does not reuse the old head", () => {
		const theme = loadThemeSync("dark");
		const first = "# One\n\nfirst body paragraph\n\nmore first text\n";
		const second = "# Two\n\nsecond body paragraph\n\nmore second text\n";
		for (let n = 1; n <= first.length; n += 3) renderMarkdown(first.slice(0, n), 40, { theme, stream: true });
		for (let n = 1; n < second.length; n += 3) renderMarkdown(second.slice(0, n), 40, { theme, stream: true });
		expect(renderMarkdown(second, 40, { theme, stream: true })).toEqual(fullRender(second, 40, "dark", {}));
	});
});

describe("incremental render with text-sizing (OSC 66) headings", () => {
	const docs: Record<string, string> = {
		h1ThenProse: "# Big Heading Here\n\nFollowing paragraph text that is long enough to wrap.\n\nmore tail\n",
		h1ThenCode: "# Title\n\n```ts\nconst x = 1;\n```\n\ntail paragraph\n",
		multipleH1: "# One\n\npara one\n\n# Two\n\npara two\n\n# Three\n\npara three\n\n",
	};
	const options: Options = { textSizing: true };

	for (const [name, doc] of Object.entries(docs)) {
		for (const width of [40, 80]) {
			it(`${name} @${width}`, () => {
				const full = fullRender(doc, width, "dark", options);
				// Guard the guard: the heading really drew as OSC 66.
				expect(full.join("\n")).toContain("\x1b]66;");
				expect(streamRender(doc, width, "dark", options)).toEqual(full);
			});
		}
	}
});

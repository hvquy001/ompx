import { afterEach, describe, expect, it } from "bun:test";
import type { PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type SyntaxHighlightingMode, setSyntaxHighlightingMode } from "@oh-my-pi/pi-tui/text/highlight";
import { type CodeCell, codeCellRows } from "../src/ui/styles/tools/code-cell";

const theme = loadThemeSync("dark");
const originalDisableSyntaxHighlight = Bun.env.OMP_DISABLE_SYNTAX_HIGHLIGHT;

/** The SGR opening of a theme color: what a token drawn in `key` starts with. */
const open = (key: string): string => theme.fg(key, "\0").split("\0")[0]!;

/** A still (non-animated) paint context at `width`: all `codeCellRows` reads of it. */
function context(width: number): PaintContext {
	return {
		width,
		height: undefined,
		theme,
		spinnerInterval: 0,
		reduceMotion: true,
		now: () => 0,
	} as unknown as PaintContext;
}

function render(cell: Pick<CodeCell, "status">, mode: SyntaxHighlightingMode = "native"): string {
	setSyntaxHighlightingMode(mode);
	return codeCellRows(
		context(100),
		{ code: "const answer = 42;", language: "typescript", expanded: false, ...cell },
		100,
	).join("\n");
}

function restoreDisableSyntaxHighlightEnv(): void {
	if (originalDisableSyntaxHighlight === undefined) {
		delete Bun.env.OMP_DISABLE_SYNTAX_HIGHLIGHT;
	} else {
		Bun.env.OMP_DISABLE_SYNTAX_HIGHLIGHT = originalDisableSyntaxHighlight;
	}
}

describe("codeCellRows", () => {
	afterEach(() => {
		restoreDisableSyntaxHighlightEnv();
		setSyntaxHighlightingMode("native");
	});

	it("skips native syntax highlighting while a code preview is still running", () => {
		const rendered = render({ status: "running" });

		expect(rendered).not.toContain(open("syntaxKeyword"));
		expect(stripEscapes(rendered)).toContain("const answer = 42;");
	});

	it("skips native syntax highlighting while a code preview is still pending", () => {
		const rendered = render({ status: "pending" });

		expect(rendered).not.toContain(open("syntaxKeyword"));
		expect(stripEscapes(rendered)).toContain("const answer = 42;");
	});

	it("keeps native syntax highlighting for completed code previews", () => {
		const rendered = render({ status: "complete" });

		expect(rendered).toContain(open("syntaxKeyword"));
		expect(stripEscapes(rendered)).toContain("const answer = 42;");
	});

	it("disables syntax highlighting for completed code previews in off mode", () => {
		const rendered = render({ status: "complete" }, "off");

		expect(rendered).not.toContain(open("syntaxKeyword"));
		expect(stripEscapes(rendered)).toContain("const answer = 42;");
	});

	it("uses lightweight syntax highlighting for completed code previews in basic mode", () => {
		const rendered = render({ status: "complete" }, "basic");

		expect(rendered).toContain(open("syntaxKeyword"));
		expect(rendered).toContain(open("syntaxNumber"));
		expect(rendered).not.toContain(open("syntaxPunctuation"));
		expect(stripEscapes(rendered)).toContain("const answer = 42;");
	});

	it("disables native syntax highlighting for completed code previews from the env kill switch", () => {
		Bun.env.OMP_DISABLE_SYNTAX_HIGHLIGHT = "1";
		const rendered = render({ status: "complete" });

		expect(rendered).not.toContain(open("syntaxKeyword"));
		expect(stripEscapes(rendered)).toContain("const answer = 42;");
	});
});

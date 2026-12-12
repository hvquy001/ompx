/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The completion popup grows and shrinks under the composer on a short
 * terminal, with the transcript above it changing in the same frames. The
 * composer's input row must stay painted and in step with the draft through
 * every size of the popup, with no row of a closed popup left behind
 * (issue #1979: a stale, unfiltered menu pushed the live input row out of a
 * 6-row viewport).
 */
import { describe, expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { type AutocompleteItem, type AutocompleteProvider, Composer } from "../../../src/ui/composer";
import { inTerminal, useTruecolorTheme } from "../../helpers/tcodingagen30-composer";
import { settle } from "./harness";

useTruecolorTheme();

const COMMANDS = ["model", "settings", "skill:semantic-compression", "status", "stats", "stop"];

const slashProvider: AutocompleteProvider = {
	getSuggestions: async (lines, line, col) => {
		const text = (lines[line] ?? "").slice(0, col);
		if (!text.startsWith("/")) return null;
		const prefix = text.slice(1).toLowerCase();
		const items: AutocompleteItem[] = COMMANDS.filter(command => command.includes(prefix)).map(command => ({
			value: command,
			label: command,
		}));
		return items.length > 0 ? { prefix: text, items } : null;
	},
	applyCompletion: (lines, line, col, item, prefix) => {
		const current = lines[line] ?? "";
		const next = [...lines];
		next[line] = `${current.slice(0, col - prefix.length)}/${item.value} ${current.slice(col)}`;
		return { lines: next, cursorLine: line, cursorCol: item.value.length + 2 };
	},
};

/** Commands a draft's popup lists. */
const listed = (draft: string) => COMMANDS.filter(command => command.includes(draft.slice(1)));

/** A composer under `chat` transcript rows (their text carries `generation()`) on a 40x`rows` terminal. */
function mountSlash(
	mount: Parameters<Parameters<typeof inTerminal>[0]>[0],
	{ chat, rows, onSubmit }: { chat: number; rows: number; onSubmit?: (text: string) => void },
) {
	const generation = signal(0);
	const composer = new Composer({ autocomplete: slashProvider, ...(onSubmit ? { onSubmit } : {}) });
	const transcript = (
		<col>
			{Array.from({ length: chat }, (_, i) => (
				<text text={() => `chat-${i}-${generation()}`} wrap="none" />
			))}
		</col>
	);
	const term = mount(composer, { main: [transcript, composer.node], columns: 40, rows });
	return { composer, term, generation };
}

/** Paint after the provider's answer lands. */
async function painted(term: TestTerminal): Promise<string[]> {
	await settle();
	term.render();
	return term.screen();
}

/** The popup rows under the composer's input row (`/draft`), each without its cursor marker. */
function popupBelowInput(screen: string[], draft: string): string[] {
	const input = screen.findIndex(row => row.includes(draft));
	expect(input).toBeGreaterThanOrEqual(0);
	return screen.slice(input + 1).map(row => row.replace(/^[❯>]?\s+/, "").trimEnd());
}

describe("slash command autocomplete on a short terminal", () => {
	test("keeps repainting the input row while the popup list grows and shrinks", () =>
		inTerminal(async mount => {
			const { composer, term } = mountSlash(mount, { chat: 6, rows: 8 });
			for (const char of "/model") {
				term.type(char);
				const screen = await painted(term);
				expect(screen.join("\n")).toContain(composer.text());
				// The popup lists exactly what the draft filters to: no stale rows of the wider list.
				expect(popupBelowInput(screen, composer.text()).filter(Boolean)).toEqual(listed(composer.text()));
			}
			expect(composer.text()).toBe("/model");
			// Backspacing widens the list again, row by row, with the input row still in view.
			for (const expected of ["/mode", "/mod", "/mo", "/m", "/"]) {
				term.press("backspace");
				const screen = await painted(term);
				expect(composer.text()).toBe(expected);
				expect(screen.join("\n")).toContain(expected);
				expect(popupBelowInput(screen, expected).filter(Boolean)).toEqual(listed(expected));
			}
		}));

	test("repaints a popup that closes on submit, leaving the screen as before the draft", () =>
		inTerminal(async mount => {
			const sent: string[] = [];
			const { composer, term } = mountSlash(mount, { chat: 7, rows: 8, onSubmit: text => sent.push(text) });
			const empty = await painted(term);
			term.type("/st");
			let screen = await painted(term);
			expect(composer.text()).toBe("/st");
			expect(screen.join("\n")).toContain("/st");
			expect(popupBelowInput(screen, "/st").filter(Boolean)).toEqual(["status", "stats", "stop"]);

			term.press("enter");
			screen = await painted(term);
			expect(sent).toEqual(["/status "]);
			expect(composer.text()).toBe("");
			for (const stale of ["status", "stats", "stop", "/st"]) expect(screen.join("\n")).not.toContain(stale);
			expect(screen).toEqual(empty);
		}));

	test("repaints popup updates coalesced with transcript changes above the viewport", () =>
		inTerminal(async mount => {
			const { composer, term, generation } = mountSlash(mount, { chat: 8, rows: 8 });
			await painted(term);
			for (const char of "/mo") {
				// The transcript rows change in the same frame as the draft and its popup.
				generation.set(generation() + 1);
				term.type(char);
				const screen = await painted(term);
				expect(screen.join("\n")).toContain(composer.text());
				expect(popupBelowInput(screen, composer.text()).filter(Boolean)).toEqual(listed(composer.text()));
				// Transcript rows still on screen are the current generation's, never an older paint.
				for (const row of screen.filter(row => row.startsWith("chat-"))) {
					expect(row).toEndWith(`-${generation()}`);
				}
			}
			// Several keys before the provider answers: the draft is intact and the popup follows the last one.
			generation.set(generation() + 1);
			term.type("del");
			const screen = await painted(term);
			expect(composer.text()).toBe("/model");
			expect(screen.join("\n")).toContain("/model");
			expect(popupBelowInput(screen, "/model").filter(Boolean)).toEqual(["model"]);
		}));
});

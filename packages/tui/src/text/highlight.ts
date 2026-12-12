/**
 * Syntax highlighting as theme-token spans. The native highlighter colors
 * code with sentinel SGRs, one per token class; they are read back into
 * spans whose style is the theme key (`syntaxKeyword`, …), so the same
 * result serves TSP spans and terminal rows under any theme.
 */
import {
	type HighlightColors,
	HighlightStream,
	highlightCode as nativeHighlight,
	supportsLanguage as nativeSupports,
	warmHighlighter,
} from "@oh-my-pi/pi-natives";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { Theme } from "../theme/contract";
import { sgrParams, tokens } from "./ansi";

/** Theme keys of the token classes, in sentinel order (`38;5;<index + 1>`). */
const TOKEN_KEYS = [
	"syntaxComment",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxVariable",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"syntaxOperator",
	"syntaxPunctuation",
	"toolDiffAdded",
	"toolDiffRemoved",
] as const;

const sentinel = (index: number): string => `\x1b[38;5;${index + 1}m`;

const SENTINELS: HighlightColors = {
	comment: sentinel(0),
	keyword: sentinel(1),
	function: sentinel(2),
	variable: sentinel(3),
	string: sentinel(4),
	number: sentinel(5),
	type: sentinel(6),
	operator: sentinel(7),
	punctuation: sentinel(8),
	inserted: sentinel(9),
	deleted: sentinel(10),
};

/** One row of highlighted code. */
export type HighlightedLine = TspSpan[];

let warming: Promise<undefined> | undefined;

/** Initialize the process-lifetime native grammars on the blocking pool before interactive highlighting. */
export function prepareHighlighting(): Promise<undefined> {
	return (warming ??= warmHighlighter());
}

/** `native` uses the grammar highlighter, `basic` a lightweight keyword/string/number/comment scanner, `off` leaves code plain. */
export type SyntaxHighlightingMode = "native" | "basic" | "off";

const DISABLE_ENV_NAMES = ["OMP_DISABLE_SYNTAX_HIGHLIGHT", "PI_DISABLE_SYNTAX_HIGHLIGHT"] as const;
const ENV_TRUTHY = new Set(["1", "true", "yes", "on"]);

let syntaxHighlightingMode: SyntaxHighlightingMode = "native";

export function setSyntaxHighlightingMode(mode: SyntaxHighlightingMode): void {
	syntaxHighlightingMode = mode;
}

/** The effective mode: the env kill switch (`OMP_DISABLE_SYNTAX_HIGHLIGHT`, `PI_DISABLE_SYNTAX_HIGHLIGHT`) forces `off`. */
export function getSyntaxHighlightingMode(): SyntaxHighlightingMode {
	for (const name of DISABLE_ENV_NAMES) {
		if (ENV_TRUTHY.has(Bun.env[name]?.trim().toLowerCase() ?? "")) return "off";
	}
	return syntaxHighlightingMode;
}

const BASIC_KEYWORDS: ReadonlySet<string> = new Set(
	(
		"as async await break case catch class const continue def do else enum export extends false finally fn for " +
		"from function if impl import in interface let match mod new nil null package pub return struct switch throw " +
		"true try type undefined use var while"
	).split(" "),
);

const isIdentifierStart = (char: string): boolean =>
	(char >= "A" && char <= "Z") || (char >= "a" && char <= "z") || char === "_" || char === "$";
const isDigit = (char: string): boolean => char >= "0" && char <= "9";

/** One line scanned for comments, strings, numbers and keywords only. */
function basicLine(line: string): HighlightedLine {
	const spans: TspSpan[] = [];
	const add = (text: string, s?: string): void => {
		const last = spans[spans.length - 1];
		if (last !== undefined && last.s === s) last.t += text;
		else spans.push(s === undefined ? { t: text } : { t: text, s });
	};
	let i = 0;
	while (i < line.length) {
		const char = line[i]!;
		if ((char === "/" && line[i + 1] === "/") || (char === "#" && (i === 0 || /\s/.test(line[i - 1]!)))) {
			add(line.slice(i), "syntaxComment");
			break;
		}
		let end = i + 1;
		if (char === '"' || char === "'" || char === "`") {
			while (end < line.length) {
				if (line[end] === "\\") end += 2;
				else if (line[end++] === char) break;
			}
			end = Math.min(end, line.length);
			add(line.slice(i, end), "syntaxString");
		} else if (isDigit(char)) {
			while (end < line.length && (isDigit(line[end]!) || line[end] === "." || line[end] === "_")) end++;
			add(line.slice(i, end), "syntaxNumber");
		} else if (isIdentifierStart(char)) {
			while (end < line.length && (isIdentifierStart(line[end]!) || isDigit(line[end]!))) end++;
			const word = line.slice(i, end);
			add(word, BASIC_KEYWORDS.has(word) ? "syntaxKeyword" : undefined);
		} else {
			add(char);
		}
		i = end;
	}
	return spans;
}

/** Spans without native highlighting: `basic` token scan, or unstyled lines for `off`. */
function lightSpans(code: string, mode: "basic" | "off"): HighlightedLine[] {
	return code.split("\n").map(line => (line === "" ? [] : mode === "basic" ? basicLine(line) : [{ t: line }]));
}

/** Whether `lang` (a name or alias: `ts`, `python`, `diff`) has a grammar. */
export function supportsLanguage(lang: string): boolean {
	return nativeSupports(lang);
}

/** Read sentinel-colored text back into spans, one list per line (open token state carries across). */
class SpanReader {
	#token: string | undefined;
	#lines: HighlightedLine[] = [[]];

	read(colored: string): void {
		for (const token of tokens(colored)) {
			if (token.escape) {
				const params = sgrParams(token.text);
				if (params === undefined) continue;
				const match = /^38;5;(\d+)$/.exec(params);
				this.#token = match === null ? undefined : TOKEN_KEYS[Number(match[1]) - 1];
				continue;
			}
			const parts = token.text.split("\n");
			for (let i = 0; i < parts.length; i++) {
				if (i > 0) this.#lines.push([]);
				const text = parts[i]!;
				if (text === "") continue;
				const line = this.#lines[this.#lines.length - 1]!;
				const last = line[line.length - 1];
				if (last !== undefined && last.s === this.#token) last.t += text;
				else line.push(this.#token === undefined ? { t: text } : { t: text, s: this.#token });
			}
		}
	}

	/** The complete lines read so far (all but the open last one), removed from the reader. */
	takeComplete(): HighlightedLine[] {
		return this.#lines.splice(0, this.#lines.length - 1);
	}

	takeAll(): HighlightedLine[] {
		const lines = this.#lines;
		this.#lines = [[]];
		return lines;
	}
}

/**
 * `code` as spans per line, styled with theme syntax keys. Unknown languages
 * (and no language) give unstyled lines.
 */
export function highlightSpans(code: string, lang: string | undefined): HighlightedLine[] {
	const mode = getSyntaxHighlightingMode();
	if (mode !== "native") return lightSpans(code, mode);
	if (lang === undefined || lang === "" || !nativeSupports(lang)) {
		return code.split("\n").map(line => (line === "" ? [] : [{ t: line }]));
	}
	const firstBreak = code.indexOf("\n");
	if (firstBreak < 0 && code.length < HIGHLIGHT_CACHE_SIZE) {
		const key = `${lang}\0${code}`;
		let line = sourceLines.get(key);
		if (!line) {
			line = uncachedSpans(code, lang)[0]!;
			sourceLines.set(key, line);
		}
		return [copySourceLine(line)];
	}
	return mapCachedBlock(code, lang, firstBreak, copySourceLine) ?? uncachedSpans(code, lang);
}

function uncachedSpans(code: string, lang: string): HighlightedLine[] {
	const reader = new SpanReader();
	reader.read(nativeHighlight(code, lang, SENTINELS));
	return reader.takeAll();
}

/** Spans as a styled terminal string. */
export function renderSpans(spans: readonly TspSpan[], theme: Theme): string {
	let out = "";
	for (const span of spans) out += span.s === undefined ? span.t : theme.style(span.s, span.t);
	return out;
}

/**
 * Highlighted rows by theme, keyed by `lang\0code`: the native highlighter is
 * the most expensive step of drawing a document, and the same code is drawn
 * again and again (every repaint of a streaming answer, every width). Bounded
 * by total size (UTF-16 units of key and rows, plus a per-entry overhead so
 * many one-line snippets still count); the entry cap is only a backstop. Diffs
 * and grep cache each run of adjacent lines on its own, so one tool block takes
 * several entries: a busy session's working set measured ~430 entries, ~140K units.
 */
const kHighlighted = Symbol("pi-tui.text.highlighted");
const HIGHLIGHT_CACHE_ENTRIES = 4096;
const HIGHLIGHT_CACHE_SIZE = 8 * 1024 * 1024;
const HIGHLIGHT_ENTRY_OVERHEAD = 64;

interface HighlightingTheme extends Theme {
	[kHighlighted]?: LRUCache<string, readonly string[]>;
}

function highlightCache(theme: HighlightingTheme): LRUCache<string, readonly string[]> {
	let cache = theme[kHighlighted];
	if (!cache) {
		cache = new LRUCache({
			max: HIGHLIGHT_CACHE_ENTRIES,
			maxSize: HIGHLIGHT_CACHE_SIZE,
			sizeCalculation: (rows, key) => {
				let size = HIGHLIGHT_ENTRY_OVERHEAD + key.length;
				for (const row of rows) size += row.length;
				return size;
			},
		});
		theme[kHighlighted] = cache;
	}
	return cache;
}

type SourceLine = readonly Readonly<TspSpan>[];

/** Callers of highlightSpans own the rows and their individual spans. */
function copySourceLine(line: SourceLine): HighlightedLine {
	return line.map(span => ({ ...span }));
}

function rowSize(line: SourceLine): number {
	return 8 + 24 * line.length;
}

const sourceLines = new LRUCache<string, SourceLine>({
	max: HIGHLIGHT_CACHE_ENTRIES,
	maxSize: HIGHLIGHT_CACHE_SIZE,
	sizeCalculation: (line, key) => HIGHLIGHT_ENTRY_OVERHEAD + key.length + rowSize(line),
});

interface SourceBlock {
	lastUsed: number;
	text: string;
	/** Offset after the last newline consumed by the stream. */
	end: number;
	stream: HighlightStream;
	complete: SourceLine[];
	completeSize: number;
	tail: SourceLine;
}

const sourceBlocks = new LRUCache<string, SourceBlock>({
	max: 64,
	maxSize: HIGHLIGHT_CACHE_SIZE,
	sizeCalculation: (block, key) =>
		HIGHLIGHT_ENTRY_OVERHEAD + key.length + block.text.length + block.completeSize + rowSize(block.tail),
});

// Competing streams get separate entries in the same size-bounded LRU.
const SLOTS_PER_HEADER = 4;
let blockAccess = 0;

function sourceSlot(header: string, code: string): { key: string; block: SourceBlock | undefined } {
	let key = "";
	let block: SourceBlock | undefined;
	let oldest = Infinity;
	for (let slot = 0; slot < SLOTS_PER_HEADER; slot++) {
		const slotKey = `${slot}${header}`;
		const candidate = sourceBlocks.peek(slotKey);
		if (candidate?.text === code) return { key: slotKey, block: candidate };
		if (candidate && candidate.end > (block?.end ?? 0) && code.startsWith(candidate.text.slice(0, candidate.end))) {
			key = slotKey;
			block = candidate;
		} else if (!block && (candidate?.lastUsed ?? 0) < oldest) {
			// No reusable prefix yet: prefer an empty slot, then the least recently used one.
			key = slotKey;
			oldest = candidate?.lastUsed ?? 0;
		}
	}
	return { key, block };
}

/** Map shared multiline spans. Single lines and uncacheable sources use the caller's own path. */
function mapCachedBlock<T>(
	code: string,
	lang: string,
	firstBreak: number,
	map: (line: SourceLine) => T,
): T[] | undefined {
	if (firstBreak < 0 || code.length >= HIGHLIGHT_CACHE_SIZE) return undefined;
	const { key, block: previous } = sourceSlot(`${lang}\0${code.slice(0, firstBreak)}`, code);
	let block = previous;
	if (block?.text === code) {
		block.lastUsed = ++blockAccess;
		sourceBlocks.get(key);
	} else {
		const start = block?.end ?? 0;
		// Literal terminal escapes can cross a newline or carry style onto the next row.
		if (code.includes("\x1b", start)) return undefined;
		const end = code.lastIndexOf("\n") + 1;
		const stream = block?.stream ?? new HighlightStream(lang, SENTINELS);
		const reader = new SpanReader();
		if (end > start) reader.read(stream.push(code.slice(start, end)));
		if (end < code.length) reader.read(stream.preview(code.slice(end)));
		const delta = reader.takeAll();
		const tail = delta.pop()!;
		const complete = block?.complete ?? delta;
		let completeSize = block?.completeSize ?? 0;
		for (const row of delta) {
			if (block) complete.push(row);
			completeSize += rowSize(row);
		}
		block = { text: code, end, stream, complete, completeSize, tail, lastUsed: ++blockAccess };
		sourceBlocks.set(key, block);
	}
	// Completed rows are append-only; the tail belongs to this snapshot, even if a theme re-enters.
	const count = block.complete.length;
	const rows: T[] = [];
	rows.length = count + 1;
	for (let i = 0; i < count; i++) rows[i] = map(block.complete[i]!);
	rows[count] = map(block.tail);
	return rows;
}

/** `code` highlighted for a terminal: one styled string per line (plain lines for unknown languages). */
export function highlightCode(code: string, lang: string | undefined, theme: Theme): string[] {
	const mode = getSyntaxHighlightingMode();
	if (mode !== "native") return lightSpans(code, mode).map(line => renderSpans(line, theme));
	if (lang === undefined || lang === "" || !nativeSupports(lang)) return code.split("\n");
	const cache = highlightCache(theme);
	const key = `${lang}\0${code}`;
	let rows = cache.get(key);
	if (!rows) {
		const render = (line: SourceLine) => renderSpans(line, theme);
		rows = mapCachedBlock(code, lang, code.indexOf("\n"), render) ?? uncachedSpans(code, lang).map(render);
		cache.set(key, rows);
	}
	// A fresh array: callers append to it.
	return [...rows];
}

/**
 * Incremental highlighting of code that arrives in chunks (a file being
 * written): each `push` takes newline-terminated lines (only the last push
 * may end mid-line) and returns the lines it completed; `finish` returns the
 * rest. The result equals highlighting the whole text at once.
 */
export class Highlighter {
	/** Mode fixed at construction so one stream never mixes highlighters. */
	readonly #mode = getSyntaxHighlightingMode();
	readonly #stream: HighlightStream | undefined;
	readonly #reader = new SpanReader();
	/** Light modes: the unfinished last line, held until its newline arrives. */
	#pending = "";

	constructor(lang: string | undefined) {
		if (this.#mode === "native") this.#stream = new HighlightStream(lang ?? null, SENTINELS);
	}

	/** Whether the language resolved to a grammar (otherwise lines come back unstyled). */
	get supported(): boolean {
		return this.#stream?.supported ?? false;
	}

	push(chunk: string): HighlightedLine[] {
		if (this.#stream === undefined) {
			const text = this.#pending + chunk;
			const end = text.lastIndexOf("\n") + 1;
			this.#pending = text.slice(end);
			return end === 0 ? [] : lightSpans(text.slice(0, end - 1), this.#mode as "basic" | "off");
		}
		this.#reader.read(this.#stream.push(chunk));
		return this.#reader.takeComplete();
	}

	finish(): HighlightedLine[] {
		if (this.#stream === undefined) {
			const rest = this.#pending;
			this.#pending = "";
			return lightSpans(rest, this.#mode as "basic" | "off");
		}
		return this.#reader.takeAll();
	}
}

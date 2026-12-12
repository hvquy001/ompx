/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Tool discovery (`search_tool_bm25`): the query as the head target with the
 * match, active and total counts, over the matches (label, server and score
 * over the tool's summary). Persisted error and malformed results fall back to
 * their text under a warning head.
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	isSearchToolBm25Details,
	type SearchToolBm25Details,
	type SearchToolBm25Match,
} from "../../tools/search-tool-bm25";
import { cleanText, countText, oneLine } from "./agent-common";
import type { ToolHead, ToolPresenter, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

const TITLE = "Tool Discovery";
/** Matches shown while collapsed. */
const COLLAPSED_MATCHES = 5;
const MATCH_LABEL_CHARS = 72;
const MATCH_DESCRIPTION_CHARS = 96;
/** Fallback text lines are clipped to this many characters. */
const FALLBACK_LINE_CHARS = 200;

/** Terminal facts of the `search_tool_bm25` look (`tool-discovery`). */
export type SearchToolBm25Term = {
	readonly look: "tool-discovery";
	/** The view is a result (not the pending call). */
	readonly result?: boolean;
	/** Sanitized matches, in rank order. */
	readonly matches?: readonly {
		readonly label: string;
		readonly server?: string;
		readonly score: string;
		readonly description?: string;
	}[];
	/** The empty-result message. */
	readonly empty?: string;
};

/** Streaming args of a `search_tool_bm25` call. */
export interface SearchToolBm25Args {
	readonly query?: unknown;
	readonly limit?: number;
}

function queryText(query: unknown): string {
	return typeof query === "string" ? cleanText(query.trim()) : "";
}

function head(target: string, meta: readonly string[], found?: boolean): ToolHead {
	const title: TspSpan[] =
		found === true
			? [{ s: "accent", t: currentTheme().symbols.symbol("icon.search") }, { t: ` ${TITLE}` }]
			: [{ t: TITLE }];
	return { title, target, targetKind: "query", meta };
}

function matchItem(match: SearchToolBm25Match, index: number) {
	const label: TspSpan[] = [{ s: "accent", t: oneLine(match.label, MATCH_LABEL_CHARS) }];
	if (match.server_name) label.push({ s: "muted", t: ` ${oneLine(match.server_name, MATCH_LABEL_CHARS)}` });
	label.push({ s: "dim", t: ` score ${match.score.toFixed(3)}` });
	const description = oneLine(match.description, MATCH_DESCRIPTION_CHARS);
	return <item key={`${index}:${match.name}`} label={label} detail={description || undefined} />;
}

/** The persisted result as text: an error or a payload this view cannot read. */
function fallbackView(text: string): ToolView {
	const lines = (text || "Tool discovery completed").split("\n").map(line => oneLine(line, FALLBACK_LINE_CHARS));
	return {
		head: { title: TITLE },
		tone: "warning",
		body: <text spans={[{ s: "dim", t: lines.join("\n") }]} wrap="word" />,
	};
}

export const searchToolBm25Presenter: ToolPresenter<SearchToolBm25Args, SearchToolBm25Details> = {
	inline: true,
	merge: true,
	call(args) {
		return {
			head: head(queryText(args?.query) || "(empty query)", args?.limit ? [`limit:${args.limit}`] : []),
			term: { look: "tool-discovery" } satisfies SearchToolBm25Term,
		};
	},
	result(result): ToolView {
		const details: unknown = result.details;
		if (result.isError || !isSearchToolBm25Details(details)) return fallbackView(resultText(result));
		const meta = [
			countText(details.tools.length, "match", "matches"),
			`${details.active_selected_tools.length} active`,
			`${details.total_tools} total`,
			`limit:${details.limit}`,
		];
		const target = oneLine(details.query, MATCH_LABEL_CHARS);
		if (details.tools.length === 0) {
			const empty =
				details.total_tools === 0 ? "No discoverable tools are currently loaded." : "No matching tools found.";
			return {
				head: head(target, meta),
				tone: "warning",
				body: <text spans={[{ s: "muted", t: empty }]} wrap="word" />,
				term: { look: "tool-discovery", result: true, empty } satisfies SearchToolBm25Term,
			};
		}
		return {
			head: head(target, meta, true),
			preview: { lines: COLLAPSED_MATCHES * 2 },
			body: <list>{details.tools.map(matchItem)}</list>,
			term: {
				look: "tool-discovery",
				result: true,
				matches: details.tools.map(match => ({
					label: oneLine(match.label, MATCH_LABEL_CHARS),
					...(match.server_name ? { server: oneLine(match.server_name, MATCH_LABEL_CHARS) } : {}),
					score: match.score.toFixed(3),
					...(oneLine(match.description, MATCH_DESCRIPTION_CHARS)
						? { description: oneLine(match.description, MATCH_DESCRIPTION_CHARS) }
						: {}),
				})),
			} satisfies SearchToolBm25Term,
		};
	},
};

registerToolPresenter("tool-discovery", searchToolBm25Presenter);

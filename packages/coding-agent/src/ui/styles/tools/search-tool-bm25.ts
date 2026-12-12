/** The `tool-discovery` look: a head line with the query and counts, then a branch tree of matches (label, server, score over the summary), capped while collapsed. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import type { SearchToolBm25Term } from "../../tools/search-tool-bm25";
import { defineToolLook, toolProps } from "./look";
import { moreItem, searchHeadRows, type TreeItem, treeRows } from "./search";

/** Matches listed while collapsed. */
const COLLAPSED_MATCHES = 5;
const TITLE = "Tool Discovery";

function paintSearchToolBm25(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = (props.term ?? { look: "tool-discovery" }) as SearchToolBm25Term;
	const theme = cx.theme;
	const meta = (props.meta ?? []).filter((fact): fact is string => typeof fact === "string");
	const empty = term.empty !== undefined;
	const rows = searchHeadRows(cx, {
		glyph: !term.result ? "pending" : empty ? "warning" : "search",
		title: TITLE,
		target: props.target,
		meta,
	});
	if (empty) return { rows: [...rows, theme.fg("muted", term.empty!)], heading: rows.length };
	const matches = term.matches ?? [];
	const shown = props.collapsed === false ? matches : matches.slice(0, COLLAPSED_MATCHES);
	const items: TreeItem[] = shown.map(match => {
		const first = [
			theme.fg("accent", match.label),
			...(match.server ? [theme.fg("muted", match.server)] : []),
			theme.fg("dim", `score ${match.score}`),
		].join(" ");
		return match.description ? [first, theme.fg("muted", match.description)] : [first];
	});
	if (shown.length < matches.length) items.push(moreItem(theme, matches.length - shown.length, "tools"));
	return { rows: [...rows, ...treeRows(theme, items, cx.width, theme.symbols.ellipsis)], heading: rows.length };
}

defineToolLook("tool-discovery", { paint: paintSearchToolBm25, margin: true, inset: true });

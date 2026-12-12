/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Report finding: a reviewer's blocking issue as `Finding <glyph> [P1] title`
 * while the call streams, then `Finding ◉ <glyph> [P1] file.ts:10-12` once
 * recorded. The card falls back to the generic look (label over body).
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { findingDisplay, findingLocation, type ReportFindingDetails } from "../../tools/review";
import { ErrorText, NoteText } from "./agent-common";
import type { ToolPresenter, ToolResult, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Streaming args of a `report_finding` call (any field may still be missing). */
export type ReportFindingArgs = Partial<ReportFindingDetails>;

const TITLE: TspSpan = { s: "toolTitle strong", t: "Finding" };

export const reportFindingPresenter: ToolPresenter<ReportFindingArgs, ReportFindingDetails> = {
	inline: true,
	merge: true,
	call(args) {
		const { glyph, label, color, title } = findingDisplay(args?.priority, args?.title);
		return {
			label: [
				TITLE,
				{ t: " " },
				{ s: color, t: `${glyph} ${label}` },
				...(title ? [{ s: "dim", t: ` ${title}` }] : []),
			],
		};
	},
	result(result: ToolResult<ReportFindingDetails>): ToolView {
		const details = result.details;
		if (result.isError) {
			return {
				label: [TITLE],
				tone: "error",
				body: <ErrorText message={resultText(result).trim() || "Finding was not recorded"} />,
			};
		}
		if (!details) {
			const text = resultText(result).trim();
			return { label: [TITLE], body: text ? <NoteText message={text} /> : undefined };
		}
		const { glyph, label, color } = findingDisplay(details.priority, details.title);
		return {
			label: [
				TITLE,
				{ t: " " },
				{ s: "accent", t: currentTheme().symbols.symbol("tool.review") },
				{ t: " " },
				{ s: color, t: `${glyph} ${label}` },
				{ s: "dim", t: ` ${findingLocation(details)}` },
			],
		};
	},
};

registerToolPresenter("report_finding", reportFindingPresenter);

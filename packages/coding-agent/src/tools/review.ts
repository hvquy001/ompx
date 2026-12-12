/**
 * Fork-only `report_finding` tool: reviewers report each blocking issue as they
 * inspect the diff, and the subprocess tool registry shows the collected
 * findings on the reviewer's task row. The tool call itself is presented by
 * `ui/tools/report-finding.tsx`.
 *
 * The shared finding shapes live in `../task/task-details` and are re-exported
 * here so existing `../tools/review` consumers keep their import path; the
 * priority display helpers are fork-owned and live here.
 */
// ─────────────────────────────────────────────────────────────────────────────

import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { subprocessToolRegistry } from "../task/subprocess-tool-registry";
import { type FindingDetails, type FindingPriority, parseFindingDetails } from "../task/task-details";
import type { ReviewFinding } from "../task/types";

export {
	type FindingDetails,
	type FindingPriority,
	PRIORITY_LABELS,
	parseFindingDetails,
	type SubmitReviewDetails,
} from "../task/task-details";

/** Validated finding payload reported by the reviewer subagent. */
export type ReportFindingDetails = FindingDetails;

/** Legacy parser name retained for the subprocess tool registry. */
export const parseReportFindingDetails = parseFindingDetails;

/** Severity ordering, glyph, and span style for a review finding. */
export interface FindingPriorityInfo {
	ord: 0 | 1 | 2 | 3;
	symbol: "status.error" | "status.warning" | "status.info";
	color: "error" | "warning" | "muted" | "accent";
}

const PRIORITY_INFO: Record<FindingPriority, FindingPriorityInfo> = {
	P0: { ord: 0, symbol: "status.error", color: "error" },
	P1: { ord: 1, symbol: "status.warning", color: "warning" },
	P2: { ord: 2, symbol: "status.warning", color: "muted" },
	P3: { ord: 3, symbol: "status.info", color: "accent" },
};

/** Tests whether a value is a supported review severity. */
export function isFindingPriority(value: unknown): value is FindingPriority {
	return value === "P0" || value === "P1" || value === "P2" || value === "P3";
}

/** Returns display metadata for a review severity; unknown values read as the lowest, muted. */
export function getPriorityInfo(priority: FindingPriority): FindingPriorityInfo {
	return PRIORITY_INFO[priority] ?? { ord: 3, symbol: "status.info", color: "muted" };
}

/** Untrusted finding text as a row shows it: controls and escapes dropped, tabs expanded. */
function cleanText(text: string): string {
	return replaceTabs(stripControl(text));
}

/** What a finding's head shows: severity glyph and label, title without its `[P1]` prefix, file and line range. */
export function findingDisplay(
	priority: FindingPriority | undefined,
	title: string | undefined,
): {
	readonly glyph: string;
	readonly label: string;
	readonly color: FindingPriorityInfo["color"];
	readonly title: string;
} {
	const info = getPriorityInfo(priority as FindingPriority);
	return {
		glyph: currentTheme().symbols.symbol(info.symbol),
		label: priority ? `[${priority}]` : "[?]",
		color: info.color,
		title: cleanText(String(title ?? "").replace(/^\[P\d\]\s*/, "")),
	};
}

/** `file.ts:10-12`, or `file.ts:10` for a one-line finding. */
export function findingLocation(details: Pick<FindingDetails, "file_path" | "line_start" | "line_end">): string {
	const { file_path, line_start, line_end } = details;
	return `${cleanText(file_path)}:${line_start}${line_end !== line_start ? `-${line_end}` : ""}`;
}

/** One finding as a task-row line: `glyph [P1] title file.ts:10`. */
function findingLine(data: ReportFindingDetails, indent: string): TspSpan[] {
	const { glyph, label, color, title } = findingDisplay(data.priority, data.title);
	return [
		{ t: indent },
		{ s: color, t: `${glyph} ${label}` },
		{ t: ` ${title} ` },
		{ s: "dim", t: `${cleanText(path.basename(data.file_path))}:${data.line_start}` },
	];
}

const reportFindingParams = type({
	title: type("string").describe("prefixed imperative title"),
	body: type("string").describe("problem explanation"),
	priority: type("'P0' | 'P1' | 'P2' | 'P3'").describe("priority 0-3"),
	confidence: type("number >= 0 & number <= 1").describe("confidence score"),
	file_path: type("string").describe("file path"),
	line_start: type("number").describe("start line"),
	line_end: type("number").describe("end line"),
});

export function toReviewFinding(details: ReportFindingDetails): ReviewFinding {
	return {
		title: details.title,
		body: details.body,
		priority: getPriorityInfo(details.priority).ord,
		confidence: details.confidence,
		file_path: details.file_path,
		line_start: details.line_start,
		line_end: details.line_end,
	};
}

export const reportFindingTool: AgentTool<typeof reportFindingParams, ReportFindingDetails> = {
	name: "report_finding",
	label: "Report Finding",
	approval: "read",
	description: "Report a code review finding. Use this for each issue found. Call yield when done.",
	parameters: reportFindingParams,
	intent: "omit",
	async execute(_toolCallId, params) {
		const { title, body, priority, confidence, file_path, line_start, line_end } = params;
		const location = `${file_path}:${line_start}${line_end !== line_start ? `-${line_end}` : ""}`;
		return {
			content: [
				{
					type: "text",
					text: `Finding recorded: ${priority} ${title}\nLocation: ${location}\nConfidence: ${(confidence * 100).toFixed(0)}%`,
				},
			],
			details: { title, body, priority, confidence, file_path, line_start, line_end },
		};
	},
};

subprocessToolRegistry.register<ReportFindingDetails>("report_finding", {
	extractData: event => {
		if (event.isError) return undefined;
		return parseReportFindingDetails(event.result?.details);
	},
	inline: data => findingLine(data, ""),
	final: (allData, expanded) => {
		const shown = expanded ? allData.length : Math.min(3, allData.length);
		const spans: TspSpan[] = [];
		const newline = () => {
			if (spans.length > 0) spans.push({ t: "\n" });
		};
		for (const data of allData.slice(0, shown)) {
			newline();
			spans.push(...findingLine(data, "  "));
			if (expanded && data.body) {
				newline();
				spans.push({ s: "dim", t: `    ${cleanText(data.body).replaceAll("\n", "\n    ")}` });
			}
		}
		if (allData.length > shown) {
			newline();
			spans.push({ s: "dim", t: `  … ${allData.length - shown} more findings` });
		}
		return spans;
	},
});

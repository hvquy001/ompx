/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The workflow HUD: a passive block of the workflow runs still receiving
 * progress frames (running, or failed and not yet dismissed).
 *
 * A blank row, a bold accent `Workflows` header, then per run a row with its
 * state glyph, name, current phase and elapsed time, and under it one row per
 * agent that is still live or failed (state, label, model, tokens, time, and
 * a failure's error). At most {@link WORKFLOW_HUD_VISIBLE_LIMIT} rows show,
 * then a dim `... N more active rows — open /workflows` row. Every text is
 * single-line and control-free. The host feeds it by changing `refresh`
 * whenever the registry ingests a frame.
 */
import { type Accessor, type JSXNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { PREVIEW_LIMITS, previewLine, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import type { WorkflowRunAgentEntry, WorkflowRunRecord } from "../../workflow/run-registry";

/** Keep the live HUD compact enough to leave room for the composer. */
export const WORKFLOW_HUD_VISIBLE_LIMIT = PREVIEW_LIMITS.COLLAPSED_ITEMS;

/** The registry as the HUD reads it. */
export interface WorkflowHudRegistry {
	list(): WorkflowRunRecord[];
}

export interface WorkflowHudProps {
	readonly registry: WorkflowHudRegistry;
	/** Read the registry again whenever this changes. */
	readonly refresh?: Accessor<unknown>;
	/** Wall clock (ms); default `Date.now`. */
	readonly now?: () => number;
}

/** One HUD row: styled spans. */
export type WorkflowHudRow = readonly TspSpan[];

const SEP = " · ";

/** An agent still live, or failed: settled successes drop off the HUD. */
function isShownAgent(agent: WorkflowRunAgentEntry): boolean {
	return !["done", "cached", "completed"].includes(agent.state);
}

function countVisibleRows(runs: readonly WorkflowRunRecord[]): number {
	return runs.reduce((count, run) => count + 1 + run.agents.filter(isShownAgent).length, 0);
}

/** `text` as one sanitised line of at most `max` cells. */
function safe(text: string, max: number): string {
	return previewLine(sanitizeDisplaySingleLine(text), max);
}

/** Spans joined by the dot separator. */
function joined(parts: readonly (TspSpan | undefined)[]): TspSpan[] {
	const out: TspSpan[] = [];
	for (const part of parts) {
		if (!part) continue;
		if (out.length > 0) out.push({ t: SEP, s: "dim" });
		out.push(part);
	}
	return out;
}

function agentStatus(state: string, symbol: (key: string) => string): TspSpan {
	const text = safe(state, TRUNCATE_LENGTHS.SHORT);
	if (state === "error" || state === "failed") return { t: `${symbol("status.error")} ${text}`, s: "error" };
	if (state === "done" || state === "cached" || state === "completed")
		return { t: `${symbol("status.done")} ${text}`, s: "success" };
	return { t: `${symbol("status.running")} ${text}`, s: "accent" };
}

function runRow(run: WorkflowRunRecord, symbol: (key: string) => string, now: number): WorkflowHudRow {
	const phase = run.phases.at(-1)?.title;
	const failed = run.status === "failed";
	const tone = failed ? "error" : "accent";
	return joined([
		{ t: symbol(failed ? "status.error" : "status.running"), s: tone },
		{
			t: safe(
				run.name || (run.runId.length > 12 ? `${run.runId.slice(0, 12)}...` : run.runId),
				TRUNCATE_LENGTHS.SHORT,
			),
			s: `${tone} strong`,
		},
		phase ? { t: `phase: ${safe(phase, TRUNCATE_LENGTHS.SHORT)}`, s: "muted" } : undefined,
		{ t: formatDuration(Math.max(0, (run.endedAt ?? now) - run.startedAt)), s: "dim" },
	]);
}

function agentRow(agent: WorkflowRunAgentEntry, symbol: (key: string) => string): WorkflowHudRow {
	const error = agent.error ? safe(agent.error, TRUNCATE_LENGTHS.SHORT) : undefined;
	return [
		{ t: "  " },
		...joined([
			agentStatus(agent.state, symbol),
			{ t: safe(agent.label || agent.id, TRUNCATE_LENGTHS.SHORT), s: "strong" },
			agent.model ? { t: safe(agent.model, TRUNCATE_LENGTHS.SHORT), s: "dim" } : undefined,
			agent.tokensIn === undefined && agent.tokensOut === undefined
				? undefined
				: { t: `in ${formatNumber(agent.tokensIn ?? 0)} / out ${formatNumber(agent.tokensOut ?? 0)}`, s: "dim" },
			agent.durationMs === undefined ? undefined : { t: formatDuration(agent.durationMs), s: "dim" },
			error ? { t: `Error: ${error}`, s: "error" } : undefined,
		]),
	];
}

/**
 * The HUD's rows below its blank lead row: the header, then the active runs
 * and their live or failed agents, capped at {@link WORKFLOW_HUD_VISIBLE_LIMIT}
 * run/agent rows plus the overflow note. Empty when no run is active.
 */
export function workflowHudRows(
	runs: readonly WorkflowRunRecord[],
	symbol: (key: string) => string,
	now: number,
): WorkflowHudRow[] {
	const active = runs.filter(run => run.status === "running" || run.status === "failed");
	if (active.length === 0) return [];
	const rows: WorkflowHudRow[] = [[{ t: "Workflows", s: "accent strong" }]];
	let remaining = WORKFLOW_HUD_VISIBLE_LIMIT;
	for (const run of active) {
		if (remaining <= 0) break;
		rows.push(runRow(run, symbol, now));
		remaining--;
		for (const agent of run.agents) {
			if (remaining <= 0) break;
			if (!isShownAgent(agent)) continue;
			rows.push(agentRow(agent, symbol));
			remaining--;
		}
	}
	const hidden = countVisibleRows(active) - (WORKFLOW_HUD_VISIBLE_LIMIT - remaining);
	if (hidden > 0) rows.push([{ t: `  ... ${hidden} more active rows — open /workflows`, s: "dim" }]);
	return rows;
}

/** See the module docs. */
export function WorkflowHud(props: WorkflowHudProps): JSXNode {
	const clock = props.now ?? Date.now;
	return () => {
		props.refresh?.();
		const symbols = currentTheme().symbols;
		const rows = workflowHudRows(props.registry.list(), key => symbols.symbol(key), clock());
		if (rows.length === 0) return undefined;
		return (
			<col>
				<text key="gap" text="" />
				{rows.map((spans, index) => (
					<text key={String(index)} spans={spans} wrap="none" truncate="end" />
				))}
			</col>
		);
	};
}

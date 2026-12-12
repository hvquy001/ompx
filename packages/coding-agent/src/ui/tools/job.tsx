/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Job: the `job` tool's poll / cancel / list calls.
 *
 * The call is a frameless `Job poll abc` line. The result heads `waiting on 2
 * of 5 jobs  3 done  1 failed` (or `5 jobs settled`, `2 running agents — no
 * jobs`) over one row per job (running first, then failed, cancelled, done;
 * longest first): status glyph, id, type, label, duration and, for a running
 * task, its live token IO and rate; then a short preview of its result or
 * error. Running agents outside job control follow as their own rows. A
 * sealed poll shows only what settled; one with nothing settled keeps its
 * call line.
 *
 * Terminal look: the generic card (no `job` look).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import type { AgentProgress } from "../../task/types";
import {
	type AgentActivitySnapshot,
	type JobSnapshot,
	type JobToolDetails,
	jobLiveStats,
} from "../../tools/details/job";
import { cleanText, ErrorText, oneLine } from "./agent-common";
import type { ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Job call args as they stream in (any field may be missing or malformed). */
export interface JobArgs {
	readonly poll?: readonly string[];
	readonly cancel?: readonly string[];
	readonly list?: boolean;
}

/** Rows a collapsed card lists before it counts the rest. */
const COLLAPSED_ROWS = 8;
const LABEL_MAX_WIDTH = 60;
const LABEL_LINES_COLLAPSED = 1;
const LABEL_LINES_EXPANDED = 3;
const PREVIEW_LINES_COLLAPSED = 1;
const PREVIEW_LINES_EXPANDED = 4;
const PREVIEW_LINE_WIDTH = 80;

const STATUS_ORDER: Record<JobSnapshot["status"], number> = { running: 0, failed: 1, cancelled: 2, completed: 3 };
const STATUS_TONE: Record<JobSnapshot["status"], TspTone> = {
	running: "accent",
	completed: "success",
	failed: "error",
	cancelled: "warning",
};
const STATUS_GLYPH: Record<JobSnapshot["status"], string> = {
	running: "●",
	completed: "✓",
	failed: "✕",
	cancelled: "■",
};

function ids(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

/** `poll abc`, `cancel 3 jobs`, `background jobs`, `all running jobs`. */
function describeTarget(args: JobArgs | undefined): string {
	if (args?.list === true) return "background jobs";
	const poll = ids(args?.poll);
	const cancel = ids(args?.cancel);
	const parts: string[] = [];
	if (cancel.length > 0)
		parts.push(cancel.length === 1 ? `cancel ${oneLine(cancel[0]!, 40)}` : `cancel ${cancel.length} jobs`);
	if (poll.length > 0) parts.push(poll.length === 1 ? `poll ${oneLine(poll[0]!, 40)}` : `poll ${poll.length} jobs`);
	return parts.length === 0 ? "all running jobs" : parts.join(", ");
}

/**
 * Task job results are delivered in the model-facing `<task-result>` envelope
 * (prompts/tools/task-summary.md) so the parent agent can parse status and the
 * `agent://` pointer. The wrapper markup is noise to a human — preview the
 * inner <output>/<preview> body instead.
 */
function stripTaskResultEnvelope(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("<task-result") && !trimmed.startsWith("<task-summary")) return text;
	const body = /<(output|preview|result)(?:\s[^>]*)?>\n?([\s\S]*?)\n?<\/\1>/.exec(trimmed)?.[2];
	return body?.trim() || text;
}

/**
 * Pretty-printed JSON output wastes the collapsed one-line preview on a lone
 * "{" — flatten structured-looking bodies onto a single line. Slice first:
 * only the first few hundred columns are shown.
 */
function flattenStructuredPreview(text: string): string {
	const first = text[0];
	if (first !== "{" && first !== "[") return text;
	return text.slice(0, PREVIEW_LINES_EXPANDED * PREVIEW_LINE_WIDTH * 2).replace(/\s+/g, " ");
}

function formatLiveTokenCount(value: number): string {
	const rounded = Math.max(0, Math.round(value));
	if (rounded < 1_000) return formatNumber(rounded).toLowerCase();
	const compact = rounded / 1_000;
	const digits = compact < 10 ? compact.toFixed(1) : compact.toFixed(1).replace(/\.0$/, "");
	return `${digits}k`;
}

function formatLiveStats(progress: AgentProgress): string {
	// Provider request time, not lifetime wall-clock: tool execution and setup
	// would otherwise deflate the figure far below the status line's tok/s.
	const generationSeconds = (progress.modelMs ?? progress.durationMs) / 1000;
	const rate = generationSeconds > 0 ? progress.outputTokens / generationSeconds : 0;
	const rateText = rate < 10 ? rate.toFixed(1) : Math.round(rate).toString();
	return `↑${formatLiveTokenCount(progress.inputTokens)} ↓${formatLiveTokenCount(progress.outputTokens)} ${rateText} tok/s`;
}

/** The first `max` non-blank lines of `text`, trimmed and clipped. */
function previewLines(text: string, max: number): string[] {
	return cleanText(text)
		.split("\n")
		.filter(line => line.trim())
		.slice(0, max)
		.map(line => oneLine(line, PREVIEW_LINE_WIDTH));
}

function jobRows(job: JobSnapshot, expanded: boolean, live: boolean): JSXNode[] {
	const tone = STATUS_TONE[job.status];
	const rawLabelLines = (job.label || "(no label)").split(/\r?\n/);
	const maxLabelLines = expanded ? LABEL_LINES_EXPANDED : LABEL_LINES_COLLAPSED;
	const labelLines = rawLabelLines.slice(0, maxLabelLines).map(line => oneLine(line, LABEL_MAX_WIDTH));
	if (rawLabelLines.length > maxLabelLines) labelLines[labelLines.length - 1] += " …";

	// Only running task jobs have job ids that map to subagent progress; other rows carry no stats.
	const progress = job.status === "running" && job.type === "task" ? jobLiveStats(job.id)?.progress : undefined;
	const durationMs = progress ? Math.max(job.durationMs, progress.durationMs) : job.durationMs;
	const running = job.status === "running" && live;
	// Running rows in a live card shimmer their label; a settled or sealed card renders static.
	const head: TspSpan[] = [{ s: tone, t: STATUS_GLYPH[job.status] }];
	// Task jobs label themselves with their agent id, which is also the job id.
	if (job.label.trim() !== job.id) head.push({ s: "muted", t: ` ${oneLine(job.id, LABEL_MAX_WIDTH)}` });
	head.push({ s: tone, t: ` [${oneLine(job.type, 20)}]` });
	head.push(
		running
			? { s: "accent", t: ` ${labelLines[0] ?? ""}`, fx: "shimmer" }
			: { s: "toolOutput", t: ` ${labelLines[0] ?? ""}` },
	);
	head.push({ s: "dim", t: ` ${formatDuration(durationMs)}` });
	if (progress) head.push({ s: "dim", t: ` ${formatLiveStats(progress)}` });

	const rows: JSXNode[] = [<text key={`${job.id}:head`} spans={head} truncate="end" />];
	for (let i = 1; i < labelLines.length; i++) {
		rows.push(
			<text key={`${job.id}:label${i}`} spans={[{ s: "toolOutput", t: `  ${labelLines[i]}` }]} truncate="end" />,
		);
	}
	const preview = flattenStructuredPreview(
		stripTaskResultEnvelope(job.errorText?.trim() || job.resultText?.trim() || ""),
	);
	const previewTone = job.errorText ? "error" : "dim";
	previewLines(preview, expanded ? PREVIEW_LINES_EXPANDED : PREVIEW_LINES_COLLAPSED).forEach((line, i) => {
		rows.push(<text key={`${job.id}:out${i}`} spans={[{ s: previewTone, t: `  ${line}` }]} truncate="end" />);
	});
	return rows;
}

function agentRow(agent: AgentActivitySnapshot): JSXNode {
	const spans: TspSpan[] = [
		{ s: "accent", t: "● " },
		{ s: "muted", t: oneLine(agent.id, LABEL_MAX_WIDTH) },
		{ s: "accent", t: " [agent]" },
	];
	if (agent.activity) spans.push({ s: "toolOutput", t: ` ${oneLine(agent.activity, LABEL_MAX_WIDTH)}` });
	spans.push({ s: "dim", t: ` ${formatDuration(Math.max(0, agent.ageMs))}` });
	if (agent.parentId) spans.push({ s: "dim", t: ` ← ${oneLine(agent.parentId, LABEL_MAX_WIDTH)}` });
	return <text key={`agent:${agent.id}`} spans={spans} truncate="end" />;
}

function jobHead(...parts: (TspSpan | undefined)[]): TspSpan[] {
	return [{ s: "toolTitle strong", t: "Job" }, ...parts.filter((part): part is TspSpan => part !== undefined)];
}

/** `waiting on 2 of 5 jobs`, `5 jobs settled`, `2 running agents — no jobs`. */
function title(jobs: readonly JobSnapshot[], agents: readonly unknown[], running: number): string {
	const noun = jobs.length === 1 ? "job" : "jobs";
	if (jobs.length === 0) return `${agents.length} running agent${agents.length === 1 ? "" : "s"} — no jobs`;
	if (running === 0) return `${jobs.length} ${noun} settled`;
	return running === jobs.length
		? `waiting on ${jobs.length} ${noun}`
		: `waiting on ${running} of ${jobs.length} ${noun}`;
}

function resultView(result: ToolResult<JobToolDetails>, state: ToolViewState, args?: JobArgs): ToolView | undefined {
	let jobs = result.details?.jobs ?? [];
	const agents = result.details?.agents ?? [];
	const target = describeTarget(args);

	if (jobs.length === 0 && agents.length === 0) {
		const message = resultText(result) || "No jobs to process";
		return {
			label: jobHead({ s: "muted", t: ` ${target}` }),
			tone: result.isError ? "error" : "warning",
			body: result.isError ? (
				<ErrorText message={message} />
			) : (
				<text spans={[{ s: "dim", t: cleanText(message) }]} wrap="word" />
			),
			inline: false,
		};
	}

	const isPollCall = args
		? args.list !== true && (!args.cancel || args.cancel.length === 0 || args.poll !== undefined)
		: true;
	// Agent-carrying results (list / empty-poll roster) are real snapshots, not displaceable
	// waiting frames — only agentless polls collapse their still-running rows once sealed.
	if (!state.isPartial && isPollCall && agents.length === 0) {
		jobs = jobs.filter(job => job.status !== "running");
		if (jobs.length === 0) return undefined;
	}

	const counts = { completed: 0, failed: 0, cancelled: 0, running: 0 };
	for (const job of jobs) counts[job.status]++;
	const live = state.isPartial && !state.cancelled;

	// The title already carries the running count, so the meta lists only the settled categories.
	const head: TspSpan[] = [{ s: "toolTitle strong", t: title(jobs, agents, counts.running) }];
	if (counts.completed > 0) head.push({ s: "success", t: ` ${counts.completed} done` });
	if (counts.failed > 0) head.push({ s: "error", t: ` ${counts.failed} failed` });
	if (counts.cancelled > 0) head.push({ s: "warning", t: ` ${counts.cancelled} cancelled` });
	if (agents.length > 0 && jobs.length > 0) {
		head.push({ s: "accent", t: ` ${agents.length} agent${agents.length === 1 ? "" : "s"}` });
	}
	const tone: TspTone = counts.failed > 0 ? "warning" : counts.running > 0 || agents.length > 0 ? "info" : "success";

	const sorted = [...jobs].sort(
		(a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.durationMs - a.durationMs,
	);
	const limit = state.expanded ? Infinity : COLLAPSED_ROWS;
	const shownJobs = sorted.slice(0, limit);
	const shownAgents = agents.slice(0, limit);
	const hidden = sorted.length - shownJobs.length + (agents.length - shownAgents.length);
	return {
		label: head,
		tone,
		// Rows are what a job card shows: clamping the body by lines would cut them.
		preview: "children",
		inline: false,
		body: [
			...shownJobs.flatMap(job => jobRows(job, state.expanded, live)),
			...shownAgents.map(agentRow),
			hidden > 0 ? <text spans={[{ s: "dim", t: `+${hidden} more` }]} /> : undefined,
		],
	};
}

export const jobPresenter: ToolPresenter<JobArgs, JobToolDetails> = {
	inline: true,
	merge: true,
	activity: args => ({ label: "Job", detail: describeTarget(args) }),
	call: args => ({ label: jobHead({ s: "muted", t: ` ${describeTarget(args)}` }) }),
	result: (result, state, args) => resultView(result, state, args),
};

registerToolPresenter("job", jobPresenter);

import type { AsyncJobType } from "../../async";
import type { AgentProgress } from "../../task/types";

/** One job row as the `job` tool reports it. */
export interface JobSnapshot {
	id: string;
	type: AsyncJobType;
	status: "running" | "completed" | "failed" | "cancelled";
	label: string;
	durationMs: number;
	model?: string;
	toolCount?: number;
	inputTokens?: number;
	outputTokens?: number;
	lastActivityAt?: number;
	stalled?: boolean;
	retryState?: AgentProgress["retryState"];
	retryFailure?: AgentProgress["retryFailure"];
	resultText?: string;
	errorText?: string;
}

export type CancelStatus = "cancelled" | "not_found" | "already_completed";

/**
 * A live subagent from the AgentRegistry that has no backing job in the
 * AsyncJobManager — e.g. an idle agent woken (or a parked agent revived) via
 * `irc`, or a spawn owned by another agent. Surfaced by `list` and empty-poll
 * snapshots so the job tool's picture matches the UI's running-agent count.
 */
export interface AgentActivitySnapshot {
	id: string;
	parentId?: string;
	/** Latest activity gist recorded by the registry (display-only). */
	activity?: string;
	/** Time since the agent was registered. */
	ageMs: number;
}

export interface JobToolDetails {
	jobs: JobSnapshot[];
	cancelled?: { id: string; status: CancelStatus }[];
	/** Running subagents not represented by a job row in this result. */
	agents?: AgentActivitySnapshot[];
}

// InteractiveMode installs this hook so the job presenter can sample
// subagent progress without depending on the session observer registry.
export interface JobLiveStats {
	progress?: AgentProgress;
	lastUpdate?: number;
}

export type JobLiveStatsProvider = (jobId: string) => JobLiveStats | undefined;

let jobLiveStatsProvider: JobLiveStatsProvider | undefined;

export function setJobLiveStatsProvider(provider: JobLiveStatsProvider | undefined): void {
	jobLiveStatsProvider = provider;
}

/** Live stats of running job `jobId`, if a provider is installed and knows it. */
export function jobLiveStats(jobId: string): JobLiveStats | undefined {
	return jobLiveStatsProvider?.(jobId);
}

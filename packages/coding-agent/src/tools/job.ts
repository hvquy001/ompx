import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { formatDuration, formatNumber, isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async";
import jobDescription from "../prompts/tools/job.md" with { type: "text" };
import taskRateLimitNoticeTemplate from "../prompts/tools/task-rate-limit-notice.md" with { type: "text" };
import type { AgentProgress } from "../task/types";
import type { ToolSession } from "./index";
import { ToolError } from "./tool-errors";
import { cfgAsyncPollWaitDuration, cfgAsyncPollWatchdogMs, cfgAsyncStallThresholdMs } from "../task/settings";
import {
	type AgentActivitySnapshot,
	type CancelStatus,
	type JobSnapshot,
	type JobToolDetails,
	jobLiveStats,
} from "./details/job";

export {
	type JobLiveStats,
	type JobLiveStatsProvider,
	type JobToolDetails,
	setJobLiveStatsProvider,
} from "./details/job";

const jobSchema = type({
	"poll?": type("string[]").describe("job ids to wait for; omit to wait on all running jobs"),
	"cancel?": type("string[]").describe("job ids to cancel"),
	"list?": type("boolean").describe("snapshot all jobs"),
	"compactionFocus?": type("string >= 1 & string <= 2000").describe(
		"what a wait-triggered compaction summary must preserve beyond its default subagent focus",
	),
});

type JobParams = typeof jobSchema.infer;

const WAIT_DURATION_MS: Record<string, number> = {
	"5s": 5_000,
	"10s": 10_000,
	"30s": 30_000,
	"1m": 60_000,
	"5m": 5 * 60_000,
};

const POLL_WATCHDOG_DEFAULT_MS = 10 * 60_000;
// Scheduled wait snapshots use this default to flag subagents with no live updates.
const STALL_THRESHOLD_DEFAULT_MS = 10 * 60_000;

type JobRecord = Pick<
	AsyncJob,
	| "id"
	| "type"
	| "status"
	| "label"
	| "startTime"
	| "resultText"
	| "errorText"
	| "agentId"
	| "progressDetails"
	| "lastActivityAt"
>;

interface JobProgressSnapshot {
	id: string;
	resolvedModel?: string;
	modelOverride?: string | string[];
	toolCount?: number;
	inputTokens?: number;
	outputTokens?: number;
	retryState?: AgentProgress["retryState"];
	retryFailure?: AgentProgress["retryFailure"];
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function readRetryState(value: unknown): AgentProgress["retryState"] | undefined {
	if (
		!isRecord(value) ||
		typeof value.attempt !== "number" ||
		typeof value.maxAttempts !== "number" ||
		typeof value.delayMs !== "number" ||
		typeof value.errorMessage !== "string" ||
		typeof value.startedAtMs !== "number" ||
		typeof value.rateLimited !== "boolean"
	) {
		return undefined;
	}
	return {
		attempt: value.attempt,
		maxAttempts: value.maxAttempts,
		delayMs: value.delayMs,
		errorMessage: value.errorMessage,
		startedAtMs: value.startedAtMs,
		rateLimited: value.rateLimited,
	};
}

function readRetryFailure(value: unknown): AgentProgress["retryFailure"] | undefined {
	if (
		!isRecord(value) ||
		typeof value.attempt !== "number" ||
		typeof value.errorMessage !== "string" ||
		typeof value.rateLimited !== "boolean"
	) {
		return undefined;
	}
	return {
		attempt: value.attempt,
		errorMessage: value.errorMessage,
		rateLimited: value.rateLimited,
		...(typeof value.retryAfterMs === "number" ? { retryAfterMs: value.retryAfterMs } : {}),
	};
}

function readJobProgress(
	details: Record<string, unknown> | undefined,
	agentId: string,
): JobProgressSnapshot | undefined {
	const values = details?.progress;
	if (!Array.isArray(values)) return undefined;
	for (const value of values) {
		if (!isRecord(value) || value.id !== agentId) continue;
		const modelOverride =
			typeof value.modelOverride === "string"
				? value.modelOverride
				: isStringArray(value.modelOverride)
					? value.modelOverride
					: undefined;
		const retryState = readRetryState(value.retryState);
		const retryFailure = readRetryFailure(value.retryFailure);
		return {
			id: agentId,
			...(typeof value.resolvedModel === "string" ? { resolvedModel: value.resolvedModel } : {}),
			...(modelOverride !== undefined ? { modelOverride } : {}),
			...(typeof value.toolCount === "number" ? { toolCount: value.toolCount } : {}),
			...(typeof value.inputTokens === "number" ? { inputTokens: value.inputTokens } : {}),
			...(typeof value.outputTokens === "number" ? { outputTokens: value.outputTokens } : {}),
			...(retryState ? { retryState } : {}),
			...(retryFailure ? { retryFailure } : {}),
		};
	}
	return undefined;
}

function isRateLimitedJob(job: JobSnapshot): boolean {
	return job.retryState?.rateLimited === true || job.retryFailure?.rateLimited === true;
}

interface CancelOutcome {
	id: string;
	status: CancelStatus;
	message: string;
}

/**
 * A poll snapshot where every watched job is still running and nothing was
 * cancelled — pure "still waiting" noise once a newer poll exists. The TUI
 * keeps such a block un-finalized (displaceable) so a follow-up `job` call
 * replaces it instead of stacking another waiting frame in the transcript.
 */
export function isWaitingPollDetails(details: unknown): boolean {
	const d = details as JobToolDetails | undefined;
	if (!d || !Array.isArray(d.jobs) || d.jobs.length === 0) return false;
	if (d.cancelled?.length) return false;
	return d.jobs.every(job => job?.status === "running" && !isRateLimitedJob(job));
}

export class JobTool implements AgentTool<typeof jobSchema, JobToolDetails> {
	readonly name = "job";
	readonly approval = "read" as const;
	readonly label = "Job";
	readonly summary = "Manage long-running background jobs (async bash/python)";
	readonly description: string;
	readonly parameters = jobSchema;
	readonly strict = true;
	readonly interruptible = true;
	readonly loadMode = "discoverable";
	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(jobDescription);
	}

	#resolvePollWatchdogMs(): number {
		const value = cfgAsyncPollWatchdogMs.get(this.session.settings);
		if (value === 0) return 0;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return POLL_WATCHDOG_DEFAULT_MS;
		return value;
	}

	#resolveStallThresholdMs(): number {
		const value = cfgAsyncStallThresholdMs.get(this.session.settings);
		if (value === 0) return 0;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return STALL_THRESHOLD_DEFAULT_MS;
		return value;
	}

	async execute(
		_toolCallId: string,
		params: JobParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<JobToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<JobToolDetails>> {
		const manager = this.session.asyncJobManager;
		if (!manager) {
			return {
				content: [{ type: "text", text: "Async execution is disabled; no background jobs are available." }],
				details: { jobs: [] },
			};
		}

		// Scope every visible operation to the calling agent. Tests / SDK
		// consumers without an agent id see everything (legacy behavior).
		const ownerId = this.session.getAgentId?.() ?? undefined;
		const ownerFilter = ownerId ? { ownerId } : undefined;

		// `list` is a read-only snapshot mode. Replaces the legacy `jobs://` URL.
		if (params.list) {
			if (params.cancel?.length || params.poll?.length) {
				throw new ToolError("`list` cannot be combined with `poll` or `cancel`.");
			}
			const jobs = manager.getAllJobs(ownerFilter);
			const agents = this.#runningAgentsOutsideJobs();
			return this.#buildResult(manager, jobs, [], false, undefined, agents);
		}

		const cancelIds = params.cancel ?? [];
		const cancelOutcomes: CancelOutcome[] = [];
		for (const id of cancelIds) {
			const existing = manager.getJob(id);
			if (!existing || (ownerId && existing.ownerId !== ownerId)) {
				cancelOutcomes.push({ id, status: "not_found", message: `Background job not found: ${id}` });
				continue;
			}
			if (existing.status !== "running") {
				cancelOutcomes.push({
					id,
					status: "already_completed",
					message: `Background job ${id} is already ${existing.status}.`,
				});
				continue;
			}
			const cancelled = manager.cancel(id, ownerFilter);
			cancelOutcomes.push(
				cancelled
					? { id, status: "cancelled", message: `Cancelled background job ${id}.` }
					: { id, status: "already_completed", message: `Background job ${id} is already completed.` },
			);
		}

		const requestedPollIds = params.poll;
		// If only `cancel` was provided (no `poll`), don't wait \u2014 return immediately.
		const shouldPoll = requestedPollIds !== undefined || cancelIds.length === 0;

		if (!shouldPoll) {
			const cancelledJobs = this.#visibleJobs(manager, cancelIds, ownerId);
			return this.#buildResult(manager, cancelledJobs, cancelOutcomes);
		}

		// Resolve which jobs to watch.
		// - If `poll` was passed explicitly, watch exactly those (filtered to existing).
		// - If `poll` was omitted (and so was `cancel`), default to all running jobs.
		const jobsToWatch = requestedPollIds
			? this.#visibleJobs(manager, requestedPollIds, ownerId)
			: manager.getRunningJobs(ownerFilter);

		if (jobsToWatch.length === 0) {
			if (cancelOutcomes.length > 0) {
				const cancelledJobs = this.#visibleJobs(manager, cancelIds, ownerId);
				return this.#buildResult(manager, cancelledJobs, cancelOutcomes);
			}
			// Zero pollable jobs is not necessarily "nothing running": agents
			// woken via irc or owned by another agent run with no job entry.
			// Report them so the snapshot matches the UI's running-agent count
			// (task job ids are agent ids, so a stale poll id often names one).
			const agents = this.#runningAgentsOutsideJobs();
			const lines: string[] = [];
			if (requestedPollIds?.length) {
				lines.push(`No matching jobs found for IDs: ${requestedPollIds.join(", ")}`);
				const registry = this.session.agentRegistry;
				for (const id of requestedPollIds) {
					const ref = registry?.get(id);
					if (!ref) continue;
					lines.push(
						ref.status === "running"
							? `- \`${id}\` is a running agent with no job entry — coordinate via \`irc\`; transcript at history://${id}`
							: `- \`${id}\` is a ${ref.status} agent (its job is gone) — transcript at history://${id}`,
					);
				}
			} else {
				lines.push("No running background jobs to wait for.");
			}
			if (agents.length > 0) {
				lines.push("", ...this.#describeAgents(agents));
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { jobs: [], ...(agents.length ? { agents } : {}) },
				// Nothing found / nothing to wait for is noise once consumed —
				// the follow-up call has already corrected course. Running agents
				// are real state the model may act on, so keep those results.
				...(agents.length === 0 ? { useless: true } : {}),
			};
		}

		// If all watched jobs are already done, build immediate result.
		const runningJobs = jobsToWatch.filter(j => j.status === "running");
		if (runningJobs.length === 0) {
			const cancelledJobs = cancelIds.map(id => manager.getJob(id)).filter(j => j != null);
			return this.#buildResult(manager, [...cancelledJobs, ...jobsToWatch], cancelOutcomes);
		}

		// Wait until at least one running job finishes, pending agent context
		// arrives, the call is aborted, or the configured bounded window elapses.
		// `block` restores indefinite waiting with watchdog re-checks.
		const pollSetting = cfgAsyncPollWaitDuration.get(this.session.settings);
		const isBlockMode = pollSetting === "block";
		const fixedWaitMs = WAIT_DURATION_MS[pollSetting];
		const isScheduled = !isBlockMode && fixedWaitMs === undefined;
		const waitMs = isBlockMode ? undefined : isScheduled ? manager.nextPollWaitMs(ownerId) : fixedWaitMs;
		const watchdogMs = isBlockMode ? this.#resolvePollWatchdogMs() : undefined;
		const { promise: asideWake, resolve: asideWakeResolve } = Promise.withResolvers<void>();
		let asideWoke = false;
		void asideWake.then(() => {
			asideWoke = true;
		});

		const watchedJobIds = runningJobs.map(job => job.id);
		manager.watchJobs(watchedJobIds);

		const cancelledJobs = this.#visibleJobs(manager, cancelIds, ownerId);
		const allTrackedJobs = [...cancelledJobs, ...jobsToWatch];

		let waitingCompactionChecked = false;
		let showCompactionScheduledNote = false;
		// A waiting-triggered request must escape this tool call quickly so the
		// safe turn-end compaction boundary runs before large job results arrive.
		let yieldForCompactionBoundary = false;
		const considerWaitingCompaction = (): void => {
			if (waitingCompactionChecked) return;
			const result = this.session.considerCompactionWhileWaiting?.("context heavy while waiting on subagents", {
				focus: params.compactionFocus,
			});
			if (result?.status === "scheduled" || result?.status === "already-scheduled") {
				waitingCompactionChecked = true;
				showCompactionScheduledNote = true;
				yieldForCompactionBoundary = true;
			}
		};
		considerWaitingCompaction();
		if (yieldForCompactionBoundary && watchedJobIds.some(id => manager.getJob(id)?.status === "running")) {
			// Return the still-running snapshot now; onTurnEnd will consume the fresh
			// request and compact before the model's next poll.
			manager.unwatchJobs(watchedJobIds);
			return this.#buildResult(manager, allTrackedJobs, cancelOutcomes, showCompactionScheduledNote);
		}

		const watchedJobIdSet = new Set(watchedJobIds);
		const { promise: rateLimitWake, resolve: rateLimitWakeResolve } = Promise.withResolvers<void>();
		let rateLimitWoke = false;
		const wakeOnRateLimit = (job: Readonly<AsyncJob>): void => {
			if (!watchedJobIdSet.has(job.id) || job.status !== "running") return;
			const snapshot = this.#snapshotJobs([job])[0];
			if (!snapshot || !isRateLimitedJob(snapshot)) return;
			rateLimitWoke = true;
			rateLimitWakeResolve();
		};
		const unsubscribeProgress = manager.subscribeProgress(wakeOnRateLimit);
		for (const job of runningJobs) {
			wakeOnRateLimit(manager.getJob(job.id) ?? job);
		}
		if (rateLimitWoke) {
			unsubscribeProgress();
			manager.unwatchJobs(watchedJobIds);
			return this.#buildResult(manager, allTrackedJobs, cancelOutcomes);
		}

		const PROGRESS_INTERVAL_MS = 500;
		const emitProgress = () => {
			if (!onUpdate) return;
			const snapshot = this.#snapshotJobs(allTrackedJobs);
			onUpdate({
				content: [{ type: "text", text: "" }],
				details: {
					jobs: snapshot,
					...(cancelOutcomes.length
						? { cancelled: cancelOutcomes.map(({ id, status }) => ({ id, status })) }
						: {}),
				},
			});
		};
		const progressTimer = setInterval(() => {
			emitProgress();
			if (this.session.hasPendingAgentAsides?.()) {
				asideWakeResolve();
			}
		}, PROGRESS_INTERVAL_MS);
		emitProgress();
		if (this.session.hasPendingAgentAsides?.()) {
			asideWakeResolve();
		}

		const { promise: abortPromise, resolve: abortResolve } = Promise.withResolvers<void>();
		const onAbort = () => abortResolve();
		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}

		let timeoutHandle: NodeJS.Timeout | undefined;
		this.session.enterSubagentWait?.();
		try {
			while (true) {
				const stillRunningJobIds = watchedJobIds.filter(id => manager.getJob(id)?.status === "running");
				if (stillRunningJobIds.length === 0) break;

				const racePromises: Promise<unknown>[] = stillRunningJobIds
					.map(id => manager.getJob(id)?.promise)
					.filter(promise => promise !== undefined);
				racePromises.push(asideWake);
				racePromises.push(rateLimitWake);
				if (signal) racePromises.push(abortPromise);

				const timeoutMs = isBlockMode ? watchdogMs : waitMs;
				if (timeoutMs !== undefined && timeoutMs > 0) {
					const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<void>();
					timeoutHandle = setTimeout(() => timeoutResolve(), timeoutMs);
					racePromises.push(timeoutPromise);
				}

				try {
					await Promise.race(racePromises);
				} finally {
					if (timeoutHandle) {
						clearTimeout(timeoutHandle);
						timeoutHandle = undefined;
					}
				}

				if (signal?.aborted) break;
				if (asideWoke || this.session.hasPendingAgentAsides?.()) break;
				if (rateLimitWoke) break;
				if (watchedJobIds.some(id => manager.getJob(id)?.status !== "running")) break;
				if (!isBlockMode) break;
				considerWaitingCompaction();
				if (yieldForCompactionBoundary && watchedJobIds.some(id => manager.getJob(id)?.status === "running")) {
					// Break only while a running job remains, preserving normal completed-result
					// delivery when the race resolved because the watched jobs finished.
					break;
				}
			}
		} finally {
			this.session.exitSubagentWait?.();
			unsubscribeProgress();
			manager.unwatchJobs(watchedJobIds);
			if (isScheduled) manager.recordPollWaitEnd(ownerId);
			clearTimeout(timeoutHandle);
			clearInterval(progressTimer);
			if (signal) signal.removeEventListener("abort", onAbort);
		}

		considerWaitingCompaction();
		const windowExpired =
			isScheduled &&
			!signal?.aborted &&
			!asideWoke &&
			!rateLimitWoke &&
			!yieldForCompactionBoundary &&
			!this.session.hasPendingAgentAsides?.() &&
			watchedJobIds.every(id => manager.getJob(id)?.status === "running");
		return this.#buildResult(
			manager,
			allTrackedJobs,
			cancelOutcomes,
			showCompactionScheduledNote,
			windowExpired ? { windowMs: waitMs!, nextWindowMs: manager.peekNextPollWaitMs(ownerId) } : undefined,
		);
	}

	/**
	 * Resolve a list of job ids to job records visible to the calling agent.
	 * Drops missing ids and ids owned by other agents, so cross-agent inspection
	 * via the `job` tool is impossible.
	 */
	#visibleJobs(manager: AsyncJobManagerApi, ids: string[], ownerId: string | undefined): AsyncJob[] {
		const out: AsyncJob[] = [];
		for (const id of ids) {
			const job = manager.getJob(id);
			if (!job) continue;
			if (ownerId && job.ownerId !== ownerId) continue;
			out.push(job);
		}
		return out;
	}

	/**
	 * Running subagents from the registry that are not covered by one of the
	 * caller's running jobs. Agents woken via `irc` (idle wake / park revival)
	 * and spawns owned by another agent run with no AsyncJobManager entry, yet
	 * the UI's agent badge counts them — a snapshot must account for that
	 * activity instead of implying the system is quiet. Existence is already
	 * public via the `irc` roster, so listing ids here leaks nothing new; job
	 * *control* stays owner-scoped.
	 */
	#runningAgentsOutsideJobs(): AgentActivitySnapshot[] {
		const registry = this.session.agentRegistry;
		if (!registry) return [];
		const selfId = this.session.getAgentId?.() ?? undefined;
		// Cover = the caller's RUNNING jobs only. A settled job still sitting in
		// delivery retention must not hide its agent if that agent was re-woken
		// (e.g. via irc) and is running again without a job.
		const covered = new Set<string>();
		const manager = this.session.asyncJobManager;
		if (manager) {
			for (const job of manager.getRunningJobs(selfId ? { ownerId: selfId } : undefined)) {
				covered.add(job.id);
				if (job.agentId) covered.add(job.agentId);
			}
		}
		const now = Date.now();
		const out: AgentActivitySnapshot[] = [];
		for (const ref of registry.list()) {
			if (ref.kind !== "sub" || ref.status !== "running") continue;
			if (ref.id === selfId || covered.has(ref.id)) continue;
			out.push({
				id: ref.id,
				...(ref.parentId ? { parentId: ref.parentId } : {}),
				...(ref.activity ? { activity: ref.activity } : {}),
				ageMs: Math.max(0, now - ref.createdAt),
			});
		}
		return out;
	}

	/** Model-facing lines for the running-agents section shared by `list` and empty-poll results. */
	#describeAgents(agents: AgentActivitySnapshot[]): string[] {
		const lines = [`## Running Agents (${agents.length}) — not job-backed\n`];
		for (const agent of agents) {
			const parent = agent.parentId ? ` (spawned by \`${agent.parentId}\`)` : "";
			const activity = agent.activity ? ` — ${agent.activity}` : "";
			lines.push(`- \`${agent.id}\`${parent} — up ${formatDuration(agent.ageMs)}${activity}`);
		}
		lines.push("", "These agents have no job entry; coordinate via `irc`, transcripts at `history://<id>`.");
		return lines;
	}

	#snapshotJobs(jobs: JobRecord[]): JobSnapshot[] {
		const now = Date.now();
		const stallThresholdMs = this.#resolveStallThresholdMs();
		return jobs.map(j => {
			const current = this.session.asyncJobManager?.getJob(j.id);
			const latest = current ?? j;
			// Prefer manager-retained progress so headless and print sessions get
			// the same state as the interactive observer fallback.
			const managedProgress =
				latest.status === "running"
					? readJobProgress(latest.progressDetails, latest.agentId ?? latest.id)
					: undefined;
			const stats = latest.status === "running" ? jobLiveStats(latest.id) : undefined;
			const progress = managedProgress ?? stats?.progress;
			const lastActivityAt = latest.lastActivityAt ?? stats?.lastUpdate;
			const model = progress ? formatProgressModel(progress) : undefined;
			const inactiveMs = lastActivityAt === undefined ? undefined : now - lastActivityAt;
			const stalled = stallThresholdMs > 0 && inactiveMs !== undefined && inactiveMs >= stallThresholdMs;
			return {
				id: latest.id,
				type: latest.type,
				status: latest.status,
				label: latest.label,
				durationMs: Math.max(0, now - latest.startTime),
				...(model !== undefined ? { model } : {}),
				...(progress?.toolCount !== undefined ? { toolCount: progress.toolCount } : {}),
				...(progress?.inputTokens !== undefined ? { inputTokens: progress.inputTokens } : {}),
				...(progress?.outputTokens !== undefined ? { outputTokens: progress.outputTokens } : {}),
				...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
				...(stalled ? { stalled } : {}),
				...(progress?.retryState ? { retryState: progress.retryState } : {}),
				...(progress?.retryFailure ? { retryFailure: progress.retryFailure } : {}),
				...(latest.resultText ? { resultText: latest.resultText } : {}),
				...(latest.errorText ? { errorText: latest.errorText } : {}),
			};
		});
	}

	#buildResult(
		manager: AsyncJobManagerApi,
		jobs: JobRecord[],
		cancelOutcomes: CancelOutcome[],
		compactionScheduled = false,
		waitInfo?: { windowMs: number; nextWindowMs: number },
		agents: AgentActivitySnapshot[] = [],
	): AgentToolResult<JobToolDetails> {
		// Deduplicate by id (cancelled jobs may also appear in the watched set).
		const seen = new Set<string>();
		const uniqueJobs = jobs.filter(j => {
			if (seen.has(j.id)) return false;
			seen.add(j.id);
			return true;
		});
		const jobResults = this.#snapshotJobs(uniqueJobs);

		manager.acknowledgeDeliveries(jobResults.filter(j => j.status !== "running").map(j => j.id));

		const completed = jobResults.filter(j => j.status !== "running");
		const running = jobResults.filter(j => j.status === "running");
		const rateLimited = running.filter(isRateLimitedJob);

		const lines: string[] = [];
		if (compactionScheduled) {
			// Tell the model this wait snapshot intentionally yielded to the compaction boundary.
			lines.push("[compaction scheduled while waiting — running at next boundary]", "");
		}

		if (cancelOutcomes.length > 0) {
			lines.push(`## Cancelled (${cancelOutcomes.length})\n`);
			for (const o of cancelOutcomes) lines.push(`- ${o.message}`);
			lines.push("");
		}

		if (completed.length > 0) {
			lines.push(`## Completed (${completed.length})\n`);
			for (const j of completed) {
				lines.push(`### ${j.id} [${j.type}] — ${j.status}`);
				lines.push(`Label: ${j.label}`);
				if (j.resultText) {
					lines.push("```", j.resultText, "```");
				}
				if (j.errorText) {
					lines.push(`Error: ${j.errorText}`);
				}
				lines.push("");
			}
		}

		if (running.length > 0) {
			lines.push(`## Still Running (${running.length})\n`);
			const now = Date.now();
			for (const j of running) {
				// Scheduled wait snapshots carry enough live telemetry to reassess before re-polling.
				const details = [`running ${formatDuration(j.durationMs)}`];
				if (j.model) details.push(j.model);
				if (j.toolCount !== undefined) details.push(`${formatNumber(j.toolCount).toLowerCase()} tools`);
				if (j.inputTokens !== undefined && j.outputTokens !== undefined) {
					details.push(`${formatLiveTokenCount(j.inputTokens)} in / ${formatLiveTokenCount(j.outputTokens)} out`);
				}
				if (j.lastActivityAt !== undefined) {
					details.push(`last activity ${formatDuration(Math.max(0, now - j.lastActivityAt))} ago`);
				}
				if (j.retryState?.rateLimited) {
					const retryInMs = Math.max(0, j.retryState.startedAtMs + j.retryState.delayMs - now);
					details.push(
						`RATE LIMITED: retry ${j.retryState.attempt}/${j.retryState.maxAttempts} in ${formatDuration(retryInMs)}`,
					);
				} else if (j.retryFailure?.rateLimited) {
					details.push(`RATE LIMITED: retries exhausted after ${j.retryFailure.attempt} attempts`);
				}
				const stalledText =
					j.stalled && j.lastActivityAt !== undefined
						? ` — STALLED: no activity for ${formatDuration(Math.max(0, now - j.lastActivityAt))}; consider \`irc\` ping or \`cancel\``
						: "";
				lines.push(`- \`${j.id}\` [${j.type}] — ${j.label} · ${details.join(" · ")}${stalledText}`);
			}
			const rateLimit = rateLimited[0];
			if (rateLimit) {
				const retryInMs = rateLimit.retryState?.rateLimited
					? Math.max(0, rateLimit.retryState.startedAtMs + rateLimit.retryState.delayMs - now)
					: rateLimit.retryFailure?.retryAfterMs;
				lines.push(
					"",
					prompt.render(taskRateLimitNoticeTemplate, {
						agentId: rateLimit.id,
						retrying: rateLimit.retryState?.rateLimited === true,
						retryIn: retryInMs !== undefined ? formatDuration(retryInMs) : undefined,
					}),
				);
			}
			if (waitInfo) {
				lines.push(
					"",
					`Wait window elapsed after ${formatDuration(waitInfo.windowMs)}; the jobs above are still running. The next \`job poll\` waits up to ${formatDuration(waitInfo.nextWindowMs)}. Reassess before re-polling: nudge or cancel any STALLED job (irc send to its id), otherwise re-issue \`job poll\` to keep waiting. If context is heavy, run \`compact\`/\`shake\` first.`,
				);
			}
		}

		if (agents.length > 0) {
			if (lines.length > 0) lines.push("");
			lines.push(...this.#describeAgents(agents));
		}

		// A tool result must never be empty text — the model cannot tell "no
		// jobs" from a malfunction (reported exactly that way in QA).
		if (lines.length === 0) {
			lines.push("No background jobs.");
		}

		const details: JobToolDetails = {
			jobs: jobResults,
			...(cancelOutcomes.length ? { cancelled: cancelOutcomes.map(({ id, status }) => ({ id, status })) } : {}),
			...(agents.length ? { agents } : {}),
		};
		return {
			content: [{ type: "text", text: lines.join("\n").trimEnd() }],
			details,
			// A poll where everything is still running carries no new information
			// once a later poll exists — same predicate the TUI uses to displace
			// stale waiting frames.
			...(isWaitingPollDetails(details) ? { useless: true } : {}),
		};
	}
}

function formatProgressModel(progress: JobProgressSnapshot): string | undefined {
	if (progress.resolvedModel) return progress.resolvedModel;
	const override = progress.modelOverride;
	if (Array.isArray(override)) return override.join(", ");
	return override;
}

function formatLiveTokenCount(value: number): string {
	const rounded = Math.max(0, Math.round(value));
	if (rounded < 1_000) return formatNumber(rounded).toLowerCase();
	const compact = rounded / 1_000;
	const digits = compact < 10 ? compact.toFixed(1) : compact.toFixed(1).replace(/\.0$/, "");
	return `${digits}k`;
}

// Contracts: task tool spawn routing (rework-contracts.md §3): detached job delivery and the
// task.maxConcurrency spawn semaphore. Param validation lives in task-schema.test.ts.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { snapshotJobs } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { cfgTaskAgentModelOverrides, cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentProgress, SingleResult, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { type AgentDefinition, getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const flatSchemaOutput = type({
	task: "string",
	"max_runtime_seconds?": "number",
	"[string]": "unknown",
});

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

function skill(name: string, description: string, source: string): Skill {
	return {
		name,
		description,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source,
	};
}

function getFirstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const content = result.content.find(part => part.type === "text");
	return content?.type === "text" ? (content.text ?? "") : "";
}

function makeResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: "All done.",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function makeProgress(id: string, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "task prompt",
		assignment: "Do the thing.",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 1,
		tokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cost: 0,
		durationMs: 5,
		...overrides,
	};
}

function getJobProgress(job: AsyncJob): AgentProgress | undefined {
	const progress = job.latestDetails?.progress;
	return Array.isArray(progress) ? progress[0] : undefined;
}

async function pollUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("pollUntil timed out");
		await Bun.sleep(5);
	}
}

function registerAgent(id: string, session: object, extra: Partial<RegisterInput> = {}): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		session: session as never,
		...extra,
	});
}

function useAgent(overrides: Partial<AgentDefinition>): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [{ ...taskAgent, ...overrides }],
		projectAgentsDir: null,
	});
}

function mockRuns(): Mock<typeof executorModule.runSubprocess> {
	return vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => makeResult(options.id ?? "?"));
}

/** Holds each job body inside the executor until `release(id)`. */
function mockGatedRuns() {
	const started: string[] = [];
	const gates = new Map<string, PromiseWithResolvers<void>>();
	const gate = (id: string) => gates.get(id) ?? gates.set(id, Promise.withResolvers<void>()).get(id)!;
	const spy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		const id = options.id ?? "?";
		started.push(id);
		await gate(id).promise;
		return makeResult(id);
	});
	return { spy, started, release: (id: string) => gate(id).resolve() };
}

/** Emits `initial` progress, then exposes `publish(metadata)` until released with `settled` results. */
function mockProgressRun(initial: Partial<AgentProgress>, settled: Partial<SingleResult> = {}) {
	const gate = Promise.withResolvers<void>();
	let publish: ((metadata: Partial<AgentProgress>) => void) | undefined;
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		const progress: AgentProgress = {
			...makeProgress(options.id ?? "?"),
			status: "running",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			cost: 0,
			...initial,
		};
		options.onProgress?.(progress);
		publish = metadata => options.onProgress?.({ ...progress, ...metadata });
		await gate.promise;
		return makeResult(options.id ?? "?", settled);
	});
	return {
		ready: () => pollUntil(() => publish !== undefined),
		publish: (metadata: Partial<AgentProgress>) => publish!(metadata),
		release: () => gate.resolve(),
	};
}

describe("task spawn routing", () => {
	const managers: AsyncJobManager[] = [];

	async function setup(
		settings: Record<string, unknown> = {},
		extra: Partial<ToolSession> = {},
		managerOptions: { retentionMs?: number; retainedArtifactsCleanupGraceMs?: number } = {},
	) {
		const manager = new AsyncJobManager({ onJobComplete: () => {}, ...managerOptions });
		managers.push(manager);
		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated(settings),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			asyncJobManager: manager,
			...extra,
		} as unknown as ToolSession;
		const tool = await TaskTool.create(session);
		const spawn = async (name: string, params: Partial<TaskParams> = {}) => {
			const result = await tool.execute(`tc-${name}`, { agent: "task", name, task: `Work ${name}.`, ...params });
			const job = manager.getJob(result.details?.async?.jobId ?? "");
			if (!job) throw new Error(`${name} did not spawn`);
			return job;
		};
		const settle = async (name: string, params: Partial<TaskParams> = {}) => {
			const job = await spawn(name, params);
			await job.promise;
			return job;
		};
		return { manager, session, tool, spawn, settle };
	}

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		useAgent({});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	it("accepts only nonnegative integer max_runtime_seconds values in the flat schema", () => {
		const schema = getTaskSchema({ isolationEnabled: false, batchEnabled: false });

		for (const value of [undefined, 0, 1, 600]) {
			const input =
				value === undefined
					? { task: "Work.", solutionSpace: "one fix" }
					: { task: "Work.", solutionSpace: "one fix", max_runtime_seconds: value };
			const raw = schema(input);
			expect(raw instanceof type.errors).toBe(false);
			if (raw instanceof type.errors) continue;

			const parsed = flatSchemaOutput(raw);
			expect(parsed instanceof type.errors).toBe(false);
			if (parsed instanceof type.errors || value === undefined) continue;

			expect(parsed.max_runtime_seconds).toBe(value);
		}

		for (const value of [-1, 0.5, Number.POSITIVE_INFINITY]) {
			expect(
				schema({ task: "Work.", solutionSpace: "one fix", max_runtime_seconds: value }) instanceof type.errors,
			).toBe(true);
		}
	});

	it("forwards a flat runtime cap in milliseconds and preserves an explicit zero override", async () => {
		const seen: number[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			seen.push(options.maxRuntimeMs ?? -1);
			return makeResult(options.id ?? "?");
		});

		const { tool } = await setup(
			{ "task.batch": false, "task.maxRuntimeMs": 90_000 },
			{ asyncJobManager: undefined },
		);

		await tool.execute("tc-runtime-positive", {
			agent: "task",
			name: "Positive",
			task: "Work.",
			max_runtime_seconds: 12,
		} as TaskParams);
		await tool.execute("tc-runtime-zero", {
			agent: "task",
			name: "Unlimited",
			task: "Work.",
			max_runtime_seconds: 0,
		} as TaskParams);

		expect(seen).toEqual([12_000, 0]);
	});

	it("caps an omitted runtime at the tier default instead of running unlimited", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent, { ...taskAgent, name: "quick_task" }, { ...taskAgent, name: "designer" }],
			projectAgentsDir: null,
		});
		const seen: number[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			seen.push(options.maxRuntimeMs ?? -1);
			return makeResult(options.id ?? "?");
		});

		// Settings default: task.maxRuntimeMs = 0 (unlimited). The parent omitting
		// max_runtime_seconds must not inherit "unlimited".
		const { tool } = await setup({ "task.batch": false }, { asyncJobManager: undefined });

		for (const agent of ["task", "quick_task", "designer"]) {
			await tool.execute(`tc-runtime-default-${agent}`, { agent, name: "Omitted", task: "Work." } as TaskParams);
		}

		expect(seen).toEqual([600_000, 300_000, 900_000]);
	});

	it("returns immediately on spawn and delivers the follow-up hint when the job completes", async () => {
		useAgent({ model: ["anthropic/claude-sonnet-4"] });
		const runs = mockGatedRuns();
		const { manager, tool } = await setup({ "task.agentModelOverrides": { task: "openai/gpt-4.1-mini" } });
		const result = await tool.execute("tc-spawn", { agent: "task", name: "Spawnling", task: "Do the thing." });
		const text = result.content.find(part => part.type === "text")?.text ?? "";
		const jobId = result.details!.async!.jobId;
		expect(text).toContain("Spawned agent `Spawnling`");
		expect(text).toContain(`job \`${jobId}\``);
		const job = manager.getJob(jobId)!;
		expect(job.status).toBe("running");
		expect(job.resultText).toBeUndefined();

		// A finished run leaves its agent registered, idle, with its session live.
		registerAgent("Spawnling", { isStreaming: false }, { status: "idle" });
		runs.release("Spawnling");
		await job.promise;
		expect(job.status).toBe("completed");
		expect(job.resultText).toContain("history://Spawnling");
		expect(runs.spy.mock.calls.map(([options]) => options.modelOverride)).toEqual([["openai/gpt-4.1-mini"]]);
	});

	it("forwards a per-call model override to the spawned agent", async () => {
		useAgent({ model: ["anthropic/claude-sonnet-4"] });
		const runs = mockGatedRuns();
		const { manager, tool } = await setup({ "task.perCallModel": "on" });
		const result = await tool.execute("tc-spawn-model", {
			agent: "task",
			name: "Spawnling",
			task: "Do the thing.",
			model: "openai-codex/gpt-5.6-sol:high",
		});
		const job = manager.getJob(result.details!.async!.jobId)!;
		runs.release("Spawnling");
		await job.promise;
		expect(job.status).toBe("completed");
		expect(runs.spy).toHaveBeenCalledTimes(1);
		expect(runs.spy.mock.calls[0]?.[0].modelOverride).toEqual(["openai-codex/gpt-5.6-sol:high"]);
	});

	it("surfaces terminal rate limits and blocks subsequent delegation", async () => {
		const rateLimitError =
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"account rate limit"}} retry-after-ms=11180000';
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options =>
			makeResult(options.id ?? "?", {
				exitCode: 1,
				output: "",
				stderr: rateLimitError,
				error: rateLimitError,
				retryFailure: {
					attempt: 1,
					errorMessage: rateLimitError,
					rateLimited: true,
					retryAfterMs: 11_180_000,
				},
			}),
		);
		const { manager, tool } = await setup();

		const first = await tool.execute("tc-rate-limit", {
			agent: "task",
			name: "RateLimited",
			task: "Hit the provider.",
		});
		const firstJob = manager.getJob(first.details!.async!.jobId)!;
		await firstJob.promise;

		expect(firstJob.status).toBe("failed");
		expect(firstJob.errorText).toContain("<system-notification>");
		expect(firstJob.errorText).toContain("Task delegation is paused");
		expect(firstJob.errorText).toContain("NEVER wait on or spawn more subagents");

		const blocked = await tool.execute("tc-rate-limit-follow-up", {
			agent: "task",
			name: "ShouldNotSpawn",
			task: "Do not start.",
		});
		expect(getFirstText(blocked)).toContain("Task delegation is paused");
		expect(runSpy).toHaveBeenCalledTimes(1);
	});

	it("allows subsequent delegation after terminal rate limits without a usable retry delay", async () => {
		const rateLimitError = "429 Too Many Requests";
		const retryAfterValues: Array<number | undefined> = [undefined, 0];
		let runCount = 0;
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const currentRun = runCount++;
			if (currentRun % 2 === 0) {
				const retryAfterMs = retryAfterValues[currentRun / 2];
				return makeResult(options.id ?? "?", {
					exitCode: 1,
					output: "",
					stderr: rateLimitError,
					error: rateLimitError,
					retryFailure: {
						attempt: 1,
						errorMessage: rateLimitError,
						rateLimited: true,
						...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
					},
				});
			}
			return makeResult(options.id ?? "?");
		});
		const { manager, tool } = await setup();

		for (const [index, retryAfterMs] of retryAfterValues.entries()) {
			const label = retryAfterMs === undefined ? "absent" : "zero";
			const first = await tool.execute(`tc-rate-limit-${label}`, {
				agent: "task",
				name: `RateLimited-${label}`,
				task: "Hit the provider.",
			});
			const firstJob = manager.getJob(first.details!.async!.jobId)!;
			await firstJob.promise;

			expect(firstJob.status).toBe("failed");
			expect(firstJob.errorText).toContain(rateLimitError);
			expect(firstJob.errorText).not.toContain("Task delegation is paused");

			const followUp = await tool.execute(`tc-rate-limit-${label}-follow-up`, {
				agent: "task",
				name: `AllowedSpawn-${label}`,
				task: "Start the next task.",
			});
			expect(getFirstText(followUp)).toContain(`Spawned agent \`AllowedSpawn-${label}\``);
			await manager.getJob(followUp.details!.async!.jobId)!.promise;
			expect(runSpy).toHaveBeenCalledTimes((index + 1) * 2);
		}
	});

	it("blocks new delegation while a child is backing off on a rate limit", async () => {
		const release = Promise.withResolvers<void>();
		const retryReported = Promise.withResolvers<void>();
		const rateLimitError = "429 Too Many Requests retry-after-ms=60000";
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			options.onProgress?.(
				makeProgress(id, {
					retryState: {
						attempt: 1,
						maxAttempts: 3,
						delayMs: 60_000,
						errorMessage: rateLimitError,
						startedAtMs: Date.now(),
						rateLimited: true,
					},
				}),
			);
			retryReported.resolve();
			await release.promise;
			options.onProgress?.(makeProgress(id));
			return makeResult(id);
		});
		const { manager, tool } = await setup();

		const first = await tool.execute("tc-live-rate-limit", {
			agent: "task",
			name: "BackingOff",
			task: "Wait on the provider.",
		});
		const firstJob = manager.getJob(first.details!.async!.jobId)!;
		await retryReported.promise;

		try {
			const blocked = await tool.execute("tc-live-rate-limit-follow-up", {
				agent: "task",
				name: "ShouldNotSpawnLive",
				task: "Do not start.",
			});
			expect(getFirstText(blocked)).toContain("Task delegation is paused");
			expect(runSpy).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			await firstJob.promise;
		}
		const resumed = await tool.execute("tc-live-rate-limit-recovered", {
			agent: "task",
			name: "RecoveredSpawn",
			task: "Start after recovery.",
		});
		expect(getFirstText(resumed)).toContain("Spawned agent `RecoveredSpawn`");
		await manager.getJob(resumed.details!.async!.jobId)!.promise;
		expect(runSpy).toHaveBeenCalledTimes(2);
	});

	it("autoloads bundled frontend skills plus matching repo skills for design agents", async () => {
		useAgent({
			name: "designer",
			description: "Design lead",
			systemPrompt: "You are a design agent.",
			model: ["pi/designer"],
			autoloadSkills: ["frontend-design", "frontend-accessibility", "frontend-ui-copy"],
		});
		const runSpy = mockRuns();
		const skills = [
			skill("frontend-design", "Bundled frontend design", "bundled:native"),
			skill("frontend-accessibility", "Bundled accessibility", "bundled:native"),
			skill("frontend-ui-copy", "Bundled UI copy", "bundled:native"),
			skill("repo-design-system", "Project design tokens and designer workflow", "project"),
			skill("backend-rust", "Database migrations", "project"),
		];

		const { settle } = await setup({ modelRoles: { designer: "custom/designer" } }, { skills });
		await settle("Design", { agent: "designer", task: "Design the thing." });

		const [options] = runSpy.mock.calls[0]!;
		expect(options.modelOverride).toEqual(["custom/designer"]);
		expect(options.autoloadSkills?.map(item => item.name)).toEqual([
			"frontend-design",
			"frontend-accessibility",
			"frontend-ui-copy",
			"repo-design-system",
		]);
	});

	it("owes the parent no reply once the spawn job of the child it messaged has delivered", async () => {
		const runs = mockGatedRuns();
		const registry = AgentRegistry.global();
		const { session: parent, spawn } = await setup(
			{ "launch.enabled": false },
			{ agentRegistry: registry, getAgentId: () => "Main" },
		);
		const mainSession = { isStreaming: true, hasIrcInterrupts: () => false };
		registerAgent("Main", mainSession, { kind: "main", parentId: undefined, status: "running" });
		const job = await spawn("Spawnling");
		// The child is mid-run when its parent sends it a follow-up.
		const child = { isStreaming: true, deliverIrcMessage: async () => "injected" as const };
		registerAgent("Spawnling", child);
		const receipt = await IrcBus.global().send({ from: "Main", to: "Spawnling", body: "check the mask path too" });
		expect(receipt.outcome).toBe("injected");
		const waiting = new WaitTool(parent).execute("wait-job", {});
		child.isStreaming = false;
		runs.release("Spawnling");
		expect((await waiting).details?.jobs?.[0]).toMatchObject({ id: job.id, status: "completed" });

		// The job carried the child's result: it did not end without replying, and nothing is owed.
		const again = await new WaitTool(parent).execute("wait-again", {});
		expect(again.content[0]).toMatchObject({
			text: expect.stringContaining("no agent you messaged this run owes a reply"),
		});
	});

	it("uses the persisted /agents model after replacing a session-only task selection", async () => {
		useAgent({ model: ["@task"] });
		const runSpy = mockRuns();
		const { session, settle } = await setup();
		const auth = createInMemoryAuthStorage();
		try {
			const deps = createAgentsHubDeps(session.cwd, session.settings, new ModelRegistry(auth), () => ({
				explicit: [],
				configured: [],
				configuredLevel: "user",
				mode: "explicit-only",
			}));
			cfgTaskAgentModelOverrides.override(session.settings, { task: "anthropic/claude-opus-5" });
			await settle("Old");
			deps.setAgentOverride("model", "task", "anthropic/claude-opus-5-5");
			await settle("New");
			expect(runSpy.mock.calls.map(([options]) => options.modelOverride)).toEqual([
				["anthropic/claude-opus-5"],
				["anthropic/claude-opus-5-5"],
			]);
		} finally {
			auth.close();
		}
	});

	it("fires before_subagent_spawn once per child even though the task preflight resolves policy first", async () => {
		useAgent({ model: ["anthropic/claude-sonnet-4"] });
		const runSpy = mockRuns();
		const signals: Array<AbortSignal | undefined> = [];
		const { settle } = await setup(
			{},
			{
				emitBeforeSubagentSpawn: async (_event, signal) => {
					signals.push(signal);
					return { model: `openai/gpt-4.1-mini-${signals.length}`, note: `pool ${signals.length}` };
				},
			},
		);
		await settle("Routed");
		expect(signals).toHaveLength(1);
		expect(signals[0]).toBeInstanceOf(AbortSignal);
		expect(runSpy.mock.calls[0]?.[0]).toMatchObject({
			modelOverride: ["openai/gpt-4.1-mini-1"],
			modelRoute: "pool 1",
		});
	});

	it.each([
		["tells the parent an isolated agent cannot be messaged instead of calling it idle", {}, false],
		// The runner keeps the workspace when captured changes could not be written; the hint must
		// not contradict that recovery path, and a run needing manual recovery is not "completed".
		[
			"does not claim the worktree is gone when the runner retained it",
			{
				patchPath: undefined,
				error: "Patch capture failed: EACCES. Isolation workspace retained at /wt/sandboxed/m — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.",
			},
			true,
		],
	] as const)("%s", async (_label, runnerOverrides, retained) => {
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/repo-root" });
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async opts => ({
			...makeResult(opts.agentId),
			isolated: true,
			patchPath: `${opts.artifactsDir}/${opts.agentId}.patch`,
			...runnerOverrides,
		}));
		const { settle } = await setup({ "task.isolation.enabled": true, "task.isolation.apply": false });
		const job = await settle("Sandboxed", { isolated: true });
		const delivered = `${job.resultText ?? ""}${job.errorText ?? ""}`;
		expect(delivered).toContain("Sandboxed ran isolated and cannot be resumed or messaged");
		expect(delivered).toContain("history://Sandboxed");
		for (const stale of ["is now idle", "message it via", "removed"]) expect(delivered).not.toContain(stale);
		expect(job.status).toBe(retained ? "failed" : "completed");
		if (retained) expect(delivered).toContain("Isolation workspace retained at /wt/sandboxed/m");
	});

	it.each([
		["retains an attached advisor through teardown", true, undefined, true],
		["publishes an advisor attached at completion", undefined, true, true],
		["omits an explicitly inactive advisor", false, false, undefined],
	] as const)("%s in detached job snapshots", async (_label, liveAdvisor, settledAdvisor, expectedAdvisor) => {
		// Configuration alone must not claim an attached runtime.
		useAgent({ advisor: true });
		const resolved = {
			resolvedModel: "custom/coding-router:max:high",
			resolvedModelIdentity: "custom/coding-router:max",
			resolvedThinkingLevel: ThinkingLevel.High,
		};
		const run = mockProgressRun({ ...resolved, tokens: 1 }, { ...resolved, advisor: settledAdvisor });
		const { session, spawn } = await setup();
		const job = await spawn("Advised");
		const snapshot = () => snapshotJobs(session, [job])[0];
		try {
			await pollUntil(() => snapshot()?.resolvedModel === resolved.resolvedModel);
			expect(snapshot()).toMatchObject({ id: job.id, status: "running", ...resolved });
			expect(snapshot()?.advisor).toBeUndefined();

			run.publish({ tokens: 2, advisor: liveAdvisor });
			await pollUntil(() => getJobProgress(job)?.tokens === 2);
			expect(snapshot()?.advisor).toBe(liveAdvisor === true ? true : undefined);
			expect(snapshot()?.status).toBe("running");
		} finally {
			run.release();
			await job.promise;
		}
		expect(snapshot()).toMatchObject({ status: "completed", ...resolved });
		expect(snapshot()?.advisor).toBe(expectedAdvisor);
	});

	it.each([
		["streams the generated label into", "Trace the flaky retry", undefined, "Trace the flaky retry"],
		["keeps a label that lands only at completion in", undefined, "Fix the cache key", "Fix the cache key"],
	] as const)("%s detached job progress", async (_label, liveLabel, settledLabel, expectedLabel) => {
		// Background spawns copy child progress into the job row field by field; the
		// generated task label must survive that copy or job rows show the raw brief.
		const run = mockProgressRun({ tokens: 1 }, { description: settledLabel });
		const { spawn } = await setup();
		const job = await spawn("Labelled");
		try {
			await run.ready();
			expect(getJobProgress(job)?.description).toBeUndefined();
			run.publish({ tokens: 2, description: liveLabel });
			await pollUntil(() => getJobProgress(job)?.tokens === 2);
			expect(getJobProgress(job)?.description).toBe(liveLabel);
		} finally {
			run.release();
			await job.promise;
		}
		expect(getJobProgress(job)).toMatchObject({ status: "completed", description: expectedLabel });
	});

	it("forwards current-call fields and clears stale model metadata and fallback state from detached progress", async () => {
		const run = mockProgressRun({
			resolvedModel: "custom/coding-router:max:high",
			resolvedModelIdentity: "custom/coding-router:max",
			resolvedThinkingLevel: ThinkingLevel.High,
			resolvedModelIsFallback: true,
		});
		const { session, spawn } = await setup();
		const job = await spawn("Metadata");
		const snapshot = () => snapshotJobs(session, [job])[0];
		const progress = () => getJobProgress(job);
		const cleared = { resolvedModel: undefined, resolvedModelIdentity: undefined, resolvedThinkingLevel: undefined };
		try {
			await run.ready();
			const call = {
				currentToolArgs: "needle",
				currentToolArgsKey: "pattern",
				currentToolIntent: "Searching for the symbol",
				currentToolStartMs: 1234,
			};
			run.publish({ currentTool: "grep", ...call, lastIntent: "Searching for the symbol" });
			await pollUntil(() => progress()?.currentTool === "grep");
			expect(progress()).toMatchObject(call);
			// A following call without an intent must not keep the previous call's.
			run.publish({
				currentTool: "read",
				currentToolArgsKey: "path",
				currentToolIntent: undefined,
				currentToolStartMs: 5678,
				lastIntent: "Searching for the symbol",
			});
			await pollUntil(() => progress()?.currentTool === "read");
			expect(progress()?.currentToolIntent).toBeUndefined();
			expect(progress()).toMatchObject({ currentToolArgsKey: "path", currentToolStartMs: 5678 });

			expect(snapshot()?.resolvedThinkingLevel).toBe(ThinkingLevel.High);
			expect(progress()?.resolvedModelIsFallback).toBe(true);
			run.publish({ ...cleared, resolvedModelIsFallback: true });
			await pollUntil(() => snapshot()?.resolvedModel === undefined);
			expect(progress()?.resolvedModelIsFallback).toBeUndefined();

			run.publish({});
			await pollUntil(() => progress()?.resolvedModelIsFallback === true);
			run.publish({ ...cleared, resolvedModel: "custom/legacy:low", resolvedModelIsFallback: undefined });
			await pollUntil(() => snapshot()?.resolvedModel === "custom/legacy:low");
			expect(snapshot()?.resolvedModelIdentity ?? snapshot()?.resolvedThinkingLevel).toBeUndefined();
			expect(progress()?.resolvedModelIsFallback).toBeUndefined();

			run.publish({ resolvedModelIsFallback: false });
			await pollUntil(() => progress()?.resolvedModelIsFallback === false);
			run.publish({});
			await pollUntil(() => progress()?.resolvedModelIsFallback === true);
		} finally {
			run.release();
			await job.promise;
		}
		const settled = snapshot();
		expect(settled?.status).toBe("completed");
		expect(
			settled?.resolvedModel ?? settled?.resolvedModelIdentity ?? settled?.resolvedThinkingLevel,
		).toBeUndefined();
		expect(progress()?.resolvedModelIsFallback).toBeUndefined();
	});

	it.each([undefined, false, true])(
		"uses the settled model's authoritative fallback state (%s), not the previous model's",
		async settledFallback => {
			const model = (id: string, fallback: boolean | undefined) => ({
				resolvedModel: id,
				resolvedModelIdentity: id,
				resolvedModelIsFallback: fallback,
			});
			const run = mockProgressRun(
				model("custom/previous", settledFallback !== true),
				model("custom/settled", settledFallback),
			);
			const { spawn } = await setup();
			const job = await spawn("Fallback");
			try {
				await pollUntil(() => getJobProgress(job)?.resolvedModel === "custom/previous");
				expect(getJobProgress(job)?.resolvedModelIsFallback).toBe(settledFallback !== true);
			} finally {
				run.release();
				await job.promise;
			}
			expect(job.status).toBe("completed");
			expect(getJobProgress(job)).toMatchObject(model("custom/settled", settledFallback));
		},
	);

	it("cleans up the retained artifacts directory once the job is evicted", async () => {
		// Regression (PR #10625): retained artifacts must be deleted once the job leaves the manager.
		const runSpy = mockRuns();
		const artifactsDir = () => runSpy.mock.calls[0]?.[0].artifactsDir;
		// Cleanup runs fire-and-forget; await the real `fs.rm` of the artifacts dir instead of sleeping.
		const rmCalled = Promise.withResolvers<void>();
		const realRm = fs.rm.bind(fs);
		vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
			await realRm(target, opts);
			if (target === artifactsDir()) rmCalled.resolve();
		});
		const { manager, settle } = await setup({}, {}, { retentionMs: 0, retainedArtifactsCleanupGraceMs: 0 });
		const job = await settle("Evictling");
		expect(artifactsDir()).toBeTruthy();
		expect(manager.getJob(job.id)).toBeUndefined();
		await rmCalled.promise;
		await expect(fs.stat(artifactsDir()!)).rejects.toThrow();
	});

	it("retains a completed spawn's artifacts and attaches their cleanup to the collision-suffixed job", async () => {
		// Regressions (PR #10625): an in-memory session's temp artifacts dir must survive completion
		// (async deliveries advertise `agent://<id>` handles), and when register() suffixes a colliding
		// job id, cleanup must attach to the new task, not the row still holding the requested id.
		const runSpy = mockRuns();
		const { manager, spawn } = await setup();
		const placeholderGate = Promise.withResolvers<void>();
		manager.register(
			"bash",
			"placeholder",
			async () => {
				await placeholderGate.promise;
				return "placeholder done";
			},
			{ id: "Foo" },
		);
		const job = await spawn("Foo");
		expect(job.id).toBe("Foo-2");
		await job.promise;
		expect(job.status).toBe("completed");
		expect(job.retainedArtifactsCleanup).toBeDefined();
		expect(manager.getJob("Foo")!.retainedArtifactsCleanup).toBeUndefined();
		const artifactsDir = runSpy.mock.calls[0]![0].artifactsDir!;
		expect((await fs.stat(artifactsDir)).isDirectory()).toBe(true);
		placeholderGate.resolve();
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("serializes job bodies at the cap and settles a cancelled queued spawn without leaking a permit", async () => {
		const runs = mockGatedRuns();
		const { manager, spawn } = await setup({ "task.maxConcurrency": 1 });

		const first = await spawn("First");
		await pollUntil(() => runs.started.length === 1);
		// B parks at the semaphore (queued: markRunning never ran) and settles when cancelled there.
		const second = await spawn("Second");
		expect(second.queued).toBe(true);
		expect(manager.cancel(second.id)).toBe(true);
		await second.promise;
		expect(second.status).toBe("cancelled");

		// C must stay parked while A holds the cap: a phantom release from B would admit it.
		const third = await spawn("Third");
		await Bun.sleep(50);
		expect(runs.started).toEqual(["First"]);
		expect(third.queued).toBe(true);

		runs.release("First");
		await first.promise;
		await pollUntil(() => runs.started.length === 2);
		expect(runs.started).toEqual(["First", "Third"]);

		runs.release("Third");
		await third.promise;
		expect([first.status, third.status]).toEqual(["completed", "completed"]);
	});

	it("registers, starts, and completes every item in a 20-task async batch", async () => {
		const runs = mockGatedRuns();
		const { manager, tool } = await setup({ "task.batch": true, "task.maxConcurrency": 32 });
		const taskNames = Array.from({ length: 20 }, (_, index) => `Fanout${String(index + 1).padStart(2, "0")}`);
		const result = await tool.execute("tc-fanout-20", {
			context: "Run every assigned task.",
			tasks: taskNames.map(name => ({ agent: "task", name, task: `Complete ${name}.` })),
		} as TaskParams);
		const progress = result.details?.progress;
		if (!progress) throw new Error("Expected async batch progress details.");

		expect(progress).toHaveLength(20);
		expect(progress.map(item => item.id).sort()).toEqual([...taskNames].sort());
		const jobs = progress.map(item => manager.getJob(item.id));
		expect(jobs).toHaveLength(20);
		expect(jobs.every(Boolean)).toBe(true);

		await pollUntil(() => runs.started.length === 20);
		expect([...runs.started].sort()).toEqual([...taskNames].sort());

		for (const name of taskNames) runs.release(name);
		await Promise.all(jobs.map(job => job!.promise));
		expect(jobs.map(job => job!.status)).toEqual(Array(20).fill("completed"));
	});

	it.each([0, 0.5])("runs spawn job bodies unbounded when task.maxConcurrency is %s", async maxConcurrency => {
		const runs = mockGatedRuns();
		const { spawn } = await setup({ "task.maxConcurrency": maxConcurrency });
		const names = ["First", "Second", "Third"];
		const jobs = [];
		for (const name of names) jobs.push(await spawn(name));
		await pollUntil(() => runs.started.length === 3);
		expect(runs.started.sort()).toEqual(names);
		for (const name of names) runs.release(name);
		await Promise.all(jobs.map(job => job.promise));
	});

	it("applies a lowered maxConcurrency to work already queued in the semaphore", async () => {
		const runs = mockGatedRuns();
		const { session, spawn } = await setup({ "task.maxConcurrency": 4 });
		const names = ["First", "Second", "Third", "Fourth", "Fifth"];
		const jobs: AsyncJob[] = [];
		for (const name of names) jobs.push(await spawn(name));
		const fifth = jobs[4]!;

		await pollUntil(() => runs.started.length === 4);
		expect(runs.started).not.toContain("Fifth");
		expect(fifth.queued).toBe(true);

		cfgTaskMaxConcurrency.override(session.settings, 1);
		runs.release("First");
		await jobs[0]!.promise;
		await Promise.resolve();
		expect(runs.started).toHaveLength(4);
		expect(fifth.queued).toBe(true);

		for (const name of ["Second", "Third", "Fourth"]) runs.release(name);
		await pollUntil(() => runs.started.length === 5);
		runs.release("Fifth");
		await Promise.all(jobs.map(job => job.promise));
	});
});

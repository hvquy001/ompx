/**
 * Contracts: task.batch gating (batch spawning + shared context).
 *
 * 1. The wire schema is shape-swapped by `task.batch`: `{ context, tasks[] }`
 *    when on (per-spawn fields — including `model`, `isolated`, `outputSchema`, and
 *    `schemaMode` — live in the items), the flat form exposes those fields
 *    directly. The stale `schema` field is never accepted.
 * 2. Shape validation rejects stale `schema`, `tasks`/`context` while batch
 *    is disabled, top-level `task` in batch calls, empty/invalid items,
 *    duplicate names, and a missing shared `context`.
 * 3. A managed batch registers one job per nonblocking item.
 *    Both modes forward the shared `context`; the flat form stays accepted at
 *    runtime for internal callers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskDisabledAgents, cfgTaskEnableEffort, cfgTaskStructured } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SingleResult, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { type AgentDefinition, getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord } from "@oh-my-pi/pi-utils";

const batchSchemaOutput = type({
	context: "string",
	tasks: type({
		task: "string",
		"max_runtime_seconds?": "number",
		"[string]": "unknown",
	}).array(),
	"[string]": "unknown",
});

const readOnlyScoutAgent: AgentDefinition = {
	name: "scout",
	description: "Read-only scout agent",
	systemPrompt: "Investigate the assigned question.",
	source: "bundled",
};
const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

interface SessionOptions {
	manager?: AsyncJobManager;
	agentId?: string;
	planMode?: boolean;
	spawns?: string;
}

function createSession(settings: Record<string, unknown> = {}, options: SessionOptions = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(settings),
		getSessionFile: () => null,
		getSessionSpawns: () => options.spawns ?? "*",
		getAgentId: () => options.agentId ?? null,
		getPlanModeState: options.planMode ? () => ({ enabled: true }) : undefined,
		asyncJobManager: options.manager,
	} as unknown as ToolSession;
}

const taskTool = (settings: Record<string, unknown> = {}, options?: SessionOptions) =>
	TaskTool.create(createSession(settings, options));

function wireProperties(tool: TaskTool): Record<string, unknown> {
	const properties = toolWireSchema(tool).properties;
	return isRecord(properties) ? properties : {};
}

function itemProperties(tool: TaskTool): Record<string, unknown> {
	const tasks = wireProperties(tool).tasks;
	if (!isRecord(tasks) || !isRecord(tasks.items) || !isRecord(tasks.items.properties)) return {};
	return tasks.items.properties;
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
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

function mockDiscovery(agent: AgentDefinition | AgentDefinition[] = taskAgent): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: Array.isArray(agent) ? agent : [agent],
		projectAgentsDir: null,
	});
}

/** Stub the executor; every spawn's options land in the returned list. */
function captureSpawns(result: (options: ExecutorOptions) => SingleResult = options => makeResult(options.id ?? "?")) {
	const spawns: ExecutorOptions[] = [];
	const spy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		spawns.push(options);
		return result(options);
	});
	return Object.assign(spawns, { spy, byId: (id: string) => spawns.find(spawn => spawn.id === id) });
}

/** Have a mock model call `tool` with `args` through the real agent loop; returns the tool result message. */
async function callThroughAgentLoop(tool: TaskTool, args: Record<string, unknown>) {
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "tc-loop", name: "task", arguments: args }] },
			{ content: ["done"] },
		],
	});
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool as unknown as AgentTool], messages: [] },
		streamFn: mock.stream,
	});
	await agent.prompt("go");
	const message = agent.state.messages.find(candidate => candidate.role === "toolResult");
	if (message?.role !== "toolResult") throw new Error("the agent loop produced no tool result");
	return message;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("task.batch schema gating", () => {
	beforeEach(() => mockDiscovery());

	it("swaps between the flat and batch wire shapes and never exposes the stale schema field", async () => {
		const off = wireProperties(
			await taskTool({ "task.batch": false, "task.structured": true, "task.perCallModel": "on" }),
		);
		expect(off.tasks).toBeUndefined();
		expect(off.context).toBeUndefined();
		expect(off.schema).toBeUndefined();
		for (const key of ["task", "name", "model", "outputSchema", "schemaMode"]) expect(off[key]).toBeDefined();
		expect(typeof off.outputSchema).toBe("object");
		// `model` is advertised only while task.perCallModel allows task calls (default off).
		expect(wireProperties(await taskTool({ "task.batch": false })).model).toBeUndefined();

		const on = await taskTool({ "task.batch": true, "task.structured": true, "task.perCallModel": "on" });
		const onProperties = wireProperties(on);
		expect(onProperties.tasks).toBeDefined();
		expect(onProperties.context).toBeDefined();
		// The batch shape is { context, tasks[] } — the per-spawn fields live only inside the task items.
		for (const key of ["task", "name", "agent", "model", "outputSchema", "schemaMode", "schema"]) {
			expect(onProperties[key]).toBeUndefined();
		}
		const items = itemProperties(on);
		for (const key of ["task", "name", "agent", "model", "outputSchema", "schemaMode"]) {
			expect(items[key]).toBeDefined();
		}
		expect(typeof items.outputSchema).toBe("object");
	});

	it("documents same-file overlap as safe without shrinking the fan-out", async () => {
		const tool = await taskTool({ "task.batch": true });

		expect(tool.description).toContain("overlapping files one integration owner");
		expect(tool.description).toContain("agents coordinate via `write agent://<id>`");
		expect(tool.description).toContain("NEVER shrink or serialize a batch just to avoid overlap");
		expect(tool.description).not.toContain("Same-file edits are not guaranteed to merge");
	});

	it("describes a restricted specialist as the spawn-policy default", async () => {
		mockDiscovery(readOnlyScoutAgent);
		const tool = await taskTool({}, { spawns: "scout" });

		expect(tool.description).toContain("spawn-policy default (`scout`)");
		expect(tool.description).not.toContain("general-purpose worker");
		expect(tool.description).not.toContain("default worker");
		expect(tool.description).toContain("Omit `agent` when the spawn-policy default is the best fit");
		expect(tool.description).toContain("### scout");
	});

	it.each([false, true])("hides effort until task.enableEffort is enabled (batch: %p)", async batch => {
		const session = createSession({ "task.batch": batch });
		const tool = await TaskTool.create(session);
		const effort = () => (batch ? itemProperties(tool) : wireProperties(tool)).effort;
		expect(effort()).toBeUndefined();
		expect(tool.description).not.toContain("`effort`");

		cfgTaskEnableEffort.override(session.settings, true);
		expect(effort()).toBeDefined();
		expect(tool.description).toContain("`effort`");
	});

	it("keeps isolation boolean-only in the batch item schema, and hides it in plan mode", async () => {
		const settings = { "task.batch": true, "task.isolation.enabled": true };
		const tool = await taskTool(settings);
		expect(wireProperties(tool).isolated).toBeUndefined();
		expect(itemProperties(tool).isolated).toMatchObject({ type: "boolean" });
		expect(itemProperties(tool).apply).toBeUndefined();

		const planned = await taskTool(settings, { planMode: true });
		expect(itemProperties(planned).isolated).toBeUndefined();
		expect(planned.description).not.toContain("`isolated`");
	});

	it("accepts only nonnegative integer max_runtime_seconds values on every batch item", () => {
		const schema = getTaskSchema({ isolationEnabled: false, batchEnabled: true });

		for (const value of [undefined, 0, 1, 2700]) {
			const item =
				value === undefined
					? { task: "Work.", solutionSpace: "one fix" }
					: { task: "Work.", solutionSpace: "one fix", max_runtime_seconds: value };
			const raw = schema({ context: "Shared.", tasks: [item] });
			expect(raw instanceof type.errors).toBe(false);
			if (raw instanceof type.errors) continue;

			const parsed = batchSchemaOutput(raw);
			expect(parsed instanceof type.errors).toBe(false);
			if (parsed instanceof type.errors || value === undefined) continue;

			expect(parsed.tasks[0]?.max_runtime_seconds).toBe(value);
		}

		for (const value of [-1, 1.25, Number.POSITIVE_INFINITY]) {
			const parsed = schema({
				context: "Shared.",
				tasks: [{ task: "Work.", solutionSpace: "one fix", max_runtime_seconds: value }],
			});
			expect(parsed instanceof type.errors).toBe(true);
		}
	});

	it("hides outputSchema and schemaMode from the wire shape and description when task.structured is off", async () => {
		// The fork defaults `task.structured` on; this contract is the setting-off path.
		const flat = await taskTool({ "task.batch": false, "task.structured": false });
		expect(wireProperties(flat).outputSchema).toBeUndefined();
		expect(wireProperties(flat).schemaMode).toBeUndefined();
		expect(flat.description).not.toContain("outputSchema");

		const batch = await taskTool({ "task.batch": true, "task.structured": false });
		expect(itemProperties(batch).outputSchema).toBeUndefined();
		expect(itemProperties(batch).schemaMode).toBeUndefined();
		expect(batch.description).not.toContain("outputSchema");
	});

	it("explains structured result navigation with task.structured off only while a visible agent opts in", async () => {
		mockDiscovery([
			taskAgent,
			{ ...taskAgent, name: "reporter", description: "Reports a verdict", structured: true },
		]);
		// The fork defaults `task.structured` on; this contract is the setting-off path.
		const session = createSession({ "task.batch": true, "task.structured": false });
		const tool = await TaskTool.create(session);
		const navigation = "nested `/reports/0/data`";

		expect(tool.description).toContain(navigation);
		expect(tool.description).toContain("### reporter (STRUCTURED; schema result)\nReports a verdict");
		expect(tool.description).not.toContain("outputSchema");
		expect(tool.description).not.toContain("schemaMode");

		cfgTaskDisabledAgents.override(session.settings, ["reporter"]);
		expect(tool.description).not.toContain(navigation);

		cfgTaskDisabledAgents.override(session.settings, []);
		cfgTaskStructured.override(session.settings, true);
		expect(tool.description).toContain("`outputSchema` parsed payload, even invalid");
		expect(tool.description).not.toContain("STRUCTURED");
	});
});

describe("task.batch validation", () => {
	beforeEach(() => mockDiscovery());

	const stale = { agent: "task", task: "Work.", schema: "{}" };
	const dupes = [
		{ name: "Anna", task: "A." },
		{ name: "anna", task: "B." },
	];
	it.each([
		[false, stale, "uses `outputSchema`"],
		[true, stale, "uses `outputSchema`"],
		[false, { agent: "task", tasks: [{ task: "Work." }] }, "task.batch is disabled"],
		[false, { agent: "task", task: "Work.", context: "Bg." }, "task.batch is disabled"],
		[true, { task: "Work.", tasks: [{ task: "Other." }] }, "not part of the batch shape"],
		[true, { tasks: [] }, "Missing `tasks`"],
		[true, { tasks: [{ task: "Work." }, { name: "Beta" }] }, "Task 2 (`Beta`) is missing `task`"],
		[true, { context: "S.", tasks: "not a JSON array" }, "not a JSON string"],
		[true, { tasks: [{ task: "Work." }] }, "Missing `context`"],
		[true, { tasks: dupes }, "Duplicate task name"],
	])("with task.batch %p, rejects %j: %s", async (batch, params, message) => {
		const tool = await taskTool({ "task.batch": batch });
		expect(firstText(await tool.execute("tool-call", params))).toContain(message);
	});

	it("reports missing tasks as a failed tool result instead of a successful refusal", async () => {
		const tool = await taskTool({ "task.batch": true });
		const result = await tool.execute("missing-tasks", {
			context: "<tasks><task>Inspect the project</task></tasks>",
		});

		expect(firstText(result)).toContain("Missing `tasks`");
		expect(result.isError).toBe(true);
	});

	it("accepts fork-legacy batches without shared context", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "task.batch": true });

		const result = await tool.execute("legacy-batch", {
			tasks: [{ agent: "task", assignment: "Work." }],
		} as TaskParams);

		expect(firstText(result)).not.toContain("Missing `context`");
		expect(firstText(result)).toContain("All done.");
		expect(spawns[0]?.context).toBeUndefined();
	});

	// A blank string is omitted, not invalid (see "routes empty model placeholders through the agent loop").
	it.each([{ model: [","] }, { model: Array<string>(1) }])(
		"rejects a per-item model that is not one exact selector",
		async ({ model }) => {
			const tool = await taskTool({ "task.batch": true, "task.perCallModel": "on" });

			const text = firstText(
				await tool.execute("bad-item-model", {
					context: "Background.",
					tasks: [{ name: "Alpha", task: "Work.", model }],
				}),
			);

			expect(text).toContain("Task 1 (`Alpha`) has an invalid `model`");
			expect(text).toContain("candidate arrays are not accepted");
		},
	);

	it("rejects a misplaced specialist before spawning any agent", async () => {
		const run = vi.spyOn(executorModule, "runSubprocess");
		const tool = await taskTool({ "task.batch": true });
		const result = await tool.execute("misplaced-specialist", {
			context: "Inspect changes without edits",
			agent: "custom-auditor",
			tasks: [{ task: "Inspect the patch" }],
		});
		expect(firstText(result)).toContain("tasks[].agent");
		expect(run).not.toHaveBeenCalled();
	});

	it("accepts a JSON-string tasks payload and repairs double-encoded prose", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "task.batch": true });
		const tasks = JSON.stringify([
			{ name: "Alpha", task: "line one\\nline two\\nline three", solutionSpace: "Open-ended" },
		]);

		const result = await tool.execute("string-tasks", {
			context: "Shared.",
			tasks: tasks as unknown as TaskParams["tasks"],
		});

		expect(firstText(result)).not.toContain("Missing `tasks`");
		expect(spawns.map(spawn => spawn.assignment)).toEqual([
			expect.stringContaining("line one\nline two\nline three"),
		]);
	});

	it("marks lenientArgValidation so execute() surfaces the actionable shape error", async () => {
		// Regression (#6039): the flat wire schema strips a batch payload's keys, which the agent loop then rejects
		// as `task must be a string (was missing)`; the lenient flag forwards the raw args to execute() instead.
		const tool = await taskTool({ "task.batch": false });
		expect(tool.lenientArgValidation).toBe(true);

		const text = firstText(
			await tool.execute("tc", { context: "Background.", tasks: [{ name: "Alpha", task: "Work." }] }),
		);
		expect(text).toContain("task.batch is disabled");
		expect(text).not.toContain("was missing");
	});

	it("advertises solutionSpace as required but still spawns a model call that omits it", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "task.batch": true });
		const items = wireProperties(tool).tasks;
		expect(isRecord(items) && isRecord(items.items) ? items.items.required : undefined).toContain("solutionSpace");

		const toolResult = await callThroughAgentLoop(tool, {
			context: "# Goal\nX",
			tasks: [{ name: "Alpha", task: "Do A." }],
		});

		expect(spawns.map(spawn => spawn.assignment)).toEqual(["Do A."]);
		expect(toolResult.isError).toBe(false);
	});

	it.each([
		{ batch: false, structured: true, isolation: false, model: "" },
		{ batch: true, structured: false, isolation: true, model: [] },
	])("routes empty model placeholders through the agent loop: $batch $structured $isolation", async options => {
		mockDiscovery({ ...taskAgent, model: ["default/route"] });
		const spawns = captureSpawns();
		const tool = await taskTool({
			"task.batch": options.batch,
			"task.structured": options.structured,
			"task.isolation.enabled": options.isolation,
			"task.perCallModel": "off",
		});
		const wrap = (item: Record<string, unknown>) => (options.batch ? { context: "ctx", tasks: [item] } : item);

		const placeholder = await callThroughAgentLoop(
			tool,
			wrap({ agent: "task", task: "Do A.", solutionSpace: "bounded", model: options.model }),
		);
		const omitted = await tool.execute(
			"omitted-model",
			wrap({ agent: "task", task: "Do B.", solutionSpace: "bounded" }),
		);

		expect(placeholder.isError).toBe(false);
		expect(omitted.isError).not.toBe(true);
		expect(spawns.map(({ modelOverride, perCallModelGrants }) => ({ modelOverride, perCallModelGrants }))).toEqual([
			{ modelOverride: ["default/route"], perCallModelGrants: undefined },
			{ modelOverride: ["default/route"], perCallModelGrants: undefined },
		]);
	});

	// The agent loop validates arguments against the wire schema, which deletes undeclared keys. With per-call
	// model off, `model` must still be refused by every call form instead of being silently dropped.
	// `task.structured` and `task.isolation.enabled` choose between the prebuilt and generated batch schemas.
	it.each([
		{ batch: true, structured: false, isolation: false },
		{ batch: true, structured: true, isolation: false },
		{ batch: true, structured: false, isolation: true },
		{ batch: true, structured: true, isolation: true },
		{ batch: false, structured: false, isolation: false },
	])(
		"refuses model on an ordinary agent (batch: $batch, structured: $structured, isolation: $isolation)",
		async options => {
			const spawns = captureSpawns();
			const tool = await taskTool({
				"task.batch": options.batch,
				"task.structured": options.structured,
				"task.isolation.enabled": options.isolation,
			});
			const item = { name: "Alpha", agent: "task", task: "Do A.", solutionSpace: "c", model: "stub/model-b" };

			const toolResult = await callThroughAgentLoop(
				tool,
				options.batch ? { context: "# Goal\nX", tasks: [item] } : item,
			);

			expect(firstText(toolResult)).toContain("Per-call model is disabled for task calls (task.perCallModel: off).");
			expect(toolResult.isError).toBe(true);
			expect(spawns.spy).not.toHaveBeenCalled();
		},
	);
});

describe("task.batch spawning", () => {
	const managers: AsyncJobManager[] = [];
	const asyncTool = (settings: Record<string, unknown> = {}, agentId?: string) => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		managers.push(manager);
		return TaskTool.create(createSession({ "task.batch": true, ...settings }, { manager, agentId })).then(tool => ({
			tool,
			manager,
		}));
	};

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("spawns one background job per task item with shared context, runtime caps, models, and schemas", async () => {
		mockDiscovery({
			...taskAgent,
			output: { type: "object", properties: { staleAgentOutput: { type: "boolean" } } },
		});
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool(
			{ "task.structured": true, "task.maxRuntimeMs": 90_000, "task.perCallModel": "on" },
			"ParentA",
		);
		const alphaSchema = { type: "object", properties: { alpha: { type: "string" } } };
		const betaSchema = { type: "object", properties: { beta: { type: "number" } } };

		const result = await tool.execute("tc-batch", {
			context: "# Goal\nShared background.",
			tasks: [
				{
					name: "Alpha",
					task: "Do A.",
					model: "openai-codex/gpt-5.6-sol:high",
					max_runtime_seconds: 6,
					outputSchema: alphaSchema,
					schemaMode: "strict",
				},
				{
					name: "Beta",
					task: "Do B.",
					max_runtime_seconds: 0,
					outputSchema: betaSchema,
					schemaMode: "permissive",
				},
			],
		} as TaskParams);

		const text = firstText(result);
		expect(text).toContain("Spawned 2 background agents");
		expect(text).toContain("- `Alpha`");
		expect(text).toContain("- `Beta`");
		// Lifecycle guidance is sent once through the tool description, never repeated in results.
		expect(text).not.toContain("`read proc://<id>`");
		expect(text).not.toContain("`hub wait`");
		expect(text).not.toContain('`hub` op:"wait"');
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		expect(result.details?.async?.state).toBe("running");
		await Promise.all([manager.getJob("Alpha")?.promise, manager.getJob("Beta")?.promise]);

		expect(spawns).toHaveLength(2);
		const shared = {
			context: "# Goal\nShared background.",
			parentAgentId: "ParentA",
			outputSchemaSource: "caller",
			outputSchemaOverridesAgent: true,
		};
		expect(spawns.byId("Alpha")).toMatchObject({
			...shared,
			assignment: "Do A.",
			modelOverride: ["openai-codex/gpt-5.6-sol:high"],
			maxRuntimeMs: 6_000,
			outputSchema: alphaSchema,
			outputSchemaMode: "strict",
		});
		expect(spawns.byId("Beta")).toMatchObject({
			...shared,
			assignment: "Do B.",
			modelOverride: [],
			maxRuntimeMs: 0,
			outputSchema: betaSchema,
			outputSchemaMode: "permissive",
		});
	});

	it("routes each mixed-agent item through its selected definition while preserving caller overrides", async () => {
		const scoutSchema = { type: "object", properties: { findings: { type: "array" } } };
		const callerSchema = { type: "object", properties: { approved: { type: "boolean" } } };
		const scoutAgent: AgentDefinition = {
			...taskAgent,
			name: "scout",
			tools: ["read"],
			model: ["anthropic/claude-haiku-4-5:low"],
			output: scoutSchema,
		};
		const reviewerAgent: AgentDefinition = {
			...taskAgent,
			name: "reviewer",
			tools: ["read", "bash"],
			model: ["anthropic/claude-sonnet-4-6:medium"],
			output: { type: "object", properties: { verdict: { type: "string" } } },
		};
		mockDiscovery([scoutAgent, reviewerAgent]);
		const spawns = captureSpawns(options => makeResult(options.id ?? "?", { agent: options.agent.name }));
		const { tool, manager } = await asyncTool({ "task.structured": true, "task.perCallModel": "on" });

		const result = await tool.execute("tc-mixed-agents", {
			context: "Shared routing context.",
			tasks: [
				{ name: "Scout", agent: "scout", task: "Investigate." },
				{
					name: "Review",
					agent: "reviewer",
					task: "Review.",
					model: "openai-codex/gpt-5.6-sol:high",
					outputSchema: callerSchema,
				},
			],
		} as TaskParams);

		expect(firstText(result)).toContain("Spawned 2 background agents");
		await Promise.all([manager.getJob("Scout")?.promise, manager.getJob("Review")?.promise]);
		expect(spawns.byId("Scout")?.agent).toBe(scoutAgent);
		expect(spawns.byId("Scout")).toMatchObject({
			modelOverride: ["anthropic/claude-haiku-4-5:low"],
			outputSchemaSource: "agent",
			outputSchemaOverridesAgent: false,
		});
		expect(spawns.byId("Scout")?.outputSchema).toBe(scoutSchema);
		expect(spawns.byId("Review")?.agent).toBe(reviewerAgent);
		expect(spawns.byId("Review")?.agent.tools).toEqual(["read", "bash"]);
		expect(spawns.byId("Review")).toMatchObject({
			modelOverride: ["openai-codex/gpt-5.6-sol:high"],
			outputSchemaSource: "caller",
			outputSchemaOverridesAgent: true,
		});
		expect(spawns.byId("Review")?.outputSchema).toBe(callerSchema);
	});

	it("treats a one-item batch as a single spawn and forwards context", async () => {
		mockDiscovery();
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool();

		const result = await tool.execute("tc-single", {
			context: "Shared notes.",
			tasks: [{ name: "Solo", task: "Do the thing." }],
		} as TaskParams);

		expect(firstText(result)).toContain("Spawned agent `Solo`");
		const job = manager.getJob(result.details?.async?.jobId ?? "");
		await job?.promise;
		expect(job?.status).toBe("completed");
		expect(spawns[0]?.context).toBe("Shared notes.");
	});

	it.each([
		[
			"the agent model override",
			{ "task.agentModelOverrides": { task: "openai/gpt-4.1-mini" } },
			{},
			["openai/gpt-4.1-mini"],
		],
		[
			"an explicit per-call model",
			{ "task.perCallModel": "on" },
			{ model: "openai-codex/gpt-5.6-sol:high" },
			["openai-codex/gpt-5.6-sol:high"],
		],
	] as const)(
		"accepts the flat single-spawn form at runtime under batch mode with %s",
		async (_label, settings, params, expectedModel) => {
			// Internal callers (e.g. the commit flow) and stale transcripts use the flat shape directly.
			mockDiscovery({
				...taskAgent,
				model: ["anthropic/claude-sonnet-4"],
				output: { type: "object", properties: { agent: { type: "string" } } },
			});
			const spawns = captureSpawns();
			const { tool, manager } = await asyncTool({ "task.structured": true, ...settings });
			const callerSchema = { type: "object", properties: { caller: { type: "number" } } };

			const result = await tool.execute("tc-flat", {
				agent: "task",
				name: "Flat",
				task: "Do the thing.",
				...params,
				outputSchema: callerSchema,
				schemaMode: "strict",
			} as TaskParams);

			expect(firstText(result)).toContain("Spawned agent `Flat`");
			const job = manager.getJob(result.details?.async?.jobId ?? "");
			await job?.promise;
			expect(job?.status).toBe("completed");
			expect(spawns[0]).toMatchObject({
				modelOverride: expectedModel,
				outputSchema: callerSchema,
				outputSchemaMode: "strict",
				outputSchemaSource: "caller",
				outputSchemaOverridesAgent: true,
			});
		},
	);

	it("spawns schema-less, yield-less children when task.structured is off, ignoring caller and agent schemas", async () => {
		mockDiscovery({ ...taskAgent, output: { type: "object", properties: { agent: { type: "string" } } } });
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool({ "task.structured": false });

		const result = await tool.execute("tc-prose", {
			agent: "task",
			name: "Prose",
			task: "Do the thing.",
			outputSchema: { type: "object", properties: { caller: { type: "number" } } },
			schemaMode: "strict",
		} as TaskParams);

		await manager.getJob(result.details?.async?.jobId ?? "")?.promise;
		expect(spawns[0]?.outputSchema).toBeUndefined();
		expect(spawns[0]?.outputSchemaSource).toBeUndefined();
	});

	it("blocks batch execution when the session has no async job manager and applies item caps before a legacy top-level cap", async () => {
		mockDiscovery();
		const spawns = captureSpawns();
		const tool = await taskTool({ "task.batch": true, "task.maxRuntimeMs": 90_000 });

		const result = await tool.execute("tc-sync-batch", {
			context: "# Goal\nShared synchronous context.",
			max_runtime_seconds: 9,
			tasks: [
				{ name: "Alpha", task: "Do A.", max_runtime_seconds: 3 },
				{ name: "Beta", task: "Do B." },
			],
		} as TaskParams);

		expect(firstText(result)).toContain("All done.");
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.results.map(item => item.id).sort()).toEqual(["Alpha", "Beta"]);
		expect(spawns.map(spawn => spawn.context)).toEqual([
			"# Goal\nShared synchronous context.",
			"# Goal\nShared synchronous context.",
		]);
		expect(
			spawns
				.map(spawn => [spawn.id, spawn.maxRuntimeMs] as const)
				.sort(([left], [right]) => (left ?? "").localeCompare(right ?? "")),
		).toEqual([
			["Alpha", 3_000],
			["Beta", 9_000],
		]);
	});

	it("ignores a caller-supplied effort unless task.enableEffort is on", async () => {
		mockDiscovery();
		const spawns = captureSpawns();
		const run = async (settings: Record<string, unknown>, params: TaskParams) =>
			(await taskTool({ ...settings })).execute("tc-effort", params);
		const batch = { context: "Shared.", tasks: [{ name: "Solo", task: "Reply OK.", effort: "hi" }] } as TaskParams;

		// Stale or model-invented calls carry the unadvertised field in both shapes.
		await run({ "task.batch": false }, { task: "Reply OK.", solutionSpace: "One exact response.", effort: "hi" });
		await run({ "task.batch": true }, batch);
		await run({ "task.batch": true, "task.enableEffort": true }, batch);

		expect(spawns.map(spawn => spawn.effort)).toEqual([undefined, undefined, "hi"]);
	});

	it("keeps a long result inline when no readable output artifact exists", async () => {
		mockDiscovery();
		const output = `REPORT:${"x".repeat(6_000)}:END`;
		captureSpawns(options =>
			makeResult(options.id ?? "?", { output, outputMeta: { lineCount: 1, charCount: output.length } }),
		);
		const tool = await taskTool({ "task.batch": false });

		const text = firstText(
			await tool.execute("tc", { name: "MissingArtifact", task: "Return a long report." } as TaskParams),
		);

		expect(text).not.toContain("agent://MissingArtifact");
		expect(text).toContain(":END");
	});

	it("settles the batch async aggregate when a queued spawn is cancelled mid-flight", async () => {
		mockDiscovery();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const started: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			started.push(options.id);
			firstStarted.resolve();
			await releaseFirst.promise;
			return makeResult(options.id);
		});
		const { tool, manager } = await asyncTool({ "task.maxConcurrency": 1 });
		const updates: Array<{ state?: string; progress?: Array<{ id: string; status: string }> }> = [];

		const result = await tool.execute(
			"tc-batch-cancel",
			{
				context: "ctx",
				tasks: [
					{ name: "First", task: "Do A." },
					{ name: "Second", task: "Do B." },
				],
			} as TaskParams,
			undefined,
			update => {
				if (!update.details) return;
				const progress = update.details.progress?.map(p => ({ id: p.id, status: p.status }));
				updates.push({ state: update.details.async?.state, progress });
			},
		);
		expect(result.details?.async?.state).toBe("running");
		const firstJob = manager.getJob("First");
		const secondJob = manager.getJob("Second");
		if (!firstJob || !secondJob) throw new Error("batch jobs were not registered");
		await firstStarted.promise;
		expect(started).toEqual(["First"]);
		expect(secondJob.queued).toBe(true);

		expect(manager.cancel(secondJob.id)).toBe(true);
		await secondJob.promise;
		releaseFirst.resolve();
		await firstJob.promise;

		expect(secondJob.status).toBe("cancelled");
		// The acquire-time abort must flow through the same `onSettled` as the post-acquire one,
		// or the aggregate sticks at "running" after the surviving spawn completes.
		const last = updates.at(-1);
		expect(last?.state).toBe("failed");
		expect(last?.progress?.find(p => p.id === "Second")?.status).toBe("aborted");
		expect(last?.progress?.find(p => p.id === "First")?.status).toBe("completed");
	});
});

describe("batch model placement", () => {
	beforeEach(() => mockDiscovery());

	it.each([{ model: "" }, { model: [] as string[] }])(
		"ignores an empty batch-root model without mutating submitted items (%p)",
		async ({ model }) => {
			const spawns = captureSpawns();
			const tool = await taskTool({ "task.batch": true, "task.perCallModel": "off" });
			const item = { task: "work", solutionSpace: "bounded", model: [] as string[] };
			const params = { context: "ctx", model, tasks: [item] };
			const snapshot = structuredClone(params);

			const result = await tool.execute("batch-root-placeholder", params);

			expect(result.isError).not.toBe(true);
			expect(spawns).toHaveLength(1);
			expect(params).toEqual(snapshot);
			expect(params.tasks[0]).toBe(item);
		},
	);

	it("rejects a top-level model before dispatch even when wire validation is bypassed", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "task.batch": true });

		const result = await tool.execute("batch-model", {
			context: "Shared context",
			model: "p/requested",
			tasks: [{ task: "Do work" }],
		});

		expect(firstText(result)).toMatch(/model.*tasks|model.*item/i);
		expect(result.isError).toBe(true);
		expect(spawns).toHaveLength(0);
	});

	// `off` and `eval` refuse task calls through the same gate; one mode per shape covers it.
	it.each([
		["off", true],
		["eval", false],
	] as const)(
		"rejects a task call's model before dispatch while task.perCallModel is %s (batch: %p)",
		async (mode, batch) => {
			const spawns = captureSpawns();
			const tool = await taskTool({ "task.batch": batch, "task.perCallModel": mode });
			// A role alias is not an exact selector, but the disabled gate is what the caller must hear first.
			const work = { task: "Do work", solutionSpace: "c", model: "@smol" };
			// Through shared argument validation, as a model's tool call arrives: `model` must reach preflight in both shapes.
			const args = validateAgentToolArguments(tool as unknown as AgentTool, {
				type: "toolCall",
				id: "task-model",
				name: tool.name,
				arguments: batch ? { context: "Shared context", tasks: [work] } : work,
			});

			const result = await tool.execute("task-model", args as TaskParams);

			expect(firstText(result)).toMatch(/per-call model is disabled/i);
			expect(result.isError).toBe(true);
			expect(spawns).toHaveLength(0);
		},
	);
});

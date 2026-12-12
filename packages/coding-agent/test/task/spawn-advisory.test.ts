import { describe, expect, it, vi } from "bun:test";
import { buildSpecializationAdvisory, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

// Contract: the task tool appends an advisory (never a rejection) steering the
// spawner toward more specific agent types when one call resolves ≥2 items to
// a generic `task`/`quick_task` worker and the spawner still holds spawn
// capacity (DepthCapacity). It is gated on depth so a leaf at max recursion is
// never nagged, and a lone generic spawn is never flagged.

describe("buildSpecializationAdvisory", () => {
	it.each([
		{ agents: ["task", "task"], capacity: false },
		{ agents: ["task"], capacity: true },
		{ agents: ["reviewer", "scout"], capacity: true },
		{ agents: ["reviewer", "explore"], capacity: true },
		{ agents: ["task", "scout"], capacity: true },
		{ agents: ["task", "explore"], capacity: true },
	])("stays silent for $agents (spawn capacity: $capacity)", ({ agents, capacity }) => {
		expect(buildSpecializationAdvisory([...agents], capacity)).toBeUndefined();
	});

	// Fork accepts legacy role-bearing task calls and retains quick_task as the
	// generic worker tier; the agent-centric upstream advisory remains additive.
	it("treats a whitespace-only legacy role as absent and nudges", () => {
		expect(buildSpecializationAdvisory("quick_task", [{ role: "   " }], true)).toBeDefined();
	});

	it("counts quick_task as generic alongside task", () => {
		expect(buildSpecializationAdvisory(["quick_task", "task"], true)).toContain(
			"2 generic workers (`quick_task`, `task`)",
		);
	});
});

describe("task tool spawn advisory", () => {
	useJobManagers();

	it.each([
		{ suppress: false, scoutDisabled: false },
		{ suppress: false, scoutDisabled: true },
		{ suppress: true, scoutDisabled: false },
	])("gates advice (suppressed=$suppress, scout disabled=$scoutDisabled)", async ({ suppress, scoutDisabled }) => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async ({ id }) => taskResult(id));
		const tool = await TaskTool.create(
			taskSession(
				{
					"task.isolation.enabled": false,
					"task.batch": true,
					...(scoutDisabled ? { "task.disabledAgents": ["scout"] } : {}),
				},
				{ suppressSpawnAdvisory: suppress },
			),
		);
		const result = await tool.execute("tc", {
			context: "shared background",
			tasks: [
				{ name: "First", task: "Do one thing" },
				{ name: "Second", task: "Do another thing" },
			],
		});
		const text = taskText(result);
		if (suppress || scoutDisabled) expect(text).not.toContain('`agent: "scout"`');
		else expect(text).toContain('`agent: "scout"`');
		if (scoutDisabled) expect(text).not.toContain("scout");
	});
});

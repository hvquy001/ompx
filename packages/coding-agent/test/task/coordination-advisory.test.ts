import { describe, expect, it } from "bun:test";
import { buildCoordinationAdvisory, composeSpawnAdvisory } from "@oh-my-pi/pi-coding-agent/task";
import type { TaskItem } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { prompt } from "@oh-my-pi/pi-utils";
import subagentSystemPromptTemplate from "../../src/prompts/system/subagent-system-prompt.md" with { type: "text" };

const item: TaskItem = { task: "do the thing" };

describe("buildCoordinationAdvisory", () => {
	it.each([
		[[item, item], true, true, true],
		[[item], true, true, false], // a single spawn
		[[item, item], true, false, false], // messaging unavailable
		[[item, item], false, true, false], // no spawn capacity
	])("advises for %p items (capacity=%p, messaging=%p): %p", (items, capacity, messaging, advises) => {
		expect(buildCoordinationAdvisory(items, capacity, messaging) !== undefined).toBe(advises);
	});
});

describe("subagent COOP irc guidance", () => {
	it("restricts peer messages to blockers and documents the per-file edit lock when peers are present", () => {
		const out = prompt.render(subagentSystemPromptTemplate, {
			agent: "Base worker.",
			ircPeers: [{ id: "Sib", displayName: "task", kind: "sub", status: "running" }],
			ircSelfId: "Self",
		});
		expect(out).toContain('NEVER send FYI, progress, or "editing <file>" announcements.');
		expect(out).toContain("same-file `edit`/`write` calls");
	});
});
// Contract: TaskTool.execute composes the specialization nudge with the
// coordination suggestion, gating the latter to the async path (sync siblings
// have already finished). composeSpawnAdvisory is the seam that decision flows
// through, so the gating is pinned here rather than only inside the builders.
describe("composeSpawnAdvisory", () => {
	const fanout = { agents: ["task", "task"], items: [item, item], depthCapacity: true };

	it("adds peer coordination only while siblings still run asynchronously", () => {
		const noMessaging = composeSpawnAdvisory({ ...fanout, ircEnabled: false, willRunAsync: true });
		expect(noMessaging).toBeDefined();
		expect(composeSpawnAdvisory({ ...fanout, ircEnabled: true, willRunAsync: false })).toEqual(noMessaging);
		expect(composeSpawnAdvisory({ ...fanout, ircEnabled: true, willRunAsync: true })).not.toEqual(noMessaging);
	});

	it("returns no advisory for a single specialist or exhausted spawn capacity", () => {
		const live = { ircEnabled: true, willRunAsync: true };
		expect(
			composeSpawnAdvisory({ agents: ["reviewer"], items: [item], depthCapacity: true, ...live }),
		).toBeUndefined();
		expect(composeSpawnAdvisory({ ...fanout, depthCapacity: false, ...live })).toBeUndefined();
	});
});

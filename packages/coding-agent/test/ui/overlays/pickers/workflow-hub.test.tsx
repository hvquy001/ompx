/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { WorkflowHub } from "../../../../src/ui/overlays/pickers/workflow-hub";
import type { WorkflowRunRecord } from "../../../../src/workflow/run-registry";
import { keyFromRaw } from "../harness";

function makeRun(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
	return {
		runId: "run-active",
		name: "Deploy preview",
		status: "running",
		startedAt: Date.now() - 2_000,
		phases: [{ title: "Implement", startedAt: Date.now() - 1_000 }],
		logs: [],
		agents: [
			{
				id: "agent-first",
				label: "Implementer",
				state: "running",
				model: "task-model",
				tokensIn: 120,
				tokensOut: 80,
				durationMs: 1_000,
				sessionFile: "/t/run-active/agent-first.jsonl",
				updatedAt: Date.now(),
			},
			{
				id: "agent-second",
				label: "Reviewer",
				state: "done",
				model: "review-model",
				tokensIn: 50,
				tokensOut: 25,
				durationMs: 500,
				sessionFile: "/t/run-active/agent-second.jsonl",
				updatedAt: Date.now(),
			},
		],
		lastFrameAt: Date.now(),
		...overrides,
	};
}

interface Harness {
	readonly root: UiNode;
	readonly opened: [string, string | undefined][];
	readonly closed: () => number;
	readonly refresh: () => void;
	readonly press: (raw: string) => boolean;
	readonly painted: (width?: number, rows?: number) => string;
}

/** Mount the hub over `runs()` (read again on every refresh), run `check`, dispose. */
function withHub(runs: () => WorkflowRunRecord[], check: (hub: Harness) => void): void {
	createRoot(dispose => {
		try {
			const opened: [string, string | undefined][] = [];
			let closes = 0;
			const bump = signal(0);
			const [root] = resolveChildren(
				<WorkflowHub
					registry={{ list: runs }}
					openTranscript={(id, file) => void opened.push([id, file])}
					close={() => void closes++}
					refresh={bump}
				/>,
			)();
			if (!root) throw new Error("missing workflow hub");
			const env = staticEnvironment(currentTheme());
			check({
				root,
				opened,
				closed: () => closes,
				refresh: () => bump.set(bump() + 1),
				press: raw => bubbleKey([root], keyFromRaw(raw)),
				painted: (width = 120) =>
					paintNode(env, root, width)
						.rows.map(row => Bun.stripANSI(row))
						.join("\n"),
			});
		} finally {
			dispose();
		}
	});
}

test("renders run, phase, and agent rows from in-session registry records", () => {
	const completed = makeRun({
		runId: "run-complete",
		name: "Release notes",
		status: "completed",
		endedAt: Date.now(),
		phases: [{ title: "Publish", startedAt: Date.now() - 500 }],
		agents: [],
	});
	withHub(
		() => [makeRun(), completed],
		hub => {
			const output = hub.painted();

			expect(output).toContain("Deploy preview");
			expect(output).toContain("phase: Implement");
			expect(output).toContain("Implementer");
			expect(output).toContain("Release notes");
			expect(output).toContain("phase: Publish");
		},
	);
});

test("moves only among agent rows and opens the selected transcript", () => {
	withHub(
		() => [makeRun(), makeRun({ runId: "run-complete", agents: [] })],
		hub => {
			hub.press("j");
			hub.press("\r");
			hub.press("k");
			hub.press("\r");
			// Past either end the selection stays on an agent row.
			hub.press("k");
			hub.press("\r");

			expect(hub.opened).toEqual([
				["agent-second", "/t/run-active/agent-second.jsonl"],
				["agent-first", "/t/run-active/agent-first.jsonl"],
				["agent-first", "/t/run-active/agent-first.jsonl"],
			]);
		},
	);
});

test("renders emitted start and error states with their state words", () => {
	withHub(
		() => [
			makeRun({
				agents: [
					{ id: "agent-start", label: "Runner", state: "start", updatedAt: Date.now() },
					{ id: "agent-error", label: "Failer", state: "error", updatedAt: Date.now() },
				],
			}),
		],
		hub => {
			const output = hub.painted();

			expect(output).toContain("start");
			expect(output).toContain("error");
		},
	);
});

test("keeps long lists reachable: the last agent shows after selecting down to it", () => {
	const agents = Array.from({ length: 40 }, (_, index) => ({
		id: `agent-${index}`,
		label: `Agent ${index}`,
		state: "running",
		updatedAt: Date.now(),
	}));
	withHub(
		() => [makeRun({ agents })],
		hub => {
			for (let index = 0; index < 39; index++) hub.press("j");

			expect(hub.painted()).toContain("Agent 39");
		},
	);
});

test("restores the prior agent selection after an empty filtered result", () => {
	const run = makeRun();
	let visible: WorkflowRunRecord[] = [run];
	withHub(
		() => visible,
		hub => {
			hub.press("j");
			visible = [];
			hub.refresh();
			hub.press("j");
			visible = [run];
			hub.refresh();
			hub.press("\r");

			expect(hub.opened).toEqual([["agent-second", "/t/run-active/agent-second.jsonl"]]);
		},
	);
});

test("closes on Escape, Left and the empty state names itself", () => {
	withHub(
		() => [],
		hub => {
			expect(hub.painted()).toContain("No workflow runs in this session.");
			expect(hub.press("\u001B")).toBe(true);
			expect(hub.press("\u001B[D")).toBe(true);
			expect(hub.closed()).toBe(2);
		},
	);
});

test("strips control bytes from agent labels", () => {
	withHub(
		() => [
			makeRun({
				agents: [{ id: "agent-esc", label: "Bad\x1b[2J\u0007label", state: "running", updatedAt: Date.now() }],
			}),
		],
		hub => {
			const output = hub.painted();

			expect(output).toContain("Badlabel");
			expect(output).not.toContain("\x1b");
			expect(output).not.toContain("\u0007");
		},
	);
});

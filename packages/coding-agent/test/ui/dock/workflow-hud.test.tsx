/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it, test } from "bun:test";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { WorkflowHud, type WorkflowHudRegistry } from "../../../src/ui/dock/workflow-hud";
import { type WorkflowRunRecord, WorkflowRunRegistry } from "../../../src/workflow/run-registry";

/** The HUD painted at `width`, escapes stripped, one string. */
function paint(registry: WorkflowHudRegistry, width = 120): string {
	return createRoot(dispose => {
		try {
			const [root] = resolveChildren(
				<col>
					<WorkflowHud registry={registry} />
				</col>,
			)();
			if (!root) throw new Error("missing HUD host");
			return paintNode(staticEnvironment(currentTheme()), root, width)
				.rows.map(row => Bun.stripANSI(row))
				.join("\n")
				.trim();
		} finally {
			dispose();
		}
	});
}

test("renders active run and non-terminal agent rows", () => {
	const registry = new WorkflowRunRegistry();
	registry.ingest({ kind: "phase", runId: "workflow-abcdefghijkl", index: 0, title: "Build\tHUD" });
	registry.ingest({
		kind: "agent",
		runId: "workflow-abcdefghijkl",
		index: 0,
		label: "Render\tworker",
		agentId: "agent-1",
		state: "start",
		model: "test-model",
		progress: { inputTokens: 12, outputTokens: 3, toolCount: 0, durationMs: 1000 } as never,
	});

	const output = paint(registry);

	expect(output).toContain("Workflows");
	expect(output).toContain("workflow-abc");
	expect(output).toContain("Build");
	expect(output).toContain("Render");
	expect(output).not.toContain("\t");
	expect(output).toContain("test-model");
	expect(output).toContain("in 12 / out 3");
});

test("reflects updated agent state and token counts", () => {
	const registry = new WorkflowRunRegistry();
	for (const progress of [
		{ inputTokens: 1, outputTokens: 2, toolCount: 0, durationMs: 100 },
		{ inputTokens: 20, outputTokens: 30, toolCount: 1, durationMs: 2000 },
	]) {
		registry.ingest({
			kind: "agent",
			runId: "run-1",
			index: 0,
			label: "Worker",
			agentId: "agent-1",
			state: "start",
			progress: progress as never,
		});
	}

	const output = paint(registry);

	expect(output).toContain("Worker");
	expect(output).toContain("running");
	expect(output).toContain("in 20 / out 30");
});

test("follows the registry when `refresh` changes", () => {
	createRoot(dispose => {
		try {
			const registry = new WorkflowRunRegistry();
			const refresh = signal(0);
			const [root] = resolveChildren(
				<col>
					<WorkflowHud registry={registry} refresh={refresh} />
				</col>,
			)();
			if (!root) throw new Error("missing HUD host");
			const env = staticEnvironment(currentTheme());
			const painted = (): string =>
				paintNode(env, root, 120)
					.rows.map(row => Bun.stripANSI(row))
					.join("\n");

			expect(painted()).not.toContain("Workflows");
			registry.ingest({ kind: "phase", runId: "run-live", index: 0, title: "Scan" });
			refresh.set(1);
			expect(painted()).toContain("Workflows");
			expect(painted()).toContain("phase: Scan");
			registry.ingest({ kind: "done", runId: "run-live", ok: true });
			refresh.set(2);
			expect(painted()).not.toContain("Workflows");
		} finally {
			dispose();
		}
	});
});

test("renders no rows after a terminal workflow frame", () => {
	const registry = new WorkflowRunRegistry();
	registry.ingest({ kind: "phase", runId: "run-1", index: 0, title: "Run" });
	registry.ingest({ kind: "done", runId: "run-1", ok: true });

	expect(paint(registry)).toEqual("");
});

test("renders a failed terminal workflow header as failed instead of running", () => {
	const registry = new WorkflowRunRegistry();
	registry.ingest({
		kind: "agent",
		runId: "terminal",
		index: 0,
		label: "Failed worker",
		agentId: "terminal-failed-agent",
		state: "error",
		error: "quota exceeded",
	});
	registry.ingest({ kind: "done", runId: "terminal", ok: false });
	const symbols = currentTheme().symbols;

	const header = paint(registry)
		.split("\n")
		.find(line => line.includes("terminal"));

	expect(header).toContain(symbols.symbol("status.error"));
	expect(header).not.toContain(symbols.symbol("status.running"));
});

test("stops a failed workflow duration at its completion time", () => {
	const now = Date.now();
	const registry: WorkflowHudRegistry = {
		list: (): WorkflowRunRecord[] => [
			{
				runId: "terminal-duration",
				status: "failed",
				startedAt: now - 5_000,
				endedAt: now - 2_000,
				phases: [],
				logs: [],
				agents: [],
				lastFrameAt: now - 2_000,
			},
		],
	};

	const header = paint(registry)
		.split("\n")
		.find(line => line.includes("terminal-dur"));

	expect(header).toContain("3.0s");
});

test("hides a completed workflow despite a historical failed agent", () => {
	const registry = new WorkflowRunRegistry();
	registry.ingest({
		kind: "agent",
		runId: "run-recovered-error",
		index: 0,
		label: "Recovered worker",
		agentId: "agent-recovered-error",
		state: "error",
		error: "transient failure",
	});
	registry.ingest({ kind: "done", runId: "run-recovered-error", ok: true });

	expect(paint(registry)).toEqual("");
});

test("renders failed emitted agents with their sanitized error message inside the terminal width", () => {
	const label = "Wide\t界".repeat(20);
	const registry = new WorkflowRunRegistry();
	registry.ingest({
		kind: "agent",
		runId: "run-error",
		index: 0,
		label,
		agentId: "agent-error",
		state: "error",
		error: "quota\texceeded",
	});
	registry.ingest({ kind: "done", runId: "run-error", ok: false });
	const failed = currentTheme().symbols.symbol("status.error");

	const output = paint(registry, 80);

	expect(output).toContain("Wide 界");
	expect(output).not.toContain("Wide 界".repeat(20));
	expect(output).toContain(`${failed} failed`);
	expect(output).toContain("Error: quota exceeded");
	expect(output).not.toContain("\t");
	for (const line of output.split("\n")) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
});

it("removes terminal control bytes from failed agent errors while retaining the failure text", () => {
	const registry = new WorkflowRunRegistry();
	registry.ingest({
		kind: "agent",
		runId: "run-escape-error",
		index: 0,
		label: "Worker",
		agentId: "agent-escape-error",
		state: "error",
		error: "\x1b[2Jquota exceeded\u0007",
	});

	const output = paint(registry);

	expect(output).toContain("quota exceeded");
	expect(output).not.toContain("\x1b");
	expect(output).not.toContain("\u0007");
});

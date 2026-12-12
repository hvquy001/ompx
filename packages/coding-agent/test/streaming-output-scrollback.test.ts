import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isUiNode, signal } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { AgentProgress, TaskToolDetails } from "../src/task/types";
import { Transcript, type TranscriptBlock } from "../src/ui/shell/transcript";
import "../src/ui/styles/tools";
import "../src/ui/tools";
import { AssistantMessageBlock } from "../src/ui/transcript/messages/assistant-message";
import { ToolBlock, ToolCall, type ToolCallResult } from "../src/ui/transcript/tool-block";

let theme: Theme;
beforeAll(() => {
	theme = loadThemeSync("dark");
});

// Long, path-like output that wraps at the box's inner width — the case that
// made a fixed 10-line preview overflow the viewport once committed.
function longLines(count: number): string {
	return Array.from(
		{ length: count },
		(_, i) => `out-line-${i} ${"=".repeat(60)} https://example.com/very/long/path/segment/${i}`,
	).join("\n");
}

/** A terminal of `columns`×`rows` drawing a transcript above a `dockRows`-row footer (the input editor and status). */
class Rig {
	readonly transcript = new Transcript();
	readonly term: TestTerminal;
	readonly #calls: ToolCall[] = [];

	constructor(columns: number, rows: number, dockRows = 0, capabilities?: { multiplexer: "tmux" }) {
		const { transcript } = this;
		const dock = Array.from({ length: dockRows }, (_, i) => `editor-${i}`);
		this.term = createTestTerminal(
			() => ({
				main: transcript.nodes,
				...(dockRows > 0 ? { dock: jsx("rows", { role: "text", lines: dock }) } : {}),
			}),
			{ columns, rows, theme, separator: transcript.separator, ...(capabilities ? { capabilities } : {}) },
		);
		const { backend } = this.term;
		let replays = 0;
		transcript.attach({
			retired: node => backend.retired(node),
			contentInHistory: node => backend.contentInHistory(node),
			replayHistory: () => replays++,
			redescribe: () => {},
			renew: () => {},
		});
	}

	/** A block of fixed rows that is already final: it may retire into scrollback. */
	settled(lines: string[]): TranscriptBlock {
		const block = this.live(lines);
		this.transcript.settle(block);
		return block;
	}

	/** A block of fixed rows that is still live (a parallel tool still running): it pins what is behind it. */
	live(lines: string[]): TranscriptBlock {
		return this.transcript.append(() => jsx("rows", { role: "text", lines }));
	}

	tool(call: ToolCall): TranscriptBlock {
		this.#calls.push(call);
		return this.transcript.append(() => ToolBlock({ call }));
	}

	assistant(model: Parameters<typeof AssistantMessageBlock>[0]["model"]): TranscriptBlock {
		return this.transcript.append(() => AssistantMessageBlock({ model }));
	}

	/** Paint one animation frame. */
	frame(ms = 80): void {
		this.term.tick(ms);
	}

	/** Everything the terminal holds, scrollback first: what a user scrolling back would read. */
	scroll(): string[] {
		return [...this.term.history(), ...this.term.screen()].map(row => stripEscapes(row).trimEnd());
	}

	dispose(): void {
		for (const call of this.#calls) call.seal();
		this.transcript.attach(undefined);
		this.transcript.clear();
		this.term.dispose();
	}
}

let rig: Rig | undefined;
afterEach(() => {
	rig?.dispose();
	rig = undefined;
});

function makeAssistantMessage(content: AssistantMessage["content"], output = 0): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: output,
			reasoningTokens: output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function streamingPrefixes(text: string, step: number): string[] {
	const prefixes: string[] = [];
	for (let end = Math.min(step, text.length); end < text.length; end += step) {
		prefixes.push(text.slice(0, end));
	}
	prefixes.push(text);
	return prefixes;
}

/** A started tool call: arguments complete and running. */
function startedCall(id: string, name: string, args: unknown): ToolCall {
	const call = new ToolCall({ id, name, args });
	call.setArgsComplete();
	call.setExecutionStarted();
	return call;
}

/** A streaming assistant reply: the host moves the three signals as deltas arrive. */
function streamingAssistant(target: Rig) {
	const message = signal<AssistantMessage | undefined>(undefined);
	const transient = signal(true);
	const finalized = signal(false);
	const block = target.assistant({ message, transient, finalized, hideThinking: false, expandThinking: true });
	return {
		block,
		delta(content: AssistantMessage["content"]): void {
			message.set(makeAssistantMessage(content));
			transient.set(true);
			target.frame();
		},
		finish(content: AssistantMessage["content"]): void {
			message.set(makeAssistantMessage(content));
			transient.set(false);
			finalized.set(true);
			target.transcript.settle(block);
			target.frame();
			target.frame();
		},
	};
}

function evalResult(output: string, status: "running" | "complete"): ToolCallResult {
	return {
		content: [{ type: "text", text: output }],
		details: {
			language: "js",
			languages: ["js"],
			cells: [
				{
					index: 0,
					code: "for (const line of probeLines) console.log(line);",
					language: "js",
					output,
					status,
				},
			],
		},
		isError: false,
	};
}

/**
 * Six running designer agents at `tick`, shaped as a detached (async-running)
 * task snapshot. Rows carry the time-derived fields the real executor sets —
 * a current-tool start (elapsed suffix) and one retry countdown — so the
 * regression also covers clock-derived byte drift.
 */
function detachedTaskDetails(tick: number): TaskToolDetails {
	const now = Date.now();
	const progress: AgentProgress[] = Array.from({ length: 6 }, (_, index) => ({
		index,
		id: `Task${index + 1}`,
		agent: "designer",
		agentSource: "bundled",
		status: "running",
		task: `Design concept ${index + 1}`,
		assignment: `Design concept ${index + 1}`,
		description: `Concept ${index + 1}, update ${tick}`,
		currentTool: tick % 2 === 0 ? "read" : "hub",
		currentToolStartMs: now - 20_000,
		lastIntent: `progress ${tick}`,
		recentTools: [],
		recentOutput: [],
		toolCount: tick,
		requests: tick,
		tokens: tick * 100,
		inputTokens: tick * 60,
		outputTokens: tick * 40,
		cost: tick / 100,
		durationMs: tick * 100,
		retryState:
			index === 5
				? {
						attempt: 1,
						maxAttempts: 5,
						delayMs: 120_000,
						errorMessage: "429 rate limited",
						startedAtMs: now,
						rateLimited: true,
					}
				: undefined,
	}));
	return {
		projectAgentsDir: null,
		results: [],
		totalDurationMs: tick * 100,
		progress,
		async: { state: "running", jobId: "Task1", type: "task" },
	};
}

/** The finished form of {@link detachedTaskDetails}: results replace the progress rows. */
function settledTaskDetails(tick: number, async: TaskToolDetails["async"]): TaskToolDetails {
	const details = detachedTaskDetails(tick);
	if (async) details.async = async;
	else delete details.async;
	details.progress = [];
	details.results = Array.from({ length: 6 }, (_, index) => ({
		index,
		id: `Task${index + 1}`,
		agent: "designer",
		agentSource: "bundled" as const,
		task: `Design concept ${index + 1}`,
		assignment: `Design concept ${index + 1}`,
		description: `Concept ${index + 1}`,
		exitCode: 0,
		output: `concept ${index + 1} shipped`,
		stderr: "",
		truncated: false,
		durationMs: 1000 + index,
		tokens: 1200,
		requests: 12,
	}));
	return details;
}

const taskArgs = {
	context: Array.from({ length: 40 }, (_, index) => `context-line-${index}`).join("\n"),
	tasks: Array.from({ length: 6 }, (_, index) => ({
		name: `Task${index + 1}`,
		agent: "designer",
		task: `Design concept ${index + 1}`,
	})),
};

const count = (rows: readonly string[], needle: string | RegExp): number =>
	rows.filter(row => (typeof needle === "string" ? row.includes(needle) : needle.test(row))).length;

describe("streaming tool output never sprays duplicate scrollback banners", () => {
	test("bash: growing partial output under a live predecessor does not duplicate banners", () => {
		rig = new Rig(80, 14, 6);
		rig.settled(["user: run the build"]);
		rig.live(["assistant: still working in a parallel tool…"]);
		const bash = startedCall("bash-1", "bash", { command: "build.sh" });
		rig.tool(bash);
		rig.frame();
		for (let n = 1; n <= 40; n++) {
			bash.updateResult({ content: [{ type: "text", text: longLines(n) }], isError: false }, true);
			rig.frame();
		}
		// Pre-fix this re-committed a fresh snapshot per streamed frame (~30+).
		const scroll = rig.scroll();
		expect(count(scroll, /ctrl\+o/i)).toBeLessThanOrEqual(1);
		expect(count(scroll, "build.sh")).toBe(1);
		expect(count(scroll, "out-line-39 ")).toBe(1);
	});

	// The detached-task smear (user report): a background (`async.state ===
	// "running"`) task card reports settled so later turns can commit, but as
	// the transcript tail its head rows enter native scrollback the moment the
	// frame outgrows the viewport. Progress snapshots kept mutating those
	// committed rows, and every repair appended a fresh copy of the agent
	// one-liners below the stale one.
	test("task: detached progress never duplicates agent rows in scrollback", () => {
		rig = new Rig(100, 24, 6);
		const task = startedCall("task-1", "task", taskArgs);
		const block = rig.tool(task);
		rig.frame();
		for (let tick = 1; tick <= 12; tick++) {
			task.updateResult({ content: [{ type: "text", text: "running" }], details: detachedTaskDetails(tick) }, true);
			rig.frame();
		}

		// A later reply lands under the running card; the clock runs on (elapsed and retry
		// countdown suffixes drift) and the card rebuilds without images.
		rig.settled(Array.from({ length: 24 }, (_, i) => `reply-line-${i}`));
		rig.frame(90_000);
		task.setShowImages(false);
		rig.frame();

		// Settlement replaces the single mutable card in place.
		task.updateResult(
			{
				content: [{ type: "text", text: "done" }],
				details: settledTaskDetails(13, { state: "completed", jobId: "Task1", type: "task" }),
			},
			false,
		);
		task.seal();
		rig.transcript.settle(block);
		rig.frame();
		rig.frame();

		const buffer = rig.scroll();
		// The launch brief is append-only content: it belongs in history, once.
		expect(count(buffer, "context-line-0")).toBe(1);
		// Each agent one-liner appears at most once across history + viewport — no stale generations stacked.
		for (let index = 1; index <= 6; index++) {
			expect(count(buffer, `Task${index}`)).toBeLessThanOrEqual(1);
		}
		expect(count(buffer, /retrying 1\/5/)).toBeLessThanOrEqual(1);
		expect(count(buffer, "shipped")).toBeLessThanOrEqual(6);
	});

	// A blocking (foreground) task call is a self-replacing dashboard: its
	// progress rows rewrite in place, so none of them may be recorded as
	// frozen scrollback snapshots mid-run. Only the settled result commits.
	test("task: blocking progress taller than the viewport records only the final frame", () => {
		rig = new Rig(100, 24, 6);
		const task = startedCall("task-2", "task", taskArgs);
		const block = rig.tool(task);
		rig.frame();
		for (let tick = 1; tick <= 12; tick++) {
			const details = detachedTaskDetails(tick);
			delete details.async; // blocking call: no async job attached
			task.updateResult({ content: [{ type: "text", text: "running" }], details }, true);
			rig.frame();
		}

		const midRun = rig.scroll();
		for (let index = 1; index <= 6; index++) {
			expect(count(midRun, `Task${index}`)).toBeLessThanOrEqual(1);
		}

		// Settle: results replace the progress rows and commit exactly once.
		task.updateResult(
			{ content: [{ type: "text", text: "done" }], details: settledTaskDetails(12, undefined) },
			false,
		);
		task.seal();
		rig.transcript.settle(block);
		rig.frame();
		rig.frame();

		const settled = rig.scroll();
		expect(count(settled, "context-line-0")).toBe(1);
		for (let index = 1; index <= 6; index++) {
			expect(count(settled, `Task${index}`)).toBeLessThanOrEqual(1);
		}
	});

	test("eval: collapsed cell output stays within the viewport budget", () => {
		const rows = 18;
		const call = startedCall("eval-1", "eval", { code: "run()", language: "js" });
		call.updateResult(
			{
				content: [{ type: "text", text: "" }],
				details: {
					cells: [{ index: 0, code: "run()", language: "js", output: longLines(60), status: "running" }],
				},
				isError: false,
			},
			true,
		);
		const node = ToolBlock({ call });
		if (!isUiNode(node)) throw new Error("ToolBlock must build one node");
		try {
			const lines = paintNode(staticEnvironment(theme), node, 80).rows.map(row => stripEscapes(row));
			// The collapsed cell fits the viewport budget: code and output are each capped.
			// Pre-fix the long output wrapped into ~2x its line count and blew past this.
			expect(lines.length).toBeLessThanOrEqual(rows);
			expect(lines.join("\n")).toMatch(/Expand/i);
		} finally {
			call.seal();
			call.dispose();
		}
	});

	test("hidden todo snapshot does not clip settled rows from a later streaming response", () => {
		rig = new Rig(60, 8, 4);
		rig.settled(["user: run the plan"]);

		const todo = new ToolCall({ id: "todo-1", name: "todo", args: { op: "init" } });
		todo.setActivityVisible(false);
		todo.updateResult(
			{
				content: [{ type: "text", text: "" }],
				details: {
					phases: [{ name: "Workflow", tasks: [{ content: "Stream the response", status: "in_progress" }] }],
					storage: "session",
				},
			},
			false,
		);
		const todoBlock = rig.tool(todo);
		todo.seal();
		rig.transcript.settle(todoBlock);

		const assistant = streamingAssistant(rig);
		const text = Array.from(
			{ length: 30 },
			(_, index) => `stream-row-${index} with stable content that must remain in terminal history.`,
		).join("\n\n");
		for (const partialText of streamingPrefixes(text, 300)) {
			assistant.delta([{ type: "text", text: partialText }]);
		}

		expect(rig.scroll().some(row => row.includes("stream-row-0 "))).toBe(true);
	});

	const thinking = Array.from(
		{ length: 6 },
		(_, i) => `Thinking paragraph ${i} streaming with plenty of words to wrap here.`,
	).join("\n\n");
	const answer = Array.from(
		{ length: 10 },
		(_, i) => `Answer paragraph ${i} with enough content to occupy a full row or two.`,
	).join("\n\n");

	// Finished answer text retires mid-turn: a long reply no longer clips its own
	// beginning while the turn is still streaming.
	test("streams live answer rows into native scrollback before finalize", () => {
		rig = new Rig(60, 8);
		const assistant = streamingAssistant(rig);
		for (const partialText of streamingPrefixes(answer, 300)) {
			assistant.delta([{ type: "text", text: partialText }]);
		}
		expect(rig.scroll().some(row => row.includes("Answer paragraph 0 "))).toBe(true);

		assistant.finish([{ type: "text", text: answer }]);
		expect(count(rig.scroll(), "Answer paragraph 0 ")).toBe(1);
	});

	test("thinking then answer: every row reaches scrollback exactly once after finalize", () => {
		rig = new Rig(60, 8);
		const assistant = streamingAssistant(rig);
		for (const partialThinking of streamingPrefixes(thinking, 300)) {
			assistant.delta([{ type: "thinking", thinking: partialThinking }]);
		}
		for (const partialText of streamingPrefixes(answer, 300)) {
			assistant.delta([
				{ type: "thinking", thinking },
				{ type: "text", text: partialText },
			]);
		}
		assistant.finish([
			{ type: "thinking", thinking },
			{ type: "text", text: answer },
		]);

		const final = rig.scroll();
		expect(count(final, "Thinking paragraph 0")).toBe(1);
		expect(count(final, "Answer paragraph 0 ")).toBe(1);
		expect(count(final, "Answer paragraph 9 ")).toBe(1);
	});

	// Fork behavior (upstream #11276) not met by the TSP engine yet: with a thinking block ahead of
	// the answer, nothing reaches terminal history mid-stream and the rows scrolled off the viewport
	// top are unreadable until the block settles. Flips to a failure once the engine retires them.
	test.failing("thinking then answer: rows scrolled off the viewport reach scrollback before finalize", () => {
		rig = new Rig(60, 8);
		const assistant = streamingAssistant(rig);
		for (const partialThinking of streamingPrefixes(thinking, 300)) {
			assistant.delta([{ type: "thinking", thinking: partialThinking }]);
		}
		for (const partialText of streamingPrefixes(answer, 300)) {
			assistant.delta([
				{ type: "thinking", thinking },
				{ type: "text", text: partialText },
			]);
		}
		const midStream = rig.scroll();
		expect(midStream.some(row => row.includes("Thinking paragraph 0"))).toBe(true);
		expect(midStream.some(row => row.includes("Answer paragraph 0 "))).toBe(true);
	});

	test("finalizes a width-growing streamed table exactly once", () => {
		rig = new Rig(80, 8);
		const assistant = streamingAssistant(rig);

		const entries = [
			"alpha",
			"beta-entry",
			"gamma-component",
			"delta-module",
			"epsilon-adapter",
			"zeta-runner",
			"eta-service",
			"theta-provider",
			"iota-component-with-later-width-growth",
			"kappa-component-with-later-width-growth",
		];
		const markers = entries.map((_, index) => `R${index.toString().padStart(3, "0")}`);
		const table = (rowCount: number): string =>
			[
				"| Entry | Col A | Col B | Col C | Col D |",
				"| --- | --- | --- | --- | --- |",
				...entries.slice(0, rowCount).map((entry, index) => `| ${entry} | - | ${markers[index]} | - | - |`),
			].join("\n");

		for (let rowCount = 1; rowCount <= entries.length; rowCount++) {
			assistant.delta([{ type: "text", text: table(rowCount) }]);
		}
		assistant.finish([{ type: "text", text: table(entries.length) }]);

		const finalRows = rig.scroll();
		expect(count(finalRows, "Entry")).toBe(1);
		expect(markers.map(marker => count(finalRows, marker))).toEqual(markers.map(() => 1));
	});

	test("expanded live eval output records painted rows without spraying after settle", () => {
		rig = new Rig(60, 8);
		const call = startedCall("eval-2", "eval", { code: "probeLines.forEach(console.log)", language: "js" });
		const block = rig.tool(call);
		rig.frame();

		const probeLines = Array.from({ length: 30 }, (_, i) => `probe-line-${i}`);
		const output = probeLines.join("\n");

		call.updateResult(evalResult(output, "running"), true);
		call.setExpanded(true);
		for (let i = 0; i < 3; i++) rig.frame();

		// A running card repaints in place: its head rows are not in scrollback yet.
		expect(count(rig.scroll(), "probe-line-0")).toBe(0);

		call.updateResult(evalResult(output, "complete"), false);
		call.seal();
		rig.transcript.settle(block);
		for (let i = 0; i < 2; i++) rig.frame();

		const settledRows = rig.scroll();
		for (const line of probeLines) {
			expect(settledRows.some(row => row.includes(line))).toBe(true);
		}
		const settledTape = settledRows.join("\n");

		for (let i = 0; i < 2; i++) rig.frame();

		const repeatedRows = rig.scroll();
		expect(repeatedRows).toHaveLength(settledRows.length);
		expect(repeatedRows.join("\n")).toBe(settledTape);
	});

	test("tmux height growth preserves finalized history above a live response", () => {
		rig = new Rig(40, 10, 2, { multiplexer: "tmux" });
		rig.settled(Array.from({ length: 30 }, (_, index) => `history-${index}`));
		rig.live(Array.from({ length: 20 }, (_, index) => `live-${index}`));
		rig.frame();
		const history = rig.term.history();
		expect(history.map(row => stripEscapes(row).trimEnd())).toContain("history-0");
		expect(rig.term.screen().some(row => row.includes("history-"))).toBe(false);

		rig.term.resize(80, 60);
		rig.frame();

		// Finalized rows stay in scrollback exactly once (no erase-and-replay, no copy pulled back into the
		// viewport); the live response keeps drawing below them.
		const scroll = rig.scroll();
		expect(count(scroll, "history-0")).toBe(1);
		expect(count(scroll, "history-29")).toBe(1);
		expect(rig.term.history()).toBe(history);
		expect(rig.term.screen().some(row => row === "live-19")).toBe(true);

		rig.frame();
		expect(count(rig.scroll(), "history-0")).toBe(1);
		expect(rig.term.history()).toBe(history);
	});
});

/**
 * Race/lifecycle invariants for the AUTO compaction working row's streamed-token
 * counter, driven through the real `EventController` session-event dispatch so
 * the private `#handleAutoCompaction*` handlers run exactly as production wires
 * them.
 *
 * These defend three advisor-flagged hazards:
 *   1. No progress-after-end resurrection — a late throttled progress event that
 *      lands after `auto_compaction_end` must be an inert no-op (no row shown
 *      again, nothing left in the working slot).
 *   2. Retry re-entry leaves no leak — start -> end(willRetry) -> start -> end
 *      gives the second cycle a fresh counter (the first cycle's tokens never
 *      bleed into it) and leaves no row behind at the finish.
 *   3. Streaming-row guard released on ALL end variants — after
 *      `auto_compaction_end` (aborted / errorMessage / willRetry / normal
 *      result) the compaction row the `#ensureWorkingLoaderWhileStreaming` guard
 *      short-circuits on is gone, so a subsequent streaming event restores the
 *      turn's "Working…" row, and terminal progress (OSC 9;4) is turned off.
 *
 * The row itself (spinner, clock, bar) is native to `WorkingRow`; the fork's
 * contribution is the `~N tok` suffix on the live label, read here through
 * `workingMessage` exactly as a text terminal draws it.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgTerminalShowProgress } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { workingMessage } from "../src/ui/dock/working";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { sessionEvents, type SessionEvent, useControllerEnv } from "./helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => cfgTerminalShowProgress.set(settings, true));
afterEach(() => vi.useRealTimers());

function createHarness() {
	const streamState = { isStreaming: false };
	const setProgress = vi.fn((_active: boolean) => {});
	const events = sessionEvents();
	const ctx = createInteractiveModeContext({
		setTerminalProgress: setProgress,
		session: {
			subscribe: events.subscribe,
			get isStreaming() {
				return streamState.isStreaming;
			},
		},
	});
	const controller = new EventController(ctx);
	controller.subscribeToAgent();
	const send = async (event: AgentSessionEvent) => {
		events.emit(event);
		await controller.runSerialized(async () => {});
	};
	// The context fixture installs `vi.fn` for the working-row methods.
	const showWorking = ctx.showWorking as Mock<InteractiveModeContext["showWorking"]>;
	const ensureWorkingRow = ctx.ensureWorkingRow as Mock<InteractiveModeContext["ensureWorkingRow"]>;
	/** The line a text terminal draws for the compaction row most recently shown. */
	const rowLine = () => workingMessage(showWorking.mock.calls.at(-1)![1], Date.now(), key => key);
	return { ctx, controller, streamState, setProgress, send, showWorking, ensureWorkingRow, rowLine };
}

const START: SessionEvent<"auto_compaction_start"> = {
	type: "auto_compaction_start",
	reason: "overflow",
	action: "context-full",
};

function progressEvent(bytes: number, estTokens?: number): SessionEvent<"auto_compaction_progress"> {
	return { type: "auto_compaction_progress", action: "context-full", elapsedMs: 0, events: 1, bytes, estTokens };
}

function endEvent(overrides: Partial<SessionEvent<"auto_compaction_end">> = {}): SessionEvent<"auto_compaction_end"> {
	return {
		type: "auto_compaction_end",
		action: "context-full",
		result: undefined,
		aborted: false,
		willRetry: false,
		...overrides,
	};
}

// A `tool_execution_update` for a tool the controller is not tracking: it runs
// `#ensureWorkingLoaderWhileStreaming` at the top and then no-ops. The lightest
// public event that exercises the guard downstream.
const UNTRACKED_TOOL_UPDATE = {
	type: "tool_execution_update",
	toolCallId: "not-tracked",
	partialResult: { content: [], details: {} },
} as unknown as AgentSessionEvent;

describe("EventController auto-compaction progress lifecycle/races", () => {
	// Invariant 1.
	it("does not resurrect the row when a throttled progress event arrives AFTER end", async () => {
		const { ctx, send, showWorking } = createHarness();

		await send(START);
		expect(ctx.working).toBe("compaction");
		await send(progressEvent(400, 100));
		expect(ctx.working).toBe("compaction");

		await send(endEvent());
		expect(ctx.working).toBeUndefined();
		const showsBeforeLateProgress = showWorking.mock.calls.length;

		// LATE throttled progress after end: MUST be an inert no-op.
		await send(progressEvent(800, 200));

		expect(ctx.working).toBeUndefined(); // not resurrected
		expect(showWorking.mock.calls.length).toBe(showsBeforeLateProgress); // nothing shown again
	});

	// Invariant 2.
	it("starts a retry re-entry with a fresh counter and leaves no row behind", async () => {
		const { ctx, send, rowLine } = createHarness();

		await send(START);
		await send(progressEvent(400, 100));
		expect(rowLine()).toContain("~100 tok");

		// End of the first cycle with willRetry: the row must be gone.
		await send(endEvent({ willRetry: true }));
		expect(ctx.working).toBeUndefined();

		// Retry re-entry: a fresh row whose counter has not seen any bytes yet.
		await send(START);
		expect(ctx.working).toBe("compaction");
		expect(rowLine()).not.toContain("tok");
		await send(progressEvent(40, 10));
		expect(rowLine()).toContain("~10 tok");

		await send(endEvent());
		expect(ctx.working).toBeUndefined();
	});

	// Invariant 3 — table over every end variant.
	const exitVariants: { name: string; overrides: Partial<SessionEvent<"auto_compaction_end">> }[] = [
		{ name: "aborted", overrides: { aborted: true } },
		{ name: "errorMessage set", overrides: { errorMessage: "compaction failed" } },
		{ name: "willRetry", overrides: { willRetry: true } },
		{ name: "normal result", overrides: { result: {} as SessionEvent<"auto_compaction_end">["result"] } },
	];

	for (const variant of exitVariants) {
		it(`releases the streaming-row guard and turns terminal progress OFF on ${variant.name} exit`, async () => {
			const { ctx, streamState, setProgress, send, ensureWorkingRow } = createHarness();

			await send(START);
			expect(setProgress).toHaveBeenLastCalledWith(true);
			expect(ctx.working).toBe("compaction");

			await send(endEvent(variant.overrides));

			// Guard release: the compaction row `#ensureWorkingLoaderWhileStreaming`
			// short-circuits on is gone, and terminal progress is off.
			expect(ctx.working).toBeUndefined();
			expect(setProgress).toHaveBeenLastCalledWith(false);

			// Downstream proof: with the row gone, a later streaming event DOES
			// restore the turn's row. (End ran with isStreaming=false so nothing
			// restored it during the handler itself — this isolates the guard.)
			streamState.isStreaming = true;
			ensureWorkingRow.mockClear();
			await send(UNTRACKED_TOOL_UPDATE);
			expect(ensureWorkingRow).toHaveBeenCalledTimes(1);
			expect(ctx.working).toBe("turn");
		});
	}

	// Happy path — controller wiring (event -> counter) forwards the token
	// estimate, distinct from the isolated tracker test.
	it("forwards a bytes>0 progress to the row label and clears the row on end", async () => {
		const { ctx, send, rowLine } = createHarness();

		await send(START);
		expect(rowLine()).not.toContain("tok"); // no streamed payload yet

		await send(progressEvent(400, 100));
		expect(rowLine()).toContain("~100 tok"); // estTokens forwarded verbatim

		await send(endEvent({ result: {} as SessionEvent<"auto_compaction_end">["result"] }));
		expect(ctx.working).toBeUndefined();
	});
});

import { describe, expect, it, type Mock } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, type SessionEvent, useControllerEnv } from "../../helpers/ucodingagen14";

/**
 * Regression: auto-compaction (inline pre-prompt or mid-turn) and auto-retry
 * replace the turn's working row with their own. The turn's row must come back
 * once a prompt is still in flight, stay off when the session is idle, and the
 * transient row must offer the cancel key (there is no per-row Escape handler to
 * keep installed any more; the key travels on the row's spec).
 */
useControllerEnv();

function createHarness(options: { isStreaming: boolean }) {
	const ctx = createInteractiveModeContext({ session: { isStreaming: options.isStreaming } });
	const controller = new EventController(ctx);
	// The context fixture installs `vi.fn` for the working-row methods.
	const showWorking = ctx.showWorking as Mock<InteractiveModeContext["showWorking"]>;
	const ensureWorkingRow = ctx.ensureWorkingRow as Mock<InteractiveModeContext["ensureWorkingRow"]>;
	return { ctx, controller, showWorking, ensureWorkingRow };
}

const COMPACTION_START: SessionEvent<"auto_compaction_start"> = {
	type: "auto_compaction_start",
	reason: "requested",
	action: "context-full",
};
const COMPACTION_SKIPPED: SessionEvent<"auto_compaction_end"> = {
	type: "auto_compaction_end",
	action: "context-full",
	result: undefined,
	aborted: false,
	skipped: true,
	willRetry: false,
};
const RETRY_START: SessionEvent<"auto_retry_start"> = {
	type: "auto_retry_start",
	attempt: 1,
	maxAttempts: 3,
	delayMs: 1000,
	errorMessage: "overloaded",
};
const RETRY_SUCCEEDED: SessionEvent<"auto_retry_end"> = { type: "auto_retry_end", attempt: 1, success: true };

describe("EventController working row across compaction and retry", () => {
	it("replaces the turn's working row when auto-compaction starts", async () => {
		const { ctx, controller } = createHarness({ isStreaming: true });
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");

		await controller.handleEvent(COMPACTION_START);

		expect(ctx.working).toBe("compaction");
	});

	it("restores the turn's working row after compaction while a prompt is in flight", async () => {
		const { ctx, controller, ensureWorkingRow } = createHarness({ isStreaming: true });

		await controller.handleEvent(COMPACTION_SKIPPED);

		expect(ensureWorkingRow).toHaveBeenCalled();
		expect(ctx.working).toBe("turn");
	});

	it("leaves the working row off after compaction when the session is idle", async () => {
		const { ctx, controller, ensureWorkingRow } = createHarness({ isStreaming: false });

		await controller.handleEvent(COMPACTION_SKIPPED);

		expect(ensureWorkingRow).not.toHaveBeenCalled();
		expect(ctx.working).toBeUndefined();
	});

	it("offers the cancel key on the compaction row", async () => {
		const { controller, showWorking } = createHarness({ isStreaming: true });

		await controller.handleEvent(COMPACTION_START);

		const [kind, spec] = showWorking.mock.calls.at(-1)!;
		expect(kind).toBe("compaction");
		expect(spec.variant).toEqual({ kind: "compaction" });
		expect(spec.interruptKey).toBe("escape");
	});

	it("replaces the working row on retry start and restores it after a successful retry", async () => {
		const { ctx, controller, ensureWorkingRow } = createHarness({ isStreaming: true });
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");

		await controller.handleEvent(RETRY_START);
		expect(ctx.working).toBe("retry");

		await controller.handleEvent(RETRY_SUCCEEDED);
		expect(ensureWorkingRow).toHaveBeenCalled();
		expect(ctx.working).toBe("turn");
	});

	it("offers the cancel key on the retry row", async () => {
		const { controller, showWorking } = createHarness({ isStreaming: true });

		await controller.handleEvent(RETRY_START);

		const [kind, spec] = showWorking.mock.calls.at(-1)!;
		expect(kind).toBe("retry");
		expect(spec.interruptKey).toBe("escape");
	});
});

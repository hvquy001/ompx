import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

function createRuntime() {
	const restart = vi.fn(async () => {});
	const clearDraft = vi.fn();
	return {
		restart,
		clearDraft,
		runtime: {
			ctx: {
				restart,
				composer: { clearDraft } as unknown as InteractiveModeContext["composer"],
			} as unknown as InteractiveModeContext,
			handleBackgroundCommand: () => {},
		},
	};
}

describe("/restart slash command", () => {
	it("restarts the process without clearing the draft first", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand("/restart", harness.runtime);

		expect(handled).toBe(true);
		expect(harness.restart).toHaveBeenCalledTimes(1);
		expect(harness.clearDraft).not.toHaveBeenCalled();
	});
});

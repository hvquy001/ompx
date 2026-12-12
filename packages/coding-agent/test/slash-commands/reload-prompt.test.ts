import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

function createRuntime() {
	const refreshBaseSystemPrompt = vi.fn(async () => {});
	const showStatus = vi.fn();
	const clearDraft = vi.fn();
	const refresh = vi.fn();
	const updateEditorTopBorder = vi.fn();
	return {
		refreshBaseSystemPrompt,
		showStatus,
		clearDraft,
		refresh,
		updateEditorTopBorder,
		runtime: {
			ctx: {
				session: { refreshBaseSystemPrompt } as unknown as InteractiveModeContext["session"],
				composer: { clearDraft } as unknown as InteractiveModeContext["composer"],
				statusLine: { refresh } as unknown as InteractiveModeContext["statusLine"],
				updateEditorTopBorder,
				showStatus,
				// Rendering is reactive: no render request is expected.
			} as unknown as InteractiveModeContext,
			handleBackgroundCommand: () => {},
		},
	};
}

describe("/reload-prompt slash command", () => {
	it("refreshes the base system prompt and rerenders prompt-dependent UI", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand("/reload-prompt", harness.runtime);

		expect(handled).toBe(true);
		expect(harness.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		expect(harness.refresh).toHaveBeenCalledTimes(1);
		expect(harness.updateEditorTopBorder).toHaveBeenCalledTimes(1);
		expect(harness.showStatus).toHaveBeenCalledWith("System prompt reloaded.");
		expect(harness.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});

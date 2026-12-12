import { describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDisplayToolActivity } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";

describe("InputController tool output expansion", () => {
	it.each([
		["flips the reactive expansion flag", "detailed", true],
		["does not expand hidden tool activity and explains why", "hidden", false],
	])("%s", (_name, toolActivity, expanded) => {
		const showStatus = vi.fn();
		const ctx = {
			toolActivity,
			toolOutputExpanded: false,
			keybindings: KeybindingsManager.inMemory(),
			showStatus,
		} as unknown as InteractiveModeContext;
		new InputController(ctx).toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(expanded);
		if (!expanded) expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("/settings"));
	});
});

describe("InputController tool activity cycle", () => {
	it("cycles detailed, concise and hidden, persisting each, rebuilding scrollback and folding tools", () => {
		const settings = Settings.isolated();
		const replayHistory = vi.fn();
		const showStatus = vi.fn();
		const ctx = {
			toolActivity: "detailed",
			settings,
			shell: { host: { replayHistory } },
			showStatus,
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);

		for (const [index, mode] of (["concise", "hidden", "detailed"] as const).entries()) {
			ctx.toolOutputExpanded = true;
			controller.cycleToolActivity();
			expect(ctx.toolActivity).toBe(mode);
			expect(cfgDisplayToolActivity.get(settings)).toBe(mode);
			expect(ctx.toolOutputExpanded).toBe(false);
			expect(replayHistory).toHaveBeenCalledTimes(index + 1);
		}
	});
});

describe("InputController streaming escape cancellation", () => {
	it("routes Esc cancellation through global input listeners when focus is outside the editor", () => {
		type InputListenerResult = { consume?: boolean } | undefined;
		type InputListener = (data: string) => InputListenerResult;

		const inputListeners: InputListener[] = [];
		const abort = vi.fn(async () => {});
		const spaceHold = { handler: undefined as undefined | (() => void) };
		const editor = {
			setActionKeys: vi.fn(),
			getText: vi.fn(() => ""),
			setText: vi.fn(),
			clearCustomKeyHandlers: vi.fn(),
			setCustomKeyHandler: vi.fn(),
			pendingImages: [],
			pendingImageLinks: [],
			spaceHold,
		};
		const focusedLoader = {};
		const ctx = {
			editor,
			keybindings: {
				getKeys: vi.fn((action: string) => (action === "app.interrupt" ? ["escape"] : [])),
				matches: vi.fn(() => false),
			},
			session: {
				isStreaming: true,
				isBashRunning: false,
				isEvalRunning: false,
				queuedMessageCount: 0,
				subscribe: vi.fn(),
				abort,
				clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
			},
			viewSession: {
				isCompacting: false,
				isGeneratingHandoff: false,
				isRetrying: false,
			},
			ui: {
				addInputListener: vi.fn((listener: InputListener) => {
					inputListeners.push(listener);
				}),
				addStartListener: vi.fn(),
				getFocused: vi.fn(() => focusedLoader),
				requestRender: vi.fn(),
				resetDisplay: vi.fn(),
			},
			loadingAnimation: focusedLoader,
			loopModeEnabled: false,
			focusedAgentId: undefined,
			collabGuest: undefined,
			hasActiveBtw: vi.fn(() => false),
			handleBtwEscape: vi.fn(() => false),
			hasActiveOmfg: vi.fn(() => false),
			handleOmfgEscape: vi.fn(() => false),
			hasActiveUsagePanel: vi.fn(() => false),
			dismissUsagePanel: vi.fn(() => false),
			dismissCommandReport: vi.fn(() => false),
			cancelPendingSubmission: vi.fn(() => false),
			dictationSpaceHold: vi.fn(() => vi.fn()),
			locallySubmittedUserSignatures: new Set(),
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: vi.fn(),
			showStatus: vi.fn(),
			lastEscapeTime: 0,
			showTreeSelector: vi.fn(),
			showUserMessageSelector: vi.fn(),
			showModelSelector: vi.fn(),
			showDebugSelector: vi.fn(),
			showHistorySearch: vi.fn(),
			toggleThinkingBlockVisibility: vi.fn(),
			handlePlanModeCommand: vi.fn(),
			handleOrchestratorModeCommand: vi.fn(),
			handleClearCommand: vi.fn(),
			showSessionSelector: vi.fn(),
			handleSTTToggle: vi.fn(),
			showAgentHub: vi.fn(),
			updateEditorBorderColor: vi.fn(),
		} as unknown as InteractiveModeContext;

		new InputController(ctx).setupKeyHandlers();

		// Send two interrupts so this regression targets routing loss, not the
		// existing double-Esc confirmation policy.
		for (const listener of inputListeners) listener("\x1b");
		for (const listener of inputListeners) listener("\x1b");

		expect(abort).toHaveBeenCalled();
		expect(abort).toHaveBeenCalledWith({ reason: "Interrupted by user" });
	});
});

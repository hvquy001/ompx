import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { WorkflowRunRegistry } from "@oh-my-pi/pi-coding-agent/workflow/run-registry";
import { createRoot, type UiNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import * as historySearchModule from "../../../src/ui/overlays/pickers/history-search";
import * as sessionSelectorModule from "../../../src/ui/overlays/pickers/session-selector";
import { AgentTranscriptViewerModel } from "../../../src/ui/overlays/panels/agent-transcript-viewer-model";
import { Shell } from "../../../src/ui/shell/shell";
import { initTheme } from "../../../src/ui/theme/service";
import { nativeShell } from "../../helpers/native-shell";

beforeAll(() => initTheme());

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

/** An overlay or editor-area handle whose view was built (in a root of its own) and can be closed. */
function fakeHandle(factory: () => unknown): { node: object; closed: boolean; close: Mock<() => void> } {
	createRoot(factory);
	return { node: {}, closed: false, close: vi.fn() };
}

/** The Workflow Hub opened by a real controller on a native shell, over a composer field. */
async function openWorkflowHub(workflows: WorkflowRunRegistry) {
	const shell = new Shell();
	const field = jsx("editor", { key: "input", text: "", cursor: 0 }) as UiNode;
	shell.dock.slot("composer").set(() => field);
	const ui = await nativeShell(shell);
	shell.setHome(field);
	const ctx = {
		keybindings: { keysFor: () => [] },
		shell,
		settings: Settings.isolated(),
		session: {},
		sessionManager: { getCwd: () => "/tmp", getSessionId: () => "test-session", getSessionFile: () => null },
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	const observers = new SessionObserverRegistry();
	const showHub = () => controller.showWorkflowHub(workflows, observers);
	showHub();
	/** Whether the transcript viewer's page is up and its message draft holds the keys (the agent takes messages). */
	const viewerSendable = (): boolean => {
		const page = ui.surface("screen");
		if (!page) throw new Error("The workflow transcript viewer is not open");
		return page.focus !== null && ui.get(page.focus).k === "editor";
	};
	return { ui, showHub, viewerSendable, [Symbol.asyncDispose]: () => ui[Symbol.asyncDispose]() };
}
describe("SelectorController.focusActiveEditorArea", () => {
	// #3349: closing a fullscreen overlay over a hook prompt gives the keys to that prompt, not the composer.
	it("hands focus back to the shell's home, the editor area's owner", () => {
		const focus = vi.fn();
		const ctx = { shell: { focus } } as unknown as InteractiveModeContext;

		new SelectorController(ctx).focusActiveEditorArea();
		expect(focus.mock.calls).toEqual([[null]]);
	});
});

describe("SelectorController.showHistorySearch", () => {
	const storage = {
		getRecent: () => [{ id: 1, prompt: "deploy the release", created_at: 0, useCount: 1 }],
		search: () => [],
	} as unknown as HistoryStorage;

	function setup(focusedPrompt: boolean) {
		let picker: historySearchModule.HistorySearchProps | undefined;
		vi.spyOn(historySearchModule, "HistorySearch").mockImplementation(props => {
			picker = props;
			return [];
		});
		const promptNode = {};
		const prompt = { node: promptNode, attachImage: vi.fn(), setText: vi.fn() };
		const composer = { setText: vi.fn() };
		let dialog: { close: Mock<() => void> } | undefined;
		const ctx = {
			historyStorage: storage,
			editorAreaDialogOpen: () => false,
			composer,
			promptPasteTarget: prompt,
			shell: { focused: () => (focusedPrompt ? promptNode : null) },
			showEditorAreaDialog: vi.fn((factory: () => unknown) => (dialog = fakeHandle(factory))),
		} as unknown as InteractiveModeContext;
		new SelectorController(ctx).showHistorySearch();
		if (!picker || !dialog) throw new Error("history search was not mounted in the editor area");
		return { picker, dialog, prompt, composer };
	}

	it.each([
		["the focused prompt, not the hidden composer", true],
		["the composer when no prompt holds its place", false],
	])("delivers the picked entry to %s", (_name, focusedPrompt) => {
		const { picker, dialog, prompt, composer } = setup(focusedPrompt);
		picker.onSelect("deploy the release");
		expect(dialog.close).toHaveBeenCalledTimes(1);
		expect((focusedPrompt ? prompt : composer).setText).toHaveBeenCalledWith("deploy the release");
		expect((focusedPrompt ? composer : prompt).setText).not.toHaveBeenCalled();
	});
});

describe("SelectorController session replacement overlay", () => {
	it("keeps the fullscreen selector visible until the resumed transcript is ready", async () => {
		const session: SessionInfo = {
			path: "/tmp/resume.jsonl",
			id: "resume",
			cwd: "/tmp",
			title: "Resume target",
			created: new Date("2026-01-01T00:00:00Z"),
			modified: new Date("2026-01-02T00:00:00Z"),
			messageCount: 2,
			size: 1,
			firstMessage: "first",
			allMessagesText: "first second",
		};
		const listed = [session];
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({
			sessions: listed,
			complete: Promise.resolve(listed),
		});
		let picker: sessionSelectorModule.SessionSelectorProps | undefined;
		vi.spyOn(sessionSelectorModule, "SessionSelector").mockImplementation(props => {
			picker = props;
			return [];
		});
		const overlayClosed = Promise.withResolvers<void>();
		const close = vi.fn(() => overlayClosed.resolve());
		const ctx = {
			settings: Settings.isolated(),
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionDir: () => "/tmp",
				getSessionFile: () => session.path,
			},
			shell: {
				focus: vi.fn(),
				native: () => false,
				size: () => ({ columns: 80, rows: 24 }),
				overlays: {
					show: vi.fn((factory: () => unknown) => ({ ...fakeHandle(factory), close })),
				},
			},
		} as unknown as InteractiveModeContext;
		const controller = new SelectorController(ctx);
		const resumeStarted = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<boolean>();
		const handleResume = vi.spyOn(controller, "handleResumeSession").mockImplementation(() => {
			resumeStarted.resolve();
			return resumed.promise;
		});
		await controller.showSessionSelector();
		if (!picker) throw new Error("Expected the session picker");
		picker.onSelect(session);
		await resumeStarted.promise;

		expect(handleResume).toHaveBeenCalledWith(session.path, { followContinuation: true });
		expect(close).not.toHaveBeenCalled();

		// Mounted until resume finishes, but locked against a second selection.
		expect(picker.locked?.()).toBe(true);
		picker.onSelect(session);
		expect(handleResume).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();

		resumed.resolve(true);
		await overlayClosed.promise;
		expect(close).toHaveBeenCalledTimes(1);
	});
});

describe("SelectorController.showHistorySearch over a dialog", () => {
	it("leaves an open ask dialog in the composer's place instead of replacing it", () => {
		const showEditorAreaDialog = vi.fn();
		const ctx = {
			historyStorage: { getRecent: () => [], search: () => [] } as unknown as HistoryStorage,
			editorAreaDialogOpen: () => true,
			showEditorAreaDialog,
		} as unknown as InteractiveModeContext;

		new SelectorController(ctx).showHistorySearch();
		expect(showEditorAreaDialog).not.toHaveBeenCalled();
	});
});

describe("SelectorController workflow transcript opening", () => {
	it("keeps a provisional workflow-agent transcript read-only until its live session exists", async () => {
		const workflows = new WorkflowRunRegistry();
		workflows.ingest({
			kind: "agent",
			runId: "workflow-provisional",
			index: 0,
			label: "Provisioned worker",
			state: "start",
			agentId: "workflow-agent-provisional",
			sessionFile: "/tmp/workflow-agent-provisional.jsonl",
		});
		await using hub = await openWorkflowHub(workflows);
		// The viewer re-syncs on its poll interval, so the live registration below lands on the next tick.
		// Faked only once the shell is up: the viewer's interval is created when it opens.
		vi.useFakeTimers();
		try {
			hub.ui.type("\r");
			expect(hub.viewerSendable()).toBe(false);

			hub.ui.type("\x1b");
			hub.ui.type("\r");
			expect(hub.viewerSendable()).toBe(false);

			AgentRegistry.global().register({
				id: "workflow-agent-provisional",
				displayName: "Provisioned worker",
				kind: "sub",
				// The viewer only asks whether the ref holds a live session; none of its API is called here.
				session: { subscribe: () => () => {} } as unknown as AgentSession,
				sessionFile: "/tmp/workflow-agent-provisional.jsonl",
				status: "running",
			});
			vi.advanceTimersByTime(300);
			expect(hub.viewerSendable()).toBe(true);
		} finally {
			// Shell teardown awaits real timers.
			vi.useRealTimers();
		}
	});

	it("keeps a transient workflow transcript read-only after reopening the workflow hub", async () => {
		const workflows = new WorkflowRunRegistry();
		workflows.ingest({
			kind: "agent",
			runId: "workflow-provisional-reopen",
			index: 0,
			label: "Provisioned worker",
			state: "start",
			agentId: "workflow-agent-provisional-reopen",
			sessionFile: "/tmp/workflow-agent-provisional-reopen.jsonl",
		});
		await using hub = await openWorkflowHub(workflows);

		hub.ui.type("\r");
		expect(hub.viewerSendable()).toBe(false);

		// Escape closes the viewer, then the hub.
		hub.ui.type("\x1b");
		hub.ui.type("\x1b");
		expect(hub.ui.surface("screen")).toBeUndefined();

		hub.showHub();
		hub.ui.type("\r");
		expect(hub.viewerSendable()).toBe(false);
	});

	it("submits through a cold-revivable parked workflow transcript", async () => {
		const workflowAgentId = "workflow-agent-cold-revive";
		const prompted = Promise.withResolvers<void>();
		const prompt = vi.fn(async () => {
			prompted.resolve();
		});
		AgentRegistry.global().register({
			id: workflowAgentId,
			displayName: "Cold-revivable worker",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/workflow-agent-cold-revive.jsonl",
			status: "parked",
		});
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(
			async () => async () => ({ prompt }) as unknown as AgentSession,
			() => 0,
		);
		const ensureLive = vi.spyOn(lifecycle, "ensureLive");
		const workflows = new WorkflowRunRegistry();
		workflows.ingest({
			kind: "agent",
			runId: "workflow-cold-revive",
			index: 0,
			label: "Cold-revivable worker",
			state: "done",
			agentId: workflowAgentId,
			sessionFile: "/tmp/workflow-agent-cold-revive.jsonl",
		});
		await using hub = await openWorkflowHub(workflows);

		hub.ui.type("\r");
		expect(hub.viewerSendable()).toBe(true);

		hub.ui.type("continue the workflow");
		hub.ui.type("\r");
		await prompted.promise;

		expect(ensureLive).toHaveBeenCalledTimes(1);
		expect(ensureLive).toHaveBeenCalledWith(workflowAgentId);
		expect(prompt).toHaveBeenCalledWith("continue the workflow", { streamingBehavior: "steer" });
	});
});

describe("AgentTranscriptViewerModel workflow transcript submission", () => {
	it("revives a sendable parked workflow agent before prompting the submitted text", async () => {
		const workflowAgentId = "workflow-agent-submit";
		const prompt = vi.fn(async () => {});
		const ensureLive = vi.fn(async () => ({ prompt }) as unknown as AgentSession);
		const registry = new AgentRegistry();
		registry.register({
			id: workflowAgentId,
			displayName: "Workflow agent",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/workflow-agent-submit.jsonl",
			status: "parked",
		});
		const model = new AgentTranscriptViewerModel({
			agentId: workflowAgentId,
			transcript: agentTranscriptSource,
			registry,
			lifecycle: () => ({ ensureLive }),
			terminalRows: () => 24,
			expandKeys: [],
			hubKeys: [],
			onClose: vi.fn(),
			onHubClose: vi.fn(),
			settings: Settings.isolated(),
		});

		try {
			expect(model.sendable).toBe(true);

			model.draft = { text: "continue the workflow", cursor: "continue the workflow".length };
			model.submit();
			for (let i = 0; i < 5; i++) await Promise.resolve();

			expect(ensureLive).toHaveBeenCalledTimes(1);
			expect(ensureLive).toHaveBeenCalledWith(workflowAgentId);
			expect(prompt).toHaveBeenCalledWith("continue the workflow", { streamingBehavior: "steer" });
		} finally {
			model.dispose();
		}
	});
});

import { beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMagicKeyword, cfgMagicKeywordsEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgTaskBatch, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession magic keyword settings", () => {
	const harness = useSessionHarness();
	beforeAll(() => {
		harness.authStorage.keys.setRuntime("openai-codex", "test-key");
	});

	/** A session with mock tools named `toolNames` and the agent loop stubbed out. */
	function create(toolNames: readonly string[] = ["task", "workflow", "eval"], modelId = "claude-sonnet-4-5") {
		const created = harness.create({
			model: getBundledModel("anthropic", modelId),
			// Hermetic: the tiny/smol auto-thinking classifier is under test, not the live Jev endpoint.
			settings: { "signals.enabled": false, "task.eager": "default" },
			config: { thinkingLevel: Effort.High },
			tools: toolNames.map(name => ({
				name,
				label: name,
				description: `Mock ${name} tool`,
				parameters: type({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			})),
		});
		return { ...created, promptSpy: vi.spyOn(created.session.agent, "prompt").mockResolvedValue(undefined) };
	}

	/** The first argument of `agent.prompt` must be the queued turn messages, not a string. */
	function queuedTurn(input: unknown): AgentMessage[] {
		if (!Array.isArray(input)) throw new Error("Expected the queued turn messages");
		return input;
	}

	/** Prompts `text`; returns the messages queued for the turn. */
	async function promptMessages(
		text: string,
		toolNames?: readonly string[],
		configure?: (settings: Settings) => void,
	): Promise<AgentMessage[]> {
		const { session, settings, promptSpy } = create(toolNames);
		configure?.(settings);
		await session.prompt(text);
		const [messages] = promptSpy.mock.calls[0]!;
		if (!Array.isArray(messages)) throw new Error("Expected the queued turn messages");
		return messages;
	}
	const noticeTypes = (messages: AgentMessage[]) =>
		messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
	const noticeText = (messages: AgentMessage[], customType: string) =>
		JSON.stringify(messages.flatMap(m => (m.role === "custom" && m.customType === customType ? [m.content] : [])));

	it.each([
		["please workflow this", ["task", "workflow", "eval"], ["workflow-notice"]],
		["please workflow this", ["task"], []],
		["please workflowz this", [], []],
		["please orchestrate this", [], []],
		["please workflowz this", ["task"], []],
		["jevify this commit", ["task"], []],
		["jevify this commit", ["eval"], ["jevify-notice"]],
	] as const)("%s with tools %j appends notices %j", async (text, toolNames, expected) => {
		expect(noticeTypes(await promptMessages(text, toolNames))).toEqual([...expected]);
	});

	it("appends no notices when magic keywords or the matching per-keyword toggles are off", async () => {
		const disabled = await promptMessages("please workflow this and ultrathink through it", undefined, s =>
			cfgMagicKeywordsEnabled.set(s, false),
		);
		expect(noticeTypes(disabled)).toEqual([]);
		const toggledOff = await promptMessages("please orchestrate and workflow this", undefined, s => {
			cfgMagicKeyword.orchestrate.set(s, false);
			cfgMagicKeyword.workflow.set(s, false);
		});
		expect(noticeTypes(toggledOff)).toEqual([]);
	});

	it("tailors notice content to the session's tools and settings and queues it before the user message", async () => {
		const jevify = await promptMessages("jevify this commit", ["eval"]);
		expect(noticeText(jevify, "jevify-notice")).toContain("judge(state, questions)");

		// Scout disabled during the session.
		const workflow = await promptMessages("please workflowz this", undefined, s =>
			cfgTaskDisabledAgents.set(s, ["scout"]),
		);
		const notice = noticeText(workflow, "workflow-notice");
		expect(notice).toContain("call the `workflow` tool");
		expect(notice).toContain("NEVER use Python `eval`");
		expect(notice.toLowerCase()).not.toContain("scout");
		expect(notice).toContain("Explore inline FIRST");

		const ultrathink = await promptMessages("ultrathink do the thing");
		const noticeIdx = ultrathink.findIndex(m => m.role === "custom" && m.customType === "ultrathink-notice");
		expect(noticeIdx).toBeGreaterThanOrEqual(0);
		expect(noticeIdx).toBeLessThan(ultrathink.findIndex(m => m.role === "user"));
	});

	it.each([
		["a disabled ultrathink keyword does not force", "claude-sonnet-4-5", "ultrathink the refactor", Effort.Low, 1],
		[
			"chillax resolves to the model floor without classifying",
			"claude-sonnet-5-5",
			"chillax and rename",
			Effort.High,
			0,
		],
	] as const)("%s auto thinking", async (_label, modelId, text, classified, classifierCalls) => {
		const { session, settings } = create([], modelId);
		cfgMagicKeyword.ultrathink.set(settings, false);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(classified);
		session.setThinkingLevel(AUTO_THINKING);

		await session.prompt(text);

		expect(classifierSpy).toHaveBeenCalledTimes(classifierCalls);
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it.each([
		["takes per-message effort", "anthropic", "claude-sonnet-5-5", Effort.Low],
		["takes configuration updates", "openai-codex", "gpt-6-astra", Effort.Low],
		["needs a stable effort", "anthropic", "claude-sonnet-4-5", Effort.High],
	] as const)(
		"a chillax steer mid-turn on a model that %s sets the next request's effort",
		async (_label, provider, id, next) => {
			const { session, mock } = harness.create({
				mock: { responses: [{ content: ["working"] }, { content: ["relaxed"] }] },
				// Fork defaults (stop gate, advisor) add provider calls the counted effort sequence does not expect.
				settings: { "autonomy.stopGate": false, "advisor.enabled": false },
				model: getBundledModel(provider, id),
				agent: { convertToLlm },
			});
			session.setThinkingLevel(Effort.High);
			let steered = false;
			session.agent.setOnBeforeYield(async () => {
				if (steered) return;
				steered = true;
				await session.prompt("chillax, just wrap it up", { streamingBehavior: "steer" });
			});

			await session.prompt("refactor the parser");

			expect(mock.calls.map(call => call.options?.reasoning)).toEqual([Effort.High, next]);
			expect(session.thinkingLevel).toBe(next);
		},
	);

	it("does not activate workflow or orchestrator mode for a process complaint", async () => {
		const { session, promptSpy } = create();

		await session.prompt("đừng spam workflow subagents; do not orchestrate this small edit");

		const [messages] = promptSpy.mock.calls[0]!;
		expect(noticeTypes(queuedTurn(messages))).toEqual([]);
		expect(session.getOrchestratorModeState()?.enabled).toBeUndefined();
	});

	it("renders the workflow tool notice", async () => {
		const workflow = await promptMessages("please workflow this", undefined, s => cfgTaskBatch.set(s, false));
		const notice = noticeText(workflow, "workflow-notice");
		expect(notice).toContain("`eval`");
		expect(notice).toContain("`parallel(thunks)`");
		expect(notice).toContain("dynamic JavaScript workflow script");
		expect(notice).toContain("export const meta");
		expect(notice).toContain("Default to `workpool()`");
		expect(notice).toContain("call `wait`");
		expect(notice).toContain("**Python:**");
		expect(notice).toContain("**JavaScript:**");
	});

	it("auto-enters orchestrator mode without injecting orchestrate notice", async () => {
		const { session, promptSpy } = create();

		await session.prompt("please orchestrate these independent changes");

		expect(session.getOrchestratorModeState()?.enabled).toBe(true);
		expect(noticeTypes(queuedTurn(promptSpy.mock.calls[0]![0]))).not.toContain("orchestrate-notice");
	});

	it("keeps plan mode active and injects orchestrate notice without throwing", async () => {
		const { session, promptSpy } = create();
		session.setPlanModeState({ enabled: true, planFilePath: path.join(harness.cwd, "PLAN.md") });

		await expect(session.prompt("please orchestrate the plan work")).resolves.toBe(true);

		expect(session.getOrchestratorModeState()?.enabled).toBeUndefined();
		expect(noticeTypes(queuedTurn(promptSpy.mock.calls[0]![0]))).toContain("orchestrate-notice");
	});

	it("keeps a paused goal and injects orchestrate notice without switching", async () => {
		const { session, promptSpy } = create();
		const goal = {
			id: "goal-1",
			objective: "finish the migration",
			status: "paused" as const,
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		session.setGoalModeState({ enabled: false, mode: "active", goal });

		await expect(session.prompt("please orchestrate the remaining goal work")).resolves.toBe(true);

		expect(session.getOrchestratorModeState()?.enabled).not.toBe(true);
		expect(session.getGoalModeState()?.goal.status).toBe("paused");
		expect(noticeTypes(queuedTurn(promptSpy.mock.calls[0]![0]))).toContain("orchestrate-notice");
	});

	it("treats a legacy paused plan entry as normal context for orchestrator auto-entry", async () => {
		// The paused plan state was removed: a recorded `plan_paused` entry already restored the normal tools
		// and model, so the session context reads it as `none` and it no longer blocks auto-entry.
		const { session, promptSpy } = create();
		session.sessionManager.appendModeChange("plan_paused");
		expect(session.sessionManager.buildSessionContext().mode).toBe("none");

		await session.prompt("please orchestrate the paused plan work");

		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.getOrchestratorModeState()?.enabled).toBe(true);
		expect(session.sessionManager.buildSessionContext().mode).toBe("orchestrator");
		expect(noticeTypes(queuedTurn(promptSpy.mock.calls[0]![0]))).not.toContain("orchestrate-notice");
	});

	it("does not auto-enter or inject notice when orchestrate magic keyword is disabled", async () => {
		const { session, settings, promptSpy } = create();
		cfgMagicKeyword.orchestrate.set(settings, false);

		await session.prompt("please orchestrate these independent changes");

		expect(session.getOrchestratorModeState()?.enabled).toBeUndefined();
		expect(noticeTypes(queuedTurn(promptSpy.mock.calls[0]![0]))).not.toContain("orchestrate-notice");
	});
});

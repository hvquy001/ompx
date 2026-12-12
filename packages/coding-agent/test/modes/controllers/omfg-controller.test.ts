import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { clearCache, readDirEntries } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../../helpers/ucodingagen14";

const PROJECT_OPTION = "This project (.omp/rules)";
const GLOBAL_OPTION = "Global — all projects (~/.omp/agent/rules)";
const AMEND_OPTION = "Amend with feedback…";

type RunEphemeralTurn = (args: {
	promptText: string;
	dedupeReply?: boolean;
	onTextDelta?: (delta: string) => void;
	signal?: AbortSignal;
}) => Promise<{ replyText: string; assistantMessage: AssistantMessage }>;

const dirs: TempDir[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	clearCache();
	for (const dir of dirs.splice(0)) await dir.remove();
});

/** Replies with a valid generated `ts-no-any` rule. */
const replyRule: RunEphemeralTurn = async () => ({
	replyText: JSON.stringify({
		name: "ts-no-any",
		description: "No any in TS edits",
		condition: ": any",
		scope: ["tool:edit(*.ts)", "tool:write(*.ts)"],
		body: "Use `unknown` instead.",
	}),
	assistantMessage: assistantMessage([{ type: "text", text: "done" }]),
});

function createRule(name: string, condition: string, scope: string): string {
	return JSON.stringify({
		name,
		description: "Generated rule",
		condition,
		scope,
		body: "Use the safer behavior.",
	});
}

function expectedRuleMarkdown(name: string, condition: string, scope: string): string {
	return [
		"---",
		`name: ${name}`,
		'description: "Generated rule"',
		`condition: ${JSON.stringify(condition)}`,
		`scope: ${JSON.stringify(scope)}`,
		"---",
		"",
		"Use the safer behavior.",
	].join("\n");
}

function replyOf(reply: string): { replyText: string; assistantMessage: AssistantMessage } {
	return { replyText: reply, assistantMessage: assistantMessage([{ type: "text", text: reply }]) };
}

function createMatchingMessages(): AgentMessage[] {
	return [
		assistantMessage([
			{
				type: "toolCall",
				id: "call-1",
				name: "edit",
				arguments: { path: "src/example.ts", content: "const value: any = input;" },
			},
		]),
	];
}

interface HarnessOptions {
	hasModel?: boolean;
	messages?: AgentMessage[];
	selectorChoices?: Array<string | undefined>;
	inputChoice?: string | undefined;
	confirmResult?: boolean;
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 1_000; i++) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	expect(predicate()).toBe(true);
}

function createHarness(runEphemeralTurn: RunEphemeralTurn, options: HarnessOptions = {}) {
	const dir = TempDir.createSync("omfg-controller-");
	dirs.push(dir);
	const projectDir = dir.join("project");
	const registered = Promise.withResolvers<void>();
	const ttsrAddRule = vi.fn((_rule: Rule) => {
		registered.resolve();
		return true;
	});
	const selectorChoices = [...(options.selectorChoices ?? [PROJECT_OPTION])];
	const showHookSelector = vi.fn(async (..._args: unknown[]) => selectorChoices.shift());
	const showHookConfirm = vi.fn(async (..._args: unknown[]) => options.confirmResult ?? true);
	const showHookInput = vi.fn(async (..._args: unknown[]) => options.inputChoice);
	const shell = new Shell();
	const ctx = {
		shell,
		session: {
			model: options.hasModel === false ? undefined : { provider: "anthropic", id: "claude-sonnet-4-5" },
			runEphemeralTurn,
			messages: options.messages ?? createMatchingMessages(),
			agent: { state: { tools: [] } },
			ruleJudge: () => undefined,
			ttsrManager: { addRule: ttsrAddRule },
		},
		sessionManager: { getCwd: () => projectDir },
		settings: { getAgentDir: () => dir.join("agent") },
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookInput,
		showHookSelector,
		showHookConfirm,
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		shell,
		projectDir,
		rulesDir: path.join(projectDir, ".omp", "rules"),
		ttsrAddRule,
		showHookSelector,
		showHookConfirm,
		showHookInput,
		registered: registered.promise,
	};
}

describe("OmfgController", () => {
	it("saves a matching generated rule under project rules and registers it live", async () => {
		const reply = createRule("ts-no-any", ": any|as any", "tool:edit(*.ts)");
		const runEphemeralTurn = vi.fn<RunEphemeralTurn>(async args => {
			expect(args.dedupeReply).toBe(false);
			args.onTextDelta?.(reply);
			return replyOf(reply);
		});
		const harness = createHarness(runEphemeralTurn);
		const controller = new OmfgController(harness.ctx);

		await controller.start("This guy used any again");
		const savedPath = path.join(harness.rulesDir, "ts-no-any.md");
		await waitFor(() => harness.ttsrAddRule.mock.calls.length === 1);

		expect(await Bun.file(savedPath).text()).toBe(
			expectedRuleMarkdown("ts-no-any", ": any|as any", "tool:edit(*.ts)"),
		);
		expect(harness.showHookSelector.mock.calls[0]).toEqual([
			"Save TTSR rule where?",
			[PROJECT_OPTION, GLOBAL_OPTION, AMEND_OPTION],
			{ inline: true },
		]);
		expect(harness.ttsrAddRule.mock.calls[0]?.[0].path).toBe(savedPath);
		// Success dismisses the panel and reports the saved location instead of leaving it docked.
		expect(harness.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("ts-no-any.md"));
		expect(harness.shell.dock.slot("omfg").occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(controller.handleEscape()).toBe(false);
	});

	it("reiterates when the first valid rule does not match history", async () => {
		const firstReply = createRule("wrong-pattern", "never-happened", "text");
		const secondReply = createRule("ts-no-any", ": any|as any", "tool:edit(*.ts)");
		const runEphemeralTurn = vi
			.fn<RunEphemeralTurn>()
			.mockResolvedValueOnce(replyOf(firstReply))
			.mockResolvedValueOnce(replyOf(secondReply));
		const harness = createHarness(runEphemeralTurn);
		const controller = new OmfgController(harness.ctx);

		await controller.start("Stop using any");
		await waitFor(() => runEphemeralTurn.mock.calls.length === 2 && harness.ttsrAddRule.mock.calls.length === 1);

		expect(runEphemeralTurn.mock.calls[1]?.[0].promptText).toContain("No assistant output matched condition");
		expect(await Bun.file(path.join(harness.rulesDir, "ts-no-any.md")).exists()).toBe(true);
	});

	it("asks before saving when validation never confirms a match", async () => {
		const reply = createRule("no-match", "never-happened", "text");
		const runEphemeralTurn = vi.fn<RunEphemeralTurn>(async () => replyOf(reply));
		const harness = createHarness(runEphemeralTurn, {
			messages: [assistantMessage([{ type: "text", text: "Nothing matching." }])],
			confirmResult: false,
		});
		const controller = new OmfgController(harness.ctx);

		await controller.start("Catch it next time");
		await waitFor(() => harness.showHookConfirm.mock.calls.length === 1);

		expect(runEphemeralTurn).toHaveBeenCalledTimes(3);
		expect(harness.showHookConfirm.mock.calls[0]?.[0]).toBe("Validation");
		expect(harness.showHookSelector).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(harness.rulesDir, "no-match.md")).exists()).toBe(false);
	});

	it("lets the user amend from the save selector before writing the rule", async () => {
		const firstReply = createRule("ts-any-broad", ": any|as any", "tool:edit(*.ts)");
		const secondReply = createRule("ts-no-explicit-any", ": any|as any", "tool:edit(*.ts)");
		const runEphemeralTurn = vi
			.fn<RunEphemeralTurn>()
			.mockResolvedValueOnce(replyOf(firstReply))
			.mockResolvedValueOnce(replyOf(secondReply));
		const harness = createHarness(runEphemeralTurn, {
			selectorChoices: [AMEND_OPTION, PROJECT_OPTION],
			inputChoice: "Rename it and make the guidance stricter before saving.",
		});
		const controller = new OmfgController(harness.ctx);

		await controller.start("Stop using any");
		await waitFor(() => runEphemeralTurn.mock.calls.length === 2 && harness.ttsrAddRule.mock.calls.length === 1);

		expect(harness.showHookInput).toHaveBeenCalledWith(
			"Amend TTSR rule",
			"e.g. Make it specific to Ruby string eval in tool:write(*.rb)",
			undefined,
			{ kind: "user" },
		);
		expect(runEphemeralTurn.mock.calls[1]?.[0].promptText).toContain("User requested this amendment before saving:");
		expect(runEphemeralTurn.mock.calls[1]?.[0].promptText).toContain(
			"Rename it and make the guidance stricter before saving.",
		);
		expect(await Bun.file(path.join(harness.rulesDir, "ts-any-broad.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(harness.rulesDir, "ts-no-explicit-any.md")).exists()).toBe(true);
	});

	it("returns to save selection when amendment input is cancelled", async () => {
		const reply = createRule("ts-no-any", ": any|as any", "tool:edit(*.ts)");
		const runEphemeralTurn = vi.fn<RunEphemeralTurn>(async () => replyOf(reply));
		const harness = createHarness(runEphemeralTurn, {
			selectorChoices: [AMEND_OPTION, PROJECT_OPTION],
			inputChoice: undefined,
		});
		const controller = new OmfgController(harness.ctx);

		await controller.start("Stop using any");
		const savedPath = path.join(harness.rulesDir, "ts-no-any.md");
		await waitFor(() => harness.ttsrAddRule.mock.calls.length === 1);

		expect(harness.showHookSelector.mock.calls).toEqual([
			["Save TTSR rule where?", [PROJECT_OPTION, GLOBAL_OPTION, AMEND_OPTION], { inline: true }],
			["Save TTSR rule where?", [PROJECT_OPTION, GLOBAL_OPTION, AMEND_OPTION], { inline: true }],
		]);
		expect(runEphemeralTurn).toHaveBeenCalledTimes(1);
		expect(await Bun.file(savedPath).text()).toBe(
			expectedRuleMarkdown("ts-no-any", ": any|as any", "tool:edit(*.ts)"),
		);
		expect(harness.ttsrAddRule.mock.calls[0]?.[0].path).toBe(savedPath);
		expect(harness.shell.dock.slot("omfg").occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(controller.handleEscape()).toBe(false);
	});

	it("guards empty complaints and missing models before model calls", async () => {
		const run = vi.fn<RunEphemeralTurn>();
		const empty = createHarness(run);
		await new OmfgController(empty.ctx).start("   ");
		expect(empty.ctx.showStatus).toHaveBeenCalledWith("Usage: /omfg <complaint>");

		const noModel = createHarness(run, { hasModel: false });
		await new OmfgController(noModel.ctx).start("anything");
		expect(noModel.ctx.showError).toHaveBeenCalledWith("No active model available for /omfg.");
		expect(run).not.toHaveBeenCalled();
	});

	it("clears the panel and aborts the inner request on Escape", async () => {
		let signal: AbortSignal | undefined;
		const harness = createHarness(async args => {
			signal = args.signal;
			return Promise.withResolvers<never>().promise;
		});
		const controller = new OmfgController(harness.ctx);
		await controller.start("stop this");

		expect(harness.shell.dock.slot("omfg").occupied()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(harness.shell.dock.slot("omfg").occupied()).toBe(false);
		expect(signal?.aborted).toBe(true);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(await Bun.file(path.join(harness.rulesDir, "ts-no-any.md")).exists()).toBe(false);
	});

	it("saves and registers the rule, dismisses the panel, and invalidates the discovery cache", async () => {
		const harness = createHarness(replyRule);
		// Warm the discovery cache with the pre-save (absent) snapshot rule rediscovery would read.
		expect(await readDirEntries(harness.rulesDir)).toHaveLength(0);
		const controller = new OmfgController(harness.ctx);

		await controller.start("stop using any");
		await harness.registered;

		expect(harness.shell.dock.slot("omfg").occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(harness.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("ts-no-any.md"));
		expect(await Bun.file(path.join(harness.rulesDir, "ts-no-any.md")).exists()).toBe(true);
		// A stale empty snapshot would make `replaceTtsrRules` evict the freshly registered rule.
		expect((await readDirEntries(harness.rulesDir)).map(entry => entry.name)).toContain("ts-no-any.md");
	});
});

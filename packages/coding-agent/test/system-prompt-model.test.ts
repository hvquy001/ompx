import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	buildSystemPrompt,
	describeResourceLimits,
	type SystemPromptToolMetadata,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { modelPromptProfile, usesCodexTaskPrompt } from "@oh-my-pi/pi-coding-agent/task/prompt-policy";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const EMPTY_TREE = {
	rootPath: "",
	rendered: "",
	truncated: false,
	totalLines: 0,
	agentsMdFiles: [],
};

describe("system prompt workstation block", () => {
	let tempDir = "";
	let tempHomeDir = "";
	let originalHome: string | undefined;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-model-"));
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-model-home-"));
		originalHome = process.env.HOME;
		process.env.HOME = tempHomeDir;
	});

	afterEach(cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome })));

	const render = async (model?: string) =>
		(
			await buildSystemPrompt({
				cwd: tempDir,
				contextFiles: [],
				skills: [],
				rules: [],
				toolNames: [],
				workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
				model,
			})
		).systemPrompt.join("\n\n");

	it("renders the model line into the workstation block only when a model is provided", async () => {
		expect(await render("anthropic/claude-opus-4")).toContain("Model: anthropic/claude-opus-4");
		expect(await render()).not.toContain("Model:");
	});

	// Regression (#4141): Bun on macOS 15+ makes `os.version()` return "unknown"; the block must identify the
	// host from platform + release instead.
	it(`identifies the host even when os.version() returns "unknown"`, async () => {
		spyOn(os, "version").mockReturnValue("unknown");
		spyOn(os, "platform").mockReturnValue("darwin");
		spyOn(os, "release").mockReturnValue("25.5.0");
		try {
			const rendered = await render();
			expect(rendered).toContain("OS: darwin 25.5.0");
			expect(rendered).not.toMatch(/OS: unknown|Kernel: unknown/);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("renders the first-turn reminder date from the startup local timezone rather than UTC", async () => {
		// The timezone is fixed at process start, so the scenario runs in a child process.
		const scenarioPath = path.join(tempDir, "prompt-date-timezone.test.ts");
		const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../src", file));
		await Bun.write(
			scenarioPath,
			`import { setSystemTime } from "bun:test";
import { renderDateCwdReminder } from ${source("session/date-cwd-reminder.ts")};
import { formatLocalCalendarDate } from ${source("utils/local-date.ts")};
setSystemTime(new Date("2026-07-01T03:15:00Z"));
const reminder = renderDateCwdReminder(formatLocalCalendarDate(), "/cwd");
setSystemTime();
if (!reminder.includes("Today: 2026-06-30") || reminder.includes("Today: 2026-07-01")) throw new Error(reminder);
`,
		);
		const child = Bun.spawn([process.execPath, scenarioPath], {
			cwd: tempDir,
			env: { ...process.env, HOME: tempHomeDir, TZ: "America/Los_Angeles" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
	});

	it("adds the OpenAI GPT model notes for GPT-5.6 and GPT-6 models only", async () => {
		const render = async (model: string) => {
			const { systemPrompt } = await buildSystemPrompt({
				cwd: tempDir,
				contextFiles: [],
				skills: [],
				rules: [],
				toolNames: [],
				workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
				model,
			});
			return systemPrompt.join("\n\n");
		};
		const astra = await render("openai-codex/gpt-6-astra");
		expect(astra).toContain("# OpenAI GPT model notes");
		expect(await render("openai-codex/gpt-5.6-sol")).toContain("# OpenAI GPT model notes");
		expect(await render("openai-codex/gpt-5.5")).not.toContain("# OpenAI GPT model notes");
		expect(await render("anthropic/claude-opus-5")).not.toContain("# OpenAI GPT model notes");
	});

	it("preserves project rules and tool context for codex-family model ids", async () => {
		const tools = new Map<string, SystemPromptToolMetadata>([
			["read", { label: "Read", description: "Read files", wireName: "read" }],
			["bash", { label: "Bash", description: "Run commands", wireName: "bash" }],
		]);

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [{ path: path.join(tempDir, "AGENTS.md"), content: "Project rule", depth: 0 }],
			skills: [],
			rules: [],
			tools,
			toolNames: ["read", "bash"],
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
			model: "openai-codex/gpt-5.2-codex",
		});
		const promptText = systemPrompt.join("\n\n");

		expect(promptText).toContain("read");
		expect(promptText).toContain("bash");
		expect(promptText).toContain("Project rule");
	});
});

describe("AgentSession model-change prompt refresh", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: string;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-model-session-"));
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	/** Two distinct registry models where `second` satisfies `accept`. */
	function pickModels(accept: (first: Model, second: Model) => boolean, first = modelRegistry.getAll()[0]) {
		const second = modelRegistry
			.getAll()
			.find(model => (model.provider !== first.provider || model.id !== first.id) && accept(first, model));
		if (!first || !second) throw new Error("Expected two distinct matching models in the registry");
		return [first, second] as const;
	}

	/** Starts a session on `from` (prompt "initial"), switches to `to`, and returns how often the prompt rebuilt. */
	async function switchModel(from: Model, to: Model, includeModelInPrompt: boolean, prompt: () => string[]) {
		authStorage.keys.setRuntime(from.provider, "key-a");
		authStorage.keys.setRuntime(to.provider, "key-b");
		let rebuilds = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: from, systemPrompt: ["initial"], tools: [], messages: [] },
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, includeModelInPrompt }),
			modelRegistry,
			toolRegistry: new Map(),
			rebuildSystemPrompt: async () => {
				rebuilds++;
				return { systemPrompt: prompt() };
			},
		});
		await session.setModel(to);
		return { session, rebuilds: () => rebuilds };
	}

	it("rebuilds the prompt with the new model when includeModelInPrompt is enabled, once per change", async () => {
		const [modelA, modelB] = pickModels(() => true);
		const rendered = () => [`model:${session?.model ? `${session.model.provider}/${session.model.id}` : ""}`];
		const { session: active, rebuilds } = await switchModel(modelA, modelB, true, rendered);
		expect(rebuilds()).toBe(1);
		expect(active.agent.state.systemPrompt).toEqual([`model:${modelB.provider}/${modelB.id}`]);

		// Re-selecting the same model leaves the rendered model unchanged → no rebuild.
		await active.setModel(modelB);
		expect(rebuilds()).toBe(1);
	});

	it("rebuilds a hidden-model prompt only when the task policy changes", async () => {
		const [sameA, sameB] = pickModels(
			(first, second) =>
				usesCodexTaskPrompt(first.id) === usesCodexTaskPrompt(second.id) &&
				modelPromptProfile(first.id) === modelPromptProfile(second.id) &&
				resolveDelegationBias(first) === resolveDelegationBias(second) &&
				// A context-window change can flip the effective tool-discovery mode,
				// which legitimately rebuilds the prompt; keep the pair comparable.
				first.contextWindow === second.contextWindow,
		);
		const same = await switchModel(sameA, sameB, false, () => ["unchanged"]);
		expect(same.rebuilds()).toBe(0);
		expect(same.session.agent.state.systemPrompt).toEqual(["initial"]);
		await same.session.dispose();

		const all = modelRegistry.getAll();
		const gated = all.find(model => resolveDelegationBias(model) === "gated");
		const restrained = all.find(model => resolveDelegationBias(model) === "restrained");
		if (!gated || !restrained) throw new Error("Expected gated and restrained delegation models");
		const changed = await switchModel(gated, restrained, false, () => ["policy changed"]);
		expect(changed.rebuilds()).toBe(1);
		expect(changed.session.agent.state.systemPrompt).toEqual(["policy changed"]);
	});

	it("rebuilds a hidden-model prompt when only the model-notes profile changes", async () => {
		const all = modelRegistry.getAll();
		const plain = all.find(model => !usesCodexTaskPrompt(model.id) && modelPromptProfile(model.id) === undefined);
		const gpt6 = all.find(model => !usesCodexTaskPrompt(model.id) && modelPromptProfile(model.id) === "openai-gpt");
		if (!plain || !gpt6) throw new Error("Expected a default-profile model and a GPT-6 model");
		const changed = await switchModel(plain, gpt6, false, () => ["notes changed"]);
		expect(changed.rebuilds()).toBe(1);
		expect(changed.session.agent.state.systemPrompt).toEqual(["notes changed"]);
	});
});

describe("system prompt resource limits", () => {
	const GiB = 1024 ** 3;
	const lines = (entries: Array<{ label: string; value: string }>) =>
		entries.map(entry => `- ${entry.label}: ${entry.value}`);

	it("states cgroup limits below the host's memory and CPU count", () => {
		expect(lines(describeResourceLimits({ memoryBytes: 2 * GiB, cpuCores: 1.5 }, 62 * GiB, 16))).toEqual([
			"- Memory limit: 2.0GB (cgroup; free/meminfo show the host's 62.0GB)",
			"- CPU limit: 1.5 cores (cgroup quota; nproc shows 16)",
		]);
		expect(lines(describeResourceLimits({ cpuCores: 1 }, 62 * GiB, 16))).toEqual([
			"- CPU limit: 1 core (cgroup quota; nproc shows 16)",
		]);
	});

	it("stays out of the prompt when the limits do not constrain the host", () => {
		expect(describeResourceLimits({}, 62 * GiB, 16)).toEqual([]);
		expect(describeResourceLimits({ memoryBytes: 128 * GiB, cpuCores: 16 }, 62 * GiB, 16)).toEqual([]);
	});
});

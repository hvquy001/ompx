import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as configCli from "@oh-my-pi/pi-coding-agent/cli/config-cli";
import ConfigCommand from "@oh-my-pi/pi-coding-agent/commands/config";
import { SETUP_CONFIG_VERSION } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import * as theme from "../src/ui/theme/service";
import { expectConfigExit, runConfig, runConfigJson, useTempAgentDir } from "./helpers/ucodingagen22";

const agentDir = useTempAgentDir("omp-config-cli-");
const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");

const getConfigPath = () => path.join(agentDir(), "config.yml");

const writeSettings = async (settings: Record<string, unknown>) => {
	await Bun.write(getConfigPath(), YAML.stringify(settings, null, 2));
};

const readSettings = async (): Promise<Record<string, unknown>> => {
	const content = await Bun.file(getConfigPath()).text();
	const parsed = YAML.parse(content);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	return parsed as Record<string, unknown>;
};

interface UpdatePayload {
	changed: boolean;
	setupVersion: number;
	currentVersion: number;
	changedPaths?: string[];
}

const updateConfig = () => runConfigJson<UpdatePayload>({ action: "update", flags: {} });

async function runCliProcess(args: string[], env: Record<string, string>) {
	const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		// A lone delimiter names no overlay yet stays set, so `.env` files cannot fill it at startup.
		env: { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: agentDir(), PI_CONFIG_FILES: path.delimiter, ...env },
	});
	const [exitCode, output, error] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, output, error };
}

describe("config CLI schema coverage", () => {
	const executionCompressionSettings: string[] = ["rtk.enabled", "caveman.enabled", "ponytail.enabled"];

	it.each(executionCompressionSettings)(
		"reports %s as a default-on boolean and persists an explicit false override",
		async (key: string) => {
			// `get --json` also echoes the schema description; only key/value/type are the contract this test defends.
			const read = async () => {
				const { value, type } = await runConfigJson<{ value: unknown; type: string }>({
					action: "get",
					key,
					flags: {},
				});
				return { value, type };
			};
			expect(await read()).toEqual({ value: true, type: "boolean" });

			await runConfig({ action: "set", key, value: "false", flags: { json: true } });
			expect(await read()).toEqual({ value: false, type: "boolean" });
		},
	);

	it("renders record settings as JSON with their record type in text output", async () => {
		const line = (await runConfig({ action: "list", flags: {} })).split("\n").find(l => l.includes("modelRoles ="));
		expect(line).toMatch(/modelRoles = \{.*\}.*\(record\)/);
		expect(line).not.toContain("[object Object]");
	});

	it.each([
		["modelRoles", '{"default":"claude-opus-4-6"}', "record", { default: "claude-opus-4-6" }],
		["providers.maxInFlightRequests", '{"openai":2.8,"anthropic":1}', "record", { openai: 2, anthropic: 1 }],
		["enabledModels", '["claude-opus-4-6","gpt-5.3-codex"]', "array", ["claude-opus-4-6", "gpt-5.3-codex"]],
		["compaction.idleThresholdTokens", "300000", "number", 300000],
		["compaction.idleTimeoutSeconds", "600", "number", 600],
		["defaultThinkingLevel", "max", "enum", "max"],
	])("sets and gets %s from %s", async (key, value, type, expected) => {
		await runConfig({ action: "set", key, value, flags: { json: true } });
		expect(await runConfigJson({ action: "get", key, flags: {} })).toMatchObject({ key, type, value: expected });
	});

	it.each([
		[
			"providers.maxInFlightRequests",
			'{"openai":"2","anthropic":0}',
			"Provider request limits must be positive numbers: openai, anthropic",
		],
		[
			"statusLine.leftSegments",
			'["modle","git"]',
			'Unknown status line segment: "modle". Valid status line segments: pi, status, model',
		],
	])("rejects invalid %s values", async (key, value, message) => {
		await expectConfigExit({ action: "set", key, value, flags: { json: true } }, message);
	});

	it("fully flushes JSON larger than a pipe buffer", async () => {
		const { exitCode, output, error } = await runCliProcess(["config", "list", "--json"], {});
		expect([exitCode, error]).toEqual([0, ""]);
		expect(Buffer.byteLength(output)).toBeGreaterThan(65_536);
		expect(JSON.parse(output)).toMatchObject({ modelRoles: { type: "record" } });
	});

	it("reports the value written to config.yml and the layer that still overrides it", async () => {
		const overlayPath = path.join(agentDir(), "overlay.yml");
		await Bun.write(overlayPath, "compaction:\n  enabled: false\n");
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		process.env.PI_CONFIG_FILES = overlayPath;
		try {
			expect(await runConfigJson({ action: "set", key: "compaction.enabled", value: "true", flags: {} })).toEqual({
				key: "compaction.enabled",
				value: true,
				overriddenBy: "overlay",
			});
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
		}
	});

	it("loads PI_CONFIG_FILES overlays in path-list order", async () => {
		const overlays = ["high", "max"].map(level => path.join(agentDir(), `${level}-overlay.yml`));
		await Promise.all(
			overlays.map(file => Bun.write(file, `defaultThinkingLevel: ${path.basename(file, "-overlay.yml")}\n`)),
		);
		const { exitCode, output, error } = await runCliProcess(["config", "get", "defaultThinkingLevel", "--json"], {
			PI_CONFIG_FILES: overlays.join(path.delimiter),
		});
		expect([exitCode, error]).toEqual([0, ""]);
		expect(JSON.parse(output)).toMatchObject({ key: "defaultThinkingLevel", value: "max", type: "enum" });
	});
});

describe("config update", () => {
	it("persists setup config migration values and preserves explicit custom values", async () => {
		await writeSettings({
			setupVersion: 0,
			modelRoles: {
				default: "custom/default",
			},
			task: {
				agentModelOverrides: {
					qa: "custom/qa",
				},
			},
			memory: {
				backend: "local",
			},
			theme: {
				dark: "custom-dark",
			},
			retry: {
				fallbackChains: {
					task: ["custom/task-primary", "custom/task-secondary"],
					"openai-codex/gpt-5.6-sol": ["custom/sol-primary"],
				},
			},
		});

		expect(await updateConfig()).toMatchObject({
			changed: true,
			setupVersion: SETUP_CONFIG_VERSION,
			currentVersion: SETUP_CONFIG_VERSION,
		});

		const onDisk = await readSettings();
		expect(onDisk.setupVersion).toBe(SETUP_CONFIG_VERSION);
		expect(onDisk.modelRoles).toEqual({
			default: "custom/default",
			task: "openai-codex/gpt-5.6-terra:medium",
			smol: "cerebras/gpt-oss-120b",
			slow: "openai-codex/gpt-5.6-sol:high",
			plan: "openai-codex/gpt-5.6-sol:xhigh",
			designer: "anthropic/claude-opus-5",
			commit: "openai-codex/gpt-5.6-luna:high",
		});
		expect((onDisk.task as Record<string, unknown>).agentModelOverrides).toEqual({
			designer: "anthropic/claude-opus-5",
			explore: "pi/smol",
			frontend_ui: "tnx/designer",
			oracle: "openai-codex/gpt-5.6-sol:high",
			plan: "anthropic/claude-fable-5:high",
			qa: "custom/qa",
			tester: "openai-codex/gpt-5.6-sol:medium",
			quick_task: "openai-codex/gpt-5.6-luna:high",
			reviewer: "openai-codex/gpt-5.6-sol:high",
			task: "openai-codex/gpt-5.6-terra:medium",
			ui_ux_reviewer: "anthropic/claude-opus-5",
			ux_copywriter: "anthropic/claude-opus-5",
		});
		expect(onDisk.memory).toEqual({ backend: "local" });
		expect(onDisk.retry).toEqual({
			fallbackChains: {
				task: ["custom/task-primary", "custom/task-secondary"],
				smol: ["openai-codex/gpt-5.3-codex-spark", "anthropic/claude-haiku-4-5"],
				plan: ["anthropic/claude-fable-5:high", "anthropic/claude-opus-4-8:max", "openai-codex/gpt-5.5:xhigh"],
				"openai-codex/gpt-5.6-sol": ["custom/sol-primary"],
				"tnx/openrouter/deepseek/deepseek-v4.1-flash": ["anthropic/claude-opus-5:high"],
				"anthropic/claude-fable-5-1": ["openai-codex/gpt-6-astra:high", "anthropic/claude-opus-5:high"],
				"anthropic/claude-fable-5": ["openai-codex/gpt-6-astra:high", "anthropic/claude-opus-5:high"],
			},
		});
		expect(onDisk.workflow).toBeUndefined();
		expect(onDisk.hindsight).toBeUndefined();
		expect(onDisk.hideThinkingBlock).toBeUndefined();
		expect(onDisk.symbolPreset).toBeUndefined();
		expect((onDisk.task as Record<string, unknown>).showResolvedModelBadge).toBeUndefined();
	});

	it("updates an existing empty config file", async () => {
		await Bun.write(getConfigPath(), "");

		expect(await updateConfig()).toMatchObject({
			changed: true,
			setupVersion: SETUP_CONFIG_VERSION,
			currentVersion: SETUP_CONFIG_VERSION,
		});
		expect((await readSettings()).setupVersion).toBe(SETUP_CONFIG_VERSION);
	});

	it("reports unchanged JSON and leaves config stable on a second run", async () => {
		await writeSettings({
			setupVersion: 0,
			modelRoles: {
				default: "custom/default",
			},
		});

		await updateConfig();
		const firstMigration = await readSettings();

		expect(await updateConfig()).toMatchObject({
			changed: false,
			setupVersion: SETUP_CONFIG_VERSION,
			currentVersion: SETUP_CONFIG_VERSION,
		});
		expect(await readSettings()).toEqual(firstMigration);
	});

	it("updates setupVersion 3 routes once and reports the migrated public paths", async () => {
		await writeSettings({
			setupVersion: 3,
			modelRoles: {
				default: "openai-codex/gpt-5.5:xhigh",
				smol: "tnx/smol",
				designer: "tnx/designer:medium",
				custom_role: "custom/role-model",
			},
			task: {
				agentModelOverrides: {
					quick_task: "openai-codex/gpt-5.5:low",
					qa: "openai-codex/gpt-5.5:high",
					custom_agent: "custom/agent-model",
				},
			},
		});

		expect(await updateConfig()).toEqual({
			changed: true,
			setupVersion: SETUP_CONFIG_VERSION,
			currentVersion: SETUP_CONFIG_VERSION,
			changedPaths: [
				"dev.autoqaConsent",
				"display.syntaxHighlighting",
				"learning.classifierModels",
				"learning.enabled",
				"memory.backend",
				"modelRoles",
				"retry.fallbackChains",
				"setupVersion",
				"task.agentModelOverrides",
			],
		});
		const firstMigration = await readSettings();
		expect(firstMigration.setupVersion).toBe(SETUP_CONFIG_VERSION);
		expect(firstMigration.modelRoles).toEqual({
			default: "openai-codex/gpt-5.6-sol:xhigh",
			task: "openai-codex/gpt-5.6-terra:medium",
			smol: "cerebras/gpt-oss-120b",
			slow: "openai-codex/gpt-5.6-sol:high",
			plan: "openai-codex/gpt-5.6-sol:xhigh",
			designer: "anthropic/claude-opus-5",
			commit: "openai-codex/gpt-5.6-luna:high",
			custom_role: "custom/role-model",
		});
		expect((firstMigration.task as Record<string, unknown>).agentModelOverrides).toEqual({
			designer: "anthropic/claude-opus-5",
			explore: "pi/smol",
			frontend_ui: "tnx/designer",
			oracle: "openai-codex/gpt-5.6-sol:high",
			plan: "anthropic/claude-fable-5:high",
			qa: "openai-codex/gpt-5.6-sol:high",
			tester: "openai-codex/gpt-5.6-sol:medium",
			quick_task: "openai-codex/gpt-5.6-luna:high",
			reviewer: "openai-codex/gpt-5.6-sol:high",
			task: "openai-codex/gpt-5.6-terra:medium",
			ui_ux_reviewer: "anthropic/claude-opus-5",
			ux_copywriter: "anthropic/claude-opus-5",
			custom_agent: "custom/agent-model",
		});

		expect(await updateConfig()).toEqual({
			changed: false,
			setupVersion: SETUP_CONFIG_VERSION,
			currentVersion: SETUP_CONFIG_VERSION,
			changedPaths: [],
		});
		expect(await readSettings()).toEqual(firstMigration);
	});

	it("parses update as a config action without requiring a key or value", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new Error("process.exit");
		}) as typeof process.exit);
		vi.spyOn(theme, "initTheme").mockImplementation(() => {});
		const run = vi.spyOn(configCli, "runConfigCommand").mockResolvedValue(undefined);

		await new ConfigCommand(["update", "--json"], { bin: "ompx", version: "test", commands: new Map() }).run();

		expect(run).toHaveBeenCalledTimes(1);
		expect(run).toHaveBeenCalledWith({
			action: "update",
			key: undefined,
			value: undefined,
			flags: { json: true, scope: undefined, config: undefined },
		});
	});
});

describe("config list --scope", () => {
	let projectDir: TempDir;
	const originalProjectDir = getProjectDir();
	const writeConfigs = (global: string, project = "defaultThinkingLevel: high\n") =>
		Promise.all([
			Bun.write(path.join(agentDir(), "config.yml"), global),
			Bun.write(path.join(projectDir.path(), ".omp", "config.yml"), project),
		]);
	const listLayer = (scope: "global" | "project") =>
		runConfigJson<Record<string, Record<string, unknown>>>({ action: "list", flags: { scope } });

	beforeEach(() => {
		projectDir = TempDir.createSync("omp-config-cli-project-");
		setProjectDir(projectDir.path());
	});

	afterEach(async () => {
		setProjectDir(originalProjectDir);
		await projectDir.remove().catch(() => {});
	});

	it("lists only the keys the global file sets, path-scoped entries as written", async () => {
		await writeConfigs(
			[
				"enabledModels:",
				"  - anthropic/claude-sonnet-4-5",
				`  - path: ${projectDir.path()}`,
				"    models: [openai/gpt-5]",
				"compaction:",
				"  enabled: false",
				"hindsight:",
				"  apiToken: secret-token",
				// Current setup version: an older file would be migrated and persist the setup defaults too.
				`setupVersion: ${SETUP_CONFIG_VERSION}`,
				"",
			].join("\n"),
		);
		const layer = await listLayer("global");
		expect(Object.keys(layer).toSorted()).toEqual([
			"compaction.enabled",
			"enabledModels",
			"hindsight.apiToken",
			"setupVersion",
		]);
		expect(layer.enabledModels.value).toEqual([
			"anthropic/claude-sonnet-4-5",
			{ path: projectDir.path(), models: ["openai/gpt-5"] },
		]);
		expect(layer["compaction.enabled"]).toMatchObject({ value: false, type: "boolean" });
		expect(layer["hindsight.apiToken"]).toEqual({ redacted: true, type: "string", description: expect.any(String) });
		for (const key in layer) expect(layer[key]).not.toHaveProperty("source");
	});

	it("lists the project layer of the current directory", async () => {
		await writeConfigs(
			"compaction:\n  enabled: false\n",
			"defaultThinkingLevel: high\nenabledModels: [openai/gpt-5]\n",
		);
		expect(await listLayer("project")).toEqual({
			defaultThinkingLevel: expect.objectContaining({ value: "high" }),
			enabledModels: expect.objectContaining({ value: ["openai/gpt-5"], type: "array" }),
		});
	});

	it("prints the layer's keys in text output and masks credentials", async () => {
		await writeConfigs("compaction:\n  enabled: false\nhindsight:\n  apiToken: secret-token\n");
		const text = await runConfig({ action: "list", flags: { scope: "global" } });
		expect(text).toContain("compaction.enabled = false");
		expect(text).toContain("hindsight.apiToken = ********");
		expect(text).not.toContain("secret-token");
		expect(text).not.toContain("defaultThinkingLevel");
	});

	it("rejects --scope on actions other than list", async () => {
		await expectConfigExit({ action: "set", key: "compaction.enabled", value: "false", flags: { scope: "project" } });
	});
});

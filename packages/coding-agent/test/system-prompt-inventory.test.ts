import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSystemPrompt as buildSdkSystemPrompt,
	type BuildSystemPromptOptions as SdkPromptOptions,
} from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	buildSystemPromptToolMetadata,
	DEFAULT_SYSTEM_PROMPT_TOOL_NAMES,
	projectSystemPromptToolMetadata,
	type SystemPromptToolMetadata,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { createTools, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { buildSkillPromptMessage, loadSkills } from "../src/extensibility/skills";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const TOOLS = new Map<string, SystemPromptToolMetadata>([
	[
		"read",
		{
			label: "Read",
			description: "Reads files from disk.",
			readsSkillUris: true,
			parameters: { type: "object", properties: { path: { type: "string" } } },
		},
	],
	[
		"bash",
		{
			label: "Bash",
			description: "Executes a shell command.",
			readsSkillUris: true,
			parameters: { type: "object", properties: { command: { type: "string" } } },
		},
	],
]);

const DIRECT_WEB_SEARCH: SystemPromptToolMetadata = {
	label: "Direct Web",
	description: "Provider-callable direct search.",
	parameters: { type: "object", properties: {} },
};

const SDK_TOOL: Tool = {
	name: "sdk_custom",
	label: "SDK Custom",
	description: "SDK-provided custom tool.",
	parameters: { type: "object", properties: {} },
	approval: "read",
	async execute() {
		return { content: [{ type: "text", text: "ok" }] };
	},
};

const EMPTY_TREE = {
	rootPath: "",
	rendered: "",
	truncated: false,
	totalLines: 0,
	agentsMdFiles: [],
};

const BUNDLED_PROMPT_SKILL_NAMES = [
	"archify",
	"bug-hunting",
	"code-review-lens",
	"concurrency-correctness",
	"caveman",
	"database-craft",
	"dependency-doctor",
	"feature-anatomy",
	"feature-gym",
	"git-craft",
	"hallmark",
	"humanizer",
	"i-have-adhd",
	"incident-response",
	"migration-upgrade",
	"ponytail",
	"refactoring-safely",
	"rtk",
	"stop-slop",
	"subagents-development",
	"verify-before-done",
	"writing-tests-that-matter",
] as const;
type GetterCounts = Record<"label" | "wireName" | "description" | "parameters" | "examples", number>;
const NO_READS: GetterCounts = { label: 0, wireName: 0, description: 0, parameters: 0, examples: 0 };
const NAME_READS: GetterCounts = { ...NO_READS, label: 1, wireName: 1 };

/**
 * Tool metadata whose getters count their reads. `values` supplies each getter's value; a getter without one
 * throws, proving it was never read.
 */
function countingTool(
	name: string,
	reads: Map<string, GetterCounts>,
	values: () => Partial<Record<keyof GetterCounts, unknown>>,
): Tool & { wireName?: string } {
	const counts = { ...NO_READS };
	reads.set(name, counts);
	const read = (key: keyof GetterCounts) => {
		counts[key] += 1;
		const all = values();
		if (!(key in all)) throw new Error(`${name} ${key} getter was read`);
		return all[key] as never;
	};
	return {
		name,
		approval: "read",
		get label() {
			return read("label");
		},
		get customWireName() {
			return read("wireName");
		},
		get wireName() {
			return read("wireName");
		},
		get description() {
			return read("description");
		},
		get parameters() {
			return read("parameters");
		},
		get examples() {
			return read("examples");
		},
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
	};
}

/** The tool list section: up to the next top-level or regular section heading. */
function inventoryFrom(text: string): string {
	const start = text.indexOf("# Tool Inventory");
	expect(start).toBeGreaterThan(-1);
	const ends = ["\n⁂ ", "\n# "].map(marker => text.indexOf(marker, start + 1)).filter(index => index > start);
	return text.slice(start, ends.length > 0 ? Math.min(...ends) : text.length);
}

/** Tool names on the compact inventory line. */
const inventoryNames = (text: string) => (inventoryFrom(text).trim().split("\n")[1] ?? "").split(", ");

describe("system prompt tool inventory", () => {
	let tempDir = "";
	let tempHomeDir = "";
	let originalHome: string | undefined;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-inv-"));
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-inv-home-"));
		originalHome = process.env.HOME;
		process.env.HOME = tempHomeDir;
	});

	afterEach(cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome })));

	/** Builds the prompt with empty context; returns its blocks and their joined text. */
	async function prompt(options: Partial<BuildSystemPromptOptions> = {}) {
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		return { blocks: systemPrompt, text: systemPrompt.join("\n\n") };
	}

	async function renderWithCompactTool(): Promise<string> {
		const tools = new Map<string, SystemPromptToolMetadata>(TOOLS);
		tools.set("compact", {
			label: "Compact",
			description: "Archives context for later retrieval.",
			parameters: { type: "object", properties: {} },
		});
		return (
			await prompt({
				toolNames: ["read", "bash", "compact"],
				tools,
				nativeTools: true,
				inlineToolDescriptors: false,
			})
		).text;
	}

	async function renderOrchestratorPrompt(): Promise<string> {
		const tools = new Map<string, SystemPromptToolMetadata>(TOOLS);
		tools.set("task", {
			label: "Task",
			description: "Runs subagents.",
			parameters: { type: "object", properties: { tasks: { type: "array" } } },
		});
		return (
			await prompt({
				toolNames: ["read", "bash", "task"],
				tools,
				nativeTools: true,
				inlineToolDescriptors: false,
				eagerTasks: true,
			})
		).text;
	}

	function executionHarnessFrom(text: string): string {
		const harnessStart = text.indexOf("\n<execution-harness>\n");
		const harnessEnd = text.indexOf("\n</execution-harness>\n");
		expect(harnessStart).toBeGreaterThan(-1);
		expect(harnessEnd).toBeGreaterThan(harnessStart);
		return text.slice(harnessStart, harnessEnd);
	}

	async function executionHarnessSkillContent(): Promise<string> {
		const { skills } = await loadSkills({ cwd: tempDir });
		const skill = skills.find(item => item.name === "execution-harness");
		expect(skill).toBeDefined();
		return skill?.content ?? "";
	}

	function reportSectionFrom(text: string): string {
		expect(text.match(/^<report>$/gm) ?? []).toHaveLength(1);
		expect(text.match(/^<\/report>$/gm) ?? []).toHaveLength(1);
		const reportStart = /^<report>$/m.exec(text)?.index ?? -1;
		const reportEnd = /^<\/report>$/m.exec(text)?.index ?? -1;
		expect(reportStart).toBeGreaterThan(-1);
		expect(reportEnd).toBeGreaterThan(reportStart);
		return text.slice(reportStart, reportEnd + "</report>".length);
	}

	const skill = (name: string, hide?: boolean) => ({
		name,
		description: `${name} description`,
		filePath: path.join(tempDir, "SKILL.md"),
		baseDir: tempDir,
		source: "test",
		...(hide ? { hide } : {}),
	});

	function toolSession(settings = Settings.isolated()): ToolSession {
		return { cwd: tempDir, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings };
	}

	it("builds full metadata from tools, applying the legacy overrides map", () => {
		const tools = new Map([[SDK_TOOL.name, SDK_TOOL]]);
		expect([...buildSystemPromptToolMetadata(tools).entries()]).toEqual([
			[
				"sdk_custom",
				expect.objectContaining({
					label: "SDK Custom",
					description: "SDK-provided custom tool.",
					parameters: { type: "object", properties: {} },
				}),
			],
		]);
		const overrides = { label: "Overridden label", description: "Overridden.", wireName: "sdk_custom_wire" };
		expect(buildSystemPromptToolMetadata(tools, { sdk_custom: overrides }).get("sdk_custom")).toMatchObject({
			...overrides,
			parameters: { type: "object", properties: {} },
		});
	});

	it("snapshots every full metadata getter once per rebuild and keeps fresh values", async () => {
		let revision = 1;
		const reads = new Map<string, GetterCounts>();
		const values = (name: string) => () => ({
			label: `${name} label r${revision}`,
			wireName: `${name}_wire_r${revision}`,
			description: `${name} description r${revision}`,
			parameters: {
				type: "object",
				properties: { [`arg_r${revision}`]: { type: "string" } },
				required: [`arg_r${revision}`],
			},
			examples: [{ caption: `${name} example r${revision}`, note: `note r${revision}` }],
		});
		const tools = new Map<string, Tool>(
			["read", "edit"].map(name => [name, countingTool(name, reads, values(name))]),
		);
		const allReads = (n: number) =>
			[...reads.values()].map(() => ({ label: n, wireName: n, description: n, parameters: n, examples: n }));

		const first = projectSystemPromptToolMetadata(tools, { mode: "full" });
		expect([...first.keys()]).toEqual(["read", "edit"]);
		expect(first.get("edit")).toEqual(values("edit")());
		expect([...reads.values()]).toEqual(allReads(1));

		const render = async (tools: Map<string, SystemPromptToolMetadata>) =>
			(await prompt({ toolNames: ["edit", "read"], tools, nativeTools: false, inlineToolDescriptors: false })).text;
		const firstText = await render(first);
		expect(firstText.indexOf("type edit_wire_r1 = (")).toBeLessThan(firstText.indexOf("type read_wire_r1 = ("));
		expect(firstText).toContain("edit description r1");
		expect(firstText).toContain("arg_r1: string,");

		revision = 2;
		const second = projectSystemPromptToolMetadata(tools, { mode: "full" });
		expect(second.get("edit")).toMatchObject({ description: "edit description r2", wireName: "edit_wire_r2" });
		expect(first.get("edit")?.description).toBe("edit description r1");
		expect([...reads.values()]).toEqual(allReads(2));
		const text = await render(second);
		expect(text.indexOf("type edit_wire_r2 = (")).toBeLessThan(text.indexOf("type read_wire_r2 = ("));
		expect(text).toContain("arg_r2: string,");
		expect(text).not.toContain("edit description r1");
	});

	it("projects compact metadata in active order and renders a native inventory without reading descriptors", async () => {
		const reads = new Map<string, GetterCounts>();
		const tools = new Map<string, Tool>([
			["inactive", countingTool("inactive", reads, () => ({ label: "Inactive", wireName: undefined }))],
			["read", countingTool("read", reads, () => ({ label: "Read", wireName: undefined }))],
			["edit", countingTool("edit", reads, () => ({ label: "Edit", wireName: "apply_patch" }))],
		]);

		const metadata = projectSystemPromptToolMetadata(tools, { mode: "compact", toolNames: ["edit", "read"] });
		expect([...metadata.keys()]).toEqual(["edit", "read"]);
		expect(metadata.get("edit")).toMatchObject({ label: "Edit", wireName: "apply_patch" });
		expect(Object.fromEntries(reads)).toEqual({ inactive: NO_READS, read: NAME_READS, edit: NAME_READS });

		const { text } = await prompt({
			toolNames: ["edit", "read"],
			tools: metadata,
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		expect(inventoryFrom(text).trim()).toBe("# Tool Inventory\napply_patch, read");

		// Rendering raw metadata reads only names too: no descriptor records are constructed.
		reads.clear();
		const raw = new Map<string, SystemPromptToolMetadata>([
			["read", countingTool("read", reads, () => ({ label: "Read", wireName: undefined }))],
			["edit", countingTool("edit", reads, () => ({ label: "Edit", wireName: "apply_patch" }))],
		]);
		const native = await prompt({
			toolNames: ["edit", "read"],
			tools: raw,
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		expect(inventoryFrom(native.text).trim()).toBe("# Tool Inventory\napply_patch, read");
		expect([...reads.values()]).toEqual([NAME_READS, NAME_READS]);
	});

	it.each([
		{ nativeTools: true, inlineToolDescriptors: false, namespace: false },
		{ nativeTools: false, inlineToolDescriptors: false, namespace: true },
		{ nativeTools: true, inlineToolDescriptors: true, namespace: true },
	])(
		"renders the functions namespace only for non-native tools or inlined descriptors: %o",
		async ({ nativeTools, inlineToolDescriptors, namespace }) => {
			const { text } = await prompt({
				toolNames: ["read", "bash"],
				tools: TOOLS,
				nativeTools,
				inlineToolDescriptors,
			});
			if (namespace) {
				expect(text).toContain("namespace functions {");
				expect(text).toContain("type read = (_: {");
				expect(text).toContain("Executes a shell command.");
				expect(text).not.toContain("\nread, bash");
				expect(text).not.toContain("<tool name=");
			} else {
				expect(inventoryNames(text)).toEqual(["read", "bash"]);
				expect(text).not.toContain("namespace functions");
				expect(text).not.toContain("Reads files from disk.");
			}
		},
	);

	it("teaches that compact schedules stale context archival at turn boundaries", async () => {
		const text = await renderWithCompactTool();
		const compactGuidance = text.match(/.{0,500}compact.{0,700}/gis)?.join("\n---\n") ?? "";
		expect(compactGuidance).toMatch(/compact/i);
		expect(compactGuidance).toMatch(/schedul\w*[\s\S]{0,220}archiv\w*|archiv\w*[\s\S]{0,220}schedul\w*/i);
		expect(compactGuidance).toMatch(
			/(?:stale|older)[\s\S]{0,260}context[\s\S]{0,260}(?:no longer needed|not needed (?:for )?next)|context[\s\S]{0,260}(?:no longer needed|not needed (?:for )?next)/i,
		);
		expect(compactGuidance).toMatch(/last action|end[- ]of[- ]turn|end of your turn|before ending (?:your )?turn/i);
	});

	it("marks the default system prompt's stable prefix as globally cacheable", async () => {
		const result = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read", "bash"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});

		// Core (settings-stable) and session (tools/skills/rules/modes) blocks are both
		// globally shareable; sessions that differ only in toggles still share the core.
		expect(result.systemPromptCache).toEqual({ globalPrefixBlocks: 2 });
		expect(result.systemPrompt[0]).toContain("# Role");
		expect(result.systemPrompt[0]).not.toContain("# Tool Inventory");
		expect(result.systemPrompt[1]).toContain("# Tool Inventory");
		expect(result.systemPrompt.join("\n")).not.toContain("@@session-block-boundary@@");
	});

	it("omits the global cache hint when a custom system prompt is explicit", async () => {
		const result = await buildSystemPrompt({
			cwd: tempDir,
			customPrompt: "Follow the repository conventions.",
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read", "bash"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});

		expect(result.systemPromptCache).toBeUndefined();
	});

	it("references mounted-only tools by their bare command name", async () => {
		const { text } = await prompt({
			toolNames: ["read", "bash"],
			tools: TOOLS,
			mountedCommands: [{ name: "lsp", summary: "Language server." }],
		});
		expect(text).toContain("MUST use `lsp` for definitions");
		expect(text).toContain("Run `lsp references`");
	});

	it.each([
		{ toolNames: ["bash"], mountedCommands: [], expected: null },
		{ toolNames: ["edit"], mountedCommands: [], expected: "`apply_patch`" },
		{
			toolNames: ["edit", "read", "bash"],
			mountedCommands: [{ name: "grep", summary: "Search files." }],
			expected: "`read`/`grep`/`apply_patch`",
		},
	])(
		"lists only available workspace path tools in guidance: $toolNames",
		async ({ toolNames, mountedCommands, expected }) => {
			const tools = new Map(TOOLS);
			tools.set("edit", { label: "Edit", description: "Edits files.", wireName: "apply_patch" });
			const { blocks } = await prompt({
				toolNames: [...toolNames],
				tools,
				mountedCommands: [...mountedCommands],
				additionalWorkspaceRoots: [tempHomeDir],
			});
			const project = blocks.at(-1);
			expect(project).toContain("<workspace-roots>");
			if (expected === null) expect(project).not.toContain("Use absolute paths under these roots");
			else expect(project).toContain(`Use absolute paths under these roots to ${expected}.`);
		},
	);

	it("renders exactly one of the map-unknown-code, explore and inline-first delegation rules per bias", async () => {
		const rules = async (delegationBias: DelegationBias, eagerTasks: boolean) => {
			const tools = new Map<string, SystemPromptToolMetadata>([
				...TOOLS,
				[
					"task",
					{ label: "Task", description: "Runs delegated work.", parameters: { type: "object", properties: {} } },
				],
			]);
			const { text } = await prompt({ toolNames: ["read", "task"], tools, delegationBias, eagerTasks });
			return ["Map unknown code via `task`", "Unfamiliar subsystem?", "Inline first."].map(
				needle => text.split(needle).length - 1,
			);
		};
		expect(await rules("eager", false)).toEqual([1, 0, 0]);
		expect(await rules("eager", true)).toEqual([1, 0, 0]);
		expect(await rules("balanced", false)).toEqual([0, 1, 0]);
		expect(await rules("balanced", true)).toEqual([1, 0, 0]);
		expect(await rules("restrained", true)).toEqual([1, 0, 0]);
		expect(await rules("restrained", false)).toEqual([0, 0, 1]);
		expect(await rules("gated", true)).toEqual([0, 0, 0]);
	});

	it("appends each advertised prelude's guidance as its own block, keeping preludes out of the inventory", async () => {
		const tools = new Map(TOOLS);
		tools.set("eval", {
			label: "Eval",
			description: "Runs code cells.",
			parameters: { type: "object", properties: {} },
		});
		const { blocks, text } = await prompt({
			toolNames: ["read", "eval"],
			tools,
			nativeTools: true,
			inlineToolDescriptors: true,
			evalPreludes: [{ name: "browser" }, { name: "computer", guidance: "COMPUTER-GUIDANCE" }],
		});
		expect(blocks).toContain("COMPUTER-GUIDANCE");
		expect(blocks.filter(block => block.includes("COMPUTER-GUIDANCE"))).toHaveLength(1);
		// Prelude names still drive the verification bullets.
		expect(text).toContain("Native desktop: JS/Python eval `computer` helpers");
		expect(text).not.toContain("No runtime for changed surface");
		expect(text).toContain("type eval = (");
		expect(text).not.toContain("type computer = (");
	});

	it.each([
		{ nativeTools: true, directDefinition: false },
		{ nativeTools: false, directDefinition: false },
		{ nativeTools: true, directDefinition: true },
		{ nativeTools: false, directDefinition: true },
	])(
		"lists a mounted command in the inventory only when a direct tool shares its name: %o",
		async ({ nativeTools, directDefinition }) => {
			const tools = new Map(TOOLS);
			if (directDefinition) tools.set("web_search", DIRECT_WEB_SEARCH);
			const { text } = await prompt({
				toolNames: ["read", "web_search"],
				tools,
				nativeTools,
				inlineToolDescriptors: false,
				mountedCommands: [{ name: "web_search", summary: "Searches the web." }],
				toolCommandDocs: "Mounted web search documentation.",
			});
			const inventory = nativeTools ? inventoryFrom(text) : text;

			if (directDefinition) {
				expect(inventory).toContain(nativeTools ? "\nread, web_search" : "type web_search = (");
				if (!nativeTools) expect(inventory).toContain(DIRECT_WEB_SEARCH.description);
			} else {
				expect(inventory).toContain(nativeTools ? "\nread" : "type read = (_: {");
				expect(inventory).not.toContain(nativeTools ? "web_search" : "type web_search = (");
				expect(text).toContain("# Tool Commands");
				expect(text).toContain("Mounted web search documentation.");
			}
		},
	);

	it("uses a conservative fallback inventory and keeps visible skills when no tools map is provided", async () => {
		const { text } = await prompt({ skills: [skill("prompt-authoring")] });
		expect(inventoryNames(text)).toEqual([...DEFAULT_SYSTEM_PROMPT_TOOL_NAMES]);
		expect(text).toContain("- prompt-authoring: prompt-authoring description");
	});

	it("omits eval guidance from tools and prompt when every eval backend is disabled", async () => {
		const tools = await createTools(toolSession(Settings.isolated({ "eval.py": false, "eval.js": false })), [
			"bash",
			"eval",
		]);
		const toolNames = tools.map(tool => tool.name);
		expect(toolNames).toEqual(["bash"]);
		expect(tools[0].description).not.toContain("`eval`");

		const { text } = await prompt({
			toolNames,
			tools: buildSystemPromptToolMetadata(new Map(tools.map(tool => [tool.name, tool]))),
			nativeTools: true,
			inlineToolDescriptors: true,
		});
		expect(text).not.toContain("Default for any compute");
		expect(text).not.toContain("use `eval` cells");
	});

	describe("skill URL guidance", () => {
		const fetchReader = () => new Map([["fetch", { ...SDK_TOOL, name: "fetch", readsSkillUris: true }]]);
		it.each<{
			name: string;
			options: () => Partial<BuildSystemPromptOptions>;
			guidance: boolean;
			listed?: boolean;
		}>([
			{
				name: "an override suppresses the skill URI reader",
				options: () => ({
					toolNames: ["read"],
					tools: buildSystemPromptToolMetadata(
						new Map([["read", { ...SDK_TOOL, name: "read", readsSkillUris: true }]]),
						{
							read: { readsSkillUris: false },
						},
					),
				}),
				guidance: false,
			},
			{
				name: "an override declares a skill URI reader",
				options: () => ({
					toolNames: ["custom-read"],
					tools: buildSystemPromptToolMetadata(new Map([["custom-read", { ...SDK_TOOL, name: "custom-read" }]]), {
						"custom-read": { readsSkillUris: true },
					}),
				}),
				guidance: true,
				listed: true,
			},
			{
				name: "a custom tool declares a skill URI reader",
				options: () => ({
					toolNames: ["fetch"],
					tools: new Map([
						...TOOLS,
						["fetch", { label: "Fetch", description: "Fetches URLs.", readsSkillUris: true }],
					]),
				}),
				guidance: true,
				listed: true,
			},
			{
				// Production compact projection (sdk.ts) joins mounted names into the direct names.
				name: "the reader is mounted",
				options: () => ({
					toolNames: [],
					tools: projectSystemPromptToolMetadata(fetchReader(), { mode: "compact", toolNames: ["fetch"] }),
					mountedCommands: [{ name: "fetch", summary: "Fetches URLs." }],
				}),
				guidance: true,
				listed: true,
			},
			{
				name: "compact projection drops the mounted reader",
				options: () => ({
					toolNames: [],
					tools: projectSystemPromptToolMetadata(fetchReader(), { mode: "compact", toolNames: [] }),
					mountedCommands: [{ name: "fetch", summary: "Fetches URLs." }],
				}),
				guidance: false,
			},
			{
				name: "bash is the only skill reader",
				options: () => ({ toolNames: ["bash"], tools: TOOLS }),
				guidance: true,
				listed: true,
			},
			{
				name: "glob is the only resolver",
				options: () => ({ toolNames: ["glob"], tools: TOOLS }),
				guidance: false,
				listed: false,
			},
			{
				name: "skills are hidden",
				options: () => ({ toolNames: ["read"], tools: TOOLS, skills: [skill("hidden-workflow", true)] }),
				guidance: true,
				listed: false,
			},
			{
				name: "skills are hidden under a custom prompt",
				options: () => ({
					toolNames: ["read"],
					tools: TOOLS,
					skills: [skill("hidden-workflow", true)],
					resolvedCustomPrompt: "Custom instructions.",
				}),
				guidance: true,
				listed: false,
			},
			{
				name: "no skills are loaded",
				options: () => ({ toolNames: ["read"], tools: TOOLS, skills: [] }),
				guidance: false,
			},
			{
				name: "a custom prompt has no skills",
				options: () => ({
					toolNames: ["read"],
					tools: TOOLS,
					skills: [],
					resolvedCustomPrompt: "Custom instructions.",
				}),
				guidance: false,
			},
		])("renders guidance only when a reader can open it: $name", async ({ options, guidance, listed }) => {
			const opts = { skills: [skill("the-skill")], ...options() };
			const { text } = await prompt(opts);
			if (!guidance && !opts.resolvedCustomPrompt) expect(text).toContain("# Internal URLs");
			expect(text.includes("skill://<name>")).toBe(guidance);
			const name = opts.skills[0]?.name;
			if (listed !== undefined && name) expect(text.includes(name)).toBe(listed);
			if (opts.resolvedCustomPrompt) expect(text).toContain(opts.resolvedCustomPrompt);
		});

		it("follows the SDK wrapper's provided tools", async () => {
			const sdkPrompt = async (options: SdkPromptOptions) =>
				(await buildSdkSystemPrompt({ cwd: tempDir, contextFiles: [], ...options })).systemPrompt.join("\n\n");

			expect(inventoryNames(await sdkPrompt({ skills: [], tools: [SDK_TOOL] }))).toEqual(["sdk_custom"]);
			const empty = await sdkPrompt({ skills: [skill("sdk-only-skill")], tools: [] });
			expect(empty).not.toContain("# Tool Inventory");
			expect(empty).not.toContain("skill://<name>");
			// A custom tool named read is no skill URI reader.
			const customRead = await sdkPrompt({
				customPrompt: "Custom instructions.",
				skills: [skill("hidden-sdk-skill", true)],
				tools: [{ ...SDK_TOOL, name: "read" }],
			});
			expect(customRead).toContain("Custom instructions.");
			expect(customRead).not.toContain("skill://<name>");

			// Real tools advertise loaded skills in the prompt but keep guidance out of their own definitions.
			const session = { ...toolSession(), skills: [skill("provider-skill")] };
			const tools = await createTools(session, ["read", "bash"]);
			expect(tools.find(tool => tool.name === "bash")?.description).not.toContain("skill://");
			expect(await sdkPrompt({ skills: session.skills, tools })).toContain("skill://<name>");
		});
	});

	it("renders scout and todo guidance only when those tools are available", async () => {
		const scout = async (scoutAvailable: boolean) =>
			(await prompt({ toolNames: ["read", "bash", "task"], tools: TOOLS, delegationBias: "eager", scoutAvailable }))
				.text;
		expect(await scout(true)).toContain("read-only scout");
		expect(await scout(false)).not.toContain("read-only scout");

		const todo = async (toolNames: string[]) =>
			(await prompt({ toolNames, tools: TOOLS, nativeTools: true, inlineToolDescriptors: false })).text;
		expect(await todo(["read", "bash", "todo"])).toContain("Update todos");
		expect(await todo(["read", "bash", "todo"])).toContain("Todo calls NEVER travel alone");
		expect(await todo(["read", "bash"])).not.toContain("Update todos");
		expect(await todo(["read", "bash"])).not.toContain("Todo calls NEVER travel alone");
		expect(await todo(["read", "bash"])).not.toContain("batch every todo op into the same message");
	});

	it("tells the agent to read matching skills before work", async () => {
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [
				{
					name: "frontend-design",
					description: "Frontend UI workflow",
					filePath: path.join(tempDir, "SKILL.md"),
					baseDir: tempDir,
					source: "test",
				},
			],
			rules: [],
			toolNames: ["read"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});
		const text = systemPrompt.join("\n\n");

		expect(text).toContain("<skills>");
		expect(text).toContain("- frontend-design: Frontend UI workflow");
	});

	it("renders the bundled frontend skill as a discoverable session skill", async () => {
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			rules: [],
			toolNames: ["read"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});
		const text = systemPrompt.join("\n\n");

		expect(text).toContain("<skills>");
		expect(text).toMatch(/- frontend-design: [^\n]*(frontend|UI|UX|design)/i);
	});

	it("requires verify-before-done before completion claims when bundled skills are available", async () => {
		const { skills } = await loadSkills({ cwd: tempDir });
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills,
			rules: [],
			toolNames: ["read"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});
		const text = systemPrompt.join("\n\n");

		expect(text).toMatch(/(?:skill:\/\/)?verify-before-done/i);
		expect(text).toMatch(
			/(?:MUST|REQUIRED|mandatory|required)[\s\S]{0,400}(?:skill:\/\/)?verify-before-done[\s\S]{0,400}(?:done|fixed|ready|complete|completion)|(?:skill:\/\/)?verify-before-done[\s\S]{0,400}(?:MUST|REQUIRED|mandatory|required)[\s\S]{0,400}(?:done|fixed|ready|complete|completion)/i,
		);
	});

	it("renders super_review critique and debate guidance in the normal prompt", async () => {
		const text = (await prompt({ nativeTools: true, inlineToolDescriptors: false })).text;
		const exactPricePattern = /(?:~?\$1\/(?:call|task)|~?\$5\/call)/;
		const superReviewGuidance = text.match(/# `super_review` critique checkpoints[\s\S]{0,2000}/)?.[0] ?? "";
		const superReviewPolicyViolations: string[] = [];

		if (!superReviewGuidance) {
			superReviewPolicyViolations.push("missing `super_review` guidance");
		}
		if (exactPricePattern.test(text)) {
			superReviewPolicyViolations.push("mentions exact super_review price/cost strings");
		}
		if (!/(?:final|locked)[\s\S]{0,80}plan[\s\S]{0,120}before[\s\S]{0,80}implementation/i.test(superReviewGuidance)) {
			superReviewPolicyViolations.push("missing final or locked plan review before implementation");
		}
		if (!/before[\s\S]{0,80}QA[\s\S]{0,80}(?:strategy|execution)/i.test(superReviewGuidance)) {
			superReviewPolicyViolations.push("missing QA strategy or execution review checkpoint");
		}
		if (!/before[\s\S]{0,80}(?:claiming|yielding)[\s\S]{0,120}(?:done|completion)/i.test(superReviewGuidance)) {
			superReviewPolicyViolations.push("missing done or completion evidence checkpoint");
		}
		if (!/plan documents? only[\s\S]{0,60}L3/i.test(superReviewGuidance)) {
			superReviewPolicyViolations.push("missing lane gate: plan documents are L3 or user-requested only");
		}
		if (
			!/brainstorm(?:ing)?[\s\S]{0,120}(?:options|approaches|choices)|(?:options|approaches|choices)[\s\S]{0,120}brainstorm(?:ing)?/i.test(
				superReviewGuidance,
			)
		) {
			superReviewPolicyViolations.push("missing brainstorming options guidance");
		}
		if (
			!/(?=[\s\S]*adversarial)(?=[\s\S]*(?:review|debate))(?=[\s\S]*(?:solution|choice|choices|approach|option))/i.test(
				superReviewGuidance,
			)
		) {
			superReviewPolicyViolations.push("missing adversarial review or debate of solution choices");
		}
		if (
			!/(?=[\s\S]*(?:compact|concise|lean)[\s\S]{0,120}(?:summary|context))(?=[\s\S]*(?:decision|options?|choices?)[\s\S]{0,120}(?:debate|review|decide|choose))(?=[\s\S]*constraints?)(?=[\s\S]*evidence)(?=[\s\S]*focused[\s\S]{0,80}questions?)/i.test(
				superReviewGuidance,
			)
		) {
			superReviewPolicyViolations.push(
				"missing lean context requirements: summary, decision/options, constraints/evidence, and focused questions",
			);
		}
		if (
			!/(?:avoid|do not|don't|unless|only)[\s\S]{0,180}(?:raw|full)[\s\S]{0,100}(?:context|history|file)[\s\S]{0,100}dumps?[\s\S]{0,180}(?:exact bytes|bytes matter)|(?:exact bytes|bytes matter)[\s\S]{0,180}(?:raw|full)[\s\S]{0,100}(?:context|history|file)[\s\S]{0,100}dumps?/i.test(
				superReviewGuidance,
			)
		) {
			superReviewPolicyViolations.push("missing raw context/history/file dump warning unless exact bytes matter");
		}

		expect(superReviewPolicyViolations).toEqual([]);
	});

	it("renders archive bundled skills and requires matching skill activation before work", async () => {
		const { skills } = await loadSkills({ cwd: tempDir });
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills,
			rules: [],
			toolNames: ["read"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});
		const text = systemPrompt.join("\n\n");
		const skillsBlockStart = text.indexOf("<skills>");
		const skillsBlockEnd = skillsBlockStart >= 0 ? text.indexOf("</skills>", skillsBlockStart) : -1;
		const skillsSection =
			skillsBlockStart >= 0
				? text.slice(skillsBlockStart, skillsBlockEnd >= 0 ? skillsBlockEnd + "</skills>".length : text.length)
				: "";
		const missingInSkillsSection = BUNDLED_PROMPT_SKILL_NAMES.filter(name => !skillsSection.includes(`- ${name}:`));
		const activationContracts = {
			requiresReadingBeforeActing:
				/(?:MUST|REQUIRED|must|required)[\s\S]{0,260}(?:read|load|invoke|use)[\s\S]{0,180}(?:matching|relevant|listed|applicable)[\s\S]{0,140}skills?[\s\S]{0,260}(?:before|prior to)[\s\S]{0,180}(?:act|acting|work|respond|answer|implement)|(?:before|prior to)[\s\S]{0,180}(?:act|acting|work|respond|answer|implement)[\s\S]{0,260}(?:MUST|REQUIRED|must|required)[\s\S]{0,260}(?:read|load|invoke|use)[\s\S]{0,180}(?:matching|relevant|listed|applicable)[\s\S]{0,140}skills?/i.test(
					text,
				),
			requiresApplyingMatchingSkills:
				/(?:MUST|REQUIRED|must|required)[\s\S]{0,260}(?:apply|follow|use)[\s\S]{0,180}(?:matching|relevant|listed|applicable)[\s\S]{0,140}skills?|(?:apply|follow|use)[\s\S]{0,180}(?:matching|relevant|listed|applicable)[\s\S]{0,140}skills?[\s\S]{0,260}(?:MUST|REQUIRED|must|required)/i.test(
					text,
				),
		};

		expect({
			hasSkillsBlock: skillsSection !== "",
			missingInSkillsSection,
			activationContracts,
		}).toEqual({
			hasSkillsBlock: true,
			missingInSkillsSection: [],
			activationContracts: {
				requiresReadingBeforeActing: true,
				requiresApplyingMatchingSkills: true,
			},
		});
	});

	it("routes bundled presentation and writing skills with proactive ADHD activation", async () => {
		const { skills } = await loadSkills({ cwd: tempDir });
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills,
			rules: [],
			toolNames: ["read"],
			tools: TOOLS,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		});
		const text = systemPrompt.join("\n\n");
		const skillsBlockStart = text.indexOf("<skills>");
		const skillsBlockEnd = skillsBlockStart >= 0 ? text.indexOf("</skills>", skillsBlockStart) : -1;
		const skillsSection =
			skillsBlockStart >= 0
				? text.slice(skillsBlockStart, skillsBlockEnd >= 0 ? skillsBlockEnd + "</skills>".length : text.length)
				: "";
		const missingSkillEntries = ["archify", "hallmark", "humanizer", "i-have-adhd", "ponytail", "stop-slop"].filter(
			name => !skillsSection.includes(`- ${name}:`),
		);

		expect(missingSkillEntries).toEqual([]);
		expect(text).toMatch(
			/(?=[^\n]*ADHD-friendly output)(?=[^\n]*skill:\/\/i-have-adhd)(?=[^\n]*proactively)(?=[^\n]*NEVER infer a diagnosis)[^\n]*/i,
		);
		expect(text).toMatch(
			/(?=[^\n]*Caveman Mode \(active\))(?=[^\n]*already loaded)(?=[^\n]*\/caveman off)(?=[^\n]*skill:\/\/caveman)[^\n]*/i,
		);
		expect(text).toMatch(/AI-tell prose cleanup[^\n]*skill:\/\/stop-slop/i);
		expect(text).toMatch(/Architecture presentation[^\n]*skill:\/\/archify/i);
		expect(text).toMatch(/Marketing or copywriting[^\n]*skill:\/\/humanizer/i);
		expect(text).toMatch(/Design\/UI[^\n]*skill:\/\/hallmark/i);
		expect(text).toMatch(
			/(?=[^\n]*implementation-plan design)(?=[^\n]*code-writing by the main agent or a subagent)(?=[^\n]*skill:\/\/ponytail)[^\n]*/i,
		);
	});

	it("autoloads frontend skill guidance that keeps internal feedback out of user UI copy", async () => {
		const { skills } = await loadSkills({ cwd: tempDir });
		const frontendSkill = skills.find(skill => skill.name === "frontend-design");
		expect(frontendSkill).toBeDefined();
		if (!frontendSkill) return;

		const { message } = await buildSkillPromptMessage(frontendSkill, "", "autoload");

		expect(message).toMatch(/No internal-note leakage in any rendered string/i);
		expect(message).toMatch(/frontend-ui-copy hard rule/i);
	});

	it("renders work profiling, advisory interview, and done scorecard guidance", async () => {
		const text = await renderOrchestratorPrompt();

		expect(text).toContain("WORK PROFILE");
		expect(text).toMatch(/Codebase profile[\s\S]{0,200}measured, not vibed/i);
		expect(text).toMatch(/TEST POSTURE[\s\S]{0,240}TYPE SAFETY[\s\S]{0,240}GATES/i);
		expect(text).toMatch(/LEGACY-UNTESTED[\s\S]{0,220}characterization tests/i);
		expect(text).toContain("ADVISORY & INTERVIEW");
		expect(text).toMatch(/one batched round[\s\S]{0,120}max 4 questions/i);
		expect(text).toMatch(/Noticed:[\s\S]{0,240}file:symbol/i);
		expect(text).toContain("<done-scorecard>");
		expect(text).toMatch(/BUILD[\s\S]{0,240}GATES[\s\S]{0,240}TESTS/i);
		expect(text).toMatch(/done-scorecard is complete[\s\S]{0,120}NOT VERIFIED/i);
	});

	it("renders the goal-completion contract: verb matrix, decide-not-ask, delegation gate, no yield on delegated work", async () => {
		const text = await renderOrchestratorPrompt();

		// Verb matrix: the user's verb selects the artifact; a requested plan is delivered as a plan, not code.
		expect(text).toMatch(/\|verb\|deliverable\|done when\|/);
		expect(text).toMatch(
			/\|plan \/ design \/ spec\|the plan document, complete\|[^\n]*existing-code inventory[^\n]*NO code, NO approval gate/,
		);
		expect(text).toMatch(/\|fix \/ debug[^\n]*\|the fix\|bug no longer reproduces/);
		// Asking is gated to irreversible actions or user-only facts; everything else is decided and recorded.
		expect(text).toMatch(
			/ask\(q\) allowed := \(tools ∧ code ∧ history cannot answer q\) ∧ \(irreversible\(q\) ∨ user-only-fact\(q\)/,
		);
		expect(text).toMatch(/Decision defaults \(apply, do not ask\)/);
		expect(text).toMatch(/Decision refinement — the substitute for asking the user/);
		expect(text).toMatch(/"shall I continue\?", "want me to…\?"/);
		// Delegation is a concurrency tool, never diligence: L1 work is done directly.
		expect(text).toMatch(/delegate ⇔ ≥2 slices can run at the same time/);
		// Delegated work is still the agent's work: a running workflow never ends the turn.
		expect(text).toMatch(/a running workflow, subagent, or background job is never a reason to end the turn/);
	});

	it("renders concise report guidance", async () => {
		const text = await renderOrchestratorPrompt();
		const report = reportSectionFrom(text);

		expect(report).toMatch(/Lead with outcome[\s\S]{0,80}1-3 sentences/i);
		expect(report).toMatch(/Default final report\s*(?:<=|≤)10 human prose lines/i);
		expect(report).toMatch(
			/NEVER restate the task[\s\S]{0,120}narrate process[\s\S]{0,120}preamble[\s\S]{0,120}ceremony[\s\S]{0,120}mechanical headers/i,
		);
		expect(report).toMatch(/Evidence bullets:\s*`command\/check (?:->|→) decisive output`/i);
		expect(report).toMatch(
			/NEVER mention internal skill[\s\S]{0,80}rule[\s\S]{0,80}tool[\s\S]{0,80}prompt mechanics/i,
		);
		expect(text).not.toContain("Yield with `Self-verified:");
		expect(text).not.toContain("yield with `Self-verified: <gates>`");
		expect(report).toMatch(/All gates verified\?[\s\S]{0,80}Collapse scorecard to one line/i);
		expect(report).toMatch(
			/Expand ONLY caveats[\s\S]{0,80}action-needed[\s\S]{0,80}blockers[\s\S]{0,80}NOT VERIFIED/i,
		);
		expect(report).toMatch(
			/ASCII tables\/diagrams[\s\S]{0,80}replace prose[\s\S]{0,80}(?:<=|≤)12 lines[\s\S]{0,80}(?:<=|≤)80 cols[\s\S]{0,80}no decoration/i,
		);
		expect(report).toMatch(/two competent devs talking[\s\S]{0,80}direct[\s\S]{0,80}concrete/i);
		expect(report).toMatch(
			/Good report:[\s\S]{0,500}\| path\s+\|\s+result \|[\s\S]{0,120}\|[-\s]+\|[-\s]+\|[\s\S]{0,220}\| valid refresh\s+\|\s+200\s+\|/i,
		);
	});

	it("keeps work profile base guidance outside task-only delegation gates", async () => {
		const text = (await prompt({ nativeTools: true, inlineToolDescriptors: false })).text;

		expect(text).toContain("WORK PROFILE");
		expect(text).toContain("ADVISORY & INTERVIEW");
		expect(text).toContain("<done-scorecard>");
		expect(text).not.toContain("DELEGATION\n==========");
		expect(text.match(/<completeness>/g) ?? []).toHaveLength(1);
		expect(text.match(/<\/completeness>/g) ?? []).toHaveLength(1);
		expect(text.match(/<done-scorecard>/g) ?? []).toHaveLength(1);
		expect(text.match(/<\/done-scorecard>/g) ?? []).toHaveLength(1);
	});

	it("keeps available tools usable without read or a discovery tool", async () => {
		const { text } = await prompt({
			toolNames: ["jev_scout", "inspect_image", "grep"],
			mcpDiscoveryMode: true,
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		expect(inventoryNames(text)).toEqual(["jev_scout", "inspect_image", "grep"]);
		expect(text).not.toContain("<discovery-notice>");
	});

	it("renders work profile tool references through toolRefs when available", async () => {
		const tools = new Map<string, SystemPromptToolMetadata>(TOOLS);
		tools.set("glob", {
			label: "Glob",
			description: "Globs files.",
			wireName: "repo_glob",
			parameters: { type: "object", properties: { path: { type: "string" } } },
		});
		tools.set("lsp", {
			label: "LSP",
			description: "Queries language servers.",
			wireName: "code_lsp",
			parameters: { type: "object", properties: { method: { type: "string" } } },
		});

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read", "bash", "glob", "lsp"],
			tools,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		const text = systemPrompt.join("\n\n");

		expect(text).toContain("`repo_glob` for test/spec files");
		expect(text).toContain("`code_lsp references`");
		expect(text).not.toContain("a references lookup on every symbol you will change");
	});

	it("renders execution harness rungs and always-on evidence rules, and points at the recipe skill", async () => {
		const harness = executionHarnessFrom(await renderOrchestratorPrompt());

		expect(harness).toMatch(/Evidence rungs[\s\S]{0,240}STATIC[\s\S]{0,240}DIRECT INVOCATION/i);
		expect(harness).toMatch(/ENTRY POINT[\s\S]{0,240}STATE & SIDE EFFECTS/i);
		expect(harness).toMatch(/Always-on rules[\s\S]{0,400}manifest scripts[\s\S]{0,200}compose/i);
		expect(harness).toMatch(/NOT VERIFIED:[\s\S]{0,200}blocked on/i);
		expect(harness).toContain("skill://execution-harness");
		// Full recipes live in the skill, not in every turn's prompt.
		expect(harness).not.toMatch(/Recipe — HTTP API/);
		expect(harness).not.toMatch(/Authenticate like a real client/);
	});

	it("keeps the full harness recipes, anti-theater rules, and evidence format in the execution-harness skill", async () => {
		const skill = await executionHarnessSkillContent();

		expect(skill).toMatch(/Step 0[\s\S]{0,240}Manifest scripts[\s\S]{0,240}docker-compose/i);
		expect(skill).toMatch(/Recipe — HTTP API[\s\S]{0,1200}Authenticate like a real client/i);
		expect(skill).toMatch(/Anti-theater rules[\s\S]{0,240}Boot is not verification/i);
		expect(skill).toMatch(/Missing harness[\s\S]{0,1000}VERIFIED to rung N/i);
		expect(skill).toMatch(/Evidence format[\s\S]{0,240}RUNG 3\+4 — POST \/users/i);
	});

	it("classifies prompt configuration as behavioral but scopes installed-binary evidence to code changes", async () => {
		const text = await renderOrchestratorPrompt();
		const harness = executionHarnessFrom(text);

		expect(text).toMatch(
			/Executable configuration exception:[^\n]*system\/agent prompts[^\n]*tool definitions[^\n]*model routing[^\n]*YES/i,
		);
		expect(harness).toMatch(
			/Prompt and agent `\.md` wording changes[\s\S]{0,200}prompt format check[\s\S]{0,260}installed-binary recipe applies only to routing, orchestrator, tool-wiring, and TUI CODE changes/i,
		);
	});

	it("requires production-equivalent installed binaries for CLI and agent rung 3 evidence in the skill", async () => {
		const skill = await executionHarnessSkillContent();

		expect(skill).toMatch(
			/Recipe — CLI \(rung 3\)[\s\S]{0,360}PRODUCTION-EQUIVALENT entrypoint[\s\S]{0,180}clean shell outside the repo[\s\S]{0,180}build\/package[\s\S]{0,180}install into a clean prefix[\s\S]{0,180}installed bin/i,
		);
		expect(skill).toMatch(
			/Dev-tree invocations[\s\S]{0,220}`node dist\/cli\.js`[\s\S]{0,160}`tsx src`[\s\S]{0,160}workspace links[\s\S]{0,160}`bun link`[\s\S]{0,160}below rung 3/i,
		);
		expect(skill).toMatch(/`--help`\/`--version`[\s\S]{0,140}smoke only[\s\S]{0,140}not verification/i);
		expect(skill).toMatch(
			/Recipe — TUI \/ interactive agent \(rung 3\)[\s\S]{0,260}installed binary[\s\S]{0,260}changed path/i,
		);
	});

	it("requires changed-path evidence that is revert-sensitive, not adjacent smoke output", async () => {
		const harness = executionHarnessFrom(await renderOrchestratorPrompt());
		const skill = await executionHarnessSkillContent();

		expect(harness).toMatch(/traverse the changed code[\s\S]{0,60}revert-sensitive/i);
		expect(skill).toMatch(/BANNED:[\s\S]{0,220}changed path[\s\S]{0,220}adjacent output/i);
		expect(skill).toMatch(/revert-sensitive:[\s\S]{0,180}reverting the diff[\s\S]{0,180}asserted output\/state/i);
	});

	it("gives subagents the engineering contract without the main agent's lanes, interview, and publishing duties", async () => {
		const render = async (subagent: boolean) =>
			(await prompt({ toolNames: ["read", "bash", "edit"], tools: TOOLS, subagent })).text;
		// A subagent yields to its parent on Acceptance; telling it to route lanes, interview the user,
		// or open a PR as well contradicts its hand-off.
		const mainOnly = [
			"# PROCESS ROUTER",
			"# PLAN LOCK & MOMENTUM",
			"# ADVISORY & INTERVIEW",
			"## Publishing",
			"<done-scorecard>",
			"<report>",
		];
		const shared = ["# PRODUCTION STANCE", "## Shared tree", "## Tests", "<contract>", "<evidence>"];
		const main = await render(false);
		const sub = await render(true);
		expect([...mainOnly, ...shared].filter(section => !main.includes(section))).toEqual([]);
		expect(mainOnly.filter(section => sub.includes(section))).toEqual([]);
		expect(shared.filter(section => !sub.includes(section))).toEqual([]);
	});

	it("keeps browser QA wording gated to task-capable prompts", async () => {
		const normalText = (await prompt({ nativeTools: true, inlineToolDescriptors: false })).text;
		const orchestratorText = await renderOrchestratorPrompt();

		expect(normalText).toContain("skill://execution-harness");
		expect(normalText).not.toContain("browser_qa");
		expect(orchestratorText).toContain("browser_qa");
	});

	it("exempts non-behavioral L1 work from runtime harness rungs", async () => {
		const harness = executionHarnessFrom(await renderOrchestratorPrompt());

		expect(harness).toMatch(/BEHAVIOR=no L1 changes[\s\S]{0,160}do not require runtime rungs/i);
		expect(harness).toMatch(/targeted static\/render\/link gates/i);
	});

	it("uses eval guidance instead of inline interpreter scripts when eval is available", async () => {
		const tools = new Map<string, SystemPromptToolMetadata>(TOOLS);
		tools.set("eval", {
			label: "Eval",
			description: "Runs code cells.",
			wireName: "code_eval",
			parameters: { type: "object", properties: { language: { type: "string" } } },
		});

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read", "bash", "eval"],
			tools,
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		const text = systemPrompt.join("\n\n");

		expect(text).toContain("Default for compute → `code_eval`");
		expect(text).not.toContain('python -c "from m import f; print(f(X))"');
		expect(text).not.toContain("`node -e`");
		expect(text).not.toContain("`npx tsx -e`");
	});

	it("does not require browser verification when the browser tool is absent (issue #8139)", async () => {
		const opts = {
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			workspaceTree: { ...EMPTY_TREE, rootPath: tempDir },
		};
		const tools = new Map(TOOLS);
		const withoutBrowser = (
			await buildSystemPrompt({
				...opts,
				toolNames: ["read", "bash"],
				tools,
				nativeTools: true,
				inlineToolDescriptors: false,
			})
		).systemPrompt.join("\n\n");

		expect(withoutBrowser).not.toContain("browser-drive with `browser`");
		expect(withoutBrowser).not.toContain("browser-drive with browser");
		expect(withoutBrowser).toContain("skill://execution-harness");
		expect(withoutBrowser).toContain("Smoke test: run the thing, not a test file");

		tools.set("browser", {
			label: "Browser",
			description: "Drives a real Chromium tab.",
			parameters: { type: "object", properties: {} },
		});
		const withBrowser = (
			await buildSystemPrompt({
				...opts,
				toolNames: ["read", "bash", "browser"],
				tools,
				nativeTools: true,
				inlineToolDescriptors: false,
			})
		).systemPrompt.join("\n\n");

		// The browser-specific recipe lives in the execution-harness skill; the
		// prompt itself never hard-codes a browser instruction.
		expect(withBrowser).not.toContain("browser-drive with `browser`");
		// A browser-only session still needs the smoke-test fallback for
		// native-desktop surfaces (no computer tool).
		expect(withBrowser).toContain("Smoke test: run the thing, not a test file");
	});

	// A session without `read` cannot open `help://read/urls`, so the grammar that link stands for must ship inline.
	it("links the internal URL reference only while read can fetch it", async () => {
		const base = { tools: TOOLS, nativeTools: true, inlineToolDescriptors: false };
		const withRead = (await prompt({ ...base, toolNames: ["read", "bash"] })).text;
		expect(withRead).toContain("help://read/urls");
		expect(withRead).not.toContain("named service");

		const withoutRead = (await prompt({ ...base, toolNames: ["bash"] })).text;
		expect(withoutRead).not.toContain("help://read/urls");
		expect(withoutRead).toContain("named service");
	});
});

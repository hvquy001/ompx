import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/discovery";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { getWslWindowsHomeCandidate, runHostProbe } from "@oh-my-pi/pi-coding-agent/discovery/agents";
import {
	buildSkillPromptMessage,
	type LoadSkillsOptions,
	loadSkills,
	loadSkillsFromDir,
	parseSkillInvocation,
	type Skill,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { parseCanvasDocument } from "@oh-my-pi/pi-coding-agent/product-preview/canvas-schema";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { restoreEnvValue } from "./helpers/settings-test-state";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/skills");
const collisionFixturesDir = path.resolve(import.meta.dirname, "fixtures/skills-collision");
const first = path.join(collisionFixturesDir, "first");
const second = path.join(collisionFixturesDir, "second");
const mirror = path.join(collisionFixturesDir, "mirror");
const nested = path.join(collisionFixturesDir, "nested", "second");
const skillFile = (root: string, name = "calendar") => path.join(root, name, "SKILL.md");

/** Every named built-in skill source off; plugin providers stay out via the isolated home below. */
const DISABLE_ALL_BUILTIN_SKILLS = {
	enableClaudeProject: false,
	enablePiUser: false,
	enablePiProject: false,
	enableAgentsUser: false,
	enableAgentsProject: false,
};
/** Third-party toggles off, OMP-native agents toggles left at their default (on). */
const THIRD_PARTY_OFF = { enableClaudeProject: false, enablePiUser: false, enablePiProject: false };

const BUNDLED_SKILL_NAMES = [
	"api-design",
	"archify",
	"bug-hunting",
	"code-review-lens",
	"codebase-recon",
	"caveman",
	"competitive-recon",
	"concurrency-correctness",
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
	"observability-instrumentation",
	"parallel-fanout",
	"ponytail",
	"preview-templates",
	"product-architecture",
	"product-design",
	"product-discovery",
	"product-ideation",
	"product-spec",
	"refactoring-safely",
	"repo-runbook",
	"rtk",
	"stop-slop",
	"subagents-development",
	"verify-before-done",
	"work-playbooks",
	"writing-tests-that-matter",
] as const;

/** Loads only `customDirectories`, with every built-in source off. */
const loadCustom = (customDirectories: string[], options: LoadSkillsOptions = {}) =>
	loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories, ...options });

const names = (skills: Skill[]) => skills.map(skill => skill.name).sort();
const fileOf = (skills: Skill[], name: string) => skills.find(skill => skill.name === name)?.filePath;
const collisions = (warnings: Array<{ message: string }>) =>
	warnings.filter(warning => warning.message.includes("name collision"));

/** Writes `<root>/<dir>/SKILL.md` for each entry: extra frontmatter lines, or a full file when it starts with `---`. */
async function writeSkills(root: string, skills: Record<string, string>): Promise<void> {
	for (const dir in skills) {
		const body = skills[dir]!;
		await Bun.write(
			skillFile(root, dir),
			body.startsWith("---") ? body : `---\nname: ${dir}\n${body}\n---\n\n# ${dir}\n`,
		);
	}
}

async function copySkill(from: string, to: string): Promise<void> {
	await fs.mkdir(path.dirname(to), { recursive: true });
	await fs.copyFile(from, to);
}

// Every provider resolves user-level roots from `os.homedir()` and the agent dir; point both at an
// empty temp home so real `~/.omp/plugins` and `~/.agents/skills` installs never leak in. Bun fixes
// `os.homedir()` at process start on POSIX, so HOME alone is not enough.
const isolatedEnvKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const originalEnv: Record<string, string | undefined> = Object.fromEntries(
	isolatedEnvKeys.map(key => [key, process.env[key]]),
);
let isolatedHome = "";
// Re-armed before every test: an inner `mockRestore()` restores the real function, not this spy.
const isolateHomedir = () => spyOn(os, "homedir").mockReturnValue(isolatedHome);

beforeAll(async () => {
	isolatedHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-skills-home-")));
	isolateHomedir();
	for (const key of ["HOME", "USERPROFILE"] as const) {
		process.env[key] = isolatedHome;
		Bun.env[key] = isolatedHome;
	}
	setAgentDir(path.join(isolatedHome, ".omp", "agent"));
});
beforeEach(() => {
	isolateHomedir();
});
afterAll(async () => {
	for (const key of isolatedEnvKeys) restoreEnvValue(key, originalEnv[key]);
	isolateHomedir().mockRestore();
	__resetDirsFromEnvForTests();
	await removeWithRetries(isolatedHome);
});

describe("skill discovery", () => {
	const expectedFixtureSkillOrder = [
		"bad--name",
		"different-name",
		"Invalid_Name",
		"this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard",
		"unknown-field",
		"valid-skill",
	];

	it("loadSkillsFromDir loads a skills root sorted case-insensitively, and nothing from a missing dir or a skill dir", async () => {
		const { skills, warnings } = await loadSkillsFromDir({ dir: fixturesDir, source: "test" });
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.find(skill => skill.name === "valid-skill")).toMatchObject({
			description: "A valid skill for testing purposes.",
			source: "test",
		});
		expect(warnings).toHaveLength(0);

		expect(await loadSkillsFromDir({ dir: "/non/existent/path", source: "test" })).toEqual({
			skills: [],
			warnings: [],
		});
		expect((await loadSkillsFromDir({ dir: path.join(fixturesDir, "valid-skill"), source: "test" })).skills).toEqual(
			[],
		);
		// Reserved (namespaced) raw names are rejected too.
		expect(
			(await loadSkillsFromDir({ dir: path.join(collisionFixturesDir, "squatter"), source: "custom:project" }))
				.skills,
		).toEqual([]);
	});

	it("loads customDirectories sorted, with no built-in leakage when built-ins are disabled", async () => {
		const { skills } = await loadCustom([fixturesDir]);
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.every(skill => skill.source.startsWith("custom"))).toBe(true);
		expect((await loadSkills(DISABLE_ALL_BUILTIN_SKILLS)).skills).toHaveLength(0);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected?: string[]; drops?: string }>([
		{ name: "includeSkills exact name", options: { includeSkills: ["valid-skill"] }, expected: ["valid-skill"] },
		{ name: "includeSkills glob", options: { includeSkills: ["valid-*"] }, expected: ["valid-skill"] },
		{ name: "empty includeSkills", options: { includeSkills: [] }, expected: undefined },
		{ name: "ignoredSkills exact name", options: { ignoredSkills: ["valid-skill"] }, drops: "valid-skill" },
		{ name: "ignoredSkills glob", options: { ignoredSkills: ["valid-*"] }, drops: "valid-skill" },
		{
			name: "ignoredSkills overriding includeSkills",
			options: { includeSkills: ["valid-*"], ignoredSkills: ["valid-skill"] },
			expected: [],
		},
	])("filters by $name", async ({ options, expected, drops }) => {
		const all = names((await loadCustom([fixturesDir])).skills);
		const filtered = names((await loadCustom([fixturesDir], options)).skills);
		expect(filtered).toEqual(expected ?? all.filter(name => name !== drops));
	});

	it("skips enabled:false skills and hides disable-model-invocation skills (Agent Skills spec)", async () => {
		await using temp = await TempDir.create("omp-skill-frontmatter-");
		await writeSkills(temp.path(), {
			"disabled-skill": "description: Should not be discovered.\nenabled: false",
			"hidden-by-spec": "description: Hidden via the standard field.\ndisable-model-invocation: true",
		});
		const { skills } = await loadCustom([temp.path()]);
		expect(skills.map(skill => [skill.name, skill.hide])).toEqual([["hidden-by-spec", true]]);
	});

	it("expands ~ in customDirectories", async () => {
		await using home = await TempDir.create("pi-skills-tilde-home-");
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
		await writeSkills(home.join("skills-dir"), { "tilde-skill": "description: From a tilde directory." });
		try {
			expect(names((await loadCustom(["~/skills-dir"])).skills)).toEqual(["tilde-skill"]);
		} finally {
			homedirSpy.mockRestore();
		}
	});

	describe("bundled frontend skills", () => {
		const setupIsolatedFrontendSkillHome = async (prefix: string) => {
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
			const tempCwd = path.join(tempHome, "work");
			const originalAgentDir = getAgentDir();
			await fs.mkdir(tempCwd, { recursive: true });
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(tempHome);
			setAgentDir(path.join(tempHome, ".omp", "agent"));

			return {
				tempHome,
				tempCwd,
				async cleanup() {
					homedirSpy.mockRestore();
					setAgentDir(originalAgentDir);
					await removeWithRetries(tempHome);
				},
			};
		};

		const expectOnlyBundledFrontendSkills = (skills: Skill[]) => {
			const frontendSkills = skills
				.filter(skill => skill.name.startsWith("frontend-"))
				.map(skill => [skill.name, skill.source] as const)
				.toSorted(([leftName], [rightName]) => leftName.localeCompare(rightName));

			expect(frontendSkills).toEqual([
				["frontend-accessibility", "bundled:native"],
				["frontend-design", "bundled:native"],
				["frontend-ui-copy", "bundled:native"],
			]);
		};

		const expectNoReviewerComments = (message: string) => {
			expect(message).not.toContain("[REVIEW");
			expect(message).not.toContain("# REVIEW");
		};

		it("loads bundled skills as native skills with renderable guidance", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-engineering-skills-home-");

			try {
				const { skills, warnings } = await loadSkills({ cwd: fixture.tempCwd });
				const byName = new Map(skills.map(skill => [skill.name, skill]));
				const missingSkills = BUNDLED_SKILL_NAMES.filter(name => !byName.has(name));
				const wrongSources = BUNDLED_SKILL_NAMES.flatMap(name => {
					const skill = byName.get(name);
					return skill && skill.source !== "bundled:native" ? [`${name}: ${skill.source}`] : [];
				});
				const emptyDescriptions = BUNDLED_SKILL_NAMES.filter(name => {
					const description = byName.get(name)?.description;
					return description !== undefined && description.trim() === "";
				});

				expect(warnings).toEqual([]);
				expect({ missingSkills, wrongSources, emptyDescriptions }).toEqual({
					missingSkills: [],
					wrongSources: [],
					emptyDescriptions: [],
				});

				for (const name of BUNDLED_SKILL_NAMES) {
					const skill = byName.get(name);
					if (!skill) throw new Error(`Missing bundled skill ${name}`);

					const { message, details } = await buildSkillPromptMessage(skill, "", "autoload");
					expect(details.name).toBe(name);
					expect(message.trim()).not.toBe("");
					expectNoReviewerComments(message);
					// HTML comments always open with `<!--`; a bare `-->` is legitimate content (mermaid arrows).
					expect(message).not.toContain("<!--");
				}
			} finally {
				await fixture.cleanup();
			}
		});

		it("discovers exactly the three bundled frontend skills without filesystem skill directories", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-frontend-skills-home-");

			try {
				const { skills, warnings } = await loadSkills({ cwd: fixture.tempCwd });

				expect(warnings).toEqual([]);
				expectOnlyBundledFrontendSkills(skills);
			} finally {
				await fixture.cleanup();
			}
		});

		it("keeps exactly the three bundled frontend skills when third-party sources are disabled but native agents are enabled", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-native-skills-home-");

			try {
				const { skills, warnings } = await loadSkills({
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					cwd: fixture.tempCwd,
				});

				expect(warnings).toEqual([]);
				expectOnlyBundledFrontendSkills(skills);
			} finally {
				await fixture.cleanup();
			}
		});

		it("restores bundled frontend-design when a higher-priority native duplicate is disabled", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-shadowed-skills-home-");
			const nativeSkillDir = path.join(fixture.tempHome, ".omp", "agent", "skills", "frontend-design");
			await fs.mkdir(nativeSkillDir, { recursive: true });
			await fs.writeFile(
				path.join(nativeSkillDir, "SKILL.md"),
				["---", "description: Disabled native duplicate", "---", "", "# frontend-design"].join("\n"),
			);

			try {
				const { skills } = await loadSkills({
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					cwd: fixture.tempCwd,
				});
				const frontendDesign = skills.find(skill => skill.name === "frontend-design");

				expect(frontendDesign).toBeDefined();
				expect(frontendDesign?.source).toBe("bundled:native");
				expect(frontendDesign?.description).toContain("Foundation for all production frontend/UI/UX work");
			} finally {
				await fixture.cleanup();
			}
		});

		it("autoloads frontend-design guidance for production UI work", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-design-skill-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const frontendDesign = skills.find(skill => skill.name === "frontend-design");
				expect(frontendDesign).toBeDefined();

				const { message, details } = await buildSkillPromptMessage(frontendDesign!, "", "autoload");
				const guidance = message.toLowerCase();

				expect(details.name).toBe("frontend-design");
				expect(guidance).toContain("design-system");
				expect(guidance).toContain("mockup");
				expect(guidance).toContain("responsive");
				expect(guidance).toContain("motion");
				expect(guidance).toMatch(/definition[- ]of[- ]done/);
				expectNoReviewerComments(message);
			} finally {
				await fixture.cleanup();
			}
		});

		it("autoloads frontend-accessibility guidance for concrete regression checks", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-accessibility-skill-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const accessibility = skills.find(skill => skill.name === "frontend-accessibility");
				expect(accessibility).toBeDefined();

				const { message, details } = await buildSkillPromptMessage(accessibility!, "", "autoload");
				const guidance = message.toLowerCase();

				expect(details.name).toBe("frontend-accessibility");
				expect(guidance).toContain("keyboard");
				expect(guidance).toContain("focus");
				expect(guidance).toContain("form");
				expect(guidance).toContain("contrast");
				expect(guidance).toMatch(/live[- ]region/);
				expect(guidance).toMatch(/red[- ]flag/);
				expectNoReviewerComments(message);
			} finally {
				await fixture.cleanup();
			}
		});

		it("autoloads frontend-ui-copy guidance that prevents internal-note leakage", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-ui-copy-skill-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const uiCopySkill = skills.find(skill => skill.name === "frontend-ui-copy");
				expect(uiCopySkill).toBeDefined();

				const { message, details } = await buildSkillPromptMessage(uiCopySkill!, "", "autoload");
				const guidance = message.toLowerCase();

				expect(details.name).toBe("frontend-ui-copy");
				expect(guidance).toContain("internal note");
				expect(guidance).toContain("hard rule");
				expect(guidance).toContain("i18n");
				expect(guidance).toContain("grep");
				expect(guidance).toContain("did not");
				expectNoReviewerComments(message);
			} finally {
				await fixture.cleanup();
			}
		});

		it("loads RTK guidance for transparent, fail-open Bash rewriting", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-rtk-skill-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const rtk = skills.find(skill => skill.name === "rtk");
				if (!rtk) throw new Error("rtk bundled skill did not load");

				const { message, details } = await buildSkillPromptMessage(rtk, "", "autoload");

				expect(details.name).toBe("rtk");
				expect(rtk.source).toBe("bundled:native");
				expect(message).toMatch(/(?:write|use)[\s\S]{0,100}(?:ordinary|normal)[\s\S]{0,80}Bash commands/i);
				expect(message).toMatch(/(?:never|do not)[\s\S]{0,120}(?:manually )?prefix[\s\S]{0,80}`?rtk`?/i);
				expect(message).toMatch(/(?:failure|fails?)[\s\S]{0,160}(?:original|ordinary)[\s\S]{0,80}command/i);
				expectNoReviewerComments(message);
			} finally {
				await fixture.cleanup();
			}
		});

		it("loads bundled verify-before-done native skill with autoload verification contract", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-verify-before-done-skill-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const verifySkill = skills.find(skill => skill.name === "verify-before-done");
				if (!verifySkill) throw new Error("verify-before-done bundled skill did not load");

				expect(verifySkill.source).toBe("bundled:native");

				const { message, details } = await buildSkillPromptMessage(verifySkill, "", "autoload");
				const runtimeVerificationContracts: Array<[contract: string, pattern: RegExp]> = [
					["real runtime entry point", /real entry point/i],
					[
						"built binary or distributable artifact",
						/built (?:artifact|binary|distributable)|distributable artifact/i,
					],
					[
						"outside repository or source-path install",
						/(?:outside|not from|away from)[\s\S]{0,120}(?:repo|repository|source path)|(?:clean temp|temporary)[\s\S]{0,120}(?:install|unpack)/i,
					],
					[
						"interactive TUI runtime exercise",
						/interactive[\s\S]{0,120}(?:TUI|terminal UI)|(?:TUI|terminal UI)[\s\S]{0,120}interactive/i,
					],
					["long-running TUI supervision", /tmux|nohup|equivalent/i],
					[
						"tests and smoke alone are insufficient",
						/(?:smoke tests?|tests?\/typecheck|typecheck)[\s\S]{0,160}(?:not enough|insufficient)|(?:not enough|insufficient)[\s\S]{0,160}(?:smoke tests?|tests?\/typecheck|typecheck)/i,
					],
					["failure path is exercised", /failure path|failing path|negative path|error path/i],
					[
						"cleanup removes VERIFY-TEMP while harness handoff is allowed",
						/(?:always )?remove VERIFY-TEMP[\s\S]{0,200}(?:prove|markers remain|before completion)|leave[\s\S]{0,160}(?:harness|dev (?:server|harness))[\s\S]{0,120}manual testing[\s\S]{0,120}cleanup command/i,
					],
					[
						"existing dev server or harness reuse",
						/reuse an existing (?:dev server|compose|preview)|reuse[\s\S]{0,80}existing (?:dev server|session|compose)/i,
					],
					[
						"hot reload or live reload freshness proof",
						/hot\/live[- ]reload|without proven hot\/live reload|hot\/live-reload proof/i,
					],
					[
						"avoid duplicate harness or server startup",
						/do not start a duplicate (?:server|harness)|duplicate harnesses behind/i,
					],
					[
						"restart or boot when stale or wrong env/store",
						/when fresh and on the correct env\/store|restart before re-testing|otherwise boot/i,
					],
					["manual testing handoff", /manual testing|manual script|close with:/i],
					[
						"VERIFY-TEMP cleanup is required",
						/VERIFY-TEMP[\s\S]{0,120}(?:remove|cleanup|searching for VERIFY-TEMP)|prove no VERIFY-TEMP markers remain/i,
					],
					["runtime side effects or state are checked", /side effects?|state/i],
				];

				const missingContracts = runtimeVerificationContracts
					.filter(([, pattern]) => !pattern.test(message))
					.map(([contract]) => contract);

				expect(details.name).toBe("verify-before-done");
				expect(missingContracts).toEqual([]);
				expect(message).toMatch(/SELF-RESCUE/);
				expect(message).toMatch(/VERIFY-TEMP/);
				expect(message).toMatch(/browser/i);
				expect(message).toMatch(/mobile/i);
				expect(message).toMatch(/desktop/i);
				expect(message).toMatch(/installed artifact/i);
				expect(message).toMatch(/microservices/i);
				expect(message).toMatch(/Evidence block/i);
				expectNoReviewerComments(message);
			} finally {
				await fixture.cleanup();
			}
		});

		it("loads preview-templates with canvas schema and five artifact recipes", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-preview-templates-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const skill = skills.find(entry => entry.name === "preview-templates");
				if (!skill) throw new Error("preview-templates bundled skill did not load");

				expect(skill.source).toBe("bundled:native");
				expect(skill.description).toMatch(/canvas\.json|canvas/i);

				const { message, details } = await buildSkillPromptMessage(skill, "", "autoload");
				const contracts: Array<[string, RegExp]> = [
					["version-1 root", /version:\s*1/i],
					["canvas path", /docs\/product\/canvases\/.*\.canvas\.json/i],
					["story-map recipe", /artifactType[\s\S]{0,40}story-map|story-map/i],
					["journey-map recipe", /journey-map/],
					["plan recipe", /artifactType[\s\S]{0,80}plan|"plan"/],
					["spec recipe", /artifactType[\s\S]{0,80}spec|\bspec\b/],
					["architecture recipe", /architecture/],
					["all-or-none positions", /all-or-none/i],
					["safe relative refs", /no scheme|relative[\s\S]{0,40}path|no `?\.\.`?/i],
					["no HTML/styles/URLs/React props", /NEVER[\s\S]{0,120}(HTML|style|URL|React Flow)/i],
					["review-only canvas", /review-only/i],
					["HTML remains mockup-only", /kind=mockup|custom UI|HTML mockups/i],
					["node type enum", /card[\s\S]{0,40}lane[\s\S]{0,40}group|milestone[\s\S]{0,40}decision/i],
					["edge type enum", /sequence[\s\S]{0,40}dependency[\s\S]{0,40}association/i],
				];
				const missing = contracts.filter(([, pattern]) => !pattern.test(message)).map(([name]) => name);

				expect(details.name).toBe("preview-templates");
				expect(missing).toEqual([]);
				expectNoReviewerComments(message);
			} finally {
				await fixture.cleanup();
			}
		});

		it("keeps product skills optional about canvas companions for spatial review", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-product-canvas-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const names = ["product-spec", "product-design", "product-architecture"] as const;

				for (const name of names) {
					const skill = skills.find(entry => entry.name === name);
					if (!skill) throw new Error(`${name} bundled skill did not load`);

					const { message, details } = await buildSkillPromptMessage(skill, "", "autoload");
					expect(details.name).toBe(name);
					expect(message).toMatch(/canvas companion|Canvas companion/i);
					expect(message).toMatch(/docs\/product\/canvases\/.*\.canvas\.json/i);
					expect(message).toMatch(/SKIP|optional|NEVER[\s\S]{0,80}mandatory|NEVER invent a mandatory/i);
					expect(message).toMatch(/preview-templates|presenter/i);
					expectNoReviewerComments(message);
				}
			} finally {
				await fixture.cleanup();
			}
		});

		it("validates the preview-templates story-map recipe through the real canvas parser", async () => {
			const fixture = await setupIsolatedFrontendSkillHome("omp-bundled-story-map-recipe-home-");

			try {
				const { skills } = await loadSkills({ cwd: fixture.tempCwd });
				const skill = skills.find(entry => entry.name === "preview-templates");
				if (!skill) throw new Error("preview-templates bundled skill did not load");

				const { message } = await buildSkillPromptMessage(skill, "", "autoload");
				expect(message).toContain('"artifactType": "story-map"');

				// Recipe the presenter is taught — must parse under the live schema.
				const storyMap = {
					version: 1 as const,
					title: "Checkout — story map",
					artifactType: "story-map" as const,
					description: "Activities across the top; stories beneath.",
					nodes: [
						{ id: "act-browse", type: "step" as const, title: "Browse", role: "primary" as const },
						{ id: "act-pay", type: "step" as const, title: "Pay", role: "primary" as const },
						{
							id: "s-search",
							type: "card" as const,
							parentId: "act-browse",
							title: "Search catalog",
							status: "ready" as const,
							refs: [
								{
									label: "Spec S1",
									path: "docs/product/specs/2026-07-13-checkout.md",
									anchor: "s1",
								},
							],
						},
						{
							id: "s-checkout",
							type: "card" as const,
							parentId: "act-pay",
							title: "One-click pay",
							status: "draft" as const,
							role: "risk" as const,
						},
					],
					edges: [{ id: "e1", source: "act-browse", target: "act-pay", type: "sequence" as const }],
				};

				const parsed = parseCanvasDocument(JSON.stringify(storyMap));
				expect(parsed.ok).toBe(true);
				if (!parsed.ok) throw new Error(parsed.error.message);
				expect(parsed.layout).toBe("deterministic");
				expect(parsed.canvas.artifactType).toBe("story-map");
				expect(parsed.canvas.nodes).toHaveLength(4);
				expect(parsed.canvas.edges).toHaveLength(1);
				expect(parsed.canvas.nodes[2]?.refs?.[0]?.path).toBe("docs/product/specs/2026-07-13-checkout.md");

				const unsafe = parseCanvasDocument(
					JSON.stringify({
						...storyMap,
						nodes: [
							...storyMap.nodes,
							{
								id: "bad-ref",
								type: "card",
								title: "Bad",
								refs: [{ label: "x", path: "../etc/passwd" }],
							},
						],
					}),
				);
				expect(unsafe.ok).toBe(false);
				if (unsafe.ok) throw new Error("expected invalid ref path");
				expect(unsafe.error.code).toBe("invalid_canvas");
			} finally {
				await fixture.cleanup();
			}
		});
	});

	describe("~/.agents/skills", () => {
		/** Loads with `home` as the user home and a skill written under `home/<relative>/<name>`. */
		async function loadWithHomeSkill(relative: string, name: string, options: LoadSkillsOptions) {
			await using home = await TempDir.create("pi-agents-home-");
			await using cwd = await TempDir.create("pi-agents-cwd-");
			await writeSkills(home.join(relative), { [name]: "description: A home skill." });
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
			try {
				return (await loadSkills({ ...options, cwd: cwd.path() })).skills;
			} finally {
				homedirSpy.mockRestore();
			}
		}

		it("still loads with the third-party toggles off, unless enableAgentsUser is false (#2401)", async () => {
			const on = await loadWithHomeSkill(".agents/skills", "user-agents-skill", THIRD_PARTY_OFF);
			expect(on.some(skill => skill.name === "user-agents-skill" && skill.source === "agents:user")).toBe(true);
			const off = await loadWithHomeSkill(".agents/skills", "opted-out", {
				...DISABLE_ALL_BUILTIN_SKILLS,
				enableAgentsUser: false,
			});
			expect(off.some(skill => skill.name === "opted-out")).toBe(false);
		});

		it("does not re-enable third-party providers via the agents toggles (PR #2405)", async () => {
			const skills = await loadWithHomeSkill(".config/opencode/skills", "leaked-opencode", THIRD_PARTY_OFF);
			expect(skills.some(skill => skill.name === "leaked-opencode")).toBe(false);
		});

		// The WSL candidate maps USERPROFILE to `/mnt/<drive>/...`, which a Windows host cannot resolve.
		it.skipIf(process.platform === "win32")("loads the Windows host's skills under WSL (#3779)", async () => {
			await using hostHome = await TempDir.create("pi-agents-wsl-host-");
			await using cwd = await TempDir.create("pi-agents-wsl-cwd-");
			await writeSkills(hostHome.join(".agents/skills"), {
				"wsl-host-skill": "description: From WSL host USERPROFILE",
			});
			const saved = {
				WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
				WSL_INTEROP: process.env.WSL_INTEROP,
				USERPROFILE: process.env.USERPROFILE,
			};
			const previousPlatform = process.platform;
			Object.defineProperty(process, "platform", { value: "linux" });
			process.env.WSL_DISTRO_NAME = "Ubuntu";
			delete process.env.WSL_INTEROP;
			process.env.USERPROFILE = hostHome.path();
			try {
				const { skills } = await loadSkills({ ...THIRD_PARTY_OFF, cwd: cwd.path() });
				expect(skills.find(skill => skill.name === "wsl-host-skill")).toMatchObject({
					source: "agents:user",
					filePath: skillFile(hostHome.join(".agents/skills"), "wsl-host-skill"),
				});
			} finally {
				for (const key in saved) restoreEnvValue(key, saved[key as keyof typeof saved]);
				Object.defineProperty(process, "platform", { value: previousPlatform });
			}
		});

		it("maps a Windows profile to the WSL mount, from USERPROFILE or through interop (#3779)", () => {
			const base = { platform: "linux" as const, wslPath: () => undefined };
			expect(
				getWslWindowsHomeCandidate({
					...base,
					env: { WSL_DISTRO_NAME: "Ubuntu", USERPROFILE: "C:\\Users\\alice" },
				}),
			).toBe("/mnt/c/Users/alice");
			expect(
				getWslWindowsHomeCandidate({
					platform: "linux",
					env: { WSL_DISTRO_NAME: "Ubuntu" },
					windowsUserProfile: () => "C:\\Users\\alice",
					wslPath: () => "/mnt/c/Users/alice",
				}),
			).toBe("/mnt/c/Users/alice");
		});

		it("kills a host probe that never exits, and returns trimmed stdout from one that succeeds (#8402)", () => {
			// Real OS timer: spawnSync's `timeout` must actually kill a blocked child.
			const start = performance.now();
			expect(runHostProbe([process.execPath, "-e", "await Bun.sleep(60_000)"], 25)).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1_000);
			expect(runHostProbe([process.execPath, "-e", "process.stdout.write('  host-home  ')"])).toBe("host-home");
		});
	});
});

describe("manual skill visibility", () => {
	it("hides exact matches without removing them, on top of frontmatter visibility, while ignored matches are removed", async () => {
		await using temp = await TempDir.create("manual-skills-");
		await writeSkills(temp.path(), {
			"valid-skill": "description: Valid",
			"other-skill": "description: Other",
			hidden: "description: Hidden\nhide: true",
			"explicit-false": "description: Explicitly visible\nhide: false",
		});
		const { skills } = await loadCustom([temp.path()], { manualSkills: ["valid-skill", "explicit-false"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["explicit-false", true],
			["hidden", true],
			["other-skill", false],
			["valid-skill", true],
		]);
		const ignored = await loadCustom([temp.path()], {
			manualSkills: ["valid-skill"],
			ignoredSkills: ["valid-skill"],
		});
		expect(names(ignored.skills)).not.toContain("valid-skill");
	});

	it("matches raw names through namespaces and collision suffixes", async () => {
		const pair = await loadCustom([first, second], { manualSkills: ["calendar"] });
		expect(pair.skills).toHaveLength(2);
		expect(pair.skills.every(skill => skill.hide === true)).toBe(true);
		const triple = await loadCustom([first, second, nested], { manualSkills: ["calend*"] });
		expect(names(triple.skills)).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(triple.skills.every(skill => skill.hide === true)).toBe(true);
	});

	it("matches namespaced final names and drops matches from the system prompt", async () => {
		const { skills } = await loadCustom([first, second], { manualSkills: ["second/*"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["calendar", false],
			["second/calendar", true],
		]);
		await using project = await TempDir.create("manual-skills-prompt-");
		const prompt = await buildSystemPrompt({
			cwd: project.path(),
			contextFiles: [],
			rules: [],
			toolNames: ["read"],
			skills,
		});
		const text = prompt.systemPrompt.join("\n");
		expect(text).toContain("First calendar skill.");
		expect(text).not.toContain("Second calendar skill.");
	});
});

describe("collision handling", () => {
	it("keeps the first-admitted skill on its bare name and namespaces a differing later one", async () => {
		const { skills, warnings } = await loadCustom([first, second]);
		expect(names(skills)).toEqual(["calendar", "second/calendar"]);
		expect(fileOf(skills, "calendar")).toBe(skillFile(first));
		expect(fileOf(skills, "second/calendar")).toBe(skillFile(second));
		expect(collisions(warnings).map(warning => warning.message)).toEqual([
			expect.stringContaining('available as "second/calendar"'),
		]);

		// skill:// resolves the bare name to the winner and the collision to its namespaced form.
		const handler = new SkillProtocolHandler();
		const resolve = async (url: string) => (await handler.resolve(parseInternalUrl(url)!, { skills })).content;
		expect(await resolve("skill://calendar")).toContain("Calendar (First)");
		expect(await resolve("skill://second/calendar")).toContain("Calendar (Second)");
		expect(await resolve("skill://second/calendar/SKILL.md")).toContain("Calendar (Second)");
	});

	it("silently collapses identical skills, same-name or across namespaces", async () => {
		const same = await loadCustom([first, mirror]);
		expect(same.skills.map(skill => [skill.name, skill.filePath])).toEqual([["calendar", skillFile(first)]]);
		expect(same.warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);

		await using temp = await TempDir.create("omp-skills-mirror-");
		await copySkill(skillFile(second), skillFile(temp.join("third")));
		const across = await loadCustom([first, second, temp.join("third")]);
		expect(names(across.skills)).toEqual(["calendar", "second/calendar"]);
		expect(collisions(across.warnings)).toHaveLength(1);
	});

	it("does not collapse identical bodies with differing frontmatter", async () => {
		await using dirA = await TempDir.create("skills-fm-a-");
		await using dirB = await TempDir.create("skills-fm-b-");
		const body = "# Calendar\n\nSame body text for both skills.\n";
		for (const [dir, letter] of [
			[dirA, "A"],
			[dirB, "B"],
		] as const) {
			await writeSkills(dir.path(), {
				calendar: `---\nname: calendar\ndescription: Description ${letter}.\n---\n\n${body}`,
			});
		}
		const { skills, warnings } = await loadCustom([dirA.path(), dirB.path()]);
		const namespaced = `${path.basename(dirB.path())}/calendar`;
		expect(skills.find(skill => skill.name === "calendar")).toMatchObject({
			filePath: skillFile(dirA.path()),
			description: "Description A.",
		});
		expect(skills.find(skill => skill.name === namespaced)).toMatchObject({
			filePath: skillFile(dirB.path()),
			description: "Description B.",
		});
		expect(collisions(warnings).length).toBeGreaterThan(0);
	});

	describe("against project provider skills", () => {
		const providerOptions = { enableClaudeProject: true, enableAgentsProject: true };

		it("lets a custom override that matches a namespaced provider alias take the bare name (#7190)", async () => {
			// .claude holds the bare name, .agents is namespaced, and the override is byte-identical to .agents.
			await using project = await TempDir.create("skills-provider-copies-");
			const claudeFile = skillFile(project.join(".claude/skills"));
			await copySkill(skillFile(first), claudeFile);
			await copySkill(skillFile(second), skillFile(project.join(".agents/skills")));
			const { skills: loaded, warnings } = await loadCustom([second], { ...providerOptions, cwd: project.path() });
			// The fork ships bundled native skills under the agents provider; they are not part of this collision.
			const skills = loaded.filter(skill => skill.source !== "bundled:native");
			expect(names(skills)).toEqual(["calendar", "claude/calendar"]);
			expect(fileOf(skills, "calendar")).toBe(skillFile(second));
			expect(fileOf(skills, "claude/calendar")).toBe(claudeFile);
			// Only the displacement is reported; the dropped alias's own warning is retracted.
			expect(collisions(warnings).map(warning => warning.message)).toEqual([
				expect.stringContaining('available as "claude/calendar"'),
			]);
		});

		it("drops a provider skill identical to a custom override instead of re-admitting it", async () => {
			await using project = await TempDir.create("skills-provider-identical-");
			await copySkill(skillFile(first), skillFile(project.join(".claude/skills")));
			const { skills: loaded, warnings } = await loadCustom([mirror], { ...providerOptions, cwd: project.path() });
			const skills = loaded.filter(skill => skill.source !== "bundled:native");
			expect(skills.map(skill => [skill.name, skill.filePath])).toEqual([["calendar", skillFile(mirror)]]);
			expect(warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);
		});

		it("displaces a provider skill onto its namespace, suffixes a custom root taking that slot, and lets manualSkills target it", async () => {
			// .claude/skills/calendar's dotted home falls back to the provider id "claude"; a custom root
			// literally named "claude" derives the same namespace and collides with that taken slot.
			await using project = await TempDir.create("skills-displaced-");
			const providerFile = skillFile(project.join(".claude/skills"));
			const claudeRoot = project.join("x", "claude");
			await copySkill(skillFile(first), providerFile);
			await copySkill(skillFile(nested), skillFile(claudeRoot));
			const options = { enableClaudeProject: true, cwd: project.path() };
			const { skills } = await loadCustom([second, claudeRoot], options);
			expect(skills.map(skill => [skill.name, skill.filePath]).sort()).toEqual([
				["calendar", skillFile(second)],
				["claude/calendar", providerFile],
				["claude/calendar~2", skillFile(claudeRoot)],
			]);

			const manual = await loadCustom([second, claudeRoot], { ...options, manualSkills: ["claude/calendar"] });
			expect(manual.skills.map(skill => [skill.name, skill.hide === true]).sort()).toEqual([
				["calendar", false],
				["claude/calendar", true],
				["claude/calendar~2", false],
			]);
		});
	});

	it("normalizes derived namespaces to a token-safe, addressable form", async () => {
		const spaced = await fs.mkdtemp(path.join(os.tmpdir(), "My Skills-"));
		try {
			await copySkill(skillFile(second), skillFile(spaced));
			const { skills } = await loadCustom([first, spaced]);
			const alias = skills.find(skill => skill.filePath.includes("My Skills"))!.name;
			expect(alias).toMatch(/^My-Skills-[^/]+\/calendar$/);
			const resolved = await new SkillProtocolHandler().resolve(parseInternalUrl(`skill://${alias}`)!, { skills });
			expect(resolved.content).toContain("Calendar (Second)");
			expect(parseSkillInvocation(`/skill:${alias}`)?.name).toBe(alias);
		} finally {
			await removeWithRetries(spaced);
		}
	});

	it("prefers an exact namespaced skill over a bare skill sharing the namespace", async () => {
		// A root literally named "calendar" holding a differing "calendar" yields "calendar/calendar".
		await using root = await TempDir.create("skills-selfnamed-");
		const selfNamed = root.join("calendar");
		await copySkill(skillFile(second), skillFile(selfNamed));
		const { skills } = await loadCustom([first, selfNamed]);
		expect(names(skills)).toEqual(["calendar", "calendar/calendar"]);
		const handler = new SkillProtocolHandler();
		expect((await handler.resolve(parseInternalUrl("skill://calendar")!, { skills })).content).toContain(
			"Calendar (First)",
		);
		expect((await handler.resolve(parseInternalUrl("skill://calendar/calendar")!, { skills })).content).toContain(
			"Calendar (Second)",
		);
	});

	it("keeps every differing skill when two share a namespace, suffixing the later one", async () => {
		const { skills, warnings } = await loadCustom([first, second, nested]);
		expect(names(skills)).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(fileOf(skills, "second/calendar~2")).toBe(skillFile(nested));
		expect(collisions(warnings)).toHaveLength(2);
	});

	it("keeps a differing skill whose body matches a genuine ~N raw name", async () => {
		// A legal raw name ending in `~N` is not a generated suffix: `tilde-third/foo` keeps its own namespace.
		const [main, tildeSecond, third] = ["tilde-main", "tilde-second", "tilde-third"].map(dir =>
			path.join(collisionFixturesDir, dir),
		);
		const { skills, warnings } = await loadCustom([main!, tildeSecond!, third!]);
		expect(skills.map(skill => [skill.name, skill.filePath]).sort()).toEqual([
			["foo", skillFile(main!, "foo")],
			["foo~2", skillFile(main!, "foo-raw")],
			["tilde-second/foo", skillFile(tildeSecond!, "foo")],
			["tilde-second/foo~2", skillFile(tildeSecond!, "foo-raw")],
			["tilde-third/foo", skillFile(third!, "foo")],
		]);
		expect(collisions(warnings)).toHaveLength(3);
	});

	it("refuses a raw skill name that claims a namespaced address", async () => {
		const { skills, warnings } = await loadCustom([path.join(collisionFixturesDir, "squatter"), first, second]);
		expect(names(skills)).toEqual(["calendar", "second/calendar"]);
		expect(fileOf(skills, "second/calendar")).toBe(skillFile(second));
		expect(warnings.some(warning => warning.message.includes("path separator"))).toBe(true);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected: string[] }>([
		{
			name: "disables a namespaced skill by its own extension id",
			options: { disabledExtensions: ["skill:second/calendar"] },
			expected: ["calendar"],
		},
		{
			name: "includes by namespaced pattern only the namespaced loser",
			options: { includeSkills: ["second/*"] },
			expected: ["second/calendar"],
		},
		{
			name: "ignores by namespaced pattern only the namespaced loser",
			options: { ignoredSkills: ["second/*"] },
			expected: ["calendar"],
		},
		{
			name: "keeps the bare winner when includeSkills names it directly",
			options: { includeSkills: ["calendar"] },
			expected: ["calendar"],
		},
	])("$name", async ({ options, expected }) => {
		const { skills } = await loadCustom([first, second], options);
		expect(skills.map(skill => skill.name)).toEqual(expected);
		if (expected[0] === "calendar") expect(skills[0]!.filePath).toBe(skillFile(first));
	});
});

describe("parseSkillInvocation", () => {
	const shellPath = `\${HOME}/bin`;
	it.each([
		["a bare leading command", "/skill:foo", { name: "foo", args: "", prompt: "/skill:foo" }],
		[
			"args after the first space",
			"/skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		[
			"a name ended by a newline",
			"/skill:foo\nfocus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo\nfocus on auth" },
		],
		[
			"leading whitespace",
			"  /skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		// Mid-prompt tokens thread the surrounding prose through as args (#3913).
		[
			"a mid-prompt token after typed text",
			"fix the auth bug /skill:security-scan ",
			{ name: "security-scan", args: "fix the auth bug", prompt: "fix the auth bug /skill:security-scan" },
		],
		[
			"prose on both sides",
			"leading /skill:foo trailing",
			{ name: "foo", args: "leading trailing", prompt: "leading /skill:foo trailing" },
		],
		[
			"embedded newlines",
			"explain this\nthen use /skill:security-scan ",
			{
				name: "security-scan",
				args: "explain this\nthen use",
				prompt: "explain this\nthen use /skill:security-scan",
			},
		],
		// `$echo`, `${HOME}`, `$200` are not python commands, so the embedded skill still counts.
		[
			"`$` followed by prose",
			"$echo /skill:reviewer",
			{ name: "reviewer", args: "$echo", prompt: "$echo /skill:reviewer" },
		],
		[
			"a braced shell variable prefix",
			`${shellPath} /skill:foo`,
			{ name: "foo", args: shellPath, prompt: `${shellPath} /skill:foo` },
		],
		[
			"a collision-namespaced skill mid-prompt",
			"fix the bug /skill:superpowers/tdd focus on auth",
			{
				name: "superpowers/tdd",
				args: "fix the bug focus on auth",
				prompt: "fix the bug /skill:superpowers/tdd focus on auth",
			},
		],
	])("parses %s", (_case, input, expected) => {
		expect(parseSkillInvocation(input)).toEqual(expected);
	});

	it.each([
		["the bare `/skill:` prefix", "/skill:"],
		["another slash command's args", "/compact /skill:security-scan"],
		["another slash command with args after the token", "/goal set /skill:foo focus on auth"],
		["the bash tool", "!echo /skill:reviewer"],
		["the bash tool (excluded)", "!!echo /skill:reviewer"],
		["the bash tool after whitespace", "   !echo /skill:reviewer"],
		["the python tool", "$ run.py /skill:foo"],
		["the python tool (excluded)", "$$ run.py /skill:foo"],
		["the python tool with a tab", "$\trun /skill:foo"],
		["text without a token", "no skill token here"],
		["a slash glued to a preceding character", "https://example.com/skill:foo"],
		["more than one namespace segment", "see /skill:foo/bar/baz"],
		["a trailing namespace slash", "see /skill:foo/"],
	])("does not invoke a skill from %s", (_case, input) => {
		expect(parseSkillInvocation(input)).toBeUndefined();
	});

	it("invokes every skill that mid-prompt completion suggests, namespaced ones included", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "skill:tdd", description: "Local test-driven development" },
				{ name: "skill:superpowers/tdd", description: "Plugin test-driven development" },
			],
			os.tmpdir(),
		);
		const before = "fix the bug /skill:";
		const lines = [`${before} focus on auth`];
		const suggestions = await provider.getSuggestions(lines, 0, before.length);
		expect(suggestions?.items.map(item => item.value)).toEqual(
			expect.arrayContaining(["skill:tdd", "skill:superpowers/tdd"]),
		);
		for (const item of suggestions?.items ?? []) {
			const accepted = provider.applyCompletion(lines, 0, before.length, item, suggestions?.prefix ?? "");
			expect(parseSkillInvocation(accepted.lines[0]!)?.name).toBe(item.value.slice("skill:".length));
		}
	});
});

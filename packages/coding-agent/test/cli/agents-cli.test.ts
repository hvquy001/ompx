import { afterEach, describe, expect, it, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseFrontmatter, TempDir } from "@oh-my-pi/pi-utils";
import { runAgentsCommand } from "../../src/cli/agents-cli";
import { parseAgentFields } from "../../src/discovery/helpers";
import * as agentsModule from "../../src/task/agents";
import type { AgentDefinition } from "../../src/task/types";

afterEach(() => {
	vi.restoreAllMocks();
});

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agents-cli-"));
	try {
		return await run(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("agents unpack", () => {
	test("preserves task's disabled review gate through unpack + reparse", async () => {
		await withTempDir(async dir => {
			vi.spyOn(process.stdout, "write").mockImplementation(() => true);

			await runAgentsCommand({ action: "unpack", flags: { dir, force: true, json: true } });

			const written = await fs.readFile(path.join(dir, "task.md"), "utf8");
			const { frontmatter } = parseFrontmatter(written, { source: "task.md" });
			const fields = parseAgentFields(frontmatter);

			expect(fields?.reviewGate).toEqual({ enabled: false });
		});
	});

	test("preserves quick_task's disabled review gate on unpack", async () => {
		await withTempDir(async dir => {
			vi.spyOn(process.stdout, "write").mockImplementation(() => true);

			await runAgentsCommand({ action: "unpack", flags: { dir, force: true, json: true } });

			const written = await fs.readFile(path.join(dir, "quick_task.md"), "utf8");
			const { frontmatter } = parseFrontmatter(written, { source: "quick_task.md" });
			const fields = parseAgentFields(frontmatter);

			expect(fields?.reviewGate).toEqual({ enabled: false });
		});
	});
});

function frontmatterFields({ systemPrompt: _p, source: _s, filePath: _f, ...fields }: AgentDefinition) {
	return fields;
}

// An unpacked copy overrides the bundled agent, so any field it drops silently changes the agent;
// e.g. a lost `mcp: none` hands the agent every MCP server again, or a lost `readSummarize: false` re-enables summaries.
it("unpacks bundled agents to files that parse back to the same definition", async () => {
	using dir = TempDir.createSync("pi-agents-unpack-");
	vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const shipped = agentsModule.loadBundledAgents();
	const scout = shipped.find(agent => agent.name === "scout");
	if (!scout) throw new Error("Missing bundled scout");
	expect(scout.readSummarize).toBe(false);
	// No bundled agent declares `mcp`, so restricted variants exercise both of its written forms.
	const bundled: AgentDefinition[] = [
		...shipped,
		{ ...scout, name: "scout-no-mcp", mcp: [] },
		{ ...scout, name: "scout-listed-mcp", mcp: ["github", "jira"] },
	];
	vi.spyOn(agentsModule, "loadBundledAgents").mockReturnValue(bundled);

	await runAgentsCommand({ action: "unpack", flags: { dir: dir.path(), json: true } });

	for (const agent of bundled) {
		const filePath = path.join(dir.path(), `${agent.name}.md`);
		const unpacked = agentsModule.parseAgent(filePath, await Bun.file(filePath).text(), "user");
		expect(frontmatterFields(unpacked)).toEqual(frontmatterFields(agent));
	}
});

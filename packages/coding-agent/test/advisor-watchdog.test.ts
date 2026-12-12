import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { discoverWatchdogFiles } from "../src/advisor/watchdog";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("advisor watchdog prompt discovery", () => {
	/** A temp dir outside any git checkout, so the parent cwd never resolves to an enclosing repository. */
	function createOutsideGitTempDir(): TempDir {
		const tempRoot = process.platform === "win32" ? os.tmpdir() : "/tmp";
		return TempDir.createSync(path.join(tempRoot, "pi-advisor-watchdog-"));
	}

	async function withAdvisorHistory(
		tempDir: TempDir,
		cwd: string,
		run: (dump: string) => void | Promise<void>,
	): Promise<void> {
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			authStorage.keys.setRuntime("openai", "test-key");
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(cwd);
			const result = await createAgentSession({
				cwd,
				agentDir: tempDir.path(),
				sessionManager,
				authStorage,
				modelRegistry,
				settings: (() => {
					const s = Settings.isolated({ "advisor.enabled": true });
					s.setModelRole("advisor", "openai/gpt-4o-mini");
					return s;
				})(),
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				workspaceTree: {
					rootPath: cwd,
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			session = result.session;
			expect(session.isAdvisorActive()).toBe(true);
			const dump = session.formatAdvisorHistoryAsText();
			if (dump === null) throw new Error("Advisor history was not available.");
			await run(dump);
		} finally {
			try {
				await session?.dispose();
			} finally {
				authStorage.close();
			}
		}
	}

	it("appends WATCHDOG.md and active child repo context to the advisor prompt", async () => {
		await using tempDir = await TempDir.create("pi-advisor-watchdog-");
		const cwd = tempDir.join("project-root");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(path.join(cwd, "active-project", ".git"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "active-project", ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

		const watchdogContent = "Watchdog rule: Watch out for cheating on edits.";
		fs.writeFileSync(path.join(cwd, "WATCHDOG.md"), watchdogContent, "utf8");
		const settings = Settings.isolated({ "advisor.enabled": true });
		settings.setModelRole("advisor", "openai/gpt-4o-mini");

		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			authStorage.keys.setRuntime("openai", "test-key");
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(cwd);
			const result = await createAgentSession({
				cwd,
				agentDir: tempDir.path(),
				sessionManager,
				authStorage,
				modelRegistry,
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				workspaceTree: {
					rootPath: cwd,
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			session = result.session;

			expect(session.isAdvisorActive()).toBe(true);
			const dump = session.formatAdvisorHistoryAsText();
			expect(dump).toMatch(/Watchdog rule:[\s\S]*`active-project`/);
		} finally {
			try {
				await session?.dispose();
			} finally {
				authStorage.close();
			}
		}
	});

	it("adds built-in active child repo context to the advisor prompt", async () => {
		await using tempDir = createOutsideGitTempDir();
		const cwd = tempDir.join("parent-cwd");
		fs.mkdirSync(path.join(cwd, "active-project", ".git"), { recursive: true });
		// A populated marker: child-repo detection requires a real repository
		// (gitdir + readable HEAD), not a bare `.git` directory.
		fs.writeFileSync(path.join(cwd, "active-project", ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
		const watchdogContent = "Parent watchdog remains before built-in active repo context.";
		fs.writeFileSync(path.join(cwd, "WATCHDOG.md"), watchdogContent, "utf8");

		await withAdvisorHistory(tempDir, cwd, dump => {
			expect(dump).toContain("`active-project`");
			expect(dump).toContain(watchdogContent);
			expect(dump.indexOf(watchdogContent)).toBeLessThan(dump.indexOf("`active-project`"));
		});
	});

	it("omits built-in active child repo context when multiple direct child repos exist", async () => {
		await using tempDir = createOutsideGitTempDir();
		const cwd = tempDir.join("parent-cwd");
		for (const name of ["active-project", "second-project"]) {
			fs.mkdirSync(path.join(cwd, name, ".git"), { recursive: true });
			fs.writeFileSync(path.join(cwd, name, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
		}

		await withAdvisorHistory(tempDir, cwd, dump => {
			expect(dump).not.toContain("`active-project`");
			expect(dump).not.toContain("exactly one direct child git repository");
			expect(dump).not.toContain("Do not claim work is missing, destroyed, or absent at the parent cwd");
		});
	});

	it("discovers scoped watchdogs in user-to-leaf order", async () => {
		await using root = await TempDir.create("pi-advisor-watchdog-");
		const agent = root.join("user-agent");
		const cwd = root.join("project");
		const child = path.join(cwd, "child");
		fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
		for (const [dir, body] of [
			[agent, "User watchdog"],
			[cwd, "Project watchdog"],
			[path.join(cwd, ".omp"), "Native watchdog"],
			[child, "Child watchdog"],
		]) {
			await Bun.write(path.join(dir, "WATCHDOG.md"), body);
		}
		const dump = (await discoverWatchdogFiles(child, agent)).join("\n\n");
		expect(dump).toContain("Especially pay attention to:");
		expect(dump).toContain("<attention>");
		expect(dump).toContain("</attention>");
		expect(dump).toMatch(/User watchdog[\s\S]*Project watchdog[\s\S]*Child watchdog/);
		expect(dump).toMatch(/User watchdog[\s\S]*Native watchdog/);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	resetSettingsForTest,
	Settings,
	type Settings as SettingsInstance,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { cfgCompactionEnabled } from "../src/session/context-settings";
import { cfgSessionWorktreeScope } from "../src/session/settings";

describe("Settings live reload", () => {
	let settingsState: SettingsTestState | undefined;
	let testDir: string;
	let agentDir: string;
	let cwd: string;
	let activeSettings: SettingsInstance | undefined;

	beforeEach(() => {
		settingsState = beginSettingsTest();
		testDir = path.join(os.tmpdir(), "settings-live-reload", Snowflake.next());
		agentDir = path.join(testDir, "agent");
		cwd = path.join(testDir, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
	});

	afterEach(async () => {
		activeSettings?.stopWatching();
		await activeSettings?.flush();
		activeSettings = undefined;
		resetSettingsForTest();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		if (fs.existsSync(testDir)) {
			removeSyncWithRetries(testDir);
		}
	});

	it("reloadFromDisk applies an external global config edit and fires only changed hooks", async () => {
		const configPath = path.join(agentDir, "config.yml");
		fs.writeFileSync(configPath, "session:\n  worktreeScope: repo\ncompaction:\n  enabled: true\n");
		activeSettings = await Settings.loadIsolated({ cwd, agentDir });

		const scopeEvents: string[] = [];
		const unsubscribe = cfgSessionWorktreeScope.listen(activeSettings, value => {
			scopeEvents.push(value);
		});
		try {
			fs.writeFileSync(configPath, "session:\n  worktreeScope: directory\ncompaction:\n  enabled: true\n");

			await activeSettings.reloadFromDisk();

			expect(cfgSessionWorktreeScope.get(activeSettings)).toBe("directory");
			expect(scopeEvents).toEqual(["directory"]);

			scopeEvents.length = 0;
			fs.writeFileSync(configPath, "session:\n  worktreeScope: directory\ncompaction:\n  enabled: false\n");
			await activeSettings.reloadFromDisk();

			expect(cfgCompactionEnabled.get(activeSettings)).toBe(false);
			expect(scopeEvents).toEqual([]);
		} finally {
			unsubscribe();
		}
	});

	it("keeps in-memory overrides above disk values when reloading", async () => {
		const configPath = path.join(agentDir, "config.yml");
		fs.writeFileSync(configPath, "compaction:\n  enabled: true\n");
		activeSettings = await Settings.loadIsolated({ cwd, agentDir });
		cfgCompactionEnabled.override(activeSettings, false);

		fs.writeFileSync(configPath, "compaction:\n  enabled: true\n");
		await activeSettings.reloadFromDisk();

		expect(cfgCompactionEnabled.get(activeSettings)).toBe(false);
	});

	it("reloads project settings after an atomic rename through the watcher reload path", async () => {
		const projectSettingsPath = path.join(cwd, ".omp", "settings.json");
		fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
		fs.writeFileSync(projectSettingsPath, JSON.stringify({ session: { worktreeScope: "repo" } }));
		activeSettings = await Settings.loadIsolated({ cwd, agentDir });
		expect(activeSettings.getProjectSettingsPaths()).toContain(path.normalize(projectSettingsPath));

		const scopeEvents: string[] = [];
		const unsubscribe = cfgSessionWorktreeScope.listen(activeSettings, value => {
			scopeEvents.push(value);
		});
		try {
			const tempConfigPath = path.join(cwd, ".omp", "settings.json.tmp");
			fs.writeFileSync(tempConfigPath, JSON.stringify({ session: { worktreeScope: "directory" } }));
			fs.renameSync(tempConfigPath, projectSettingsPath);
			await activeSettings.reloadFromDisk({ source: "watcher", changedPath: projectSettingsPath });

			expect(cfgSessionWorktreeScope.get(activeSettings)).toBe("directory");
			expect(scopeEvents).toEqual(["directory"]);
		} finally {
			unsubscribe();
		}
	});

	it("observes a project settings file created after watching starts", async () => {
		const projectSettingsPath = path.join(cwd, ".omp", "settings.json");
		activeSettings = await Settings.loadIsolated({ cwd, agentDir });
		expect(activeSettings.getProjectSettingsPaths()).not.toContain(path.normalize(projectSettingsPath));
		activeSettings.startWatching();

		const changed = Promise.withResolvers<string>();
		const unsubscribe = cfgSessionWorktreeScope.listen(activeSettings, value => {
			if (value === "directory") {
				changed.resolve(value);
			}
		});
		try {
			fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
			fs.writeFileSync(projectSettingsPath, JSON.stringify({ session: { worktreeScope: "directory" } }));

			expect(await changed.promise).toBe("directory");
			expect(cfgSessionWorktreeScope.get(activeSettings)).toBe("directory");
			expect(activeSettings.getProjectSettingsPaths()).toContain(path.normalize(projectSettingsPath));
		} finally {
			unsubscribe();
		}
	});

	it("does not drop a project settings edit when an own save is pending", async () => {
		const projectSettingsPath = path.join(cwd, ".omp", "settings.json");
		fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
		fs.writeFileSync(projectSettingsPath, JSON.stringify({ session: { worktreeScope: "repo" } }));
		activeSettings = await Settings.loadIsolated({ cwd, agentDir });
		activeSettings.startWatching();

		const changed = Promise.withResolvers<string>();
		const unsubscribe = cfgSessionWorktreeScope.listen(activeSettings, value => {
			if (value === "directory") {
				changed.resolve(value);
			}
		});
		try {
			fs.writeFileSync(projectSettingsPath, JSON.stringify({ session: { worktreeScope: "directory" } }));
			cfgCompactionEnabled.set(activeSettings, false);

			expect(await changed.promise).toBe("directory");
			expect(cfgSessionWorktreeScope.get(activeSettings)).toBe("directory");
			expect(cfgCompactionEnabled.get(activeSettings)).toBe(false);
		} finally {
			unsubscribe();
		}
	});

	it("suppresses watcher reloads caused by its own debounced save", async () => {
		const configPath = path.join(agentDir, "config.yml");
		fs.writeFileSync(configPath, "session:\n  worktreeScope: repo\n");
		activeSettings = await Settings.loadIsolated({ cwd, agentDir });
		activeSettings.startWatching();

		const scopeEvents: string[] = [];
		const unsubscribe = cfgSessionWorktreeScope.listen(activeSettings, value => {
			scopeEvents.push(value);
		});
		try {
			cfgSessionWorktreeScope.set(activeSettings, "directory");
			await activeSettings.flush();
			await activeSettings.reloadFromDisk({ source: "watcher", changedPath: configPath });

			expect(cfgSessionWorktreeScope.get(activeSettings)).toBe("directory");
			expect(scopeEvents.filter(value => value === "directory")).toEqual(["directory"]);
		} finally {
			unsubscribe();
		}
	});
});

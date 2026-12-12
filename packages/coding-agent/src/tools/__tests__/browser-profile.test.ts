import { describe, expect, test } from "bun:test";
import { Settings } from "../../config/settings";
import { resolveBrowserKind } from "../browser";
import { normalizeBrowserProfile } from "../browser-jev-tool";
import { type BrowserKind, browserKey } from "../browser/registry";
import { sharedBrowserDaemonName } from "../browser/shared-daemon";
import type { ToolSession } from "../index";
import { ToolError } from "../tool-errors";

const session = {
	cwd: "/tmp/test",
	settings: Settings.isolated({
		"browser.enabled": true,
		"browser.headless": true,
		"browser.cmux": false,
		"browser.webkit": false,
	}),
} as ToolSession;

describe("normalizeBrowserProfile", () => {
	test("lowercases a usable name, treats blank as absent, and rejects unsafe characters", () => {
		expect(normalizeBrowserProfile("Acct-A")).toBe("acct-a");
		expect(normalizeBrowserProfile("  ")).toBeUndefined();
		expect(normalizeBrowserProfile(undefined)).toBeUndefined();
		expect(() => normalizeBrowserProfile("../etc")).toThrow(ToolError);
		expect(() => normalizeBrowserProfile("a".repeat(41))).toThrow(ToolError);
	});
});

describe("browser session isolation", () => {
	test("each profile name is a distinct browser, and fresh is not part of that identity", async () => {
		// browser_jev layers its profile onto the managed headless kind (see `BrowserJevTool.execute`).
		const open = async (profile?: string, fresh?: boolean): Promise<BrowserKind> => {
			const resolved = await resolveBrowserKind({ action: "open" }, session);
			return resolved.kind === "headless" ? { ...resolved, profile, fresh } : resolved;
		};
		const a = await open("acct-a");
		const b = await open("acct-b");
		const aFresh = await open("acct-a", true);
		const plain = await open();

		expect(browserKey(a)).not.toBe(browserKey(b));
		expect(browserKey(a)).not.toBe(browserKey(plain));
		// Same profile with `fresh` must reuse the same browser slot, otherwise a
		// second open would leak a parallel Chromium on the same profile directory.
		expect(browserKey(aFresh)).toBe(browserKey(a));
	});

	test("a named profile gets its own shared-browser daemon", () => {
		expect(sharedBrowserDaemonName(true)).toBe("omp.browser.headless");
		expect(sharedBrowserDaemonName(true, "acct-a")).toBe("omp.browser.headless.p-acct-a");
		expect(sharedBrowserDaemonName(false, "acct-a")).toBe("omp.browser.headed.p-acct-a");
	});
});

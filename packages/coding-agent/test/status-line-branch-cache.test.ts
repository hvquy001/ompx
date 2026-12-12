/**
 * Regression guard for the status line's repository read cache.
 *
 * Before: every paint and every agent event walked the checkout again (HEAD,
 * commondir, status), so each streaming delta paid filesystem reads.
 *
 * After: the read lands in one snapshot keyed by cwd. Painting again, even
 * many times, shows the snapshot; only an explicit `invalidateVcs()` (cwd or
 * child-repository change) discards it and reads again.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, gitRepo, mockRepos, paint, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
});

/** A bar with only the git segment over a checkout on `main`; `heads()` counts HEAD reads. */
function gitBar() {
	let reads = 0;
	mockRepos(
		gitRepo("/repo/branch-cache", () => {
			reads++;
			return refHead("main");
		}),
	);
	return { line: statusLine(statusSession(), bar(["git"])), heads: () => reads };
}

describe("status line repository read caching", () => {
	it("reads the checkout once across repeated paints", async () => {
		const { line, heads } = gitBar();

		expect(await paint(line)).toContain("main");
		lineText(line);
		lineText(line);
		await flushStatus();

		expect(heads()).toBe(1);
	});

	it("reads again after invalidateVcs() (cwd-change path)", async () => {
		const { line, heads } = gitBar();
		expect(await paint(line)).toContain("main");
		expect(heads()).toBe(1);

		line.invalidateVcs();

		expect(await paint(line)).toContain("main");
		expect(heads()).toBe(2);
	});
});

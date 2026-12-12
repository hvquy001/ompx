import { describe, expect, test } from "bun:test";
import type { StatusFacts } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { statusFacts } from "./helpers/session-status-line";

type TestPr = NonNullable<NonNullable<StatusFacts["git"]>["pr"]>;

const URL_42 = "https://github.com/can1357/oh-my-pi/pull/42";

/** The `pr` segment for `pr`: its terminal text and every hyperlink target it carries. */
function renderPr(pr: TestPr) {
	const facts = statusFacts({ git: { branch: "feature/pr-status", status: null, pr } });
	const view = segmentView("pr", facts, effectiveStatusSettings({ preset: "custom" }));
	if (!view) return { visible: false as const, content: "", hrefs: [] as string[] };
	const pieces = view.look.pieces;
	return {
		visible: true as const,
		content: pieces.map(piece => ("t" in piece ? piece.t : "")).join(""),
		hrefs: [...view.spans, ...pieces].flatMap(part => ("href" in part && part.href ? [part.href] : [])),
	};
}

describe("pr status line segment", () => {
	test("shows draft before mergeability status", () => {
		const rendered = renderPr({ number: 42, url: URL_42, state: "OPEN", isDraft: true, mergeStateStatus: "BLOCKED" });

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#42");
		expect(rendered.content).toContain("draft");
		expect(rendered.content).not.toContain("blocked");
	});

	test("shows blocked mergeability for open PRs", () => {
		const rendered = renderPr({
			number: 77,
			url: "https://github.com/can1357/oh-my-pi/pull/77",
			state: "OPEN",
			isDraft: false,
			mergeStateStatus: "BLOCKED",
		});

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#77");
		expect(rendered.content).toContain("blocked");
	});

	test("shows closed terminal state instead of stale mergeability", () => {
		const rendered = renderPr({
			number: 99,
			url: "https://github.com/can1357/oh-my-pi/pull/99",
			state: "MERGED",
			isDraft: false,
			mergeStateStatus: "UNKNOWN",
		});

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#99");
		expect(rendered.content).toContain("merged");
		expect(rendered.content).not.toContain("unknown");
	});

	test("falls back to open when mergeability is unknown", () => {
		const rendered = renderPr({
			number: 101,
			url: "https://github.com/can1357/oh-my-pi/pull/101",
			state: "OPEN",
			isDraft: false,
			mergeStateStatus: "UNKNOWN",
		});

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#101");
		expect(rendered.content).toContain("open");
		expect(rendered.content).not.toContain("unknown");
	});

	test("does not render raw control bytes from unexpected status values", () => {
		const rendered = renderPr({
			number: 102,
			url: "https://github.com/can1357/oh-my-pi/pull/102",
			state: "CLOSED\u001b",
			isDraft: false,
			mergeStateStatus: "DIRTY\u0007",
			reviewDecision: "APPROVED\u001b",
		});

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#102");
		expect(rendered.content).not.toContain("closed");
		expect(rendered.content).not.toContain("conflict");
		expect(rendered.content).not.toContain("approved");
		expect(rendered.content).not.toContain("\u0007");
		expect(rendered.content).not.toContain("\u001b");
	});

	test("does not render unknown printable status values", () => {
		const rendered = renderPr({
			number: 104,
			url: "https://github.com/can1357/oh-my-pi/pull/104",
			state: "OPEN",
			isDraft: false,
			mergeStateStatus: "QUEUED",
			reviewDecision: "MAYBE",
		});

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#104");
		expect(rendered.content).toContain("open");
		expect(rendered.content).not.toContain("queued");
		expect(rendered.content).not.toContain("maybe");
	});

	test("does not link unsafe PR URLs", () => {
		const rendered = renderPr({
			number: 103,
			url: "https://github.com/can1357/oh-my-pi/pull/103\u0007evil",
			state: "OPEN",
			isDraft: false,
		});

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#103");
		expect(rendered.content).not.toContain("\u0007");
		expect(rendered.hrefs).toEqual([]);
	});

	test("does not link unsafe PR URL schemes", () => {
		const rendered = renderPr({ number: 105, url: "javascript:alert(1)", state: "OPEN", isDraft: false });

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#105");
		expect(rendered.hrefs).toEqual([]);
	});

	test("links safe PR URLs", () => {
		const url = "https://github.com/can1357/oh-my-pi/pull/106";
		const rendered = renderPr({ number: 106, url, state: "OPEN", isDraft: false });

		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("#106 open");
		expect(rendered.hrefs.length).toBeGreaterThan(0);
		expect(rendered.hrefs.every(href => href === url)).toBe(true);
	});
});

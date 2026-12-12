import { describe, expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { subprocessToolView } from "../../../src/ui/tools/task/subprocess-views";
import { ircPresenter } from "../../../src/ui/tools/irc-tool";
import { reportFindingPresenter } from "../../../src/ui/tools/report-finding";
import { shakePresenter } from "../../../src/ui/tools/shake";
import type { ToolPresenter } from "../../../src/ui/tools/contract";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import "../../../src/tools/review";
import { plainToolRows } from "./screens";

const env = staticEnvironment(loadThemeSync("dark"));

function rows(
	name: string,
	presenter: ToolPresenter<never, never>,
	args: unknown,
	result?: Parameters<ToolCall["updateResult"]>[0],
): string {
	const call = new ToolCall({ id: `${name}-1`, name, presenter: presenter as ToolPresenter, args });
	call.setExecutionStarted();
	if (result) call.updateResult(result, false);
	return plainToolRows(call, env, 200).join("\n");
}

describe("shake presenter", () => {
	it("shows the reason, mode and scheduled state", () => {
		const plain = rows(
			"shake",
			shakePresenter as never,
			{ reason: "phase done" },
			{
				content: [{ type: "text", text: "Shake scheduled." }],
				details: { mode: "elide", reason: "phase done", status: "scheduled" },
			},
		);
		expect(plain).toContain("Shake");
		expect(plain).toContain("phase done");
		expect(plain).toContain("scheduled");
	});

	it("flags an already scheduled shake and shows failures", () => {
		const already = rows(
			"shake",
			shakePresenter as never,
			{ reason: "again" },
			{
				content: [{ type: "text", text: "already" }],
				details: { mode: "images", reason: "again", status: "already-scheduled" },
			},
		);
		expect(already).toContain("already scheduled");
		expect(already).toContain("images");
		const failed = rows(
			"shake",
			shakePresenter as never,
			{ reason: "x" },
			{ content: [{ type: "text", text: "Cannot shake: busy" }], isError: true },
		);
		expect(failed).toContain("Cannot shake: busy");
	});
});

describe("report_finding presenter", () => {
	const details = {
		title: "[P1] Fix race",
		body: "Two writers overlap.",
		priority: "P1",
		confidence: 0.9,
		file_path: "src/a.ts",
		line_start: 10,
		line_end: 12,
	};

	it("shows the streaming priority and title, then the recorded location", () => {
		const call = rows("report_finding", reportFindingPresenter as never, { priority: "P1", title: "[P1] Fix race" });
		expect(call).toContain("[P1]");
		expect(call).toContain("Fix race");
		expect(call).not.toContain("[P1] [P1]");
		const result = rows("report_finding", reportFindingPresenter as never, details, {
			content: [{ type: "text", text: "Finding recorded" }],
			details,
		});
		expect(result).toContain("[P1]");
		expect(result).toContain("src/a.ts:10-12");
	});

	it("survives a call with no args yet", () => {
		expect(rows("report_finding", reportFindingPresenter as never, {})).toContain("Finding");
	});

	it("lists findings on the task row, collapsed to three with the body only when expanded", () => {
		const view = subprocessToolView("report_finding")!;
		const text = (value: unknown): string =>
			typeof value === "string" ? value : (value as { t: string }[]).map(span => span.t).join("");
		const findings = [1, 2, 3, 4].map(n => ({ ...details, title: `[P1] Issue ${n}` }) as never);
		expect(text(view.inline!(findings[0]!))).toContain("Issue 1 a.ts:10");
		const collapsed = text(view.final!(findings, false));
		expect(collapsed).toContain("Issue 3");
		expect(collapsed).not.toContain("Issue 4");
		expect(collapsed).toContain("… 1 more findings");
		expect(collapsed).not.toContain("Two writers overlap.");
		expect(text(view.final!(findings, true))).toContain("Two writers overlap.");
	});

	it("drops control sequences from reviewer text", () => {
		const view = subprocessToolView("report_finding")!;
		const line = (view.inline!({ ...details, title: "[P0] bad\u001b[31mred\u001b[0m" } as never) as { t: string }[])
			.map(span => span.t)
			.join("");
		expect(line).not.toContain("\u001b");
	});
});

describe("irc presenter", () => {
	const receipt = (to: string, outcome: string, extra: object = {}) => ({ to, outcome, ...extra });

	it("heads a streaming send with the recipient and message", () => {
		const plain = rows("irc", ircPresenter as never, { op: "send", to: "Ben", message: "hello there", await: true });
		expect(plain).toContain("IRC");
		expect(plain).toContain("Ben");
		expect(plain).toContain("await reply");
		expect(plain).toContain("hello there");
	});

	it("shows per-recipient receipts and failures of a broadcast", () => {
		const plain = rows(
			"irc",
			ircPresenter as never,
			{ op: "send", to: "all", message: "ping" },
			{
				content: [{ type: "text", text: "sent" }],
				details: {
					op: "send",
					to: "all",
					receipts: [receipt("Anna", "woken", { revived: true }), receipt("Ben", "failed", { error: "gone" })],
				},
			},
		);
		expect(plain).toContain("broadcast");
		expect(plain).toContain("1 delivered");
		expect(plain).toContain("1 failed");
		expect(plain).toContain("woken (revived)");
		expect(plain).toContain("gone");
	});

	it("shows a waited reply and a timed-out wait", () => {
		const replied = rows(
			"irc",
			ircPresenter as never,
			{ op: "send", to: "Ben", message: "q", await: true },
			{
				content: [{ type: "text", text: "ok" }],
				details: {
					op: "send",
					to: "Ben",
					receipts: [receipt("Ben", "woken")],
					waited: { id: "1", from: "Ben", to: "main", body: "the answer", ts: Date.now() },
				},
			},
		);
		expect(replied).toContain("the answer");
		const silent = rows(
			"irc",
			ircPresenter as never,
			{ op: "send", to: "Ben", message: "q", await: true },
			{
				content: [{ type: "text", text: "ok" }],
				details: { op: "send", to: "Ben", receipts: [receipt("Ben", "woken")], waited: null },
			},
		);
		expect(silent).toContain("no reply");
		expect(silent).toContain("No reply yet");
		const wait = rows(
			"irc",
			ircPresenter as never,
			{ op: "wait", from: "Ben" },
			{ content: [{ type: "text", text: "No message within 5s" }], details: { op: "wait", waited: null } },
		);
		expect(wait).toContain("timed out");
		expect(wait).toContain("No message within 5s");
	});

	it("lists the inbox and the peer roster, sorted running first, with unread counts", () => {
		const inbox = rows(
			"irc",
			ircPresenter as never,
			{ op: "inbox", peek: true },
			{
				content: [{ type: "text", text: "1" }],
				details: {
					op: "inbox",
					inbox: [{ id: "1", from: "Anna", to: "main", body: "hi", ts: Date.now(), replyTo: "0" }],
				},
			},
		);
		expect(inbox).toContain("1 message");
		expect(inbox).toContain("peek");
		expect(inbox).toContain("Anna");
		expect(inbox).toContain("hi");
		const peers = rows(
			"irc",
			ircPresenter as never,
			{ op: "list" },
			{
				content: [{ type: "text", text: "2" }],
				details: {
					op: "list",
					peers: [
						{ id: "Idle", displayName: "Idler", kind: "task", status: "idle", unread: 0, lastActivity: 1 },
						{ id: "Busy", displayName: "Worker", kind: "task", status: "running", unread: 2, lastActivity: 2 },
					],
				},
			},
		);
		expect(peers.indexOf("Busy")).toBeLessThan(peers.indexOf("Idle"));
		expect(peers).toContain("2 unread");
		expect(peers).toContain("1 running");
	});

	it("shows errors and keeps untrusted text free of control sequences", () => {
		const failed = rows(
			"irc",
			ircPresenter as never,
			{ op: "list" },
			{ content: [{ type: "text", text: "peer lookup failed" }], isError: true },
		);
		expect(failed).toContain("peer lookup failed");
		const plain = rows("irc", ircPresenter as never, {
			op: "send",
			to: "Be\u001b[31mn",
			message: "hi\u001b]0;pwn\u0007 there",
		});
		expect(plain).not.toContain("\u001b");
		expect(plain).not.toContain("\u0007");
	});
});

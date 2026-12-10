import { describe, expect, it } from "bun:test";
import {
	type Ledger,
	inputBlocks,
	lateToolResultPrompt,
	ledgerEntries,
	planTurn,
	replayPrompt,
	toolResultDelivery,
	transcriptDigest,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type {
	AntigravityCliPayload,
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";

function user(content: string | (TextContent | ImageContent)[]): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function img(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

function assistant(text: string, toolCallIds: string[] = [], payload?: AntigravityCliPayload): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			...toolCallIds.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: "a.txt" } })),
		],
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: "gemini-3.8-flash",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: toolCallIds.length > 0 ? "toolUse" : "stop",
		providerPayload: payload,
		timestamp: 0,
	};
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

/** A transcript whose last message is a turn end agy recorded, as the transport stamps it. */
function recordedTurn(messages: Message[], conversationId: string): Message[] {
	const end = assistant("done");
	const withEnd = [...messages, end];
	end.providerPayload = {
		type: "antigravityCli",
		conversationId,
		digest: transcriptDigest(withEnd),
		checkpoint: { steps: 2, generations: 1, executions: 1 },
	};
	return withEnd;
}

function ledgerFor(messages: Message[], pendingToolCallId?: string): Ledger {
	return { entries: ledgerEntries(messages), pendingToolCallId };
}

describe("planTurn", () => {
	it("returns the held tool call's result to agy and steers with input sent after it", () => {
		const seen = [user("read a.txt"), assistant("reading", ["call-1"])];
		const result = toolResult("call-1", "file body");
		const steer = user("also check b.txt");

		const plan = planTurn([...seen, result, steer], ledgerFor(seen, "call-1"));

		expect(plan).toEqual({ kind: "resume", toolResult: result, input: [steer] });
	});

	it("reseeds when assistant or tool-result text was edited", () => {
		const seen = [user("read a.txt"), assistant("reading", ["call-1"]), toolResult("call-1", "long output")];
		const ledger = ledgerFor([...seen, assistant("summary")]);
		const pruned = [user("read a.txt"), assistant("", ["call-1"]), toolResult("call-1", "[pruned]"), assistant("")];

		const plan = planTurn([...pruned, user("next")], ledger);

		expect(plan.kind).toBe("fresh");
	});

	it("rewinds to the newest recorded turn end when an earlier message was edited", () => {
		const first = recordedTurn([user("one")], "conv-a");
		const second = recordedTurn([...first, user("two")], "conv-a");
		const edited = [...first, user("two, edited")];

		const plan = planTurn(edited, ledgerFor(second));

		expect(plan).toEqual({
			kind: "restore",
			conversationId: "conv-a",
			digest: transcriptDigest(first),
			checkpoint: { steps: 2, generations: 1, executions: 1 },
			replay: [user("two, edited")],
		});
	});

	it("does not resume a held call whose result is missing", () => {
		const seen = [user("read a.txt"), assistant("reading", ["call-1"])];

		const plan = planTurn([...seen, user("never mind")], ledgerFor(seen, "call-1"));

		expect(plan).toEqual({ kind: "fresh", replay: [...seen, user("never mind")] });
	});

	it("starts fresh from another provider's history with nothing recorded", () => {
		const foreign = [
			user("hi"),
			{ ...assistant("hello"), provider: "anthropic", api: "anthropic-messages" },
			user("go"),
		];

		expect(planTurn(foreign, undefined)).toEqual({ kind: "fresh", replay: foreign });
	});

	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = [
			user("check foo"),
			assistant("", ["agy_1"]),
			toolResult("agy_1", "x".repeat(200)),
			assistant("done"),
		];
		const ledger = ledgerFor(messages);
		messages[2] = { ...toolResult("agy_1", "[Uneventful result elided]"), prunedAt: 1 };
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("reseeds when a tool result changes without being pruned or a pruned result belongs to another call", () => {
		const turn = () => [
			user("check foo"),
			assistant("", ["agy_1"]),
			toolResult("agy_1", "x".repeat(200)),
			assistant("done"),
		];
		const ledger = ledgerFor(turn());
		const rewritten = turn();
		rewritten[2] = toolResult("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger).kind).toBe("fresh");

		const foreign = turn();
		foreign[2] = { ...toolResult("agy_2", "[Uneventful result elided]"), prunedAt: 1 };
		expect(planTurn([...foreign, user("next")], ledger).kind).toBe("fresh");
	});

	it("resumes across multi-step, reminder-prefixed image-only, and stacked count+byte clamps", () => {
		const reminder = { type: "text" as const, text: "<system-reminder>Today: 2026-12-05</system-reminder>" };
		const messages: Message[] = [
			user([reminder, img("D")]),
			assistant("ok0"),
			user([{ type: "text", text: "compare" }, img("A"), img("B"), img("C")]),
			assistant("ok"),
		];
		const ledger1 = { entries: ledgerEntries(messages) };
		messages[0] = user([reminder, { type: "text", text: "[image omitted: provider image limit]" }]);
		messages[2] = user([
			{ type: "text", text: "compare" },
			img("C"),
			{ type: "text", text: "[1 image omitted: provider image limit]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const next1 = user("step 1");
		expect(planTurn([...messages, next1], ledger1)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next1],
		});

		const ledger2 = { entries: ledgerEntries([...messages, next1]) };
		messages[2] = user([
			{ type: "text", text: "compare" },
			{ type: "text", text: "[3 images omitted: provider image limit]" },
		]);
		const next2 = user("step 2");
		expect(planTurn([...messages, next1, next2], ledger2)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next2],
		});
	});

	it.each<[string, (TextContent | ImageContent)[]]>([
		[
			"text changed",
			[
				{ type: "text", text: "edited" },
				img("A"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image swapped",
			[
				{ type: "text", text: "before" },
				img("OTHER"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image moved across text",
			[
				{ type: "text", text: "before" },
				img("B"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		["unlabelled drop", [{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }]],
	])("reseeds on %s", (_label, replacement) => {
		const messages: Message[] = [
			user([{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }, img("B")]),
			assistant("ok"),
		];
		const ledger = { entries: ledgerEntries(messages) };
		messages[0] = user(replacement);
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});
});

describe("transcriptDigest", () => {
	it("includes assistant text, tool names, arguments, ordered ids and actual result content", () => {
		const foreign = (text: string, ids: string[]): AssistantMessage => ({
			...assistant(text, ids),
			api: "anthropic-messages",
			provider: "anthropic",
		});
		const original = [user("read"), foreign("reading", ["a", "b"]), toolResult("a", "original")];
		const digest = transcriptDigest(original);
		const variants: Message[][] = [
			[user("edited"), original[1]!, original[2]!],
			[original[0]!, foreign("edited", ["a", "b"]), original[2]!],
			[original[0]!, foreign("reading", ["b", "a"]), original[2]!],
			[original[0]!, original[1]!, toolResult("a", "edited")],
			[original[0]!, original[1]!, { ...toolResult("a", "original"), isError: true }],
			[original[0]!, original[1]!, { ...toolResult("a", "original"), toolName: "write" }],
		];
		const changedCall = foreign("reading", ["a", "b"]);
		const call = changedCall.content[1];
		if (call?.type !== "toolCall") throw new Error("Missing test tool call");
		call.arguments = { path: "different" };
		variants.push([original[0]!, changedCall, original[2]!]);
		for (const variant of variants) expect(transcriptDigest(variant)).not.toBe(digest);
	});

	it("keeps resuming agy's turn when the host rewrites agy's own reply text", () => {
		const reply = assistant("the import is provided by the form", ["call-1"]);
		const thinking = { type: "thinking" as const, thinking: "the provided data" };
		reply.content.unshift(thinking);
		const seen = [user("fix import"), reply];
		const rewritten: AssistantMessage = {
			...reply,
			content: reply.content.map(part =>
				part.type === "text"
					? { ...part, text: "the import is prov#XXXX#ed by the form" }
					: part.type === "thinking"
						? { ...part, thinking: "the prov#XXXX#ed data" }
						: part.type === "toolCall"
							? { ...part, arguments: { path: "#XXXX#" } }
							: part,
			),
		};
		const result = toolResult("call-1", "file body");

		const plan = planTurn([user("fix import"), rewritten, result], ledgerFor(seen, "call-1"));

		expect(plan).toEqual({ kind: "resume", toolResult: result, input: [] });
		const otherCall = assistant("the import is provided by the form", ["call-2"]);
		expect(transcriptDigest([user("fix import"), otherCall])).not.toBe(transcriptDigest(seen));
	});

	it("ignores presentation metadata and object key insertion order", () => {
		const first = assistant("reading", ["a"]);
		const reordered = assistant("reading", ["a"]);
		const a = first.content[1];
		const b = reordered.content[1];
		if (a?.type !== "toolCall" || b?.type !== "toolCall") throw new Error("Missing test tool call");
		a.arguments = { path: "x", options: { first: 1, second: 2 } };
		b.arguments = { options: { second: 2, first: 1 }, path: "x" };
		reordered.timestamp = 999;
		reordered.duration = 12;
		reordered.usage.input = 999;
		const body = toolResult("a", "body");
		expect(transcriptDigest([first, body])).toBe(
			transcriptDigest([reordered, { ...body, details: { preview: "display" }, prunedAt: 123 }]),
		);
	});

	it("includes image bytes and MIME types but not presentation URLs", () => {
		const image = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
		const first: UserMessage = { role: "user", timestamp: 0, content: [image] };
		expect(transcriptDigest([first])).not.toBe(
			transcriptDigest([{ ...first, content: [{ ...image, data: "Yg==" }] }]),
		);
		expect(transcriptDigest([first])).not.toBe(
			transcriptDigest([{ ...first, content: [{ ...image, mimeType: "image/jpeg" }] }]),
		);
		expect(transcriptDigest([user("same")])).toBe(
			transcriptDigest([{ ...user("same"), content: [{ type: "text", text: "same" }] }]),
		);
	});
});

describe("replayPrompt", () => {
	it("keeps historical user, assistant and tool-result images in content order", () => {
		const firstImage = { type: "image" as const, data: "dXNlcg==", mimeType: "image/png" };
		const secondImage = { type: "image" as const, data: "YXNzaXN0YW50", mimeType: "image/png" };
		const thirdImage = { type: "image" as const, data: "dG9vbA==", mimeType: "image/jpeg" };
		const reply = assistant("image response");
		reply.content.push(secondImage);
		const body = toolResult("a", "before");
		body.content.push(thirdImage, { type: "text", text: "after" });
		const blocks = replayPrompt([{ ...user(""), content: [firstImage] }, reply, body, user("continue")]);
		expect(blocks.filter(block => block.type === "image")).toEqual([firstImage, secondImage, thirdImage]);
		const imageIndex = blocks.findIndex(block => block.type === "image" && block.data === thirdImage.data);
		expect(blocks[imageIndex - 1]).toEqual({ type: "text", text: "before" });
		expect(blocks[imageIndex + 1]).toEqual({ type: "text", text: "after" });
	});

	it("preserves direct and delayed result text/image ordering", () => {
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const content = [{ type: "text" as const, text: "before" }, image, { type: "text" as const, text: "after" }];
		expect(inputBlocks({ role: "user", content, timestamp: 0 })).toEqual(content);
		const blocks = lateToolResultPrompt({ ...toolResult("a", ""), content });
		expect(blocks.slice(1, -1)).toEqual(content);
	});

	it("keeps small text inline over MCP and moves only images into a tool_result prompt block", () => {
		expect(toolResultDelivery(toolResult("call-1", "x".repeat(8 * 1024)))).toEqual({
			mcp: { content: [{ type: "text", text: "x".repeat(8 * 1024) }], isError: false },
			prompt: [],
		});
		const first = { type: "image" as const, data: "Zmlyc3Q=", mimeType: "image/jpeg" };
		const second = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
		const mixed: ToolResultMessage = {
			...toolResult("call-2", "Read image file [image/jpeg]"),
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				first,
				{ type: "text", text: "note" },
				second,
			],
		};
		const delivery = toolResultDelivery(mixed);
		expect(delivery.mcp.content).toEqual([
			{ type: "text", text: "Read image file [image/jpeg]" },
			{ type: "text", text: "note" },
			{
				type: "text",
				text: '[Images delivered in the matching <tool_result id="call-2" name="read"> prompt block]',
			},
		]);
		expect(delivery.prompt).toEqual([
			{ type: "text", text: '<tool_result id="call-2" name="read">' },
			first,
			second,
			{ type: "text", text: "</tool_result>" },
		]);
		const quoted = { ...mixed, toolCallId: 'call-"quoted"\\path', toolName: 'read "image"\nfile' };
		expect(toolResultDelivery(quoted).prompt[0]).toEqual({
			type: "text",
			text: `<tool_result id=${JSON.stringify(quoted.toolCallId)} name=${JSON.stringify(quoted.toolName)}>`,
		});
	});

	it("moves text over agy's MCP inline limit, measured in UTF-8 bytes, into a tool_result prompt block", () => {
		// 3,000 CJK chars = 9,000 UTF-8 bytes: under the limit in UTF-16 units, over it in bytes.
		const text = "表".repeat(3000);
		const image = { type: "image" as const, data: "c21hbGw=", mimeType: "image/png" };
		const delivery = toolResultDelivery({
			...toolResult("agy_1", ""),
			content: [{ type: "text", text }, image],
			isError: true,
		});

		expect(delivery.mcp).toEqual({
			content: [
				{
					type: "text",
					text: '[Full output delivered in the matching <tool_result id="agy_1" name="read" error="true"> prompt block]',
				},
			],
			isError: true,
		});
		expect(delivery.prompt).toEqual([
			{ type: "text", text: '<tool_result id="agy_1" name="read" error="true">' },
			{ type: "text", text },
			image,
			{ type: "text", text: "</tool_result>" },
		]);
	});

	it("sends trailing user input as-is and labels earlier transcript messages", () => {
		const blocks = replayPrompt([
			user("read a.txt"),
			assistant("reading", ["call-1"]),
			toolResult("call-1", "FILE-BODY-42"),
			user("what did it say?"),
		]);

		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("FILE-BODY-42");
		expect(text).toContain("read a.txt");
		expect(text).toContain('id="call-1"');
		expect(blocks.at(-1)).toEqual({ type: "text", text: "what did it say?" });
	});
	it("omits oldest checkpoint messages when replay exceeds budget so recent context and trailing input survive", () => {
		const blocks = replayPrompt(
			[
				user("OLDEST-TASK-" + "x".repeat(200)),
				assistant("old reply " + "y".repeat(200)),
				user("RECENT-TASK"),
				assistant("recent reply", ["call-9"]),
				toolResult("call-9", "RECENT-RESULT"),
				user("LATEST-USER-PROMPT"),
			],
			250,
		);

		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).not.toContain("OLDEST-TASK");
		expect(text).toContain("omitted to stay within Antigravity's single-prompt limit");
		expect(text).toContain("RECENT-RESULT");
		expect(blocks.at(-1)).toEqual({ type: "text", text: "LATEST-USER-PROMPT" });
	});
});

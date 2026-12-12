import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import {
	STREAMING_REVEAL_FRAME_MS,
	StreamingRevealController,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/streaming-reveal";

function makeUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function makeMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: makeUsage(),
		stopReason: "stop",
		timestamp: 0,
	};
}

function textAt(message: AssistantMessage, index: number): string {
	const block = message.content[index];
	if (block?.type !== "text") {
		throw new Error(`Expected text block at index ${index}`);
	}
	return block.text;
}

/** A reveal target that records every message the controller renders into it. */
function makeRecordingComponent() {
	const messages: AssistantMessage[] = [];
	const message = signal<AssistantMessage | undefined>(undefined);
	const set = message.set;
	message.set = (next: AssistantMessage | undefined) => {
		if (next) messages.push(next);
		set(next);
	};
	return { messages, message, transient: signal(false) };
}

function makeController(options: { smooth?: boolean; hideThinking?: boolean } = {}) {
	const component = makeRecordingComponent();
	const controller = new StreamingRevealController({
		getSmoothStreaming: () => options.smooth ?? true,
		getHideThinkingBlock: () => options.hideThinking ?? false,
		getProseOnlyThinking: () => true,
	});
	return { component, controller };
}

describe("streaming reveal deferred target updates", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test("defers smooth setTarget rebuilds while the reveal timer is animating", () => {
		vi.useFakeTimers();
		const { component, controller } = makeController();

		controller.begin(component, makeMessage([{ type: "text", text: "abc" }]), false);
		const postBeginUpdates = component.messages.length;

		controller.setTarget(makeMessage([{ type: "text", text: "abcdef" }]), false);
		controller.setTarget(makeMessage([{ type: "text", text: "abcdefghi" }]), false);
		controller.setTarget(makeMessage([{ type: "text", text: "abcdefghijkl" }]), false);

		expect(component.messages).toHaveLength(postBeginUpdates);

		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);

		expect(component.messages).toHaveLength(postBeginUpdates + 1);
		expect(textAt(component.messages.at(-1)!, 0)).toBe("abc");
	});

	test("reveals the full target text after enough throttled ticks", () => {
		vi.useFakeTimers();
		const { component, controller } = makeController();
		const targetText = "abcdefghijkl";

		controller.begin(component, makeMessage([{ type: "text", text: "abc" }]), false);
		controller.setTarget(makeMessage([{ type: "text", text: targetText }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 10);

		expect(textAt(component.messages.at(-1)!, 0)).toBe(targetText);
	});

	test("passes unsliced messages through synchronously when smoothing is disabled", () => {
		vi.useFakeTimers();
		const { component, controller } = makeController({ smooth: false });
		const first = makeMessage([{ type: "text", text: "chunk" }]);
		const second = makeMessage([{ type: "text", text: "chunky" }]);

		controller.begin(component, first, false);
		controller.setTarget(second, false);
		const updates = component.messages.length;
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 10);

		expect(component.messages[0]).toEqual(first);
		expect(component.messages[1]).toEqual(second);
		expect(textAt(component.messages[0]!, 0)).toBe("chunk");
		expect(textAt(component.messages[1]!, 0)).toBe("chunky");
		expect(component.messages).toHaveLength(updates);
	});

	test("renders fully revealed tool-call boundaries synchronously on begin and setTarget", () => {
		vi.useFakeTimers();
		const beginMessage = makeMessage([{ type: "text", text: "before tool" }]);
		const beginCase = makeController();

		beginCase.controller.begin(beginCase.component, beginMessage, true);

		expect(beginCase.component.messages).toHaveLength(1);
		expect(textAt(beginCase.component.messages[0], 0)).toBe("before tool");

		const setTargetCase = makeController();
		const toolTarget = makeMessage([{ type: "text", text: "snap now" }]);
		setTargetCase.controller.begin(setTargetCase.component, makeMessage([{ type: "text", text: "" }]), false);
		const beforeToolUpdates = setTargetCase.component.messages.length;

		setTargetCase.controller.setTarget(toolTarget, true);
		const afterToolUpdates = setTargetCase.component.messages.length;
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 10);

		expect(afterToolUpdates).toBe(beforeToolUpdates + 1);
		expect(textAt(setTargetCase.component.messages.at(-1)!, 0)).toBe("snap now");
		expect(setTargetCase.component.messages).toHaveLength(afterToolUpdates);
	});
});

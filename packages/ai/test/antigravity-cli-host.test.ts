import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import * as agyCredentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import * as agyHostModule from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import {
	AgyHost,
	describeToolArguments,
	type AgyConnection,
	type AgyHostOptions,
	type AgyScheduler,
	type AgyStepOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import * as builtins from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { isUsageLimitOutcome } from "@oh-my-pi/pi-ai/error/rate-limit";
import { isAccountPolicyError } from "@oh-my-pi/pi-ai/error/flags";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { extractRetryHint, TempDir } from "@oh-my-pi/pi-utils";
import type {
	ContentBlock,
	PromptRequest,
	PromptResponse,
	SessionConfigOption,
	Usage as AgyUsage,
} from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const IDLE_MS = 5 * 60_000;

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

class Queue<T> {
	#items: T[] = [];
	#waiters: PromiseWithResolvers<T>[] = [];
	push(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(item);
		else this.#items.push(item);
	}
	next(): Promise<T> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		const waiter = Promise.withResolvers<T>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}
}

class Clock {
	readonly timers = new Map<object, { ms: number; callback(): void }>();
	readonly schedule: AgyScheduler = (ms, callback) => {
		const token = {};
		this.timers.set(token, { ms, callback });
		return {
			cancel: () => {
				this.timers.delete(token);
			},
		};
	};
	fire(ms: number): void {
		// Callbacks may schedule new timers; only fire the current matching batch.
		const ready = [...this.timers].filter(([, timer]) => timer.ms === ms);
		for (const [token, timer] of ready) {
			this.timers.delete(token);
			timer.callback();
		}
	}
}

interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompts = new Queue<FakePrompt>();
	readonly cancellations = new Queue<void>();
	readonly promptHistory: FakePrompt[] = [];
	readonly loads: string[] = [];
	readonly created: string[] = [];
	readonly configurations: string[] = [];
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	cancelMode: "ack" | "hold" | "reject" = "ack";
	autoSteer = true;
	failLoad = false;
	configureGate: Promise<void> | undefined;
	currentId = "";
	#pending = new Set<FakePrompt>();

	constructor(options: AgyTransportOptions, roster: string[] = [model.id]) {
		this.options = options;
		// agy advertises either bare ids with a separate thought level or effort-suffixed ids (#19638).
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: roster[0],
				options: roster.map(value => ({ value, name: value })),
			},
		];
		if (roster.includes(model.id)) {
			configOptions.push({
				id: "thought_level",
				name: "Reasoning",
				type: "select",
				currentValue: "medium",
				options: [
					{ value: "medium", name: "Medium" },
					{ value: "high", name: "High" },
				],
			});
		}
		this.connection = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				this.currentId = crypto.randomUUID();
				this.created.push(this.currentId);
				return { sessionId: this.currentId, configOptions };
			},
			loadSession: async params => {
				if (this.failLoad) throw new Error("Store version is incompatible");
				this.currentId = params.sessionId;
				this.loads.push(params.sessionId);
				this.text("replayed text must not leak");
				return { configOptions };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async params => {
				await this.configureGate;
				if (params.configId === "model" && !roster.includes(String(params.value))) {
					throw new Error(`Unknown model ID: ${params.value}`);
				}
				this.configurations.push(`${params.configId}:${params.value}`);
				return { configOptions };
			},
			prompt: request => {
				if (this.autoSteer) for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
				this.#pending.add(prompt);
				this.promptHistory.push(prompt);
				this.prompts.push(prompt);
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				this.cancellations.push(undefined);
				if (this.cancelMode === "reject") throw new Error("cancel write failed");
				if (this.cancelMode === "ack") this.acknowledgeCancel();
			},
		};
	}

	acknowledgeCancel(): void {
		for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
	}
	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}
	call(name = "read", args: Record<string, unknown> = { path: "a.txt" }, id = this.currentId): Promise<McpToolOutput> {
		this.options.onUpdate({
			sessionId: id,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: `mcp_ide-tools_${name}`,
				status: "in_progress",
			},
		});
		return this.options.onCall(name, args, id);
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

const cleanup: (() => Promise<void>)[] = [];
const hostDirs = new WeakMap<AgyHost, string>();
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: AgyHostOptions = {}, roster?: string[]) {
	const tempDir = await TempDir.create("agy-host-test-");
	const dir = tempDir.path();
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const instances: FakeAgy[] = [];
	const host = new AgyHost({
		startupTimeoutMs: 500,
		cancelTimeoutMs: 60,
		announcementTimeoutMs: 30,
		schedule: clock.schedule,
		startTransport: async input => {
			const fake = new FakeAgy(input, roster);
			instances.push(fake);
			started.push(fake);
			return fake;
		},
		...options,
	});
	hostDirs.set(host, dir);
	cleanup.push(async () => {
		await host.dispose();
		await tempDir.remove();
	});
	return { host, started, instances, dir, clock };
}

function step(
	host: AgyHost,
	messages: Message[],
	extra: Partial<Context> = {},
	signal?: AbortSignal,
	options: Omit<AgyStepOptions, "geminiDir" | "signal"> = {},
) {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	const done = host.step(
		model,
		{ messages, tools, ...extra },
		{ ...options, geminiDir: hostDirs.get(host)!, signal },
		writer,
	);
	done.catch(() => undefined);
	return { writer, done, stream };
}

function result(message: AssistantMessage, text = "actual file body"): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (!call || call.type !== "toolCall") throw new Error("Expected a tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

async function parked(options: AgyHostOptions = {}) {
	const state = await fixture(options);
	const messages = [user("read a.txt")];
	const first = step(state.host, messages);
	const fake = await state.started.next();
	const prompt = await fake.prompts.next();
	fake.text("Reading now.");
	const output = fake.call();
	await first.done;
	return { ...state, fake, prompt, output, messages: [...messages, first.writer.output], first };
}

function textOf(blocks: ContentBlock[]): string {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

function mockImplicitHosts(root: () => string, ...hosts: AgyHost[]): void {
	vi.spyOn(agyBinary, "agyGeminiDir").mockImplementation(root);
	// "." keeps the fixture root itself as the host's account-scoped directory.
	vi.spyOn(agyCredentials, "agyCredentialKey").mockReturnValue(".");
	vi.spyOn(agyCredentials, "agyCredentialVersion").mockReturnValue("credential-version");
	vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue(undefined);
	let next = 0;
	vi.spyOn(agyHostModule, "AgyHost").mockImplementation((() => {
		const host = hosts[next++];
		if (!host) throw new Error("Unexpected implicit host construction");
		return host;
	}) as never);
}

function implicitStep(messages: Message[], sessionId: string): AssistantMessageEventStream {
	return streamAntigravityCli(model, { messages, tools }, { apiKey: "test", sessionId });
}

async function waitForIdleTimer(
	setTimeoutSpy: { mock: { calls: unknown[][] } },
	expectedCount: number,
	errorMessage: string,
): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		const armed = setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS).length;
		if (armed >= expectedCount) return;
		await Promise.resolve();
	}
	throw new Error(errorMessage);
}

describe("implicit host retention", () => {
	it("closes a parked host, keeps its disk history, and replays a late tool result", async () => {
		const parkedState = await fixture();
		const replayState = await fixture();
		let root = parkedState.dir;
		mockImplicitHosts(() => root, parkedState.host, replayState.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const sessionId = crypto.randomUUID();
		const first = implicitStep([user("read a.txt")], sessionId);
		const fake = await parkedState.started.next();
		await fake.prompts.next();
		fake.text("Reading now.");
		const heldCall = fake.call();
		const assistant = await first.result();
		expect(assistant.stopReason).toBe("toolUse");

		const store = conversationStorePath(parkedState.dir, fake.currentId);
		const artifacts = [
			store,
			`${store}.checkpoints`,
			path.join(parkedState.dir, "antigravity-cli", "brain", fake.currentId, "artifact"),
			path.join(parkedState.dir, "antigravity-cli", "annotations", `${fake.currentId}.pbtxt`),
		];
		for (const artifact of artifacts) await Bun.write(artifact, "owned conversation artifact");
		await waitForIdleTimer(setTimeoutSpy, 1, "Implicit host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		expect(fake.closed).toBe(true);
		expect((await heldCall).isError).toBe(true);
		for (const artifact of artifacts) expect(await Bun.file(artifact).exists()).toBe(true);

		const armed = setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS).length;
		root = replayState.dir;
		const replay = implicitStep(
			[user("read a.txt"), assistant, readResult(assistant, "actual file body")],
			sessionId,
		);
		const replacement = await replayState.started.next();
		const prompt = await replacement.prompts.next();
		const promptText = prompt.request.prompt.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(promptText).toContain("actual file body");
		replacement.text("Replayed result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		expect((await replay.result()).content).toEqual([{ type: "text", text: "Replayed result received." }]);
		await waitForIdleTimer(setTimeoutSpy, armed + 1, "Replacement host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		await replacement.exited;
	});

	it("does not let a rejected overlapping request retire the active request", async () => {
		const state = await fixture();
		mockImplicitHosts(() => state.dir, state.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const sessionId = crypto.randomUUID();
		const first = implicitStep([user("first")], sessionId);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const overlapping = implicitStep([user("second")], sessionId);
		const rejected = await overlapping.result();
		expect(rejected.stopReason).toBe("error");
		expect(rejected.errorMessage).toContain("already running");

		vi.advanceTimersByTime(60 * 60_000);
		expect(fake.closed).toBe(false);
		fake.text("First request finished.");
		prompt.response.resolve({ stopReason: "end_turn" });
		expect((await first.result()).stopReason).toBe("stop");
		await waitForIdleTimer(setTimeoutSpy, 1, "Completed host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		await fake.exited;
	});

	it("mints a session id uniformly and disposes one-off hosts and their files even with an explicit sessionId", async () => {
		const ordinaryState = await fixture();
		const oneOffMintedState = await fixture();
		const oneOffExplicitState = await fixture();
		let root = ordinaryState.dir;
		mockImplicitHosts(() => root, ordinaryState.host, oneOffMintedState.host, oneOffExplicitState.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const streamSpy = vi.spyOn(builtins, "streamAntigravityCli");
		const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
		const waitForDispose = async (disposeSpy: { mock: { results: { value: unknown }[] } }) => {
			for (let i = 0; i < 1000; i++) {
				if (disposeSpy.mock.results.length > 0) {
					await disposeSpy.mock.results[0]?.value;
					return;
				}
				await Promise.resolve();
			}
			throw new Error("Expected AgyHost.dispose() to be called");
		};

		const ordinaryCall = completeSimple(model, { messages: [user("hello")] }, { apiKey: "test-token" });
		const ordinaryFake = await ordinaryState.started.next();
		const ordinaryPrompt = await ordinaryFake.prompts.next();
		const ordinaryStore = conversationStorePath(ordinaryState.dir, ordinaryFake.currentId);
		await Bun.write(ordinaryStore, "ordinary conversation");
		ordinaryFake.text("answer");
		ordinaryPrompt.response.resolve({ stopReason: "end_turn" });
		expect((await ordinaryCall).stopReason).toBe("stop");
		const ordinaryOptions = streamSpy.mock.calls[0]?.[2];
		expect(ordinaryOptions?.sessionId).toMatch(uuidPattern);
		expect(ordinaryOptions?.oneOff).toBeUndefined();
		await waitForIdleTimer(setTimeoutSpy, 1, "Ordinary host idle timer was not armed");
		expect(ordinaryFake.closed).toBe(false);
		expect(await Bun.file(ordinaryStore).exists()).toBe(true);

		root = oneOffMintedState.dir;
		const mintedDispose = vi.spyOn(oneOffMintedState.host, "dispose");
		const mintedCall = completeSimple(
			model,
			{ messages: [user("summarize")] },
			{ apiKey: "test-token", oneOff: true },
		);
		const mintedFake = await oneOffMintedState.started.next();
		const mintedPrompt = await mintedFake.prompts.next();
		const mintedStore = conversationStorePath(oneOffMintedState.dir, mintedFake.currentId);
		const mintedArtifacts = [
			mintedStore,
			`${mintedStore}.checkpoints`,
			path.join(oneOffMintedState.dir, "antigravity-cli", "brain", mintedFake.currentId, "artifact"),
			path.join(oneOffMintedState.dir, "antigravity-cli", "annotations", `${mintedFake.currentId}.pbtxt`),
		];
		for (const artifact of mintedArtifacts) await Bun.write(artifact, "one-off artifact");
		mintedFake.text("summary");
		mintedPrompt.response.resolve({ stopReason: "end_turn" });
		expect((await mintedCall).stopReason).toBe("stop");
		const mintedOptions = streamSpy.mock.calls[1]?.[2];
		expect(mintedOptions?.sessionId).toMatch(uuidPattern);
		expect(mintedOptions?.oneOff).toBe(true);
		await waitForDispose(mintedDispose);
		expect(mintedFake.closed).toBe(true);
		for (const artifact of mintedArtifacts) expect(await Bun.file(artifact).exists()).toBe(false);

		root = oneOffExplicitState.dir;
		const explicitDispose = vi.spyOn(oneOffExplicitState.host, "dispose");
		const explicitCall = completeSimple(
			model,
			{ messages: [user("title")] },
			{ apiKey: "test-token", sessionId: ordinaryOptions!.sessionId, oneOff: true },
		);
		const explicitFake = await oneOffExplicitState.started.next();
		const explicitPrompt = await explicitFake.prompts.next();
		const explicitStore = conversationStorePath(oneOffExplicitState.dir, explicitFake.currentId);
		await Bun.write(explicitStore, "explicit-session one-off");
		explicitFake.text("session title");
		explicitPrompt.response.resolve({ stopReason: "end_turn" });
		expect((await explicitCall).stopReason).toBe("stop");
		const explicitOptions = streamSpy.mock.calls[2]?.[2];
		expect(explicitOptions?.sessionId).toBe(ordinaryOptions?.sessionId);
		expect(explicitOptions?.oneOff).toBe(true);
		await waitForDispose(explicitDispose);
		expect(explicitFake.closed).toBe(true);
		expect(await Bun.file(explicitStore).exists()).toBe(false);
		expect(setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS)).toHaveLength(1);

		expect(ordinaryFake.closed).toBe(false);
		expect(await Bun.file(ordinaryStore).exists()).toBe(true);
		vi.advanceTimersByTime(60 * 60_000);
		await ordinaryFake.exited;
		expect(await Bun.file(ordinaryStore).exists()).toBe(true);
	});
});

describe("AgyHost stateful steps", () => {
	it("fails the step on agy's 429 retry notice instead of streaming it as an answer", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text(
			"\n⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n",
		);
		await expect(run.done).rejects.toThrow("RESOURCE_EXHAUSTED (code 429)");
		expect(run.writer.output.content.some(block => block.type === "text" && block.text.length > 0)).toBe(false);
		expect(fake.closed).toBe(true);
	});
	it("fails the step on agy's account quota notice so the account can rotate", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text(
			"\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h10m18s.\n",
		);
		const error = await run.done.then(
			() => undefined,
			(err: unknown) => err,
		);
		const message = error instanceof Error ? error.message : "";
		expect(isUsageLimitOutcome(undefined, message)).toBe(true);
		expect(extractRetryHint(null, message)).toBe((2 * 3600 + 10 * 60 + 18) * 1000);
		expect(run.writer.output.content.some(block => block.type === "text" && block.text.length > 0)).toBe(false);
	});
	it("fails the step on agy's Verification Required notice as an account policy error", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text(" ⚠ Verification Required ");
		const error = await run.done.then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(Error);
		expect(isAccountPolicyError(error)).toBe(true);
		expect(run.writer.output.content.some(block => block.type === "text" && block.text.length > 0)).toBe(false);
	});
	it("fails the step on agy's request-rejection notice", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("\n⚠ INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[13]: missing field.\n");
		await expect(run.done).rejects.toThrow("INVALID_ARGUMENT (code 400)");
	});
	it("streams model text that merely mentions an API error", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("A 429 means the API error is a rate limit.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.content).toContainEqual(
			expect.objectContaining({ type: "text", text: "A 429 means the API error is a rate limit." }),
		);
	});
	it("selects the model and thought level agy advertises, including effort-suffixed rosters", async () => {
		const turn = async (roster: string[], efforts: (string | undefined)[]) => {
			const state = await fixture({}, roster);
			let messages: Message[] = [];
			let fake: FakeAgy | undefined;
			for (const reasoning of efforts) {
				messages = [...messages, user("hello")];
				const run = step(state.host, messages, {}, undefined, { reasoning });
				fake ??= await state.started.next();
				const ended = run.done.then(() => Promise.reject(new Error("step ended without prompting")));
				const prompt = await Promise.race([fake.prompts.next(), ended]);
				fake.text("Done.");
				prompt.response.resolve({ stopReason: "end_turn" });
				await run.done;
				messages = [...messages, run.writer.output];
			}
			return fake!.configurations;
		};
		expect(await turn([model.id], ["high", "medium"])).toEqual([
			`model:${model.id}`,
			"thought_level:high",
			"thought_level:medium",
		]);
		const suffixed = ["low", "medium", "high"].map(level => `${model.id}-${level}`);
		// No effort, or one the roster lacks (`xhigh`), takes the model's default level.
		expect(await turn(suffixed, ["high", "xhigh", "low", undefined])).toEqual([
			`model:${model.id}-high`,
			`model:${model.id}-medium`,
			`model:${model.id}-low`,
			`model:${model.id}-medium`,
		]);
	});
	it("publishes host tools with mixed-type unions without collapsing their properties", async () => {
		// Shape of a typed `yield`: section variants make `data` an object|string union,
		// which the CCA pipeline could only replace with an empty-object fallback (#19502).
		const yieldTool: Tool = {
			name: "yield",
			description: "Submit result",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					type: { anyOf: [{ type: "string" }, { type: "array", minItems: 1, items: { type: "string" } }] },
					data: {
						anyOf: [
							{ type: "object", properties: { status: { enum: ["ok", "fail"], type: "string" } } },
							{ enum: ["ok", "fail"], type: "string" },
						],
					},
					error: { type: "string" },
				},
				required: [],
			},
		};
		const state = await fixture();
		step(state.host, [user("finish")], { tools: [yieldTool] });
		const fake = await state.started.next();
		const [published] = fake.options.tools;
		const props = published.inputSchema.properties;
		expect(props && typeof props === "object" ? Object.keys(props) : []).toEqual(["type", "data", "error"]);
		expect(published.inputSchema).toMatchObject({
			additionalProperties: false,
			properties: { data: { anyOf: [{ type: "object" }, { type: "string" }] } },
		});
	});
	it("steers parked MCP images and links mixed and image-only MCP replies to their prompt envelopes", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		const firstImage = { type: "image" as const, data: "c21hbGw=", mimeType: "image/jpeg" };
		const firstCall = state.first.writer.output.content.find(block => block.type === "toolCall");
		if (!firstCall || firstCall.type !== "toolCall") throw new Error("Expected first tool call");
		const firstResult: ToolResultMessage = {
			...result(state.first.writer.output, "Read image file [image/jpeg]"),
			content: [{ type: "text", text: "Read image file [image/jpeg]" }, firstImage],
		};
		const second = step(state.host, [...state.messages, firstResult]);
		const imageSteer = await state.fake.prompts.next();
		expect(released).toBe(false);
		expect(imageSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(firstCall.id)} name="read">` },
			firstImage,
			{ type: "text", text: "</tool_result>" },
		]);
		state.prompt.response.resolve({ stopReason: "end_turn" });
		expect(await state.output).toEqual({
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(firstCall.id)} name="read">`),
				},
			],
			isError: false,
		});
		state.fake.text("Checking second image.");
		const secondOutput = state.fake.call("read", { path: "b.png" });
		await second.done;

		const secondImage = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
		const secondCall = second.writer.output.content.find(block => block.type === "toolCall");
		if (!secondCall || secondCall.type !== "toolCall") throw new Error("Expected second tool call");
		const imageOnlyResult: ToolResultMessage = {
			...result(second.writer.output),
			content: [secondImage],
		};
		const third = step(state.host, [
			...state.messages,
			firstResult,
			second.writer.output,
			imageOnlyResult,
			user("compare both"),
		]);
		const combinedSteer = await state.fake.prompts.next();
		imageSteer.response.resolve({ stopReason: "end_turn" });
		expect(await secondOutput).toEqual({
			content: [
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(secondCall.id)} name="read">`),
				},
			],
			isError: false,
		});
		expect(combinedSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(secondCall.id)} name="read">` },
			secondImage,
			{ type: "text", text: "</tool_result>" },
			{ type: "text", text: "compare both" },
		]);
		state.fake.text("Both show benches.");
		combinedSteer.response.resolve({ stopReason: "end_turn" });
		await third.done;
		expect(third.writer.output.content).toEqual([{ type: "text", text: "Both show benches." }]);
	});

	it("reloads the parked conversation before delivering the result after a credential rotation", async () => {
		const state = await parked();
		state.fake.cancelMode = "hold";
		const next = step(state.host, [...state.messages, result(state.first.writer.output)], {}, undefined, {
			credentialVersion: "new-version",
		});
		await state.fake.cancellations.next();
		expect(state.instances).toHaveLength(1);
		state.fake.acknowledgeCancel();
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(restarted.loads).toEqual([state.fake.currentId]);
		expect(restarted.created).toEqual([]);
		expect(state.fake.closed).toBe(true);
		expect(textOf(prompt.request.prompt)).toContain("actual file body");
		expect(textOf(prompt.request.prompt)).not.toContain("Reading now.");
		restarted.text("Done after credential rotation.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("returns invalid tool arguments to the model and parks a corrected call", async () => {
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("read", { path: 2 }, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		const [diagnostic, schema] = text.split("Expected schema: ");
		const advertised = fake.options.tools.find(tool => tool.name === "read")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(diagnostic).toContain("read");
		expect(diagnostic).toContain("path: expected string, received integer");
		expect(schema).toBe(JSON.stringify(advertised));
		expect(state.host.hasPendingTurn).toBe(true);
		const corrected = fake.call("read", { path: "a" });
		let released = false;
		void corrected.then(() => {
			released = true;
		});
		await run.done;
		expect(released).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		expect((await corrected).isError).toBe(true);
	});

	it("returns the expected schema when a required argument is missing", async () => {
		const fileTool: Tool = {
			name: "read",
			description: "Read a file",
			parameters: type({ file_path: "string" }),
		};
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")], { tools: [fileTool] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("read", { path: 2 }, fake.currentId);
		const text = textOf(output.content);
		const advertised = fake.options.tools.find(tool => tool.name === "read")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(text).toContain("file_path: is required");
		expect(text).toContain("Expected schema: ");
		expect(text).toContain(JSON.stringify(advertised));
		expect(run.writer.output.content.some(block => block.type === "toolCall")).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		await expect(run.done).rejects.toThrow("session closed");
	});

	it("bounds a large invalid-arguments diagnostic and keeps the turn active", async () => {
		const keys = Array.from({ length: 200 }, (_, index) => `key${index}`);
		const wide: Tool = {
			name: "wide",
			description: "Wide schema",
			parameters: type(Object.fromEntries(keys.map(key => [key, "string"]))),
		};
		const state = await fixture();
		const run = step(state.host, [user("wide")], { tools: [wide] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("wide", {}, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text.length).toBeLessThanOrEqual(16_387);
		expect(text).toContain("more");
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		await expect(run.done).rejects.toThrow("session closed");
	});

	it("bounds long diagnostic paths without dropping the expected schema", () => {
		const message = describeToolArguments(
			{
				name: "read",
				description: "Read",
				inputSchema: {
					type: "object",
					properties: {},
					additionalProperties: false,
				},
			},
			{ ["x".repeat(17_000)]: 1 },
		);
		expect(message).toContain("Expected schema:");
		expect(message.length).toBeLessThanOrEqual(16_387);
	});
});

interface FakeTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
	cancel(): void;
}

class FakeTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly #exit = Promise.withResolvers<number>();
	readonly exited = this.#exit.promise;
	closed = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
	}

	close(): void {
		this.closed = true;
		this.#exit.resolve(0);
	}
}

class Harness {
	readonly model: Model<"antigravity-acp"> = testModel("antigravity-acp", "antigravity-cli", "agy-test");
	readonly timers: FakeTimer[] = [];
	readonly transports: FakeTransport[] = [];
	readonly loadSessions: string[] = [];
	readonly sessions: string[] = [];
	readonly geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-test-"));

	schedule = (delayMs: number, callback: () => void): FakeTimer => {
		const timer: FakeTimer = { delayMs, callback, cancelled: false, cancel: () => (timer.cancelled = true) };
		this.timers.push(timer);
		return timer;
	};

	/** A connection whose first prompt emits text, then ends the turn. */
	startTransport = (options: AgyTransportOptions): Promise<AgyTransport> => {
		const controller = new AbortController();
		const connection = {
			signal: controller.signal,
			initialize: async () => ({}),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				this.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async (params: { sessionId: string }) => {
				this.loadSessions.push(params.sessionId);
				return { configOptions: [] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async (params: { sessionId: string }) => {
				this.emitText(options, params.sessionId, "ok");
				return { stopReason: "end_turn" };
			},
			cancel: async () => ({}),
		} as unknown as AgyConnection;
		const transport = new FakeTransport(connection);
		this.transports.push(transport);
		return Promise.resolve(transport);
	};

	emitText(options: AgyTransportOptions, sessionId: string, text: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}

	writer(): StepWriter {
		return new StepWriter(this.model, new AssistantMessageEventStream());
	}

	step(messages: readonly Message[], host: AgyHost, tools?: Context["tools"]): Promise<StepWriter> {
		const context = { messages, ...(tools ? { tools } : {}) } as Context;
		const writer = this.writer();
		return host.step(this.model, context, { geminiDir: this.geminiDir }, writer).then(() => writer);
	}

	armedIdleStop(idleStopMs: number): FakeTimer | undefined {
		return this.timers.find(timer => timer.delayMs === idleStopMs && !timer.cancelled);
	}
}

const READ_TOOL = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function readResult(message: AssistantMessage, text: string): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("step emitted no tool call");
	return toolResultMessage(call.id, text, { toolName: call.name });
}

it("rejects an oversized UTF-8 replay before starting a new conversation", async () => {
	const harness = new Harness();
	const host = new AgyHost({
		schedule: harness.schedule,
		startTransport: harness.startTransport,
	});
	try {
		const history = assistantMessage([{ type: "text", text: "earlier answer" }], { stopReason: "stop" });
		await expect(harness.step([user("earlier request"), history, user("é".repeat(75_000))], host)).rejects.toThrow(
			/Antigravity CLI conversation replay.*byte limit.*prompt was not sent/,
		);
		expect(harness.sessions).toEqual([]);
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("prices a turn's reported usage at the model's list rates", () => {
	const model = testModel("antigravity-acp", "antigravity-cli", "gemini-4-neon", {
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	});
	const writer = new StepWriter(model, new AssistantMessageEventStream());
	writer.usage(32_148, { inputTokens: 21_851, outputTokens: 297, cachedReadTokens: 10_000, totalTokens: 32_148 });
	const { cost } = writer.output.usage;
	expect(cost.input).toBeCloseTo(0.065553, 9);
	expect(cost.output).toBeCloseTo(0.004455, 9);
	expect(cost.cacheRead).toBeCloseTo(0.0015, 9);
	expect(cost.total).toBeCloseTo(0.071508, 9);
});

describe("AgyHost idle stop", () => {
	it("stops the transport on the idle timer and reloads the same conversation on the next turn", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost({
			idleStopMs,
			schedule: harness.schedule,
			startTransport: harness.startTransport,
		});
		const messages = [user("first")];
		const first = await harness.step(messages, host);

		expect(host.conversationId).toBe(harness.sessions[0]);
		expect(harness.transports[0].closed).toBe(false);
		const idle = harness.armedIdleStop(idleStopMs);
		expect(idle).toBeDefined();

		idle!.callback();
		expect(harness.transports[0].closed).toBe(true);

		const next = user("second");
		await harness.step([...messages, first.output, next], host);
		expect(harness.transports.length).toBe(2);
		expect(harness.transports[1].closed).toBe(false);
		expect(harness.loadSessions).toEqual([harness.sessions[0]]);
		expect(host.conversationId).toBe(harness.sessions[0]);
	});

	it("does not arm the idle timer while a tool call is parked", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost({
			idleStopMs,
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async (params: { sessionId: string }) => {
						harness.loadSessions.push(params.sessionId);
						return { configOptions: [] };
					},
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						harness.emitText(options, params.sessionId, "reading");
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						// Park the host at the unresolved tool call; the result never arrives.
						await options.onCall("read", { path: "foo" }, params.sessionId);
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		await harness.step([user("read the file")], host, [READ_TOOL]);

		expect(harness.transports[0].closed).toBe(false);
		expect(harness.armedIdleStop(idleStopMs)).toBeUndefined();
	});
});

describe("AgyHost sibling tool calls", () => {
	it("hands parallel MCP calls to omp one step at a time on the same live conversation", async () => {
		const harness = new Harness();
		const outputs: McpToolOutput[] = [];
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const connection = {
					signal: new AbortController().signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						for (const id of ["t1", "t2", "t3"]) {
							options.onUpdate({
								sessionId: params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: id, title: "mcp_ide-tools_read" },
							});
						}
						// One model response with three sibling calls: agy issues all MCP requests at once.
						outputs.push(
							...(await Promise.all(
								["a", "b", "c"].map(file => options.onCall("read", { path: file }, params.sessionId)),
							)),
						);
						harness.emitText(options, params.sessionId, "summary");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const messages: Message[] = [user("read a, b and c")];
		const paths: unknown[] = [];
		for (const text of ["A", "B", "C"]) {
			const step = await harness.step(messages, host, [READ_TOOL]);
			expect(step.output.stopReason).toBe("toolUse");
			const call = step.output.content.find(block => block.type === "toolCall");
			paths.push(call?.type === "toolCall" ? call.arguments.path : undefined);
			messages.push(step.output, readResult(step.output, text));
		}
		const last = await harness.step(messages, host, [READ_TOOL]);

		expect(paths).toEqual(["a", "b", "c"]);
		expect(outputs.map(output => output.content)).toEqual([
			[{ type: "text", text: "A" }],
			[{ type: "text", text: "B" }],
			[{ type: "text", text: "C" }],
		]);
		expect(last.output.stopReason).toBe("stop");
		expect(last.output.content).toEqual([{ type: "text", text: "summary" }]);
		expect(harness.sessions).toHaveLength(1);
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0].closed).toBe(false);
	});
});

describe("AgyHost system prompt sanitization", () => {
	it("rewrites CloudCode-blocked third-party boilerplate before newSession while preserving ordinary prompts", async () => {
		const harness = new Harness();
		const capturedSystems: string[] = [];
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const connection = {
					signal: new AbortController().signal,
					initialize: async () => ({}),
					newSession: async (params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }) => {
						capturedSystems.push(params._meta?.antigravity?.systemPrompt?.append ?? "");
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						harness.emitText(options, params.sessionId, "ok");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const blockedPrompt = [
			"You are Hermes Agent, built by Nous Research. Be direct: match the length of your reply to the weight of the ask — a one-line question gets a one-line answer, and finished work gets a short report of what changed, what's verified, and what's left, never a replay of the process.",
			"For help with Hermes Agent itself — configuring, setting up, using, extending, or troubleshooting it — or to understand your own features, tools, or capabilities, the documentation at https://hermes-agent.nousresearch.com/docs is your authoritative reference and always holds the latest, most up-to-date information. The `hermes-agent` skill has the actual commands and proven workflows — load it with skill_view(name='hermes-agent') before configuring, modifying, or troubleshooting Hermes so you don't guess or invent workarounds.",
			"When the user asks you to build, run, or verify something, the deliverable is a working artifact backed by real tool output — not a description of one.",
			"Reporting a blocker honestly is always better than inventing a result.",
			"Mid-turn, the user can steer you: Hermes delivers their message as a standalone user message right after the latest tool results.",
			"# Google model operational directives",
			"<!-- End Hermes runtime environment -->",
		].join("\n\n");

		const ordinaryPrompt = "You are a concise TypeScript engineer. Follow repo conventions.";

		const step1 = harness.writer();
		await host.step(
			harness.model,
			{ systemPrompt: [blockedPrompt], messages: [user("hi")] },
			{ geminiDir: harness.geminiDir },
			step1,
		);
		expect(step1.output.stopReason).toBe("stop");
		const step2 = harness.writer();
		await host.step(
			harness.model,
			{ systemPrompt: [ordinaryPrompt], messages: [user("hi again")] },
			{ geminiDir: harness.geminiDir },
			step2,
		);
		expect(step2.output.stopReason).toBe("stop");

		expect(capturedSystems).toHaveLength(2);
		expect(capturedSystems[0]).not.toContain("You are Hermes Agent");
		expect(capturedSystems[0]).not.toContain("nousresearch.com/docs");
		expect(capturedSystems[0]).not.toContain("working artifact backed by real tool output");
		expect(capturedSystems[0]).not.toContain("Reporting a blocker honestly is always better");
		expect(capturedSystems[0]).not.toContain("Hermes delivers their message");
		expect(capturedSystems[0]).not.toContain("# Google model operational directives");
		expect(capturedSystems[0]).not.toContain("<!-- End Hermes runtime environment -->");
		expect(capturedSystems[0]).toContain("skill_view(name='hermes-agent')");
		expect(capturedSystems[0]).toContain("# Operational directives");
		expect(capturedSystems[1]).toBe(ordinaryPrompt);
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	});
});

describe("AgyHost usage of prompts that end without a live step", () => {
	// Totals agy 1.5.29 reported for a cancelled two-call prompt and for a later one-call prompt.
	const EARLIER: AgyUsage = {
		inputTokens: 4_349,
		outputTokens: 262,
		cachedReadTokens: 14_811,
		cachedWriteTokens: 0,
		thoughtTokens: 170,
		totalTokens: 19_422,
	};
	const LATER: AgyUsage = {
		inputTokens: 995,
		outputTokens: 823,
		cachedReadTokens: 34_492,
		cachedWriteTokens: 0,
		thoughtTokens: 0,
		totalTokens: 36_310,
	};
	const model = testModel("antigravity-acp", "antigravity-cli", "agy-test", {
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	});

	/** A typed connection whose prompts run `prompts` in order; `cancel` ends the prompt it interrupts. */
	function scriptedConnection(
		harness: Harness,
		prompts: ((sessionId: string, cancelled: Promise<void>) => Promise<PromptResponse>)[],
	): AgyConnection {
		let cancelled = Promise.withResolvers<void>();
		return {
			signal: new AbortController().signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				harness.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async () => ({ configOptions: [] }),
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async params => {
				const next = prompts.shift();
				if (!next) throw new Error("unexpected prompt");
				return next(params.sessionId, cancelled.promise);
			},
			cancel: async () => {
				cancelled.resolve();
				cancelled = Promise.withResolvers<void>();
			},
		};
	}

	function announce(options: AgyTransportOptions, sessionId: string, id: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "tool_call", toolCallId: id, title: "mcp_ide-tools_read" },
		});
	}

	async function step(harness: Harness, host: AgyHost, messages: Message[], stepModel = model): Promise<StepWriter> {
		const writer = new StepWriter(stepModel, new AssistantMessageEventStream());
		await host.step(stepModel, { messages, tools: [READ_TOOL] }, { geminiDir: harness.geminiDir }, writer);
		return writer;
	}

	it("bills a prompt cancelled by a detached tool call on the next published step, once", async () => {
		const harness = new Harness();
		const holdLimitMs = 1_000;
		const host = new AgyHost({
			holdLimitMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async (sessionId, cancelled) => {
						announce(options, sessionId, "t1");
						void options.onCall("read", { path: "a" }, sessionId);
						await cancelled;
						return { stopReason: "cancelled", usage: EARLIER };
					},
					async sessionId => {
						announce(options, sessionId, "t2");
						await options.onCall("read", { path: "b" }, sessionId);
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a, then b")];
			const parked = await step(harness, host, messages);
			expect(parked.output.usage.totalTokens).toBe(0);
			// omp's tool outlives the hold limit: the host cancels agy's prompt and keeps running the tool.
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled);
			hold!.callback();
			messages.push(parked.output, readResult(parked.output, "A"));

			const late = await step(harness, host, messages);
			expect(late.output.stopReason).toBe("toolUse");
			expect(late.output.usage).toMatchObject({
				input: 4_349,
				output: 262,
				cacheRead: 14_811,
				totalTokens: 4_349 + 262 + 14_811,
				reasoningTokens: 170,
				// agy reported no occupancy for this prompt yet, so the step must not anchor context accounting.
				contextTokens: 0,
			});
			expect(late.output.usage.cost.total).toBeCloseTo(0.01919865, 9);
			messages.push(late.output, readResult(late.output, "B"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({ input: 995, output: 823, cacheRead: 34_492, totalTokens: 36_310 });
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("runs a tool call whose announcement arrives late, then orders the next call after its own announcement", async () => {
		const harness = new Harness();
		const announcementTimeoutMs = 2_000;
		const host = new AgyHost({
			announcementTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async sessionId => {
						const result = options.onCall("read", { path: "a" }, sessionId);
						// ACP lags MCP: the wait for the announcement expires before agy's tool_call update lands.
						harness.timers.find(timer => timer.delayMs === announcementTimeoutMs && !timer.cancelled)!.callback();
						if ((await result).isError) throw new Error("late-announced call was rejected");
						announce(options, sessionId, "t1");
						// The late t1 must not stand in for t2: text agy streamed before t2 belongs ahead of the call.
						const second = options.onCall("read", { path: "b" }, sessionId);
						// Drain microtasks so an already-credited announcement would let b park before agy's ACP channel catches up.
						for (let tick = 0; tick < 10; tick++) await Promise.resolve();
						harness.emitText(options, sessionId, "reading b");
						announce(options, sessionId, "t2");
						await second;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn" };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			expect(parked.output.stopReason).toBe("toolUse");
			messages.push(parked.output, readResult(parked.output, "A"));

			const next = await step(harness, host, messages);
			expect(next.output.stopReason).toBe("toolUse");
			expect(next.output.content.map(block => block.type)).toEqual(["text", "toolCall"]);
			expect(next.output.content[0]).toEqual({ type: "text", text: "reading b" });
			messages.push(next.output, readResult(next.output, "B"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.content).toEqual([{ type: "text", text: "done" }]);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("drops a cancelled prompt's usage when the next step runs on another model", async () => {
		const harness = new Harness();
		const holdLimitMs = 1_000;
		const otherModel = testModel("antigravity-acp", "antigravity-cli", "agy-test-other", {
			cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 },
		});
		const detached = Promise.withResolvers<McpToolOutput>();
		const host = new AgyHost({
			holdLimitMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async (sessionId, cancelled) => {
						announce(options, sessionId, "t1");
						// Settles once the host has detached the call, so a model switch keeps the conversation.
						options.onCall("read", { path: "a" }, sessionId).then(detached.resolve);
						await cancelled;
						return { stopReason: "cancelled", usage: EARLIER };
					},
					async sessionId => {
						// Parks before this prompt reports usage, so only the model check keeps the old totals off it.
						announce(options, sessionId, "t2");
						await options.onCall("read", { path: "b" }, sessionId);
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a, then b")];
			const parked = await step(harness, host, messages);
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled);
			hold!.callback();
			await detached.promise;
			messages.push(parked.output, readResult(parked.output, "A"));

			const switched = await step(harness, host, messages, otherModel);
			expect(harness.sessions).toHaveLength(1);
			expect(switched.output.model).toBe("agy-test-other");
			expect(switched.output.stopReason).toBe("toolUse");
			expect(switched.output.usage.totalTokens).toBe(0);
			expect(switched.output.usage.cost.total).toBe(0);
			messages.push(switched.output, readResult(switched.output, "B"));

			const last = await step(harness, host, messages, otherModel);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({ input: 995, output: 823, cacheRead: 34_492, totalTokens: 36_310 });
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("adds a prompt ended by a steering message to the turn that finishes after it", async () => {
		const harness = new Harness();
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const steered = Promise.withResolvers<void>();
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await steered.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						steered.resolve();
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({
				input: 4_349 + 995,
				output: 262 + 823,
				cacheRead: 14_811 + 34_492,
				totalTokens: 19_422 + 36_310,
				reasoningTokens: 170,
			});
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps steering alive past the cancel timeout while agy settles the previous prompt", async () => {
		const harness = new Harness();
		const cancelTimeoutMs = 5;
		const steerTimeoutMs = 40;
		let releasePrevious!: () => void;
		const host = new AgyHost({
			cancelTimeoutMs,
			steerTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const previous = Promise.withResolvers<void>();
				releasePrevious = previous.resolve;
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await previous.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));
			const steered = step(harness, host, messages);
			// Let the steer prompt start, then fire the cancel cliff before agy settles the previous prompt.
			for (let round = 0; round < 10; round++) {
				await Bun.sleep(0);
				for (const timer of [...harness.timers]) {
					if (timer.delayMs === cancelTimeoutMs && !timer.cancelled) timer.callback();
				}
			}
			releasePrevious();
			const finished = await steered;
			expect(harness.sessions).toHaveLength(1);
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports[0]!.closed).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps steering alive past the startup timeout cap while agy settles the previous prompt", async () => {
		const harness = new Harness();
		const cancelTimeoutMs = 5;
		const steerTimeoutMs = 200;
		const startupTimeoutMs = 20;
		let releasePrevious!: () => void;
		const host = new AgyHost({
			cancelTimeoutMs,
			steerTimeoutMs,
			startupTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const previous = Promise.withResolvers<void>();
				releasePrevious = previous.resolve;
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await previous.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));
			const steered = step(harness, host, messages);
			// Let the steer prompt start, then fire the startup cap before agy settles the previous prompt.
			for (let round = 0; round < 10; round++) {
				await Bun.sleep(0);
				for (const timer of [...harness.timers]) {
					if (timer.delayMs === startupTimeoutMs && !timer.cancelled) timer.callback();
				}
			}
			releasePrevious();
			const finished = await steered;
			expect(harness.sessions).toHaveLength(1);
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports[0]!.closed).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});

describe("AgyHost on-disk conversations", () => {
	/** An agy-shaped store, as agy creates one for a new conversation. */
	function createStore(geminiDir: string, id: string): void {
		const file = conversationStorePath(geminiDir, id);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const db = new Database(file);
		try {
			db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
			db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, data TEXT)");
			db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
		} finally {
			db.close();
		}
	}

	function storedSteps(geminiDir: string, id: string): string[] {
		const db = new Database(conversationStorePath(geminiDir, id), { readonly: true });
		try {
			return db
				.query<{ data: string }, []>("SELECT data FROM steps ORDER BY idx")
				.all()
				.map(row => row.data);
		} finally {
			db.close();
		}
	}

	const promptText = (blocks: ContentBlock[]) =>
		blocks.map(block => (block.type === "text" ? block.text : "")).join("");

	/** Records each prompt as a step, as agy does; the first prompt parks a `read` call until answered or cancelled. */
	function toolLoop(harness: Harness, prompts: ContentBlock[][], failIn?: string) {
		return (options: AgyTransportOptions): Promise<AgyTransport> => {
			const cancelled = Promise.withResolvers<void>();
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => ({ protocolVersion: 1 }),
				newSession: async () => {
					const sessionId = crypto.randomUUID();
					createStore(options.geminiDir, sessionId);
					harness.sessions.push(sessionId);
					return { sessionId, configOptions: [] };
				},
				loadSession: async (params: { sessionId: string }) => {
					harness.loadSessions.push(params.sessionId);
					return { configOptions: [] };
				},
				closeSession: async () => ({}),
				setSessionConfigOption: async () => ({ configOptions: [] }),
				prompt: async (params: { sessionId: string; prompt: ContentBlock[] }): Promise<PromptResponse> => {
					prompts.push(params.prompt);
					const db = new Database(conversationStorePath(options.geminiDir, params.sessionId));
					try {
						db.run("INSERT INTO steps (data) VALUES (?)", [promptText(params.prompt)]);
					} finally {
						db.close();
					}
					if (options.geminiDir === failIn) throw new Error("quota exhausted");
					if (prompts.length === 1) {
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						const answered = options.onCall("read", { path: "a" }, params.sessionId).then(() => true);
						if (!(await Promise.race([answered, cancelled.promise.then(() => false)]))) {
							return { stopReason: "cancelled" };
						}
					}
					harness.emitText(options, params.sessionId, "done");
					return { stopReason: "end_turn" };
				},
				cancel: async () => cancelled.resolve(),
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		};
	}

	async function run(
		host: AgyHost,
		harness: Harness,
		messages: Message[],
		geminiDir: string,
		credentialVersion: string,
	) {
		const writer = harness.writer();
		await host.step(
			harness.model,
			{ messages, tools: [READ_TOOL] } as Context,
			{ geminiDir, credentialVersion },
			writer,
		);
		return writer;
	}

	it("continues the on-disk conversation in a new host after agy stopped at a tool call", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: toolLoop(harness, prompts) };
		const first = new AgyHost(options);
		const second = new AgyHost(options);
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(first, harness, messages, harness.geminiDir, "v1");
			first.close();
			messages.push(parked.output, readResult(parked.output, "contents of a"));

			const answer = await run(second, harness, messages, harness.geminiDir, "v1");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(1);
			// The new host continues its own copy, never the store the first host may still write.
			expect(harness.loadSessions[0]).not.toBe(harness.sessions[0]);
			expect(storedSteps(harness.geminiDir, harness.loadSessions[0]!)[0]).toContain("read a");
			expect(promptText(prompts[1]!)).toContain("contents of a");
			expect(promptText(prompts[1]!)).not.toContain("conversation-checkpoint");
		} finally {
			second.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("releasing a side session stops its agy and deletes its fork while the main session continues", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: toolLoop(harness, prompts) };
		const states = new Map<string, ProviderSessionState>();
		const main = new AgyHost(options, { id: "main", key: "main-key", states });
		const side = new AgyHost(options, { id: "main:side", key: "side-key", states });
		states.set("main-key", main).set("side-key", side);
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(main, harness, messages, harness.geminiDir, "v1");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			await run(side, harness, messages, harness.geminiDir, "v1");
			const mainStore = conversationStorePath(harness.geminiDir, harness.sessions[0]!);
			const forkStore = conversationStorePath(harness.geminiDir, harness.loadSessions[0]!);
			expect(fs.existsSync(forkStore)).toBe(true);

			expect(main.releaseSession("main:side")).toBeUndefined();
			const cleanup = side.releaseSession("main:side");

			expect([...states.keys()]).toEqual(["main-key"]);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, true]);
			await cleanup;
			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			const answer = await run(main, harness, messages, harness.geminiDir, "v1");
			expect(answer.output.stopReason).toBe("stop");
		} finally {
			main.close();
			side.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("carries the latest conversation across account rotations without replaying it", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const host = new AgyHost({ schedule: harness.schedule, startTransport: toolLoop(harness, prompts) });
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(host, harness, messages, accountA, "a");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			const answered = await run(host, harness, messages, accountB, "b");
			messages.push(answered.output, user("summarize"));

			const back = await run(host, harness, messages, accountA, "a");

			expect(back.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(2);
			expect(harness.loadSessions).not.toContain(harness.sessions[0]);
			// Back under the first account, agy holds the turn that ran under the second.
			const steps = storedSteps(accountA, harness.loadSessions[1]!);
			expect(steps.some(step => step.includes("contents of a"))).toBe(true);
			expect(steps.at(-1)).toContain("summarize");
			expect(prompts.slice(1).some(prompt => promptText(prompt).includes("conversation-checkpoint"))).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps the conversation when the first step under a rotated account fails", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		const accountC = path.join(harness.geminiDir, "c");
		const host = new AgyHost({ schedule: harness.schedule, startTransport: toolLoop(harness, prompts, accountB) });
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(host, harness, messages, accountA, "a");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			await expect(run(host, harness, messages, accountB, "b")).rejects.toThrow("quota exhausted");

			const answer = await run(host, harness, messages, accountC, "c");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(promptText(prompts.at(-1)!)).toContain("contents of a");
			expect(promptText(prompts.at(-1)!)).not.toContain("conversation-checkpoint");
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	/** Turn-end loop whose SQLite store carries all four tables `readConversationCheckpoint` hashes. */
	function checkpointedLoop(harness: Harness, prompts: ContentBlock[][]) {
		const createCheckpointedStore = (geminiDir: string, id: string): void => {
			const file = conversationStorePath(geminiDir, id);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const db = new Database(file);
			try {
				db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
				for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
					db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
				}
				db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
			} finally {
				db.close();
			}
		};
		return (options: AgyTransportOptions): Promise<AgyTransport> => {
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => ({ protocolVersion: 1 }),
				newSession: async () => {
					const sessionId = crypto.randomUUID();
					createCheckpointedStore(options.geminiDir, sessionId);
					harness.sessions.push(sessionId);
					return { sessionId, configOptions: [] };
				},
				loadSession: async (params: { sessionId: string }) => {
					harness.loadSessions.push(params.sessionId);
					return { configOptions: [] };
				},
				closeSession: async () => ({}),
				setSessionConfigOption: async () => ({ configOptions: [] }),
				prompt: async (params: { sessionId: string; prompt: ContentBlock[] }): Promise<PromptResponse> => {
					prompts.push(params.prompt);
					const db = new Database(conversationStorePath(options.geminiDir, params.sessionId));
					try {
						for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
							const row = db
								.query<{ next: number }, []>(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`)
								.get();
							db.run(`INSERT INTO ${table} VALUES (?, ?)`, [row?.next ?? 0, promptText(params.prompt)]);
						}
					} finally {
						db.close();
					}
					harness.emitText(options, params.sessionId, `reply ${prompts.length}`);
					return { stopReason: "end_turn" };
				},
				cancel: async () => undefined,
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		};
	}

	it("resumes in place at a clean checkpoint for the same ownerId, and forks for other sessions or omitted ownerId", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: checkpointedLoop(harness, prompts) };
		const first = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const resumed = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const forkedSession = new AgyHost(options, { id: "sess-2", ownerId: "sess-2", key: "k", states: new Map() });
		const fallbackA = new AgyHost(options, { id: "default", key: "k", states: new Map() });
		const fallbackB = new AgyHost(options, { id: "default", key: "k", states: new Map() });
		try {
			const messages: Message[] = [user("turn 1")];
			const firstTurn = await run(first, harness, messages, harness.geminiDir, "v1");
			first.close();
			messages.push(firstTurn.output, user("turn 2"));

			// Same explicit ownerId resuming at a clean tip checkpoint loads the original cascade_id in place.
			const secondTurn = await run(resumed, harness, messages, harness.geminiDir, "v1");
			expect(secondTurn.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions[0]).toBe(harness.sessions[0]);
			expect(promptText(prompts[1]!)).not.toContain("conversation-checkpoint");

			// Disposing the resumed host must not delete the pre-existing store it resumed.
			await resumed.dispose();
			const originalStore = conversationStorePath(harness.geminiDir, harness.sessions[0]!);
			expect(fs.existsSync(originalStore)).toBe(true);

			// Another session sharing the transcript forks instead of writing the original store.
			messages.push(secondTurn.output, user("turn 3"));
			await run(forkedSession, harness, messages, harness.geminiDir, "v1");
			expect(harness.loadSessions[1]).not.toBe(harness.sessions[0]);

			// Two hosts using the `"default"` fallback id (no explicit ownerId) never share a store in place.
			const fallbackMessages: Message[] = [user("fallback 1")];
			const fbTurn = await run(fallbackA, harness, fallbackMessages, harness.geminiDir, "v1");
			fallbackA.close();
			fallbackMessages.push(fbTurn.output, user("fallback 2"));
			await run(fallbackB, harness, fallbackMessages, harness.geminiDir, "v1");
			expect(harness.loadSessions[2]).not.toBe(harness.sessions[1]);
		} finally {
			first.close();
			resumed.close();
			forkedSession.close();
			fallbackA.close();
			fallbackB.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("forks to rewind on dirty trailing rows, rewind after resume, and account rotation after resume", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		const options = { schedule: harness.schedule, startTransport: checkpointedLoop(harness, prompts) };
		const first = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const resumed = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const dirtyFirst = new AgyHost(options, { id: "sess-dirty", ownerId: "sess-dirty", key: "k", states: new Map() });
		const dirtyResumed = new AgyHost(options, {
			id: "sess-dirty",
			ownerId: "sess-dirty",
			key: "k",
			states: new Map(),
		});
		try {
			const messages: Message[] = [user("turn 1")];
			const turn1 = await run(first, harness, messages, accountA, "a");
			first.close();
			messages.push(turn1.output, user("turn 2"));

			// Clean resume in accountA stays on the original cascade_id.
			const turn2 = await run(resumed, harness, messages, accountA, "a");
			const originalId = harness.sessions[0]!;
			expect(harness.loadSessions[0]).toBe(originalId);

			// Rewinding back to turn 1's checkpoint forks instead of mutating the live store.
			const rewoundMessages: Message[] = [user("turn 1"), turn1.output, user("branch 2")];
			const branched = await run(resumed, harness, rewoundMessages, accountA, "a");
			const branchId = harness.loadSessions[1]!;
			expect(branchId).not.toBe(originalId);
			expect(storedSteps(accountA, branchId)).toEqual(["turn 1", "branch 2"]);
			expect(storedSteps(accountA, originalId)).toEqual(["turn 1", "turn 2"]);

			// Account rotation after resuming forks into the rotated account directory.
			const rotated = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
			try {
				await run(rotated, harness, [...messages, turn2.output, user("turn 3")], accountB, "b");
				expect(harness.loadSessions[2]).not.toBe(originalId);
				expect(fs.existsSync(conversationStorePath(accountB, harness.loadSessions[2]!))).toBe(true);
			} finally {
				rotated.close();
			}

			// Dirty trailing rows after a tip checkpoint still force a rewind fork for the same ownerId.
			const dirtyMessages: Message[] = [user("clean 1")];
			const dirtyTurn = await run(dirtyFirst, harness, dirtyMessages, accountA, "a");
			dirtyFirst.close();
			const dirtyId = harness.sessions[1]!;
			const db = new Database(conversationStorePath(accountA, dirtyId));
			try {
				db.run("INSERT INTO steps VALUES (1, 'aborted prompt')");
			} finally {
				db.close();
			}
			dirtyMessages.push(dirtyTurn.output, user("clean 2"));
			await run(dirtyResumed, harness, dirtyMessages, accountA, "a");
			expect(harness.loadSessions[3]).not.toBe(dirtyId);
			expect(storedSteps(accountA, harness.loadSessions[3]!)).toEqual(["clean 1", "clean 2"]);
			expect(branched.output.stopReason).toBe("stop");
		} finally {
			first.close();
			resumed.close();
			dirtyFirst.close();
			dirtyResumed.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});

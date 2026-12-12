import { expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createCodexModel } from "./helpers";
import { bodyFetch, responsesSse } from "./helpers/tai12";
import { testModel, userMessage } from "./helpers/uai7";
import { capturePayload } from "./helpers/uai8";

const context = { messages: [userMessage("hi")] };
const efforts = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] as const;
const thinking = { mode: "effort", efforts } as const;
const compat = { supportsReasoningParams: true, supportsReasoningEffort: true };
const options = { apiKey: "k", reasoning: Effort.Max };

it("sends reasoning_effort:max on Chat Completions", async () => {
	const model = testModel({
		id: "max-wire-chat",
		api: "openai-completions",
		provider: "custom",
		baseUrl: "https://chat.example.test/v1",
		reasoning: true,
		thinking,
		compat: { ...compat, thinkingFormat: "openai" },
	});
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamOpenAICompletions(model, context, { ...options, fetch }).result();
	expect(bodies[0]?.reasoning_effort).toBe("max");
});

it("sends reasoning.effort:max on Responses", async () => {
	const model = testModel({
		id: "max-wire-responses",
		api: "openai-responses",
		provider: "custom-responses",
		baseUrl: "https://responses.example.test/v1",
		reasoning: true,
		thinking,
		compat,
	});
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamOpenAIResponses(model, context, { ...options, fetch }).result();
	expect(bodies[0]?.reasoning).toMatchObject({ effort: "max" });
});

it("sends reasoning.effort:max through the public Codex SSE stream", async () => {
	const tokenPayload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toBase64();
	const model = createCodexModel("codex-max-wire", {
		baseUrl: "https://chatgpt.com/backend-api",
		preferWebsockets: false,
		thinking,
	});
	let body: Record<string, unknown> | undefined;
	const fetchMock: FetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
		const requestBody = init?.body;
		const bodyJson =
			typeof requestBody === "string"
				? requestBody
				: requestBody instanceof Uint8Array
					? new TextDecoder().decode(Bun.zstdDecompressSync(requestBody))
					: "{}";
		body = JSON.parse(bodyJson) as Record<string, unknown>;
		return responsesSse();
	});

	for await (const event of streamOpenAICodexResponses(model, context, {
		apiKey: `aaa.${tokenPayload}.bbb`,
		fetch: fetchMock,
		reasoning: "max",
	})) {
		if (event.type === "done" || event.type === "error") break;
	}

	const reasoningParam = body?.reasoning as { effort?: string } | undefined;
	expect(reasoningParam?.effort).toBe("max");
});

it("sends output_config.effort:max on Anthropic adaptive thinking", async () => {
	const model = testModel({
		id: "adaptive-max-wire",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking: { mode: "anthropic-adaptive", efforts },
	});
	const payload: { output_config?: { effort?: string } } = await capturePayload(streamAnthropic, model, context, {
		apiKey: "sk-ant-test",
		thinkingEnabled: true,
		reasoning: Effort.Max,
	});
	expect(payload.output_config).toEqual({ effort: "max" });
});

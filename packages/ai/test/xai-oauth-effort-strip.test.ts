import { describe, expect, test } from "bun:test";
import { buildParams, type OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { assistantMessage } from "./helpers/uai2";

const params = (provider: string, id: string, options?: OpenAIResponsesOptions, context?: Context) =>
	buildParams(
		getBundledModel<"openai-responses">(provider, id),
		context ?? { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
		options,
		undefined,
	).params;

interface ResponsesPayload {
	include?: string[];
	reasoning?: { effort?: string; summary?: string };
}

const captureSimpleResponsesPayload = (model: Model<"openai-responses">): Promise<ResponsesPayload> => {
	const { promise, resolve } = Promise.withResolvers<ResponsesPayload>();
	const controller = new AbortController();
	controller.abort();
	streamSimple(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
		{ apiKey: "test-key", signal: controller.signal, onPayload: payload => resolve(payload as ResponsesPayload) },
	);
	return promise;
};

describe("xAI Responses reasoning payload (regression)", () => {
	test("xai-oauth/grok-4.5 leaves reasoning unset when no reasoning was requested", () => {
		const body = params("xai-oauth", "grok-4.5");
		expect(body.reasoning).toBeUndefined();
		expect(body.include).toContain("reasoning.encrypted_content");
	});

	test.each(["xai-oauth", "xai"])(
		"%s/grok-4.5 omits the unsupported reasoning summary and clamps minimal to low",
		provider => {
			const high = params(provider, "grok-4.5", { reasoning: Effort.High });
			expect(high.reasoning).toEqual({ effort: "high" });
			expect(high.include).toContain("reasoning.encrypted_content");
			expect(params(provider, "grok-4.5", { reasoning: Effort.Minimal }).reasoning).toEqual({ effort: "low" });
		},
	);

	test("streamSimple preserves encrypted reasoning replay while 4.6 adds its concise default", async () => {
		const payload45 = await captureSimpleResponsesPayload(
			getBundledModel<"openai-responses">("xai-oauth", "grok-4.5"),
		);
		const payload46 = await captureSimpleResponsesPayload(
			getBundledModel<"openai-responses">("xai-oauth", "grok-4.6"),
		);

		expect(payload45.reasoning).toEqual({ effort: "high" });
		expect(payload45.include).toContain("reasoning.encrypted_content");
		expect(payload46.reasoning).toEqual({ effort: "high", summary: "concise" });
		expect(payload46.include).toContain("reasoning.encrypted_content");
	});

	test.each([
		["grok-4.5", { reasoning: Effort.High }],
		["grok-2", {}],
	])("paid xai/%s omits presence_penalty but keeps temperature", (id, options) => {
		const body = params("xai", id, { ...options, presencePenalty: 0.4, temperature: 0.2 });
		expect(body).not.toHaveProperty("presence_penalty");
		expect(body.temperature).toBe(0.2);
	});

	test.each(["xai-oauth", "xai"])("%s/grok-4.5 replays encrypted reasoning on the next turn", provider => {
		const reasoning = { type: "reasoning", id: "rs_xai_next_turn", encrypted_content: "enc_next_turn" };
		const turn = assistantMessage(
			[
				{ type: "thinking", thinking: "internal plan", thinkingSignature: JSON.stringify(reasoning) },
				{ type: "text", text: "done" },
			],
			{ api: "openai-responses", provider, model: "grok-4.5", stopReason: "stop", timestamp: 1 },
		);
		const body = params(provider, "grok-4.5", undefined, {
			messages: [
				{ role: "user", content: "first", timestamp: 0 },
				turn,
				{ role: "user", content: "continue", timestamp: 2 },
			],
		});
		expect(body.include).toContain("reasoning.encrypted_content");
		expect(body.input).toEqual(expect.arrayContaining([reasoning]));
	});

	test("xai-oauth/grok-4.6 sends reasoning.effort xhigh with the concise summary and omits max", () => {
		expect(params("xai-oauth", "grok-4.6", { reasoning: Effort.XHigh }).reasoning).toEqual({
			effort: "xhigh",
			summary: "concise",
		});
		expect(getSupportedEfforts(getBundledModel("xai-oauth", "grok-4.6"))).not.toContain(Effort.Max);
	});

	test("xai-oauth/grok-4.6 clamps minimal to low and sends xhigh verbatim", () => {
		expect(params("xai-oauth", "grok-4.6", { reasoning: Effort.Minimal }).reasoning).toEqual({
			effort: "low",
			summary: "concise",
		});
		expect(params("xai-oauth", "grok-4.6", { reasoning: Effort.XHigh }).reasoning).toEqual({
			effort: "xhigh",
			summary: "concise",
		});
	});

	test("xai-oauth/grok-4.6 allows callers to suppress the default summary", () => {
		expect(params("xai-oauth", "grok-4.6", { reasoning: Effort.High, reasoningSummary: null }).reasoning).toEqual({
			effort: "high",
		});
	});

	test("xai-oauth/grok-4.6 replays encrypted reasoning while 4.5 keeps legacy filtering", () => {
		const reasoningItem = {
			type: "reasoning" as const,
			id: "rs_grok_46",
			summary: [],
			encrypted_content: "enc_grok_46",
		};
		const replayContext: Context = {
			messages: [
				assistantMessage([{ type: "text", text: "done" }], {
					api: "openai-responses",
					provider: "xai-oauth",
					model: "grok-4.6",
					stopReason: "stop",
					providerPayload: createOpenAIResponsesHistoryPayload("xai-oauth", [
						reasoningItem,
						{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
					]),
				}),
				{ role: "user", content: "continue", timestamp: 1 },
			],
		};

		const payload45 = params("xai-oauth", "grok-4.5", { reasoning: Effort.High }, replayContext);
		const payload46 = params("xai-oauth", "grok-4.6", { reasoning: Effort.High }, replayContext);

		expect(payload45.input?.some(item => item.type === "reasoning")).toBe(false);
		expect(payload46.input?.find(item => item.type === "reasoning")).toMatchObject({
			type: "reasoning",
			summary: [],
			encrypted_content: "enc_grok_46",
		});
	});
});

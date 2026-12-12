import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import {
	buildXaiOAuthStaticSeed,
	xaiOAuthModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, FetchImpl, ModelSpec, OpenAICompat } from "@oh-my-pi/pi-catalog/types";

/** xai-oauth models all route through OpenAI-compatible APIs. */
const openAICompat = (model: ModelSpec<Api> | undefined): OpenAICompat | undefined =>
	model?.compat as OpenAICompat | undefined;

const provider = "xai-oauth";
const bundled = new Map(getBundledModels(provider).map(model => [model.id, model]));
const seed = buildXaiOAuthStaticSeed();

it("bundles the curated roster, default and Responses settings for offline boot", () => {
	expect([...bundled.keys()].sort()).toEqual(seed.map(model => model.id).sort());
	const defaultId = DEFAULT_MODEL_PER_PROVIDER[provider];
	expect([...bundled.keys()]).toContain(defaultId);
	for (const model of seed) {
		if (model.api !== "openai-responses") continue;
		const { id, input, contextWindow, reasoning, maxTokens } = model;
		expect({ id, reasoning }).toEqual({ id, reasoning: expect.any(Boolean) });
		expect({ id, maxTokens }).toEqual({ id, maxTokens: contextWindow });
		const compat = model.compat;
		expect(bundled.get(id)).toMatchObject({
			id,
			api: model.api,
			input,
			contextWindow,
			reasoning,
			maxTokens,
			...(compat &&
				"supportsReasoningEffort" in compat && {
					compat: { supportsReasoningEffort: compat.supportsReasoningEffort },
				}),
		});
	}
});

it("curates a dynamically discovered grok-4.6 ahead of uncurated models", async () => {
	const fetchMock: FetchImpl = async () =>
		new Response(
			JSON.stringify({
				data: [
					{ id: "grok-future-unlisted", object: "model" },
					{ id: "grok-4.6", object: "model" },
				],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);

	const discovered = await xaiOAuthModelManagerOptions({
		apiKey: "xai-oauth-test-token",
		fetch: fetchMock,
	}).fetchDynamicModels?.();

	expect(discovered?.[0]).toMatchObject({
		id: "grok-4.6",
		name: "Grok 4.6",
		contextWindow: 500_000,
		maxTokens: 500_000,
		reasoning: true,
		input: ["text", "image"],
		compat: {
			supportsReasoningEffort: true,
			omitReasoningEffort: false,
			includeEncryptedReasoning: true,
			filterReasoningHistory: false,
		},
	});
	expect(openAICompat(discovered?.find(model => model.id === "grok-future-unlisted"))?.omitReasoningEffort).toBe(true);
});

it("defaults SuperGrok selection to grok-4.6", () => {
	expect(DEFAULT_MODEL_PER_PROVIDER[provider]).toBe("grok-4.6");
	expect(bundled.get("grok-4.6"), "xai-oauth/grok-4.6 must be bundled for the default").toBeDefined();
});

it.each([
	["grok-tts", "xai-tts", "tts"],
	["grok-imagine-image", "openai-images", "image"],
])("preserves %s as a dedicated runner outside chat compatibility", (id, api, kind) => {
	const spec = seed.find(spec => spec.id === id);
	expect(spec?.api).toBe(api);
	expect(spec?.compat).toBeUndefined();
	expect(bundled.get(id)).toMatchObject({ api, kind });
});

it("pins Grok 4.5 and 4.6 OAuth metadata and reasoning contracts", () => {
	const grok45 = seed.find(model => model.id === "grok-4.5");
	const grok46 = seed.find(model => model.id === "grok-4.6");
	if (!grok45 || !grok46) {
		throw new Error("Grok 4.5 and 4.6 must be in the xAI OAuth curated seed");
	}

	expect(seed[0]?.id).toBe("grok-4.6");
	expect(grok46).toMatchObject({
		name: "Grok 4.6",
		contextWindow: 500_000,
		maxTokens: 500_000,
		reasoning: true,
		input: ["text", "image"],
		compat: {
			includeEncryptedReasoning: true,
			filterReasoningHistory: false,
		},
	});

	const built45 = buildModel(grok45);
	const built46 = buildModel(grok46);
	expect(built45.thinking).toEqual({
		mode: "effort",
		efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
		defaultLevel: Effort.High,
		requiresEffort: true,
		effortMap: { [Effort.Minimal]: "low" },
	});
	expect(built46.thinking).toEqual({
		mode: "effort",
		efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
		defaultLevel: Effort.High,
		requiresEffort: true,
		effortMap: { [Effort.Minimal]: "low" },
	});
	expect(bundled.get("grok-4.5")?.thinking).toEqual(built45.thinking);
	expect(bundled.get("grok-4.6")?.thinking).toEqual(built46.thinking);
});

it("materializes the SuperGrok multi-agent alias's public tariff and doubled 200K tier in the bundle", () => {
	expect(bundled.get("grok-4.20-multi-agent-0309")?.cost).toEqual({
		input: 1.25,
		output: 2.5,
		cacheRead: 0.2,
		cacheWrite: 0,
		longContext: {
			inputThreshold: 200_000,
			inputThresholdInclusive: true,
			input: 2.5,
			output: 5,
			cacheRead: 0.4,
			cacheWrite: 0,
		},
	});
});

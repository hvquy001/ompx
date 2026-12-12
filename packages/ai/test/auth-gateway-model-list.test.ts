import { expect, test } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { startGateway } from "./helpers/tai7";

test("model listing exposes one provider-qualified route per upstream model", async () => {
	const anthropic = createMockModel({ provider: "anthropic", id: "shared-model" });
	const devin = createMockModel({ provider: "devin", id: "shared-model" });
	await using gw = await startGateway({ bearerTokens: [], listModels: () => [anthropic, anthropic, devin, devin] });
	const response = await fetch(`${gw.url}/v1/models`);
	expect(response.status).toBe(200);
	const row = (provider: string) => ({
		id: `${provider}/shared-model`,
		object: "model",
		owned_by: provider,
		api: "mock",
		display_name: "shared-model",
		context_length: 200_000,
		max_output_tokens: 32_768,
		input_modalities: ["text"],
	});
	expect(await response.json()).toEqual({ object: "list", data: [row("anthropic"), row("devin")] });
});

test("model listing preserves bundled multimodal context limits", async () => {
	const sol = getBundledModel("openai-codex", "gpt-5.6-sol");
	if (!sol) throw new Error("expected bundled GPT-5.6 Sol model");
	await using gw = await startGateway({ bearerTokens: [], resolveModel: () => sol, listModels: () => [sol] });

	const response = await fetch(`${gw.url}/v1/models`);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	expect(body.data).toHaveLength(1);
	expect(body.data[0]).toMatchObject({
		id: "openai-codex/gpt-5.6-sol",
		context_length: sol.contextWindow,
		input_modalities: ["text", "image"],
	});
});

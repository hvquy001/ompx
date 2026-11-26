import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";

it("antigravity-cli rows resolve to included pricing rather than free", () => {
	// Every bundled row carries a zero rate card because plan quota covers the
	// request. Without a declared state the browser labels that zero as `free`.
	const model = buildModel({
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "antigravity-acp",
		provider: "antigravity-cli",
		baseUrl: "https://antigravity.google",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 262_144,
	});
	expect(getModelPricingStatus(model)).toBe("included");
});

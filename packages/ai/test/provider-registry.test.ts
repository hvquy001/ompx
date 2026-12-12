import { expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";

// OMPx: the TNX provider resolves its API key from the catalog rule's `env "TNX_API_KEY"`.
test("resolves the TNX API key from the environment", async () => {
	await withEnv({ TNX_API_KEY: "tnx-env" }, () => {
		expect(getEnvApiKey("tnx")).toBe("tnx-env");
	});
});

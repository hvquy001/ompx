import { describe, expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { useRegistryFixture } from "./helpers/t-model-3";

describe("ModelRegistry lifetime", () => {
	const fx = useRegistryFixture("model-registry-lifetime-");

	// The auth-gateway builds a fresh registry over one long-lived credential pool on
	// every credential change. A pool listener holding the registry strongly leaked
	// every catalog it ever built (tens of GB over a few days).
	test("a discarded registry is collectable while its credential pool lives on", async () => {
		const refs = (() => {
			const out: WeakRef<ModelRegistry>[] = [];
			for (let i = 0; i < 5; i++) out.push(new WeakRef(new ModelRegistry(fx.auth, fx.dir.join("models.yml"))));
			return out;
		})();
		// WeakRef targets stay alive until the current job ends: yield a macrotask, then collect.
		for (let pass = 0; pass < 2; pass++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			Bun.gc(true);
		}
		expect(refs.filter(ref => ref.deref() !== undefined)).toHaveLength(0);
	});
});

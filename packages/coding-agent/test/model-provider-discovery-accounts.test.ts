import { describe, expect, it } from "bun:test";
import { resolveOAuthDiscoveryAccounts } from "@oh-my-pi/pi-coding-agent/config/model-provider-discovery";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

function storageWith(accesses: unknown[]): AuthStorage {
	const fake = {
		oauth: { accessAll: async () => accesses },
		credentials: { all: () => ({}) },
	};
	return fake as unknown as AuthStorage;
}

describe("resolveOAuthDiscoveryAccounts", () => {
	it("keeps discovering through the accounts that resolve when one stored login cannot refresh", async () => {
		const storage = storageWith([
			{ ok: false, credentialId: 1, accountId: "broken", error: "OAuth access unavailable" },
			{ ok: true, credentialId: 2, accessToken: "token-a", accountId: "acct-a" },
			{ ok: true, credentialId: 3, accessToken: "token-b", accountId: "acct-b" },
		]);

		const accounts = await resolveOAuthDiscoveryAccounts(storage, "openai-codex", "token-b");

		expect(accounts.map(account => account.accountId)).toEqual(["acct-a", "acct-b"]);
	});

	it("still sends the preflight token when no stored account resolves", async () => {
		const storage = storageWith([{ ok: false, credentialId: 1, error: "OAuth access unavailable" }]);

		const accounts = await resolveOAuthDiscoveryAccounts(storage, "openai-codex", "env-token");

		expect(accounts.map(account => account.accessToken)).toEqual(["env-token"]);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	AuthStorage,
	type AuthStorageOptions,
	type CredentialDisabledEvent,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { logger } from "@oh-my-pi/pi-utils";
import { oauthCredential } from "./helpers/uai1";

const CAUSE = "oauth refresh failed: invalid_grant";
const ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const IDENTITY = { email: "alice@example.com", accountId: "alice", orgId: "org-1", orgName: "Example Org" };

async function seed(auth: AuthStorage, provider = "anthropic"): Promise<void> {
	await auth.credentials.set(provider, oauthCredential(provider, { ...IDENTITY, expires: Date.now() - 60_000 }));
}

async function disable(auth: AuthStorage, id: number, provider = "anthropic"): Promise<void> {
	expect(await auth.credentials.disable(id, CAUSE)).toBe(true);
	expect(auth.credentials.has(provider)).toBe(false);
}

describe("AuthStorage credential_disabled subscriptions", () => {
	let auth: AuthStorage | undefined;
	const env = new Map<string, string | undefined>();

	beforeEach(() => {
		// Environment keys bypass OAuth refresh, so suppress them before probing.
		for (const key of ENV) {
			env.set(key, process.env[key]);
			delete process.env[key];
		}
	});
	afterEach(() => {
		auth?.close();
		auth = undefined;
		vi.restoreAllMocks();
		for (const [key, value] of env) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		env.clear();
	});

	async function open(onCredentialDisabled?: AuthStorageOptions["onCredentialDisabled"]): Promise<AuthStorage> {
		auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), { onCredentialDisabled });
		await seed(auth);
		return auth;
	}

	test.each(["refresh failure", "manual disable"])("reports row identity and logs on %s", async source => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const events: CredentialDisabledEvent[] = [];
		const storage = await open(event => {
			events.push(event);
		});
		if (source === "refresh failure") {
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error('HTTP 400 {"error":"invalid_grant"}'));
			await storage.keys.get("anthropic", "disabled");
		} else {
			await disable(storage, 1);
		}
		const event = {
			provider: "anthropic",
			credentialId: 1,
			...IDENTITY,
			disabledCause: source === "manual disable" ? CAUSE : expect.stringContaining("invalid_grant"),
		};
		expect(events).toEqual([event]);
		expect(warn).toHaveBeenCalledWith("Auth credential disabled", event);
	});

	test("does not disable or emit after a transient network failure", async () => {
		const event = vi.fn();
		const storage = await open(event);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));
		await expect(storage.keys.getWithCredential("anthropic", "transient")).rejects.toThrow("ECONNRESET");
		expect(event).not.toHaveBeenCalled();
		expect(storage.credentials.has("anthropic")).toBe(true);
	});

	const TRANSIENT_401 =
		'OAuthError: Anthropic token refresh request failed. url=https://api.anthropic.com/v1/oauth/token; details=ProviderHttpError: HTTP request failed. status=401; url=https://api.anthropic.com/v1/oauth/token; body={"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}';

	test("keeps credential active when OAuth refresh fails with a bare token-endpoint 401", async () => {
		// A bare 401 body mirrors the Anthropic refresh-path string but lacks
		// invalid_grant, so it must not soft-delete the row.
		const events: CredentialDisabledEvent[] = [];
		const storage = await open(event => {
			events.push(event);
		});
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error(TRANSIENT_401));

		await storage.keys.get("anthropic", "session-bare-401-failure").catch(() => undefined);

		expect(events).toHaveLength(0);
		expect(storage.credentials.has("anthropic")).toBe(true);
	});

	test("does not sweep-disable a credential pool on transient 401s but disables one invalid_grant", async () => {
		const db = new Database(":memory:");
		const store = new SqliteAuthCredentialStore(db);
		auth = new AuthStorage(store);
		const storage = auth;
		await storage.credentials.set(
			"anthropic",
			[1, 2, 3].map(index =>
				oauthCredential(index, {
					access: `expired-access-${index}`,
					refresh: `stale-refresh-${index}`,
					accountId: `account-${index}`,
					expires: Date.now() - 60_000,
				}),
			),
		);
		// Test-only visibility into disabled rows proves pool-wide teardown does not
		// hide behind listAuthCredentials' active-row filter.
		const disabledIds = () =>
			db
				.query<{ id: number }, [string]>(
					"SELECT id FROM auth_credentials WHERE provider = ? AND disabled_cause IS NOT NULL ORDER BY id",
				)
				.all("anthropic")
				.map(row => row.id);
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			throw new Error(TRANSIENT_401);
		});

		// A provider-wide transient 401 wave must not soft-delete any pool member.
		for (const row of [...store.listAuthCredentials("anthropic")]) {
			await expect(storage.oauth.refresh(row.id)).rejects.toThrow(TRANSIENT_401);
		}
		expect(store.listAuthCredentials("anthropic")).toHaveLength(3);
		expect(disabledIds()).toEqual([]);

		const target = store.listAuthCredentials("anthropic")[1];
		expect(target?.credential.type).toBe("oauth");
		const targetRefresh = target?.credential.type === "oauth" ? target.credential.refresh : undefined;
		refreshSpy.mockImplementation(async (_provider, credential) => {
			// Only the selected row receives a dead-grant response; peers stay active.
			if (credential.refresh === targetRefresh) throw new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}');
			throw new Error(TRANSIENT_401);
		});

		await expect(storage.oauth.refresh(target!.id)).rejects.toThrow("invalid_grant");

		expect(disabledIds()).toEqual([target!.id]);
		const active = store.listAuthCredentials("anthropic");
		expect(active).toHaveLength(2);
		expect(active.map(row => row.id)).not.toContain(target!.id);
	});

	test.each([
		{ registration: "constructor", async: false },
		{ registration: "constructor", async: true },
		{ registration: "subscriber", async: false },
		{ registration: "subscriber", async: true },
	])("isolates a failing $registration listener (async: $async)", async ({ registration, async: deferred }) => {
		const rejected = Promise.withResolvers<void>();
		const broken = vi.fn(
			deferred
				? async () => {
						await Promise.resolve();
						rejected.resolve();
						throw new Error("subscriber exploded");
					}
				: () => {
						throw new Error("subscriber exploded");
					},
		);
		const storage = await open(registration === "constructor" ? broken : undefined);
		if (registration === "subscriber") storage.credentials.onDisabled(broken);
		const tail = vi.fn();
		storage.credentials.onDisabled(tail);

		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		try {
			await disable(storage, 1);
			if (deferred) {
				await rejected.promise;
				await setImmediate();
			}
			expect(broken).toHaveBeenCalledTimes(1);
			expect(tail).toHaveBeenCalledWith(expect.objectContaining({ credentialId: 1, disabledCause: CAUSE }));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});

	test("runtime listeners coexist with the constructor handler and unsubscribe idempotently", async () => {
		const first = vi.fn();
		const storage = await open(first);
		const second = vi.fn();
		const last = vi.fn();
		const unsubscribe = storage.credentials.onDisabled(second);
		storage.credentials.onDisabled(last);
		await seed(storage, "openai");

		await disable(storage, 1);
		for (const listener of [first, second, last]) {
			expect(listener).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", credentialId: 1 }));
		}
		unsubscribe();
		unsubscribe();
		await disable(storage, 2, "openai");
		expect(second).toHaveBeenCalledTimes(1);
		for (const listener of [first, last]) {
			expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "openai", credentialId: 2 }));
		}
	});

	test("replays buffered events once and buffers again after all listeners unsubscribe", async () => {
		const storage = await open();
		await disable(storage, 1);
		const first = vi.fn();
		const second = vi.fn();
		const unsubscribeFirst = storage.credentials.onDisabled(first);
		const unsubscribeSecond = storage.credentials.onDisabled(second);
		await Promise.resolve();
		expect(first).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", disabledCause: CAUSE }));
		expect(second).not.toHaveBeenCalled();

		unsubscribeFirst();
		unsubscribeSecond();
		await seed(storage, "openai");
		await disable(storage, 2, "openai");
		const replayed = vi.fn();
		storage.credentials.onDisabled(replayed);
		await Promise.resolve();
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).not.toHaveBeenCalled();
		expect(replayed).toHaveBeenCalledTimes(1);
		expect(replayed).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai", credentialId: 2 }));
	});
});

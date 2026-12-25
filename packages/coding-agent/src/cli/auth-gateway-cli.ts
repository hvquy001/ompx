/**
 * `ompx auth-gateway` command handlers.
 *
 * Boots a forward-proxy server that lets less-trusted clients (the macOS
 * usage widget, robomp containers, teammates on a tailnet, …) make provider
 * API calls without ever seeing upstream access tokens. By default the
 * gateway follows the same credential source as the CLI: configured broker
 * first (plus the logins this host keeps out of the broker in its local
 * `agent.db`: device-bound providers), otherwise local SQLite/env/config
 * credentials. `--local` bypasses a configured broker and serves only this
 * machine's local credentials.
 *
 * Sub-verbs:
 *   - `serve [--bind=…] [--local] [--verbose] [--trust-proxy-headers] [--clients=<file>]` — boots the gateway.
 *   - `stdio` — serves the same routes as JSON lines on stdin/stdout with this ompx's own credentials
 *     and model roles (`auth-gateway-stdio.ts`).
 *   - `token` / `token --regenerate` — manages the gateway bearer token file.
 *   - `status` — prints the locally-stored gateway token and source hint.
 *   - `serve --daemon` — boots the gateway in the background and returns after readiness.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type Api,
	AuthStorage,
	type CompletionProbe,
	type CompletionProbeInput,
	type CredentialCompletionResult,
	type CredentialBalancing,
	type CredentialHealthResult,
	completeSimple,
	type Model,
	type OAuthRequestIdentity,
	type Provider,
	oauthAccountKey,
} from "@oh-my-pi/pi-ai";
import { openAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import {
	type AuthGatewayClient,
	DEFAULT_AUTH_GATEWAY_BIND,
	type ModelResolveOptions,
	parseAuthGatewayClients,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import { type GeneratedProvider, getBundledModels, getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { APP_NAME, getAgentDbPath, getConfigRootDir, getProjectDir, logger, VERSION } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { setTransports as setLoggerTransports } from "@oh-my-pi/pi-utils/logger";
import { ModelRegistry } from "../config/model-registry";
import { dropRegistrations } from "../config/provider-trial";
import { cfgAuthGatewayExtensions, cfgDisabledProviders, cfgModelProviderOrder } from "../config/model-settings";
import { resolveExplicitModelRole, resolveProviderModelReference, resolveRoleChain } from "../config/model-resolver";
import { ModelsConfigFile } from "../config/models-config";
import { resolveConfigValue } from "../config/resolve-config-value";
import type { Settings } from "../config/settings";
import { installDaemonProviderSlotBroker } from "../daemon/modules/provider-slots";
import { loadCliExtensionProviders } from "../sdk";
import {
	type AuthBrokerClientConfig,
	applyUnpausedProviders,
	loadEffectiveAuthAccountPolicyConfig,
	resolveAuthBrokerConfig,
	resolveEffectiveSettings,
} from "../session/auth-broker-config";
import { GATEWAY_MODEL_KINDS, runAuthGatewayStdio } from "./auth-gateway-stdio";
import { type AuthServiceExtensionFlags, authServiceExtensionDiscovery } from "./auth-service-extensions";
import { untilShutdownSignal } from "./shutdown-signal";
import { ensureTokenFile, printTokenFile, readTokenFile } from "./token-file";

export type AuthGatewayAction = "serve" | "stdio" | "token" | "status" | "check";

export interface AuthGatewayCommandArgs {
	action: AuthGatewayAction;
	/** `serve` also takes the extension flags. */
	flags: AuthServiceExtensionFlags & {
		json?: boolean;
		bind?: string;
		regenerate?: boolean;
		trustProxyHeaders?: boolean;
		/**
		 * Disable bearer-token auth on inbound requests. Useful when the gateway
		 * is bound to loopback (the default `127.0.0.1:4000`) and you don't want
		 * to wire token-paste plumbing into every local client.
		 */
		noAuth?: boolean;
		/**
		 * Strict mode for `check` — additionally exercise every credential
		 * against its provider's chat-completion endpoint. The usage probe (run
		 * unconditionally) can pass while the chat endpoint still 401s the same
		 * bearer, so strict mode is the definitive "is this credential
		 * actually usable" signal. Slower and consumes a tiny amount of quota.
		 */
		strict?: boolean;
		/** Use local SQLite/env/config credentials even when an auth broker is configured. */
		local?: boolean;
		/** Run `serve` in a detached background process and return after /healthz is ready. */
		daemon?: boolean;
		/** Stream structured gateway logs to the terminal while preserving rotating file logs. */
		verbose?: boolean;
		/** How new sessions spread across OAuth accounts: `even` (default) or `drain`. */
		balance?: CredentialBalancing;
		/**
		 * `serve`: JSON file of scoped client tokens, each limited to its own
		 * models and broker OAuth accounts. Re-read while serving.
		 */
		clients?: string;
	};
}

const ACTIONS: readonly AuthGatewayAction[] = ["serve", "stdio", "token", "status", "check"];

function getTokenFilePath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.token");
}

function getDaemonPidFilePath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.pid");
}

function getDaemonStateFilePath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.daemon.json");
}

function getDaemonLogFilePath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.log");
}

function cleanEnvWithDaemonLog(logFile: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	env.OMP_AUTH_GATEWAY_DAEMON_LOG = logFile;
	return env;
}

function selfCliCommandPrefix(): string[] {
	const entry = process.argv[1];
	if (entry && (entry.endsWith(".ts") || entry.endsWith(".js"))) return [process.execPath, entry];
	return [process.execPath];
}

function daemonChildCommand(flags: AuthGatewayCommandArgs["flags"], bind: string): string[] {
	const cmd = [...selfCliCommandPrefix(), "auth-gateway", "serve", "--bind", bind];
	if (flags.noAuth) cmd.push("--no-auth");
	if (flags.local) cmd.push("--local");
	if (flags.balance) cmd.push("--balance", flags.balance);
	if (flags.trustProxyHeaders) cmd.push("--trust-proxy-headers");
	if (flags.clients !== undefined) cmd.push("--clients", path.resolve(flags.clients));
	for (const extension of flags.extensions ?? []) cmd.push("--extension", path.resolve(extension));
	if (flags.noExtensions) cmd.push("--no-extensions");
	return cmd;
}

function healthUrlForBind(bind: string): string {
	let host = "127.0.0.1";
	let portText = "";
	if (bind.startsWith("[")) {
		const close = bind.indexOf("]");
		if (close === -1 || bind[close + 1] !== ":") throw new Error(`Invalid bind address for daemon: ${bind}`);
		host = bind.slice(1, close);
		portText = bind.slice(close + 2);
	} else {
		const idx = bind.lastIndexOf(":");
		if (idx === -1) {
			portText = bind;
		} else {
			host = bind.slice(0, idx) || "127.0.0.1";
			portText = bind.slice(idx + 1);
		}
	}
	const port = Number(portText);
	if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
		throw new Error(`--daemon requires an explicit non-zero TCP port in --bind (got ${bind})`);
	}
	if (host === "0.0.0.0" || host === "::" || host === "[::]") host = "127.0.0.1";
	const urlHost = host.includes(":") ? `[${host}]` : host;
	return `http://${urlHost}:${port}`;
}

async function fetchHealthReady(url: string): Promise<boolean> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 500);
	timeout.unref?.();
	try {
		const res = await fetch(`${url}/healthz`, { signal: controller.signal });
		return res.ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timeout);
	}
}

async function waitForDaemonReady(url: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await fetchHealthReady(url)) return;
		await Bun.sleep(100);
	}
	throw new Error(`auth-gateway daemon did not become healthy at ${url}/healthz within ${timeoutMs}ms`);
}

function writeServeOutput(text: string): Promise<void> | void {
	process.stdout.write(text);
	const logFile = process.env.OMP_AUTH_GATEWAY_DAEMON_LOG;
	if (!logFile) return;
	return fs.appendFile(logFile, text);
}

type AuthGatewayCredentialSource =
	| { kind: "broker"; url: string; storage: AuthStorage; credentialCount: number; settings: Settings }
	| { kind: "local"; dbPath: string; storage: AuthStorage; credentialCount: number; settings: Settings };

/**
 * The {@link AuthStorage} the CLI opens for `brokerConfig` ({@link openAuthCredentialStore}: the broker store wrapped
 * in a hybrid that keeps device-bound logins, which the broker will not serve, in the local `agent.db`), with the
 * effective settings it was configured from. Broker providers refresh and report usage through the broker; local ones
 * are refreshed here and report usage from their local blocks. `credentialBalancing` sets how new sessions spread
 * across OAuth accounts. Credentials are not loaded yet: the caller reloads them.
 */
async function openGatewayAuthStorage(
	brokerConfig: AuthBrokerClientConfig,
	credentialBalancing: CredentialBalancing,
): Promise<{ storage: AuthStorage; settings: Settings }> {
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	const { accountPolicies, defaultReservePct } = await loadEffectiveAuthAccountPolicyConfig({ settings });
	const { store, sourceLabel } = await openAuthCredentialStore({ brokerConfig });
	const storage = new AuthStorage(store, { sourceLabel, accountPolicies, defaultReservePct, credentialBalancing });
	return { storage, settings };
}

/**
 * How often a long-lived `serve` rebuilds its catalog from the registry so
 * models discovered after boot become routable without a restart. `refresh()`
 * reuses the `models.db` cache and only hits the network when a provider's
 * cached row is stale, so a short interval stays cheap.
 */
const CATALOG_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How often a long-lived `serve` polls the credential store for changes made
 * by another process (a `login`/`logout` on the host). Kept below the broker
 * store's background idle window so the poll's activity ping keeps the
 * snapshot stream warm and new generations arrive promptly. When the set of
 * stored accounts changes, the served catalog is rebuilt so a newly-credentialed
 * provider becomes routable and a removed one stops being advertised.
 */
const CREDENTIAL_SYNC_INTERVAL_MS = 10 * 1000;

/**
 * How often `serve --clients` re-reads its clients file. Its own timer rather
 * than the credential sync's: a slow or failing broker poll must never delay
 * revoking a client.
 */
const CLIENTS_RELOAD_INTERVAL_MS = 10 * 1000;

/**
 * Re-read a `--clients` file and apply it when its text changed. A file that
 * cannot be read or parsed, or that the gateway rejects, revokes every client
 * token until it is fixed: keeping the previous table would keep serving a
 * client the operator just removed. Polls never overlap, so a slow read cannot
 * apply an older file over a newer one. `appliedText` is the file text the
 * gateway started with.
 */
export function createAuthGatewayClientsReloader(
	filePath: string,
	appliedText: string,
	setClients: (clients: readonly AuthGatewayClient[]) => void,
): () => Promise<void> {
	let applied: string | undefined = appliedText;
	let inFlight: Promise<void> | undefined;
	const reload = async (): Promise<void> => {
		try {
			const text = await Bun.file(filePath).text();
			if (text === applied) return;
			setClients(parseAuthGatewayClients(text));
			applied = text;
			logger.info("auth-gateway clients reloaded", { path: filePath });
		} catch (error) {
			if (applied === undefined) return;
			applied = undefined;
			setClients([]);
			logger.error("auth-gateway clients file rejected; refusing every client token until it is fixed", {
				path: filePath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	return () => {
		inFlight ??= reload().finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	};
}

/**
 * The registry `serve` routes through. `ignoreLocalModelConfig` keeps the host's `models.yml` out of the
 * picture: client-side provider overrides (baseUrl/apiKey/headers/transport) and custom models must never
 * route a broker-backed gateway or shadow broker credentials. `ignoreUserConfig` also drops the host's
 * disabled-provider settings: a broker gateway serves exactly what the broker holds, never the local opt-outs.
 */
export function createGatewayModelRegistry(storage: AuthStorage, settings: Settings): ModelRegistry {
	return new ModelRegistry(storage, undefined, { ignoreUserConfig: true, ignoreLocalModelConfig: true, settings });
}

/**
 * Registers the providers of installed extensions (and `--extension` files) as in a session: they are the provider
 * itself, not an override, and their logins live in the broker like any other. The catalog rebuild discovers their
 * models.
 */
export async function loadGatewayExtensionProviders(
	registry: ModelRegistry,
	settings: Settings,
	flags: AuthServiceExtensionFlags,
): Promise<void> {
	const allowDiscovery = cfgAuthGatewayExtensions.get(settings);
	if ((!allowDiscovery || flags.noExtensions) && !flags.extensions?.length) return;
	await loadCliExtensionProviders(registry, settings, getProjectDir(), {
		...authServiceExtensionDiscovery(flags, allowDiscovery),
		discoverModels: false,
	});
}

/** Every registry model of a kind the gateway can route, bundled catalog order within each kind. */
export function gatewayRoutableModels(registry: ModelRegistry): Model<Api>[] {
	const models: Model<Api>[] = [];
	for (const kind of GATEWAY_MODEL_KINDS) models.push(...registry.getAll(kind));
	return models;
}

/**
 * Providers the broker holds a credential for, minus `disabledProviders`. Recomputed on
 * every rebuild so a later login or logout reaches the served catalog.
 */
export function gatewayRoutableProviders(storage: AuthStorage, settings: Settings): Set<string> {
	const disabled = new Set(cfgDisabledProviders.get(settings));
	const providers = new Set<string>();
	for (const entry of storage.credentials.snapshot().credentials) {
		if (!disabled.has(entry.provider)) providers.add(entry.provider);
	}
	return providers;
}

/**
 * Row id and account identity of the logins behind {@link gatewayRoutableProviders}. A rotated token changes neither, so
 * the set changes only when an account comes, goes or replaces another under the same lent key. The identity key alone
 * can be just the email, which several accounts share, so the account key that discovery uses is part of it.
 */
function gatewayAccounts(storage: AuthStorage, settings: Settings): Set<string> {
	const disabled = new Set(cfgDisabledProviders.get(settings));
	const accounts = new Set<string>();
	for (const entry of storage.credentials.snapshot().credentials) {
		if (disabled.has(entry.provider)) continue;
		const accountKey = entry.credential.type === "oauth" ? oauthAccountKey(entry.credential) : undefined;
		accounts.add(`${entry.id} ${entry.identityKey} ${accountKey}`);
	}
	return accounts;
}

/**
 * One catalog rebuild's served models, indexed by the ids clients send. Built by
 * {@link indexModelsByRequestId}, read by {@link resolveGatewayModel} and `/v1/models`.
 */
export interface GatewayModelIndex {
	/**
	 * Every served model, catalog order. One array per rebuild, never mutated:
	 * `resolveProviderModelReference` caches its lookups on the array identity,
	 * and it is the pool role selectors resolve in.
	 */
	readonly models: Model<Api>[];
	/** `provider/id` → model. */
	readonly qualified: ReadonlyMap<string, Model<Api>>;
	/**
	 * Bare `id` → its models grouped into provider-priority tiers, best first.
	 * A tier holds the providers sharing one rank (every provider the priority
	 * order leaves unranked shares the last), sorted by provider id.
	 */
	readonly bare: ReadonlyMap<string, readonly (readonly Model<Api>[])[]>;
}

/**
 * Index the models of credentialed providers by the request ids clients may
 * send: `provider/id` names one model, a bare `id` every served model of that
 * id. Bare ids rank by provider priority (`providerOrder`, the
 * `modelProviderOrder` setting, ahead of the built-in native-before-mirror
 * order), then provider id — never catalog position, which every discovery
 * refresh reshuffles.
 */
export function indexModelsByRequestId(
	models: readonly Model<Api>[],
	providersWithCreds: ReadonlySet<string>,
	providerOrder?: readonly string[],
): GatewayModelIndex {
	const served = models.filter(model => providersWithCreds.has(model.provider));
	const priority = buildModelProviderPriorityRank(providerOrder);
	const rankOf = (model: Model<Api>): number => priority.get(model.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
	const qualified = new Map<string, Model<Api>>();
	const byId = new Map<string, Model<Api>[]>();
	for (const model of served) {
		qualified.set(`${model.provider}/${model.id}`, model);
		const sameId = byId.get(model.id);
		if (sameId) sameId.push(model);
		else byId.set(model.id, [model]);
	}
	const bare = new Map<string, Model<Api>[][]>();
	for (const [id, candidates] of byId) {
		candidates.sort((a, b) => rankOf(a) - rankOf(b) || a.provider.localeCompare(b.provider));
		const tiers: Model<Api>[][] = [];
		let tierRank: number | undefined;
		for (const model of candidates) {
			const rank = rankOf(model);
			if (rank === tierRank) tiers[tiers.length - 1].push(model);
			else tiers.push([model]);
			tierRank = rank;
		}
		bare.set(id, tiers);
	}
	return { models: served, qualified, bare };
}

/**
 * Resolve a client-requested model id: the exact `provider/id`, else the bare
 * `id`'s best candidate — the first priority tier `options.accepts` admits any
 * model from, preferring one on the route's `options.api` within it — else an
 * OpenRouter routing-variant selector the catalog does not list
 * (`openrouter/<id>:floor`, `:nitro`, …), cloned from its base model under the
 * requested id so the suffix reaches OpenRouter — the same selectors `--model`
 * accepts. A refused `provider/id` resolves to nothing.
 *
 * With `settings`, an id that is no served `provider/id` but a role selector
 * (`@smol`, as `--model` accepts) resolves to the first served candidate of the
 * role's chain that `options.accepts` admits, in {@link resolveRoleChain} order:
 * the `modelRoles` value, then `retry.fallbackChains[role]`, else the role's
 * built-in priority list. Roles are read per call; a thinking suffix (on the
 * selector or in the configuration) only sets a level, which the resolved
 * model does not carry — clients send their own effort.
 */
export function resolveGatewayModel(
	id: string,
	index: GatewayModelIndex,
	options?: ModelResolveOptions,
	settings?: Settings,
): Model<Api> | undefined {
	const accepts = options?.accepts ?? (() => true);
	const exact = index.qualified.get(id);
	if (exact) return accepts(exact) ? exact : undefined;
	const role = settings ? resolveExplicitModelRole(id, settings) : undefined;
	if (settings && role) {
		return resolveRoleChain(role, settings, index.models).find(({ model }) => accepts(model))?.model;
	}
	for (const tier of index.bare.get(id) ?? []) {
		const admitted = tier.filter(accepts);
		if (admitted.length > 0) return admitted.find(model => model.api === options?.api) ?? admitted[0];
	}
	const prefix = "openrouter/";
	if (!id.startsWith(prefix)) return undefined;
	const variant = resolveProviderModelReference("openrouter", id.slice(prefix.length), index.models);
	return variant && accepts(variant) ? variant : undefined;
}

/**
 * Identity of every stored account the served catalog depends on. OAuth token
 * refreshes and rate-limit blocks from other processes commit to the shared
 * store constantly but leave this unchanged; adding, removing, disabling or
 * replacing an account, or swapping an API key, changes it. Key material is
 * reduced to a hash and never leaves this process.
 */
export function credentialAccountFingerprint(storage: AuthStorage): string {
	return storage.credentials
		.list()
		.map(({ id, provider, credential }) => {
			const identity =
				credential.type === "api_key"
					? Bun.hash(credential.key).toString(16)
					: [
							credential.accountId,
							credential.email,
							credential.orgId,
							credential.enterpriseUrl,
							credential.projectId,
							credential.apiEndpoint,
							credential.region,
						].join("\u0000");
			return `${provider}\u0000${id}\u0000${credential.type}\u0000${identity}`;
		})
		.sort()
		.join("\n");
}

/**
 * Serialize catalog rebuilds so `registry.refresh()` passes never overlap,
 * while guaranteeing a forced rebuild requested mid-flight runs a forced pass
 * afterward. Without the follow-up pass a credential change arriving during a
 * weaker cached rebuild would piggyback on it and miss an account-scoped
 * catalog change. Non-forced requests during an in-flight rebuild simply
 * coalesce onto it. Returns `rebuild(force?)`; its promise resolves once the
 * catalog reflects that call's requirement.
 */
export function createSerializedRebuilder(run: (force: boolean) => Promise<void>): (force?: boolean) => Promise<void> {
	let inFlight: Promise<void> | null = null;
	let forcedQueued = false;
	const rebuild = (force = false): Promise<void> => {
		if (inFlight) {
			if (force) forcedQueued = true;
			return inFlight;
		}
		inFlight = (async () => {
			try {
				await run(force);
				while (forcedQueued) {
					forcedQueued = false;
					await run(true);
				}
			} finally {
				inFlight = null;
				forcedQueued = false;
			}
		})();
		return inFlight;
	};
	return rebuild;
}

async function createBrokerCredentialSource(
	brokerConfig: AuthBrokerClientConfig,
	credentialBalancing: CredentialBalancing,
): Promise<AuthGatewayCredentialSource> {
	const { storage, settings } = await openGatewayAuthStorage(brokerConfig, credentialBalancing);
	await storage.credentials.reload();
	return {
		kind: "broker",
		url: brokerConfig.url,
		storage,
		credentialCount: storage.credentials.snapshot().credentials.length,
		settings,
	};
}

async function createLocalCredentialSource(
	credentialBalancing: CredentialBalancing,
): Promise<AuthGatewayCredentialSource> {
	const dbPath = getAgentDbPath();
	const storage = await AuthStorage.create(dbPath, {
		configValueResolver: resolveConfigValue,
		sourceLabel: `local ${dbPath}`,
		credentialBalancing,
	});
	await storage.credentials.reload();
	return {
		kind: "local",
		dbPath,
		storage,
		credentialCount: storage.credentials.snapshot().credentials.length,
		settings: await resolveEffectiveSettings(),
	};
}

async function resolveGatewayCredentialSource(
	flags: AuthGatewayCommandArgs["flags"],
): Promise<AuthGatewayCredentialSource> {
	const credentialBalancing = flags.balance ?? "even";
	if (!flags.local) {
		const brokerConfig = await resolveAuthBrokerConfig();
		if (brokerConfig) return createBrokerCredentialSource(brokerConfig, credentialBalancing);
	}
	return createLocalCredentialSource(credentialBalancing);
}

interface GatewayServedModels {
	index: GatewayModelIndex;
	/** `/v1/models` listing: every served model plus the alias clones. */
	listModels: Model<Api>[];
}
interface BuildGatewayModelIndexOptions {
	includeAliases?: boolean;
	/** Registry to index; a fresh {@link createSourceModelRegistry} one when omitted. */
	registry?: ModelRegistry;
	/**
	 * Discovery strategy for the registry pass that precedes indexing. `serve`
	 * rebuilds pass `online-if-uncached` periodically and `online` when
	 * credentials changed, so an account added to an already-cached provider is
	 * not missed for a cache TTL.
	 */
	refresh?: "online" | "online-if-uncached";
}

function qualifiedModelId(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

function modelIdEntries(model: Model<Api>): string[] {
	return [qualifiedModelId(model), model.id];
}

function cloneAliasModel(alias: string, target: Model<Api>): Model<Api> {
	return { ...target, id: alias };
}
function aliasShortId(alias: string): string | undefined {
	const slashIndex = alias.indexOf("/");
	if (slashIndex <= 0 || slashIndex === alias.length - 1) return undefined;
	return alias.slice(slashIndex + 1);
}

function setAliasResolution(
	qualified: Map<string, Model<Api>>,
	bare: Map<string, readonly (readonly Model<Api>[])[]>,
	alias: string,
	entry: string,
	target: Model<Api>,
	isQualified: boolean,
): void {
	const existing = isQualified ? qualified.get(entry) : bare.get(entry)?.[0]?.[0];
	if (existing && existing !== target) {
		throw new Error(
			`auth-gateway model alias "${alias}" short id "${entry}" collides with existing model ${qualifiedModelId(existing)}`,
		);
	}
	if (isQualified) qualified.set(entry, target);
	else bare.set(entry, [[target]]);
}

function assertAliasCapabilities(
	alias: string,
	targetName: string,
	aliasModel: Model<Api> | undefined,
	target: Model<Api>,
): void {
	if (!aliasModel?.input) return;
	const targetInputs = new Set(target.input ?? []);
	const missingInputs = aliasModel.input.filter(input => !targetInputs.has(input));
	if (missingInputs.length === 0) return;
	throw new Error(
		`auth-gateway model alias "${alias}" target "${targetName}" is missing input capabilities: ${missingInputs.join(", ")}`,
	);
}

function loadAuthGatewayModelAliases(): Record<string, string> {
	const result = ModelsConfigFile.relocate().tryLoad();
	if (result.status === "error") throw result.error;
	return result.value?.authGateway?.modelAliases ?? {};
}

/** Broker sources serve broker metadata only ({@link createGatewayModelRegistry}); local ones honour `models.yml`. */
function createSourceModelRegistry(source: AuthGatewayCredentialSource): ModelRegistry {
	return source.kind === "broker"
		? createGatewayModelRegistry(source.storage, source.settings)
		: new ModelRegistry(source.storage);
}

async function buildGatewayModelIndex(
	source: AuthGatewayCredentialSource,
	options: BuildGatewayModelIndexOptions = {},
): Promise<GatewayServedModels> {
	const storage = source.storage;
	const registry = options.registry ?? createSourceModelRegistry(source);
	if (options.refresh) await registry.refresh(options.refresh);
	const allModelById = new Map<string, Model<Api>>();
	for (const model of registry.getAll()) {
		for (const entry of modelIdEntries(model)) {
			if (!allModelById.has(entry)) allModelById.set(entry, model);
		}
	}
	const models = source.kind === "broker" ? registry.getAll() : registry.getAvailable();
	const served: Model<Api>[] = [];
	// Local opt-outs apply to local credentials only; a broker source serves what the broker holds.
	const disabledProviders =
		source.kind === "broker" ? new Set<string>() : new Set(cfgDisabledProviders.get(source.settings));
	for (const model of models) {
		if (disabledProviders.has(model.provider)) continue;
		// Broker rows are the only auth a broker source serves; a local source also
		// honours config-override (models.yml), env, and runtime keys, so it asks the
		// key cascade instead of the stored-row set.
		if (
			source.kind === "broker"
				? !storage.credentials.has(model.provider)
				: storage.keys.source(model.provider) === undefined
		) {
			continue;
		}
		served.push(model);
	}
	const index = indexModelsByRequestId(
		served,
		new Set(served.map(model => model.provider)),
		cfgModelProviderOrder.get(source.settings),
	);
	const listModels = [...served];
	if (options.includeAliases === false) return { index, listModels };
	const qualified = new Map(index.qualified);
	const bare = new Map(index.bare);
	for (const [alias, targetName] of Object.entries(loadAuthGatewayModelAliases())) {
		const target = resolveGatewayModel(targetName, index);
		if (!target) {
			throw new Error(`auth-gateway model alias "${alias}" target "${targetName}" is not available`);
		}
		assertAliasCapabilities(alias, targetName, allModelById.get(alias), target);
		const [qualifiedEntry, bareEntry] = modelIdEntries(cloneAliasModel(alias, target));
		setAliasResolution(qualified, bare, alias, qualifiedEntry, target, true);
		setAliasResolution(qualified, bare, alias, bareEntry, target, false);
		const shortId = aliasShortId(alias);
		if (shortId) setAliasResolution(qualified, bare, alias, shortId, target, false);
		listModels.push(cloneAliasModel(alias, target));
	}
	return { index: { models: index.models, qualified, bare }, listModels };
}

function describeSource(source: AuthGatewayCredentialSource): string {
	return source.kind === "broker" ? `broker ${source.url}` : `local ${source.dbPath}`;
}

async function runServeDaemon(flags: AuthGatewayCommandArgs["flags"], bind: string): Promise<void> {
	const url = healthUrlForBind(bind);
	const pidFile = getDaemonPidFilePath();
	const stateFile = getDaemonStateFilePath();
	const logFile = getDaemonLogFilePath();
	await fs.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
	await fs.appendFile(logFile, `[${new Date().toISOString()}] starting auth-gateway daemon at ${url}\n`);
	const cmd = daemonChildCommand(flags, bind);
	const child = Bun.spawn(cmd, {
		cwd: process.cwd(),
		env: cleanEnvWithDaemonLog(logFile),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	if (child.pid === undefined) throw new Error("auth-gateway daemon did not expose a process id");
	child.unref();
	await fs.writeFile(pidFile, `${child.pid}\n`, { mode: 0o600 });
	try {
		await fs.chmod(pidFile, 0o600);
	} catch {
		// Best-effort (e.g. Windows).
	}
	const state = {
		pid: child.pid,
		url,
		bind,
		logFile,
		pidFile,
		startedAt: new Date().toISOString(),
	};
	await fs.writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	try {
		await fs.chmod(stateFile, 0o600);
	} catch {
		// Best-effort (e.g. Windows).
	}
	await waitForDaemonReady(url);
	process.stdout.write(`auth-gateway daemon started\n`);
	process.stdout.write(`url: ${url}\n`);
	process.stdout.write(`pid: ${child.pid}\n`);
	process.stdout.write(`pid file: ${pidFile}\n`);
	process.stdout.write(`log file: ${logFile}\n`);
}

async function runServe(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const bind = flags.bind ?? DEFAULT_AUTH_GATEWAY_BIND;
	if (flags.clients !== undefined && flags.noAuth) {
		throw new Error("`--clients` needs bearer auth; drop `--no-auth`.");
	}
	if (flags.daemon) {
		await runServeDaemon(flags, bind);
		return;
	}
	if (flags.verbose) setLoggerTransports({ console: true, file: true });
	const gatewayToken = flags.noAuth ? null : await ensureTokenFile(getTokenFilePath());
	// Read before touching the credential source, so a bad file fails the command at once.
	const clientsPath = flags.clients === undefined ? undefined : path.resolve(flags.clients);
	let clientsText: string | undefined;
	let clients: AuthGatewayClient[] | undefined;
	if (clientsPath !== undefined) {
		try {
			clientsText = await Bun.file(clientsPath).text();
			clients = parseAuthGatewayClients(clientsText);
		} catch (error) {
			throw new Error(
				`Cannot load --clients ${clientsPath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const source = await resolveGatewayCredentialSource(flags);
	const { storage, settings } = source;
	// One registry for the whole `serve` run, so extension providers stay registered across rebuilds.
	let registry = createSourceModelRegistry(source);
	let modelIndex: GatewayServedModels;
	try {
		await loadGatewayExtensionProviders(registry, settings, flags);
		// Extension providers list their models only through a refresh.
		modelIndex = await buildGatewayModelIndex(source, {
			registry,
			refresh: registry.runtimeProviderSources.size > 0 ? "online-if-uncached" : undefined,
		});
	} catch (error) {
		// Each extension provider passed its trial, which holds no login. One can still break on the gateway's logins, while
		// it registers or on the models cached or listed for them.
		const registrations = Array.from(registry.runtimeProviderSources, ([name, sourceId]) => ({ name, sourceId }));
		if (registrations.length === 0) throw error;
		logger.warn("auth-gateway cannot build its catalog with the extension providers; serving without them", {
			providers: registrations.map(({ name, sourceId }) => `${name} (${sourceId})`),
			error: String(error),
		});
		registry.dispose();
		dropRegistrations(registrations, storage);
		registry = createSourceModelRegistry(source);
		modelIndex = await buildGatewayModelIndex(source, { registry });
	}
	if (modelIndex.listModels.length === 0) {
		storage.close();
		throw new Error(
			`No auth-gateway models available from ${describeSource(source)}. Add a provider API key or OAuth credential first.`,
		);
	}

	const handle = startAuthGateway({
		storage,
		bind,
		bearerTokens: gatewayToken ? [gatewayToken] : [],
		trustProxyHeaders: flags.trustProxyHeaders,
		version: VERSION,
		// `@role` ids read `modelRoles` / `retry.fallbackChains` from `settings` per request.
		resolveModel: (id, options) => resolveGatewayModel(id, modelIndex.index, options, source.settings),
		listModels: () => modelIndex.listModels,
		excludeProviders:
			source.kind === "broker" ? new Set<string>() : new Set(cfgDisabledProviders.get(source.settings)),
		clients,
	});
	writeServeOutput(`auth-gateway listening on ${handle.url}\n`);
	if (gatewayToken) {
		writeServeOutput(`bearer token: ${getTokenFilePath()} (chmod 0600)\n`);
	} else {
		writeServeOutput(`auth: disabled (--no-auth) — any client can call this gateway\n`);
	}
	writeServeOutput(`credential source: ${describeSource(source)}\n`);
	if (clientsPath !== undefined && clients !== undefined) {
		writeServeOutput(
			`client tokens: ${clients.length} from ${clientsPath} (re-read every ${CLIENTS_RELOAD_INTERVAL_MS / 1000}s)\n`,
		);
	}

	// `serve` is long-lived: rebuild the catalog periodically so models
	// discovered after boot (for providers we already hold credentials for)
	// become routable without a restart. A failed rebuild keeps serving the
	// previous catalog. `unref()` so the timer never keeps the process alive on
	// its own. Credential-triggered rebuilds force `online` discovery: an account
	// added to or removed from an already-authenticated provider (e.g. Codex,
	// whose discovery unions per-account catalogs) leaves that provider's model
	// cache fresh, so the default `online-if-uncached` pass would skip the fetch
	// and miss the change for up to a cache TTL. Periodic rebuilds stay cached.
	const rebuildCatalog = createSerializedRebuilder(async force => {
		modelIndex = await buildGatewayModelIndex(source, {
			registry,
			refresh: force ? "online" : "online-if-uncached",
		});
	});
	const catalogRefresh = setInterval(() => {
		void rebuildCatalog().catch(error => {
			logger.warn("auth-gateway catalog refresh failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}, CATALOG_REFRESH_INTERVAL_MS);
	catalogRefresh.unref();

	// Poll the credential store for changes made by another process (host
	// `login`/`logout`). `poll()` reloads the storage's credential view so
	// selection stops 401ing (or stops using a removed credential). Only an
	// account-set change forces the rebuild that refetches account-scoped
	// catalogs online and updates `/v1/models` and `resolveModel`: token
	// refreshes and rate-limit blocks from other agents land every few seconds
	// and must not trigger a provider discovery round each time. A failed
	// rebuild is not retried here; the periodic rebuild covers it. `unref()`
	// for the same reason as above.
	const servedAccountsKey = (): string =>
		`${credentialAccountFingerprint(storage)}\n${[...gatewayAccounts(storage, settings)].sort().join("\n")}`;
	let servedAccounts = servedAccountsKey();
	const credentialSync = setInterval(() => {
		void (async () => {
			try {
				await storage.credentials.poll();
				// The poll does not see a login that an extension's credential source lends or withdraws.
				const accounts = servedAccountsKey();
				if (accounts === servedAccounts) return;
				servedAccounts = accounts;
				await rebuildCatalog(true);
			} catch (error) {
				logger.warn("auth-gateway credential sync failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
	}, CREDENTIAL_SYNC_INTERVAL_MS);
	credentialSync.unref();

	// Re-read the clients file so adding, changing or revoking a client needs
	// no restart. `unref()` for the same reason as above.
	let clientsReload: NodeJS.Timeout | undefined;
	if (clientsPath !== undefined && clientsText !== undefined) {
		const reloadClients = createAuthGatewayClientsReloader(clientsPath, clientsText, handle.setClients);
		clientsReload = setInterval(() => void reloadClients(), CLIENTS_RELOAD_INTERVAL_MS);
		clientsReload.unref();
	}

	const stopped = Promise.withResolvers<void>();
	let shutdownStarted = false;
	const stop = async (signal: NodeJS.Signals): Promise<void> => {
		if (shutdownStarted) return;
		shutdownStarted = true;
		await writeServeOutput(`\nReceived ${signal}, shutting down...\n`);
		clearInterval(catalogRefresh);
		clearInterval(credentialSync);
		clearInterval(clientsReload);
		let closeError: unknown;
		try {
			await handle.close();
		} catch (error) {
			closeError = error;
		} finally {
			storage.close();
		}
		if (closeError) {
			stopped.reject(closeError);
		} else {
			stopped.resolve();
		}
	};
	await untilShutdownSignal(signal => void stop(signal), stopped.promise);
}

async function runStatus(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const token = await readTokenFile(getTokenFilePath());
	const tokenFile = getTokenFilePath();
	let source: AuthGatewayCredentialSource;
	try {
		source = await resolveGatewayCredentialSource(flags);
	} catch (error) {
		const brokerConfig = flags.local ? null : await resolveAuthBrokerConfig().catch(() => null);
		const message = error instanceof Error ? error.message : String(error);
		const status = {
			ready: false,
			reason: "credential_source_unavailable",
			tokenFile,
			tokenPresent: token !== null,
			broker: brokerConfig?.url ?? null,
			brokerConfigured: brokerConfig !== null,
			brokerAuthenticated: false,
			source: flags.local ? "local" : brokerConfig ? "broker" : "unknown",
			error: message,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			process.stdout.write(`${chalk.red("FAILED")} credential source unavailable: ${message}\n`);
			process.stdout.write(
				`token: ${status.tokenPresent ? chalk.green("present") : chalk.red("missing")} at ${status.tokenFile}\n`,
			);
		}
		process.exitCode = 1;
		return;
	}

	try {
		const tokenPresent = token !== null;
		const status = {
			ready: tokenPresent,
			reason: tokenPresent ? null : "token_missing",
			tokenFile,
			tokenPresent,
			broker: source.kind === "broker" ? source.url : null,
			brokerConfigured: source.kind === "broker",
			brokerAuthenticated: source.kind === "broker",
			source: source.kind,
			credentialSource: describeSource(source),
			credentialCount: source.credentialCount,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			const sourceLine = `${describeSource(source)} (${source.credentialCount} credential${
				source.credentialCount === 1 ? "" : "s"
			})`;
			process.stdout.write(`${tokenPresent ? chalk.green("ready") : chalk.yellow("not ready")} ${sourceLine}\n`);
			process.stdout.write(
				`token: ${tokenPresent ? chalk.green("present") : chalk.red("missing")} at ${status.tokenFile}\n`,
			);
			if (!tokenPresent) {
				process.stdout.write(
					`Run \`${APP_NAME} auth-gateway token\` or \`${APP_NAME} auth-gateway serve\` to create a bearer token.\n`,
				);
			}
		}
		if (!tokenPresent) process.exitCode = 1;
	} finally {
		source.storage.close();
	}
}

export async function runAuthGatewayCommand(cmd: AuthGatewayCommandArgs): Promise<void> {
	if (cmd.flags.daemon && cmd.action !== "serve") {
		throw new Error("`--daemon` is only supported with `auth-gateway serve`");
	}
	if (cmd.flags.verbose && cmd.action !== "serve") {
		throw new Error("`--verbose` is only supported with `auth-gateway serve`");
	}
	if (cmd.flags.verbose && cmd.flags.daemon) {
		throw new Error("`--verbose` cannot be combined with `--daemon`; tail the daemon log instead");
	}
	installDaemonProviderSlotBroker();
	switch (cmd.action) {
		case "serve":
			await runServe(cmd.flags);
			return;
		case "stdio":
			await runAuthGatewayStdio();
			return;
		case "token":
			await printTokenFile(getTokenFilePath(), cmd.flags);
			return;
		case "status":
			await runStatus(cmd.flags);
			return;
		case "check":
			await runCheck(cmd.flags);
			return;
		default: {
			const _exhaustive: never = cmd.action;
			throw new Error(`Unknown auth-gateway action: ${String(_exhaustive)}`);
		}
	}
}

/**
 * Provider API types that strict-mode chat probes intentionally skip:
 * - `bedrock-converse-stream` resolves credentials from the AWS env/profile, not the broker bearer.
 * - `google-vertex` uses Application Default Credentials; the broker bearer is not the right key.
 * - `cursor-agent` and `pi-native` (gateway forwarding) have transport quirks
 *   that make a bearer-only "ping" a poor signal.
 */
const STRICT_PROBE_SKIPPED_APIS: ReadonlySet<Api> = new Set<Api>([
	"bedrock-converse-stream",
	"google-vertex",
	"cursor-agent",
]);

/** Max chat models to try per credential before reporting failure. */
const STRICT_PROBE_MAX_CANDIDATES = 4;

/** Per-attempt deadline. Each candidate gets its own slice instead of sharing one budget. */
const STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS = 15_000;

/**
 * Overall per-credential budget passed to {@link AuthStorage.health.check}.
 * Big enough to walk every candidate at the per-attempt cap with a small
 * margin for refresh/network overhead.
 */
const STRICT_PROBE_OVERALL_TIMEOUT_MS = STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS * (STRICT_PROBE_MAX_CANDIDATES + 1);

/** Match upstream errors that mean "this model is gone, try a different one" so we walk the catalog instead of declaring the credential bad. */
const RETRYABLE_MODEL_ERROR_RE =
	/not[_ -]found|invalid[_ -]model|model[_ -]is[_ -]not[_ -]valid|no longer supported|deprecated|404|decommissioned/i;

/**
 * Rank bundled chat models for a provider in probe order: cheapest first, then
 * by id for determinism. Filters out non-bearer-auth APIs (Vertex/Bedrock),
 * pi-native transport (would loop through the gateway), and placeholder /
 * router entries with negative/missing cost.
 */
function pickProbeCandidates(provider: string): Model<Api>[] {
	const bundled = getBundledModels(provider as GeneratedProvider);
	if (bundled.length === 0) return [];
	const candidates = bundled.filter(model => {
		// Only chat models answer a chat-completion ping; judge/image/tts/stt
		// rows would fail the probe regardless of credential health.
		if (modelKind(model) !== "chat") return false;
		if (model.transport === "pi-native") return false;
		if (STRICT_PROBE_SKIPPED_APIS.has(model.api)) return false;
		if (!model.input.includes("text")) return false;
		const totalCost = (model.cost?.input ?? 0) + (model.cost?.output ?? 0);
		if (!Number.isFinite(totalCost) || totalCost < 0) return false;
		if (model.maxTokens !== null && model.maxTokens <= 0) return false;
		return true;
	});
	const price = (model: Model<Api>): number => {
		const { input, output } = getEffectiveTokenCost(model.cost);
		return input + output;
	};
	candidates.sort((a, b) => price(a) - price(b) || a.id.localeCompare(b.id));
	return candidates;
}

/**
 * Compose the apiKey bytes a provider's chat endpoint expects, given a
 * post-refresh probe credential. A key the provider's `getApiKey` hook built
 * is sent as-is; otherwise mirrors `getOAuthApiKey` for the providers that
 * require a structured blob, or returns the raw access token / API key.
 */
function composeProbeApiKey(provider: string, credential: CompletionProbeInput["credential"]): string {
	if (credential.type === "api_key") return credential.apiKey;
	if (credential.apiKey !== undefined) return credential.apiKey;
	// Structured providers expect a JSON credential blob (`{ token, projectId, … }`) rather than the raw token.
	if (authPolicyFor(provider)?.apiKeyFormat !== "structured") return credential.accessToken;
	return JSON.stringify({
		token: credential.accessToken,
		enterpriseUrl: credential.enterpriseUrl,
		projectId: credential.projectId,
		refreshToken: credential.refreshToken,
		expiresAt: credential.expiresAt,
		email: credential.email,
		accountId: credential.accountId,
	});
}

async function probeOneModel(
	model: Model<Api>,
	apiKey: string,
	outerSignal: AbortSignal,
	oauthIdentity?: OAuthRequestIdentity,
): Promise<CredentialCompletionResult> {
	const start = Date.now();
	const attemptTimeoutSignal = AbortSignal.timeout(STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS);
	const attemptSignal = AbortSignal.any([outerSignal, attemptTimeoutSignal]);
	// `systemPrompt` is mandatory for some providers (Codex 400s "Instructions
	// are required" without it). `disableReasoning` is intentionally NOT set:
	// providers like Fireworks reject the "none" effort it maps to, and we'd
	// rather burn 16 reasoning tokens than misdiagnose a healthy credential.
	const response = await completeSimple(
		model,
		{
			systemPrompt: ["Connectivity check. Reply with the single word 'pong'."],
			messages: [{ role: "user", content: "ping", timestamp: start }],
		},
		{
			apiKey,
			oauthIdentity,
			maxTokens: 32,
			signal: attemptSignal,
			oneOff: true,
		},
	);
	const latencyMs = Date.now() - start;
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return {
			ok: false,
			reason: response.errorMessage ?? `chat probe ended with stopReason=${response.stopReason}`,
			modelId: model.id,
			latencyMs,
		};
	}
	return { ok: true, modelId: model.id, latencyMs };
}

/**
 * Build the {@link CompletionProbe} consumed by
 * {@link AuthStorage.health.check} in `--strict` mode. Walks the cheapest
 * candidates per provider, retrying on "model not found / invalid model"
 * errors so a stale catalog entry doesn't masquerade as a bad credential.
 * Stops as soon as one model returns a successful response (the credential
 * authenticated against at least one model in the catalog).
 */
export function createStrictCompletionProbe(): CompletionProbe {
	return async (input: CompletionProbeInput): Promise<CredentialCompletionResult> => {
		const candidates = pickProbeCandidates(input.provider).slice(0, STRICT_PROBE_MAX_CANDIDATES);
		if (candidates.length === 0) {
			return { ok: null, reason: `no bearer-compatible probe model bundled for provider ${input.provider}` };
		}
		const apiKey = composeProbeApiKey(input.provider, input.credential);
		const oauthIdentity = input.credential.type === "oauth" ? { accountId: input.credential.accountId } : undefined;
		let lastFailure: CredentialCompletionResult | undefined;
		for (const model of candidates) {
			if (input.signal.aborted) {
				return {
					ok: false,
					reason: "aborted",
					modelId: model.id,
				};
			}
			const result = await probeOneModel(model, apiKey, input.signal, oauthIdentity);
			if (result.ok === true) return result;
			lastFailure = result;
			if (!RETRYABLE_MODEL_ERROR_RE.test(result.reason ?? "")) {
				// Non-model error (401, 403, 5xx, network) — the credential is the
				// issue, not the catalog. Stop walking.
				return result;
			}
		}
		return (
			lastFailure ?? {
				ok: false,
				reason: `all ${candidates.length} probe models failed for provider ${input.provider}`,
			}
		);
	};
}

function formatCompletionStatus(completion: CredentialCompletionResult | undefined): string {
	if (!completion) return "";
	if (completion.ok === true) return chalk.green(" [chat: ok]");
	if (completion.ok === false) return chalk.red(" [chat: FAIL]");
	return chalk.yellow(" [chat: skip]");
}

const SYNTHETIC_LOCAL_CREDENTIAL_ID = 0;

async function appendResolvedLocalCredentialResults(
	source: AuthGatewayCredentialSource,
	results: CredentialHealthResult[],
	completionProbe: CompletionProbe | undefined,
): Promise<CredentialHealthResult[]> {
	if (source.kind !== "local") return results;
	const storage = source.storage;
	const providerNames = new Set(
		(await buildGatewayModelIndex(source, { includeAliases: false })).listModels.map(model => model.provider),
	);
	const extraResults: CredentialHealthResult[] = [];
	for (const provider of [...providerNames].sort()) {
		const origin = storage.keys.source(provider);
		// Ephemeral cascade legs (`--api-key`, models.yml override, env var) have no
		// stored row, so the pool-backed usage health probe cannot see them.
		if (origin?.kind !== "runtime" && origin?.kind !== "config" && origin?.kind !== "env") {
			continue;
		}
		const apiKey = await storage.keys.get(provider);
		const result: CredentialHealthResult = {
			id: SYNTHETIC_LOCAL_CREDENTIAL_ID,
			provider,
			type: "api_key",
			ok: null,
			reason: `${origin.kind} credential is not stored; usage health is unavailable`,
		};
		if (completionProbe && apiKey) {
			result.completion = await completionProbe({
				provider: provider as Provider,
				credentialId: SYNTHETIC_LOCAL_CREDENTIAL_ID,
				credential: { type: "api_key", apiKey },
				signal: AbortSignal.timeout(STRICT_PROBE_OVERALL_TIMEOUT_MS),
			});
		}
		extraResults.push(result);
	}
	return [...extraResults, ...results];
}

/**
 * `ompx auth-gateway check` — probe each selected-source credential and print
 * per-credential auth health. Use this when the gateway is returning 401s and
 * you need to find which local or broker row is bad. The aggregate `/v1/usage`
 * endpoint silently drops failed credentials, so a dedicated diagnostic is the
 * only way to see which credentials failed.
 *
 * Strict mode (`--strict`) additionally exercises each credential against a
 * cheap chat model from its provider's bundled catalog. This catches the case
 * where the usage endpoint reports 200 but the chat endpoint 401s the same
 * bearer (revoked OAuth scope, mislabeled provider row, etc).
 */
async function runCheck(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const source = await resolveGatewayCredentialSource(flags);
	const storage = source.storage;
	try {
		const completionProbe = flags.strict ? createStrictCompletionProbe() : undefined;
		const storedResults = await storage.health.check({
			excludeProviders: new Set(cfgDisabledProviders.get(source.settings)),
			...(completionProbe ? { completionProbe, completionTimeoutMs: STRICT_PROBE_OVERALL_TIMEOUT_MS } : {}),
		});
		const results = await appendResolvedLocalCredentialResults(source, storedResults, completionProbe);

		if (flags.json) {
			process.stdout.write(
				`${JSON.stringify(
					{
						broker: source.kind === "broker" ? source.url : null,
						source: source.kind,
						credentialSource: describeSource(source),
						strict: flags.strict === true,
						credentials: results,
					},
					null,
					2,
				)}\n`,
			);
		} else {
			const grouped = new Map<string, typeof results>();
			for (const row of results) {
				const list = grouped.get(row.provider) ?? [];
				list.push(row);
				grouped.set(row.provider, list);
			}
			const providers = [...grouped.keys()].sort();
			process.stdout.write(`${describeSource(source)}${flags.strict ? chalk.dim(" [strict]") : ""}\n`);
			for (const provider of providers) {
				const rows = grouped.get(provider) ?? [];
				process.stdout.write(`\n${chalk.bold(provider)} (${rows.length})\n`);
				for (const row of rows) {
					const status =
						row.ok === true
							? chalk.green("ok      ")
							: row.ok === false
								? chalk.red("FAIL    ")
								: chalk.yellow("unknown ");
					const base =
						row.email ?? row.accountId ?? (row.type === "api_key" ? "(api key)" : "(no identity on credential)");
					// Two subscriptions (orgs) can share one email — without the org a
					// failed row can't say which subscription needs re-login.
					const org = row.orgName ?? row.orgId;
					const identity = org && org !== base ? `${base} (${org})` : base;
					const remote = row.remoteRefresh ? chalk.dim(" [remote-refresh]") : "";
					const reasonParts: string[] = [];
					if (row.reason) reasonParts.push(row.reason);
					if (row.completion?.reason) reasonParts.push(`chat: ${row.completion.reason}`);
					const reason = reasonParts.length > 0 ? chalk.dim(` — ${reasonParts.join("; ")}`) : "";
					const chat = formatCompletionStatus(row.completion);
					process.stdout.write(
						`  ${status}${chat} id=${row.id.toString().padStart(3)} ${row.type.padEnd(7)} ${identity}${remote}${reason}\n`,
					);
				}
			}
			const failed = results.filter(row => row.ok === false).length;
			const unverifiable = results.filter(row => row.ok === null).length;
			const passing = results.filter(row => row.ok === true).length;
			const chatFailed = flags.strict ? results.filter(row => row.completion?.ok === false).length : 0;
			const summaryParts = [
				chalk.green(`${passing} ok`),
				chalk.red(`${failed} failed`),
				chalk.yellow(`${unverifiable} unverifiable`),
			];
			if (flags.strict) summaryParts.push(chalk.red(`${chatFailed} chat-failed`));
			summaryParts.push(`${results.length} total`);
			process.stdout.write(`\n${summaryParts.join(", ")}\n`);
			if (failed > 0 || chatFailed > 0) process.exitCode = 1;
		}
	} finally {
		storage.close();
	}
}

export { ACTIONS as AUTH_GATEWAY_ACTIONS };

/**
 * Contract: sessions pointed at a shared `mnemopi-embed-server` embed through
 * it without opening a local embed unit, fall back to their local unit when the
 * server is unreachable, and the server rejects malformed requests before they
 * reach the model. A stub daemon serves fake embed units (fastembed stays out);
 * the HTTP hop is real.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Server } from "bun";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import type {
	DaemonClient,
	DaemonTunnel,
	OpenRequest,
	OpenResult,
	UnitSnapshot,
} from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { MnemopiEmbedClient, mnemopiEmbedUnitKey } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import type {
	MnemopiEmbedWorkerInbound,
	MnemopiEmbedWorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/mnemopi/embed-protocol";
import { startMnemopiEmbedServer } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-http-server";

const MODEL = "fast-bge-base-en-v1.5";
const CLIENT_CACHE_DIR = "/client/cache";
const SERVER_MARK = 1;
const LOCAL_MARK = 0;
const LOCAL_UNIT_KEY = mnemopiEmbedUnitKey(MODEL, CLIENT_CACHE_DIR);

function unitSnapshot(request: OpenRequest): UnitSnapshot {
	return {
		id: `unit-${request.key}`,
		kind: request.kind,
		scope: request.scope,
		key: request.key,
		label: request.label ?? request.key,
		generation: "g1",
		state: "running",
		pids: [4242],
		createdAt: 0,
		startedAt: 0,
		restartCount: 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 3_000, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
	};
}

/** Tunnel to a fake embed worker whose vectors are `[text.length, marker]`, so tests can tell who embedded. */
class FakeEmbedTunnel implements DaemonTunnel {
	readonly #encoder = new TextEncoder();
	#onData: ((chunk: Uint8Array) => void) | undefined;

	constructor(
		readonly unit: UnitSnapshot,
		readonly marker: number,
	) {}

	send(data: string | Uint8Array): boolean {
		const text = typeof data === "string" ? data : new TextDecoder().decode(data);
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line) as MnemopiEmbedWorkerInbound;
			queueMicrotask(() => this.#reply(message));
		}
		return true;
	}

	#reply(message: MnemopiEmbedWorkerInbound): void {
		let reply: MnemopiEmbedWorkerOutbound | undefined;
		if (message.type === "init") reply = { type: "ready", id: message.id };
		else if (message.type === "embed") {
			reply = {
				type: "vectors",
				id: message.id,
				vectors: message.texts.map(text => [text.length, this.marker]),
			};
		}
		if (reply) this.#onData?.(this.#encoder.encode(`${JSON.stringify(reply)}\n`));
	}

	async drained(): Promise<void> {}
	start(onData: (chunk: Uint8Array) => void): void {
		this.#onData = onData;
	}
	close(): void {
		this.#onData = undefined;
	}
	ref(): void {}
	unref(): void {}
}

/** In-memory daemon serving embed units: the unit at `LOCAL_UNIT_KEY` marks `LOCAL_MARK`, any other the server's. */
class StubEmbedDaemon implements DaemonClient {
	readonly welcome = { v: 1, daemon: { pid: 1, build: "test", startedAt: 0 }, caps: {} };
	readonly opens: OpenRequest[] = [];
	readonly #units = new Map<string, UnitSnapshot>();

	/** Units opened for the session's local fallback (the server's own opens are not counted). */
	get localOpens(): number {
		return this.opens.filter(request => request.key === LOCAL_UNIT_KEY).length;
	}

	async open(request: OpenRequest): Promise<OpenResult> {
		this.opens.push(request);
		const unit = unitSnapshot(request);
		this.#units.set(unit.id, unit);
		return { unit, lease: `lease-${this.opens.length}`, created: true };
	}

	async attach(ref: Parameters<DaemonClient["attach"]>[0]): Promise<DaemonTunnel> {
		const unit = typeof ref === "string" ? this.#units.get(ref) : undefined;
		if (!unit) throw new Error(`unknown unit ${JSON.stringify(ref)}`);
		return new FakeEmbedTunnel(unit, unit.key === LOCAL_UNIT_KEY ? LOCAL_MARK : SERVER_MARK);
	}

	async release(): Promise<void> {}
	onReconnect(): () => void {
		return () => {};
	}
	request(): Promise<never> {
		throw new Error("not served");
	}
	call<T>(): Promise<T> {
		throw new Error("not served");
	}
	onCompletion(): () => void {
		return () => {};
	}
	onNotify(): () => void {
		return () => {};
	}
	onUnit(): () => void {
		return () => {};
	}
	close(): void {}
}

let daemon: StubEmbedDaemon;
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
	daemon = new StubEmbedDaemon();
	spies.push(spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon));
});

async function embedAll(client: MnemopiEmbedClient, texts: string[]): Promise<number[][]> {
	const model = await client.initialize(MODEL, CLIENT_CACHE_DIR);
	expect(model).not.toBeNull();
	const rows: number[][] = [];
	for await (const batch of model!.embed(texts, 8)) rows.push(...batch.map(row => Array.from(row)));
	return rows;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	for (const spy of spies.splice(0)) spy.mockRestore();
});

function startServer(): Server<undefined> {
	const serverClient = new MnemopiEmbedClient();
	const server = startMnemopiEmbedServer({ hostname: "127.0.0.1", port: 0, client: serverClient });
	cleanups.push(async () => {
		await server.stop(true);
		await serverClient.terminate();
	});
	return server;
}

function sessionClient(serverUrl: string): MnemopiEmbedClient {
	const client = new MnemopiEmbedClient();
	client.setServerUrl(serverUrl);
	cleanups.push(() => client.terminate());
	return client;
}

describe("shared mnemopi embed server", () => {
	it("embeds through the server without opening a local embed unit", async () => {
		const server = startServer();
		const client = sessionClient(server.url.href);

		expect(await embedAll(client, ["ab", "abcd"])).toEqual([
			[2, SERVER_MARK],
			[4, SERVER_MARK],
		]);
		expect(daemon.localOpens).toBe(0);
	});

	it("falls back to the local embed unit when the server is unreachable", async () => {
		const server = startServer();
		const url = server.url.href;
		await server.stop(true);
		const client = sessionClient(url);

		expect(await embedAll(client, ["abc"])).toEqual([[3, LOCAL_MARK]]);
		expect(daemon.localOpens).toBe(1);
	});

	it("rejects a model id that is not a fastembed id", async () => {
		const server = startServer();
		const response = await fetch(new URL("/v1/embed", server.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "../../etc", texts: ["x"] }),
		});
		expect(response.status).toBe(400);
	});
});

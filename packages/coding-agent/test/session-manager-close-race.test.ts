/**
 * Regression for the "Writer closed" race: a synchronous `appendMessage()` landing while `close()` awaits the
 * persist writer's inner close used to hit the cached, closing writer, stash `Error("Writer closed")` as the
 * persist error, and rethrow it from the next `flush()`/append. Mid-close writers must route to the cold path.
 * Each writer `close()` parks on a gate here so the race window is deterministic.
 */
import { describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

class CloseHoldingStorage extends MemorySessionStorage {
	readonly closeGates: Array<PromiseWithResolvers<void>> = [];

	override openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }) {
		const inner = super.openWriter(path, options);
		const gates = this.closeGates;
		const writer: SessionStorageWriter = {
			append: line => inner.append(line),
			flush: () => inner.flush(),
			isOpen: () => inner.isOpen(),
			getError: () => inner.getError(),
			async close() {
				const gate = Promise.withResolvers<void>();
				gates.push(gate);
				await gate.promise;
				return inner.close();
			},
		};
		return writer;
	}
}

class OneShotBadFdStorage implements SessionStorage {
	readonly #inner = new MemorySessionStorage();
	#failNextSyncWritePath: string | undefined;

	failNextSyncWrite(path: string): void {
		this.#failNextSyncWritePath = path;
	}

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		const inner = this.#inner.openWriter(path, options);
		return {
			append: line => {
				if (this.#failNextSyncWritePath === path) {
					this.#failNextSyncWritePath = undefined;
					const err = new Error("EBADF: bad file descriptor, write");
					(err as Error & { code?: string }).code = "EBADF";
					throw err;
				}
				return inner.append(line);
			},
			flush: () => inner.flush(),
			isOpen: () => inner.isOpen(),
			close: () => inner.close(),
			getError: () => inner.getError(),
		};
	}

	ensureDirSync(dir: string): void {
		this.#inner.ensureDirSync(dir);
	}
	existsSync(p: string): boolean {
		return this.#inner.existsSync(p);
	}
	writeTextSync(p: string, content: string): void {
		this.#inner.writeTextSync(p, content);
	}
	updateSessionTitle(p: string, title: SessionTitleUpdate): Promise<void> {
		return this.#inner.updateSessionTitle(p, title);
	}
	statSync(p: string) {
		return this.#inner.statSync(p);
	}
	listFilesSync(dir: string, pattern: string): string[] {
		return this.#inner.listFilesSync(dir, pattern);
	}
	exists(p: string): Promise<boolean> {
		return this.#inner.exists(p);
	}
	readText(p: string): Promise<string> {
		return this.#inner.readText(p);
	}
	readTextSlices(p: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		return this.#inner.readTextSlices(p, prefixBytes, suffixBytes);
	}
	writeText(p: string, content: string): Promise<void> {
		return this.#inner.writeText(p, content);
	}
	writeTextAtomic(p: string, content: string): Promise<void> {
		return this.#inner.writeTextAtomic(p, content);
	}
	rename(p: string, nextPath: string): Promise<void> {
		return this.#inner.rename(p, nextPath);
	}
	unlink(p: string): Promise<void> {
		return this.#inner.unlink(p);
	}
	deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		return this.#inner.deleteSessionWithArtifacts(sessionPath);
	}
	drain(): Promise<void> {
		return this.#inner.drain();
	}
}

/** Drive microtasks while releasing every parked close until `promise` settles. */
async function settle<T>(promise: Promise<T>, storage: CloseHoldingStorage): Promise<T> {
	let settled = false;
	const tracked = promise.finally(() => {
		settled = true;
	});
	for (let i = 0; i < 1000 && !settled; i++) {
		storage.closeGates.shift()?.resolve();
		await Promise.resolve();
	}
	if (!settled) throw new Error("settle() did not converge — promise stayed pending");
	return tracked;
}

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });

describe("SessionManager close/appendMessage race", () => {
	it("appendMessage during in-flight close() does not stash a persistError", async () => {
		const storage = new CloseHoldingStorage();
		const sm = SessionManager.create("/cwd", "/sessions", storage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

		// The first assistant append activates persistence via the cold rewrite; the next one caches the hot writer.
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await settle(sm.flush(), storage);
		sm.appendMessage(user("prime"));
		await settle(sm.flush(), storage);

		const closePromise = sm.close();
		for (let i = 0; i < 200 && storage.closeGates.length === 0; i++) await Promise.resolve();
		expect(storage.closeGates.length).toBeGreaterThan(0);

		sm.appendMessage(user("during-close"));
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		expect(await storage.readText(sessionFile)).toContain('"content":"during-close"');

		await settle(closePromise, storage);
		await expect(settle(sm.flush(), storage)).resolves.toBeUndefined();
		sm.appendMessage(user("after-close"));
		await expect(settle(sm.flush(), storage)).resolves.toBeUndefined();
	});

	it("recovers a hot session append after the cached file descriptor returns EBADF", async () => {
		const storage = new OneShotBadFdStorage();
		const sm = SessionManager.create("/cwd", "/sessions", storage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");

		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await sm.flush();

		sm.appendMessage({ role: "user", content: "prime", timestamp: Date.now() });
		await sm.flush();

		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persistent session file");
		storage.failNextSyncWrite(sessionFile);

		expect(() => {
			sm.appendMessage({ role: "user", content: "after-ebadf", timestamp: Date.now() });
		}).not.toThrow();

		await expect(sm.flush()).resolves.toBeUndefined();
		const persisted = await storage.readText(sessionFile);
		expect(persisted).toContain("after-ebadf");

		sm.appendMessage({ role: "user", content: "still-healthy", timestamp: Date.now() });
		await expect(sm.flush()).resolves.toBeUndefined();
		const persistedAfterRecovery = await storage.readText(sessionFile);
		expect(persistedAfterRecovery).toContain("still-healthy");
	});
});

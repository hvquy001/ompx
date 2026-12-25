import { describe, expect, it } from "bun:test";
import {
	applyStealthPatches,
	buildStealthInjectionScriptForTest,
	STEALTH_SCRIPTS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Browser, CDPSession, Page, Target } from "puppeteer-core";

type SentCommand = {
	method: string;
	params?: Record<string, unknown>;
};

class FakeSession {
	readonly commands: SentCommand[] = [];
	detached = false;
	readonly #delayMs: number;
	readonly #sendBlocker: Promise<void> | undefined;

	constructor(delayMs = 0, sendBlocker?: Promise<void>) {
		this.#delayMs = delayMs;
		this.#sendBlocker = sendBlocker;
	}

	async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
		this.commands.push({ method, params });
		if (this.#sendBlocker) await this.#sendBlocker;
		if (this.#delayMs > 0) await Bun.sleep(this.#delayMs);
		return {};
	}

	async detach(): Promise<void> {
		this.detached = true;
	}

	on(): void {}

	connection(): { session: () => null } {
		return { session: () => null };
	}
}

class FakeTarget {
	readonly session: FakeSession;
	createCalls = 0;
	readonly #type: string;

	constructor(type: string, delayMs = 0, sendBlocker?: Promise<void>) {
		this.#type = type;
		this.session = new FakeSession(delayMs, sendBlocker);
	}

	type(): string {
		return this.#type;
	}

	async createCDPSession(): Promise<CDPSession> {
		this.createCalls++;
		return this.session as unknown as CDPSession;
	}
}

class FakeBrowser {
	readonly browserTarget = new FakeTarget("browser");
	readonly #targets: FakeTarget[];

	constructor(targets: FakeTarget[]) {
		this.#targets = targets;
	}

	target(): Target {
		return this.browserTarget as unknown as Target;
	}

	targets(): Target[] {
		return this.#targets as unknown as Target[];
	}
}

const override = {
	userAgent: "Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36",
	acceptLanguage: "en-US,en",
	platform: "Win32",
	userAgentMetadata: {
		brands: [{ brand: "Chromium", version: "142" }],
		fullVersion: "142.0.0.0",
		fullVersionList: [{ brand: "Chromium", version: "142.0.0.0" }],
		platform: "Windows",
		platformVersion: "10.0.0",
		architecture: "x86",
		bitness: "64",
		model: "",
		mobile: false,
	},
};

/**
 * Runs the target-wide user-agent setup through its public entry point. An empty `stealthScripts` list
 * with a settled `locale` skips the page probe and the bootstrap, so only the per-target override path executes.
 */
async function configureTargets(browser: FakeBrowser): Promise<void> {
	await applyStealthPatches(browser as unknown as Browser, {} as unknown as Page, {
		browserSession: null,
		override,
		stealthScripts: [],
		locale: null,
	});
}

describe("browser stealth bootstrap", () => {
	it("uses documentElement as the iframe container when document.head is unavailable", () => {
		type NativeWindow = Pick<
			typeof globalThis,
			| "Function"
			| "Object"
			| "setTimeout"
			| "Math"
			| "Event"
			| "Promise"
			| "Blob"
			| "Proxy"
			| "Intl"
			| "Date"
			| "Reflect"
		>;
		type FakeContainer = {
			appendChild(node: FakeIframe): void;
			removeChild(node: FakeIframe): void;
		};
		type FakeIframe = {
			contentWindow: NativeWindow;
			parentNode: FakeContainer | null;
			style: { display?: string };
		};

		const appended: FakeIframe[] = [];
		const removed: FakeIframe[] = [];
		const documentElement: FakeContainer = {
			appendChild(node) {
				appended.push(node);
				node.parentNode = documentElement;
			},
			removeChild(node) {
				removed.push(node);
				node.parentNode = null;
			},
		};
		const nativeWindow: NativeWindow = {
			Function,
			Object,
			setTimeout,
			Math,
			Event,
			Promise,
			Blob,
			Proxy,
			Intl,
			Date,
			Reflect,
		};
		const iframe: FakeIframe = { contentWindow: nativeWindow, parentNode: null, style: {} };
		const createdTags: string[] = [];
		const document = {
			head: null,
			documentElement,
			createElement(tagName: string) {
				createdTags.push(tagName);
				return iframe;
			},
		};

		const run = new Function("document", buildStealthInjectionScriptForTest([]));
		run(document);

		expect(createdTags).toEqual(["iframe"]);
		expect(iframe.style.display).toBe("none");
		expect(appended).toEqual([iframe]);
		expect(removed).toEqual([iframe]);
		expect(iframe.parentNode).toBeNull();
	});

	it("caches Reflect methods before any stealth scripts run", () => {
		// The worker patch ships as source text for the worker realm, where the page-realm caches do not exist.
		const pageScripts = Object.values(STEALTH_SCRIPTS).filter(script => script !== STEALTH_SCRIPTS.worker);
		const script = buildStealthInjectionScriptForTest(pageScripts);
		expect(script).toContain("const Reflect_get = nativeWindow.Reflect.get");
		expect(script).toContain("const Reflect_apply = nativeWindow.Reflect.apply");
		expect(script).not.toContain("Reflect" + ".get(");
		expect(script).not.toContain("Reflect.apply(");
	});
});
describe("browser stealth target setup", () => {
	it("attempts user-agent override for page-like and worker existing targets and skips browser/other targets", async () => {
		const page = new FakeTarget("page");
		const webview = new FakeTarget("webview");
		const backgroundPage = new FakeTarget("background_page");
		const serviceWorker = new FakeTarget("service_worker");
		const sharedWorker = new FakeTarget("shared_worker");
		const browserTarget = new FakeTarget("browser");
		const other = new FakeTarget("other");
		const browser = new FakeBrowser([
			page,
			webview,
			backgroundPage,
			serviceWorker,
			sharedWorker,
			browserTarget,
			other,
		]);

		await configureTargets(browser);

		expect(page.createCalls).toBe(1);
		expect(webview.createCalls).toBe(1);
		expect(backgroundPage.createCalls).toBe(1);
		expect(serviceWorker.createCalls).toBe(1);
		expect(sharedWorker.createCalls).toBe(1);
		expect(browserTarget.createCalls).toBe(0);
		expect(other.createCalls).toBe(0);
		expect(page.session.detached).toBe(true);
		expect(webview.session.detached).toBe(true);
		expect(backgroundPage.session.detached).toBe(true);
		expect(serviceWorker.session.detached).toBe(true);
		expect(sharedWorker.session.detached).toBe(true);
	});

	it("classifies only page surfaces and shared/service workers as user-agent override targets", async () => {
		const supportedTypes = ["page", "webview", "background_page", "shared_worker", "service_worker"];
		const skippedTypes = ["browser", "other"];

		for (const type of supportedTypes) {
			const target = new FakeTarget(type);
			await configureTargets(new FakeBrowser([target]));
			expect(target.createCalls).toBe(1);
		}
		for (const type of skippedTypes) {
			const target = new FakeTarget(type);
			await configureTargets(new FakeBrowser([target]));
			expect(target.createCalls).toBe(0);
		}
	});

	it("gives a slow page-like target a bounded but non-trivial window to receive user-agent override", async () => {
		const neverCompletes = Promise.withResolvers<void>();
		const slowPage = new FakeTarget("page", 0, neverCompletes.promise);
		const browser = new FakeBrowser([slowPage]);
		const started = performance.now();

		await configureTargets(browser);

		const elapsed = performance.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(4_500);
		expect(elapsed).toBeLessThan(10_000);
	}, 15_000);
});

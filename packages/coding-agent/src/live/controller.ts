import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { prompt, toError } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import type { LiveAgentEndpoint, LiveAgentIdentity, LiveMediaEndpoint } from "./endpoints";
import liveInstructionsTemplate from "./prompts/live-instructions.md" with { type: "text" };
import {
	buildDelegationContextAppend,
	buildSessionClose,
	type LiveClientMessage,
	type LiveServerEvent,
} from "./protocol";
import { OutputActivity } from "./output-activity";
import { type LiveEndpoint, LiveTransport, type LiveTransportOptions } from "./transport";
import type { LivePhase } from "../modes/view-model/apps/live-visualizer";
import { DEFAULT_LIVE_VOICE } from "./voices";

/**
 * Spoken language of the call when nobody picks one. `voice` above is a timbre
 * id and says nothing about language; this is the locale the model answers in.
 */
const DEFAULT_LANGUAGE = "vi-VN";

/** Incremental or final transcript for one realtime conversational turn. */
export interface LiveTranscript {
	role: "user" | "assistant";
	text: string;
	/** Monotonic role-local turn number used to coalesce streaming updates. */
	turn: number;
	final: boolean;
}

/** UI notifications emitted during a live session. */
export interface LiveSessionCallbacks {
	/** Reports connection and activity phase changes. */
	onPhase(phase: LivePhase): void;
	/** Reports the latest available conversational transcript. */
	onTranscript(transcript: LiveTranscript | undefined): void;
	/** Reports one terminal stop, optionally carrying its cause. */
	onTerminal(error?: Error): void;
}

/** Control plane the controller drives; `LiveTransport` is the production implementation. */
export interface LiveControlTransport {
	/** SDP answer for a caller-owned peer, once an `sdpOffer` call has been signaled. */
	readonly sdpAnswer?: string;
	connect(): Promise<void>;
	send(message: LiveClientMessage): Promise<void>;
	close(): Promise<void>;
}

/** Dependencies and presentation callbacks for a live session. */
export interface LiveSessionControllerOptions {
	/** Media plane: microphone, WebRTC peer, echo gate. */
	media: LiveMediaEndpoint;
	/** Agent plane: runs delegated coding requests. */
	agent: LiveAgentEndpoint;
	/** Identity of the agent host, feeding live instructions and Codex headers. */
	identity: LiveAgentIdentity;
	/** Credential storage used by the control plane for Codex signaling. */
	authStorage: AuthStorage;
	/** UI callbacks for live session state. */
	callbacks: LiveSessionCallbacks;
	/** Realtime output voice (timbre id), defaulting to sol. */
	voice?: string;
	/**
	 * BCP-47 tag for the spoken language, defaulting to `vi-VN`. An explicit
	 * choice — a guest's `live-offer` `lang`, or `ompx live --language` — wins.
	 */
	language?: string;
	/**
	 * Handlebars template replacing the bundled live instructions; rendered with
	 * `{ username, firstName, language }` like the bundled prompt.
	 */
	instructions?: string;
	/**
	 * Throws when the session's current provider must not carry live audio (offline mode allows only
	 * `openai-codex`). Checked before connecting, on every send, on microphone input, and on model changes.
	 */
	assertProviderAllowed?: () => void;
	/**
	 * Custom realtime server replacing Codex for this call (the `live.endpoint` setting, resolved with
	 * `resolveLiveEndpoint`). When set, the provider guard is skipped: the voice server is not a session provider.
	 */
	endpoint?: LiveEndpoint;
	/** Control-plane factory; defaults to the Codex live transport. Overridable for tests. */
	createTransport?: (options: LiveTransportOptions) => LiveControlTransport;
	/**
	 * SDP offer from a caller-owned WebRTC peer that carries the microphone and speaker audio
	 * (see `LiveTransportOptions.sdpOffer`). When set, the media endpoint is not used for the call:
	 * the caller applies {@link LiveSessionController.sdpAnswer} to its peer after `start()`
	 * and handles echo cancellation itself. There is no host track to mute: `toggleMute` only
	 * moves the phase to `muted`, and the caller must silence its own microphone track while the
	 * phase is `muted`. Levels are not reported in this mode.
	 */
	sdpOffer?: string;
}

/**
 * Render a BCP-47 tag the way the realtime model reads it best: the English
 * language name plus the tag itself ("Vietnamese (Vietnam) (vi-VN)"). An
 * unknown or malformed tag degrades to the raw tag instead of throwing, so a
 * bad `--language` or a guest's typo never kills the call.
 */
function describeLanguage(tag: string): string {
	try {
		const name = new Intl.DisplayNames(["en"], { type: "language" }).of(tag);
		return name && name !== tag ? `${name} (${tag})` : tag;
	} catch {
		return tag;
	}
}

/**
 * Offline mode keeps auxiliary traffic on the session's own provider: live audio is allowed only
 * while that provider is `openai-codex`. Throws otherwise.
 */
export function assertLiveProviderAllowed(session: { settings: Settings; model?: { provider: string } }): void {
	if (cfgOffline.get(session.settings) && session.model?.provider !== "openai-codex") {
		throw new Error("Live audio requires the openai-codex session provider in offline mode.");
	}
}

/** Coordinates the realtime conversational surface with delegated agent turns. */
export class LiveSessionController {
	readonly #media: LiveMediaEndpoint;
	readonly #agent: LiveAgentEndpoint;
	readonly #identity: LiveAgentIdentity;
	readonly #authStorage: AuthStorage;
	readonly #callbacks: LiveSessionCallbacks;
	readonly #voice: string;
	readonly #language: string;
	readonly #instructionsTemplate: string;
	readonly #createTransport: (options: LiveTransportOptions) => LiveControlTransport;
	readonly #sdpOffer: string | undefined;

	#transport: LiveControlTransport | undefined;
	/** The custom server set by `live.endpoint` (resolved by the caller via `resolveLiveEndpoint`); unset uses Codex. */
	readonly #endpoint: LiveEndpoint | undefined;
	readonly #transportAbort = new AbortController();
	readonly #providerGuard: (() => void) | undefined;
	#sendChain: Promise<void> = Promise.resolve();
	#stopPromise: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#terminalEmitted = false;
	#failure: Error | undefined;
	#muted = false;
	#phase: LivePhase = "connecting";
	#activeDelegationId: string | undefined;
	#userTranscript = "";
	#assistantTranscript = "";
	#userTranscriptFinal = false;
	#assistantTranscriptFinal = false;
	#userTranscriptTurn = 0;
	#assistantTranscriptTurn = 0;
	#lastTranscript: LiveTranscript | undefined;
	readonly #outputActivity = new OutputActivity(() =>
		this.#guardEvent(() => {
			if (!this.#activeDelegationId) this.#refreshAudioPhase();
		}),
	);

	constructor(options: LiveSessionControllerOptions) {
		this.#media = options.media;
		this.#agent = options.agent;
		this.#identity = options.identity;
		this.#authStorage = options.authStorage;
		this.#callbacks = options.callbacks;
		this.#voice = options.voice?.trim() || DEFAULT_LIVE_VOICE;
		this.#language = options.language?.trim() || DEFAULT_LANGUAGE;
		this.#instructionsTemplate = options.instructions ?? liveInstructionsTemplate;
		this.#createTransport = options.createTransport ?? (opts => new LiveTransport(opts));
		this.#sdpOffer = options.sdpOffer;
		this.#providerGuard = options.assertProviderAllowed;
		this.#endpoint = options.endpoint;
	}

	/** Current realtime call phase. */
	get phase(): LivePhase {
		return this.#phase;
	}

	/** Whether microphone input is currently muted. */
	get muted(): boolean {
		return this.#muted;
	}

	/**
	 * SDP answer for the caller's peer in an `sdpOffer` session. It exists as soon as the offer is
	 * signaled, before the control socket connects, so apply it only after `start()` resolves.
	 */
	get sdpAnswer(): string | undefined {
		return this.#transport?.sdpAnswer;
	}

	/** Connects the realtime surface and starts microphone streaming (or, with `sdpOffer`, only signaling). */
	async start(): Promise<void> {
		if (this.#stopped) {
			throw (
				this.#failure ?? new Error("This live session has already stopped; create a new controller to reconnect.")
			);
		}
		if (this.#started) return;
		this.#started = true;
		this.#emitPhase("connecting", true);
		this.#emitTranscript(undefined);
		if (this.#stopped) {
			throw this.#failure ?? new Error("The live session stopped while starting.");
		}

		try {
			this.#assertProviderAllowed();
			this.#media.onOutputLevel(level => this.#guardEvent(() => this.#handleOutputLevel(level)));
			this.#media.onFailure(message => this.#guardEvent(() => this.#reportFailure(new Error(message))));
			this.#agent.onContext((delegationId, text, kind) =>
				this.#guardEvent(() => this.#queueSend(buildDelegationContextAppend(delegationId, text, kind))),
			);
			this.#agent.onDelegationEnd(delegationId => this.#guardEvent(() => this.#handleDelegationEnd(delegationId)));

			const instructions = prompt.render(this.#instructionsTemplate, {
				firstName: this.#identity.firstName,
				username: this.#identity.username,
				language: describeLanguage(this.#language),
			});
			const transport = this.#createTransport({
				authStorage: this.#authStorage,
				endpoint: this.#endpoint,
				sessionId: this.#identity.sessionId,
				instructions,
				voice: this.#voice,
				media: this.#media,
				sdpOffer: this.#sdpOffer,
				signal: this.#transportAbort.signal,
				callbacks: { onEvent: event => this.#guardEvent(() => this.#handleLiveEvent(event)) },
			});
			this.#transport = transport;
			await transport.connect();
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while connecting.");
			}
			this.#assertProviderAllowed();
			if (this.#muted) await this.#media.setMuted(true);
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped before recording began.");
			}
			this.#refreshAudioPhase();
		} catch (cause) {
			const error = toError(cause);
			this.#reportFailure(error);
			await this.stop();
			throw error;
		}
	}

	/** Toggles microphone capture while leaving output and the session connected. */
	toggleMute(): void {
		if (this.#stopped) return;
		this.#muted = !this.#muted;
		this.#refreshAudioPhase();
		void this.#media.setMuted(this.#muted).catch(cause => this.#reportFailure(toError(cause)));
	}

	/** Stops recording, closes the live session, and emits one terminal callback. */
	stop(): Promise<void> {
		if (!this.#stopPromise) this.#stopPromise = this.#stop();
		return this.#stopPromise;
	}

	async #stop(): Promise<void> {
		this.#stopped = true;
		if (this.#phase === "connecting" || !this.#isProviderAllowed()) {
			this.#transportAbort.abort();
		}
		this.#outputActivity.dispose();
		let cleanupError: Error | undefined;

		try {
			await this.#agent.close();
		} catch (cause) {
			cleanupError = toError(cause);
		}

		await this.#sendChain;
		const transport = this.#transport;
		this.#transport = undefined;
		if (transport) {
			try {
				if (!this.#transportAbort.signal.aborted && this.#isProviderAllowed()) {
					await transport.send(buildSessionClose());
				}
			} catch (cause) {
				cleanupError ??= toError(cause);
			}
			try {
				this.#transportAbort.abort();
				await transport.close();
			} catch (cause) {
				cleanupError ??= toError(cause);
			}
		}

		try {
			await this.#media.close();
		} catch (cause) {
			cleanupError ??= toError(cause);
		}

		if (cleanupError) this.#emitPhaseSafely("error");
		this.#emitTerminal(cleanupError);
	}

	#guardEvent(handler: () => void): void {
		if (this.#stopped) return;
		try {
			handler();
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#handleLiveEvent(event: LiveServerEvent): void {
		this.#assertProviderAllowed();
		switch (event.type) {
			case "session.started":
				// Mute wins over server-driven phases: a remote peer treats any other phase as unmuted.
				this.#refreshAudioPhase();
				break;
			case "session.updated":
			case "output_audio.delta":
			case "unknown":
				break;
			case "input_transcript.added":
				this.#addTranscript("user", event.item.text);
				break;
			case "output_transcript.added":
				this.#addTranscript("assistant", event.item.text);
				break;
			case "turn.done":
				this.#finishTranscript(event.turn.role, event.turn.transcript);
				break;
			case "delegation.created":
				this.#handleDelegation(event);
				break;
			case "error":
				this.#reportFailure(new Error(event.message));
				break;
		}
	}

	#handleDelegation(event: Extract<LiveServerEvent, { type: "delegation.created" }>): void {
		let request = "";
		for (const content of event.item.content) {
			if (content.type !== "input_text") continue;
			request += `${request ? "\n" : ""}${content.text}`;
		}
		request = request.trim();
		if (!request) return;
		this.#activeDelegationId = event.item.id;
		this.#refreshAudioPhase();
		this.#agent.startDelegation(event.item.id, request);
	}

	/** Offline mode reaches only the session's provider, unless `live.endpoint` names the voice server. */
	#assertProviderAllowed(): void {
		if (this.#endpoint) return;
		this.#providerGuard?.();
	}

	#isProviderAllowed(): boolean {
		try {
			this.#assertProviderAllowed();
			return true;
		} catch {
			return false;
		}
	}

	#handleDelegationEnd(delegationId: string): void {
		if (this.#activeDelegationId !== delegationId) return;
		this.#activeDelegationId = undefined;
		this.#refreshAudioPhase();
	}

	#handleOutputLevel(level: number): void {
		this.#outputActivity.observe(Number.isFinite(level) ? level : 0);
		if (!this.#activeDelegationId) this.#refreshAudioPhase();
	}

	#addTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		let next: string;
		if (!current) {
			this.#startTranscriptTurn(role);
			next = text;
		} else if (wasFinal) {
			if (text === current || current.endsWith(text)) return;
			this.#startTranscriptTurn(role);
			next = text;
		} else if (text.startsWith(current)) {
			next = text;
		} else if (current.endsWith(text)) {
			next = current;
		} else {
			next = current + text;
		}
		this.#storeTranscript(role, next, false);
	}

	#finishTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		if (!current) {
			this.#startTranscriptTurn(role);
		} else if (wasFinal) {
			if (text === current) return;
			this.#startTranscriptTurn(role);
		}
		const next = !wasFinal && current.startsWith(text) && current.length > text.length ? current : text;
		this.#storeTranscript(role, next, true);
	}

	#startTranscriptTurn(role: LiveTranscript["role"]): void {
		if (role === "user") {
			this.#userTranscriptTurn += 1;
		} else {
			this.#assistantTranscriptTurn += 1;
		}
	}

	#storeTranscript(role: LiveTranscript["role"], text: string, final: boolean): void {
		const normalized = text.trim();
		if (!normalized) return;
		const turn = role === "user" ? this.#userTranscriptTurn : this.#assistantTranscriptTurn;
		if (role === "user") {
			this.#userTranscript = normalized;
			this.#userTranscriptFinal = final;
		} else {
			this.#assistantTranscript = normalized;
			this.#assistantTranscriptFinal = final;
		}
		if (
			this.#lastTranscript?.role === role &&
			this.#lastTranscript.turn === turn &&
			this.#lastTranscript.text === normalized &&
			this.#lastTranscript.final === final
		) {
			return;
		}
		this.#emitTranscript({ role, turn, text: normalized, final });
	}

	#queueSend(message: LiveClientMessage): void {
		const transport = this.#transport;
		if (!transport || this.#stopped) return;
		this.#sendChain = this.#sendChain
			.then(async () => {
				if (!this.#stopped) {
					this.#assertProviderAllowed();
					await transport.send(message);
				}
			})
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	#refreshAudioPhase(): void {
		if (this.#stopped) return;
		if (this.#muted) {
			this.#emitPhase("muted");
		} else if (this.#activeDelegationId) {
			this.#emitPhase("working");
		} else if (this.#outputActivity.active) {
			this.#emitPhase("speaking");
		} else {
			this.#emitPhase("listening");
		}
	}

	#emitPhase(phase: LivePhase, force = false): void {
		if (!force && this.#phase === phase) return;
		this.#phase = phase;
		try {
			this.#callbacks.onPhase(phase);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#emitPhaseSafely(phase: LivePhase): void {
		this.#phase = phase;
		try {
			this.#callbacks.onPhase(phase);
		} catch {
			// Terminal callback is the final error boundary for UI failures.
		}
	}

	#emitTranscript(transcript: LiveTranscript | undefined): void {
		this.#lastTranscript = transcript;
		try {
			this.#callbacks.onTranscript(transcript);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#reportFailure(error: Error): void {
		if (this.#terminalEmitted) return;
		this.#failure = error;
		this.#emitPhaseSafely("error");
		this.#emitTerminal(error);
		void this.stop();
	}

	#emitTerminal(error?: Error): void {
		if (this.#terminalEmitted) return;
		this.#terminalEmitted = true;
		try {
			this.#callbacks.onTerminal(error);
		} catch {
			// Nothing remains above the terminal callback to receive its error.
		}
	}
}

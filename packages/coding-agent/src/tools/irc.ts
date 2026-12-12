/**
 * IRC tool — agent-to-agent messaging over the process-global IrcBus.
 *
 * `send` is fire-and-forget: the bus routes the message to the recipient
 * (waking idle agents with a real turn, reviving parked ones via the
 * lifecycle manager, injecting a non-interrupting aside into busy ones) and
 * returns delivery receipts immediately. Replies are real turns by the
 * recipient, observed with `wait` (or the `await: true` send sugar). `inbox`
 * drains pending messages; `list` shows every addressable peer.
 */

import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ToolExample } from "@oh-my-pi/pi-ai";
import { formatDuration, prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { IrcBus } from "../irc/bus";
import type { IrcDeliveryReceipt, IrcMessage } from "../irc/irc-types";
import ircDescription from "../prompts/tools/irc.md" with { type: "text" };
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import { SessionManager } from "../session/session-manager";
import { canSpawnAtDepth } from "../task/types";
import type { ToolSession } from ".";
import { cfgIrcEnabled, cfgIrcTimeoutMs } from "../irc/settings";
import { cfgTaskMaxRecursionDepth } from "../task/settings";

const DEFAULT_IRC_TIMEOUT_MS = 120_000;
// Bound each blocking wait so agents can reassess instead of sleeping forever.
const IRC_MAX_WAIT_MS = 600_000;

/**
 * IRC availability: there must be someone to chat with. True for every
 * subagent (it always has a parent, and possibly siblings) and for any
 * session that can still spawn subagents through the task tool. Only a
 * top-level session with task spawning unavailable has no peers — no irc.
 */
export function isIrcEnabled(settings: Settings, taskDepth: number): boolean {
	if (cfgIrcEnabled.get(settings) !== true) return false;
	if (taskDepth > 0) return true;
	// Top-level session: peers exist only if it can still spawn subagents — the
	// same capacity gate the task tool uses, reused here to avoid drift.
	const maxDepth = cfgTaskMaxRecursionDepth.get(settings) ?? 2;
	return canSpawnAtDepth(maxDepth, taskDepth);
}

const ircSchema = type({
	op: type("'send' | 'wait' | 'inbox' | 'list'").describe("irc operation"),
	"to?": type("string").describe('send: recipient agent id or "all"'),
	"message?": type("string").describe("send: message body"),
	"replyTo?": type("string").describe("send: message id being answered"),
	"awaitReply?": type("boolean").describe("send: legacy alias for await"),
	"await?": type("boolean").describe('send: wait for the recipient\'s reply (invalid with to:"all")'),
	"from?": type("string").describe("wait: only accept a message from this agent id"),
	"timeoutMs?": type("number").describe(
		"wait: timeout in milliseconds (0 = one max window (10m); re-issue wait to keep waiting)",
	),
	"peek?": type("boolean").describe("inbox: list messages without consuming them"),
});

type IrcParams = typeof ircSchema.infer;

interface IrcPeerInfo {
	id: string;
	displayName: string;
	kind: string;
	status: string;
	parentId?: string;
	unread: number;
	lastActivity: number;
	activity?: string;
}

export interface IrcDetails {
	op: "send" | "wait" | "inbox" | "list";
	from?: string;
	to?: string;
	channels?: string[];
	delivered?: string[];
	notFound?: string[];
	receipts?: IrcDeliveryReceipt[];
	/** Message consumed by `wait` / `send await:true`; null when the wait timed out. */
	waited?: IrcMessage | null;
	inbox?: IrcMessage[];
	peers?: IrcPeerInfo[];
}

/** Delivery outcome as the tool text and its presenter word it; a revived recipient keeps its real outcome. */
export function receiptLabel(receipt: IrcDeliveryReceipt): string {
	const outcome = String(receipt.outcome);
	return receipt.revived && outcome !== "revived" ? `${outcome} (revived)` : outcome;
}

function formatIncoming(msg: IrcMessage): string {
	const replyTag = msg.replyTo ? ` (reply to ${msg.replyTo})` : "";
	return `[${msg.id}] ${msg.from}${replyTag}: ${msg.body}`;
}

export class IrcTool implements AgentTool<typeof ircSchema, IrcDetails> {
	readonly name = "irc";
	readonly approval = "read" as const;
	readonly label = "IRC";
	readonly summary = "Send and receive messages between agents";
	readonly description: string;
	readonly parameters = ircSchema;
	readonly strict = true;
	readonly interruptible = true;

	readonly examples: readonly ToolExample<typeof ircSchema.infer>[] = [
		{
			caption: "List peers",
			call: { op: "list" },
		},
		{
			caption: "Fire-and-forget DM — same send wakes idle/parked peers",
			call: {
				op: "send",
				to: "AuthLoader",
				message: "Still touching src/server/auth.ts? I need to add a 401 path.",
			},
		},
		{
			caption: "Round-trip when you cannot proceed without the answer",
			call: {
				op: "send",
				to: "Main",
				message: "JWT or session cookies for the auth flow?",
				await: true,
			},
		},
		{
			caption: "Block until a specific peer answers",
			call: { op: "wait", from: "AuthLoader", timeoutMs: 60000 },
		},
		{
			caption: "Drain pending messages",
			call: { op: "inbox" },
		},
		{
			caption: "Broadcast to live peers (no replies expected)",
			call: {
				op: "send",
				to: "all",
				message: "About to refactor src/server/middleware/*. Anyone already in there?",
			},
		},
	];
	readonly loadMode = "discoverable";
	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(ircDescription);
	}

	static createIf(session: ToolSession): IrcTool | null {
		if (!isIrcEnabled(session.settings, session.taskDepth ?? 0)) return null;
		if (!session.agentRegistry || !session.getAgentId) return null;
		return new IrcTool(session);
	}

	async execute(
		_toolCallId: string,
		params: IrcParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<IrcDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<IrcDetails>> {
		const registry = this.session.agentRegistry;
		const senderId = this.session.getAgentId?.() ?? null;
		if (!registry) {
			return errorResult("IRC is unavailable in this session.", { op: params.op });
		}
		if (!senderId) {
			return errorResult("IRC is unavailable: caller has no agent id.", { op: params.op });
		}

		switch (params.op) {
			case "list":
				return this.#executeList(registry, senderId);
			case "send":
				return this.#executeSend(registry, senderId, params, signal);
			case "wait":
				return this.#executeWait(registry, senderId, params, signal);
			case "inbox":
				return this.#executeInbox(registry, senderId, params);
			default:
				return errorResult("Unknown irc op.", { op: params.op });
		}
	}

	#executeList(registry: AgentRegistryApi, senderId: string): AgentToolResult<IrcDetails> {
		const bus = IrcBus.global();
		const peers = registry
			.list()
			.filter(ref => ref.id !== senderId && ref.ircEnabled && ref.status !== "aborted" && ref.kind !== "advisor")
			.map(ref => ({
				id: ref.id,
				displayName: ref.displayName,
				kind: ref.kind,
				status: ref.status,
				parentId: ref.parentId,
				unread: bus.unreadCount(ref.id),
				lastActivity: ref.lastActivity,
				activity: ref.activity,
			}));
		const lines: string[] = [];
		if (peers.length === 0) {
			lines.push("No other agents.");
		} else {
			lines.push(`${peers.length} peer(s):`);
			for (const peer of peers) {
				const extras = [
					peer.activity || undefined,
					peer.unread > 0 ? `unread ${peer.unread}` : undefined,
					peer.parentId ? `parent ${peer.parentId}` : undefined,
					`active ${formatDuration(Date.now() - peer.lastActivity)} ago`,
				].filter(Boolean);
				lines.push(`- ${peer.id} [${peer.displayName} · ${peer.kind} · ${peer.status}] — ${extras.join(", ")}`);
			}
			if (peers.some(peer => peer.status === "parked")) {
				lines.push("");
				lines.push("Parked agents are revived automatically when you message them.");
			}
		}
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { op: "list", from: senderId, peers, channels: peers.map(peer => peer.id) },
		};
	}

	async #executeSend(
		registry: AgentRegistryApi,
		senderId: string,
		params: IrcParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<IrcDetails>> {
		const to = params.to?.trim();
		const message = params.message?.trim();
		if (!to) {
			return errorResult('`to` is required for op="send".', { op: "send", from: senderId });
		}
		if (!message) {
			return errorResult('`message` is required for op="send".', { op: "send", from: senderId });
		}
		if (to === senderId) {
			return errorResult("Cannot send an IRC message to yourself.", { op: "send", from: senderId, to });
		}
		const isBroadcast = to === "all";
		const shouldAwaitReply = params.await === true || params.awaitReply === true;
		if (isBroadcast && shouldAwaitReply) {
			return errorResult('`await` is invalid with to:"all" — broadcasts have no single replier.', {
				op: "send",
				from: senderId,
				to,
			});
		}

		// Fail before bus delivery/wake: a direct target without the irc tool is mute,
		// including parked refs and custom agents cold-revived from disk.
		const disabledDirectTarget = !isBroadcast ? registry.get(to) : undefined;
		await refreshDirectTargetIrcCapability(disabledDirectTarget);
		if (disabledDirectTarget && !disabledDirectTarget.ircEnabled) {
			const receipt: IrcDeliveryReceipt = {
				to,
				outcome: "failed",
				error: "agent has no irc tool and cannot reply",
			};
			return {
				content: [
					{
						type: "text",
						text: `No recipients received the message.\n- ${to}: failed — ${receipt.error}`,
					},
				],
				details: {
					op: "send",
					from: senderId,
					to,
					receipts: [receipt],
					delivered: [],
					notFound: [to],
				},
				isError: true,
			};
		}

		const bus = IrcBus.global();
		let waited: IrcMessage | null | undefined;
		const timeoutMs = shouldAwaitReply ? this.#resolveTimeoutMs(params) : undefined;
		const awaitAbort = shouldAwaitReply ? new AbortController() : undefined;
		const awaitCancelled = new Error("IRC await cancelled");
		let removeAwaitAbortListener: (() => void) | undefined;
		const waiting = shouldAwaitReply
			? bus
					.wait(senderId, { from: to }, timeoutMs ?? DEFAULT_IRC_TIMEOUT_MS, awaitAbort?.signal, {
						drainPending: false,
					})
					.then(
						message => ({ message, error: null as Error | null }),
						error => ({
							message: null,
							error: error === awaitCancelled ? null : error instanceof Error ? error : new Error(String(error)),
						}),
					)
			: undefined;
		if (shouldAwaitReply && signal && awaitAbort) {
			if (signal.aborted) {
				awaitAbort.abort(signal.reason instanceof Error ? signal.reason : new Error("IRC wait aborted"));
			} else {
				const onAbort = (): void => {
					awaitAbort.abort(signal.reason instanceof Error ? signal.reason : new Error("IRC wait aborted"));
				};
				signal.addEventListener("abort", onAbort, { once: true });
				removeAwaitAbortListener = () => signal.removeEventListener("abort", onAbort);
			}
		}

		if (shouldAwaitReply) this.session.enterSubagentWait?.();
		try {
			// Broadcasts fan out to live peers only (running | idle); reviving every
			// parked agent on a broadcast would be a stampede. Direct sends go
			// through the bus unfiltered so parked recipients are revived.
			const targets = isBroadcast ? registry.listVisibleTo(senderId).map(ref => ref.id) : [to];
			const receipts = await Promise.all(
				targets.map(target => bus.send({ from: senderId, to: target, body: message, replyTo: params.replyTo })),
			);

			const lines: string[] = [];
			const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
			const notFound = receipts.filter(receipt => receipt.outcome === "failed").map(receipt => receipt.to);
			if (targets.length === 0) {
				lines.push("No live peers to broadcast to.");
			} else if (delivered.length === 0) {
				lines.push("No recipients received the message.");
			} else {
				lines.push(`Delivered to ${delivered.length} peer(s):`);
			}
			for (const receipt of receipts) {
				lines.push(
					receipt.outcome === "failed"
						? `- ${receipt.to}: failed — ${receipt.error ?? "unknown error"}`
						: `- ${receipt.to}: ${receiptLabel(receipt)}`,
				);
			}

			if (shouldAwaitReply && waiting && timeoutMs !== undefined) {
				lines.push("");
				if (delivered.length > 0) {
					const reply = await waiting;
					if (reply.error) {
						// The send already succeeded; if the wait was interrupted by our
						// caller signal (steering / IRC), preserve the delivery receipt so
						// the agent loop keeps this tool as "sent" instead of marking it
						// skipped, which would prompt a duplicate resend on the next turn.
						if (signal?.aborted) {
							lines.push(
								`Send delivered but the reply wait was interrupted before ${to} answered. ` +
									"Check `inbox` or `wait` again after handling the interrupt.",
							);
						} else {
							throw reply.error;
						}
					} else {
						waited = reply.message;
						if (waited) {
							lines.push(`Reply from ${waited.from}:`);
							lines.push(waited.body);
						} else {
							lines.push(
								`No reply from ${to} within ${formatDuration(timeoutMs)}. ` +
									"They may answer later — check `inbox` or `wait` again.",
							);
						}
					}
				} else {
					awaitAbort?.abort(awaitCancelled);
					const reply = await waiting;
					if (reply.error) throw reply.error;
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					op: "send",
					from: senderId,
					to,
					receipts,
					delivered: delivered.map(receipt => receipt.to),
					notFound,
					...(waited !== undefined ? { waited } : {}),
				},
				isError: delivered.length === 0 && targets.length > 0,
			};
		} finally {
			if (shouldAwaitReply) this.session.exitSubagentWait?.();
			awaitAbort?.abort(awaitCancelled);
			removeAwaitAbortListener?.();
		}
	}

	async #executeWait(
		registry: AgentRegistryApi,
		senderId: string,
		params: IrcParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<IrcDetails>> {
		const from = params.from?.trim() || undefined;
		const session = registry.get(senderId)?.session;
		const pending =
			typeof session?.drainPendingIrcInboxMessages === "function"
				? session.drainPendingIrcInboxMessages(senderId, { from, limit: 1 })[0]
				: undefined;
		if (pending) {
			return {
				content: [{ type: "text", text: formatIncoming(pending) }],
				details: { op: "wait", from: senderId, waited: pending },
			};
		}
		const timeoutMs = this.#resolveTimeoutMs(params);
		this.session.enterSubagentWait?.();
		// Liveness lives here, not in the bus: a registry proxy cannot cross the worker link. The wait
		// ends with an error as soon as no running peer (or the awaited `from`) remains.
		const livenessAbort = new AbortController();
		const waitSignal = signal ? AbortSignal.any([signal, livenessAbort.signal]) : livenessAbort.signal;
		const livenessReason = from
			? `IRC wait aborted: agent "${from}" is not running`
			: "IRC wait aborted: no running peers remain";
		const hasRunningPeer = (): boolean =>
			registry.listVisibleTo(senderId).some(ref => registry.isRunning(ref) && (!from || ref.id === from));
		const abortIfNoPeer = (): void => {
			if (!hasRunningPeer()) livenessAbort.abort(new Error(livenessReason));
		};
		const stopLiveness = registry.onChange(abortIfNoPeer);
		try {
			const waiting = IrcBus.global().wait(senderId, { from }, timeoutMs, waitSignal);
			// After the call: buffered mail has already satisfied the wait by now.
			abortIfNoPeer();
			const waited = await waiting;
			if (!waited) {
				const filterNote = from ? ` from ${from}` : "";
				return {
					content: [
						{
							type: "text",
							text: `No message${filterNote} within ${formatDuration(timeoutMs)}; re-issue \`irc wait\` to keep waiting.`,
						},
					],
					details: { op: "wait", from: senderId, waited: null },
					// A clean wait timeout carries no information once consumed.
					useless: true,
				};
			}
			return {
				content: [{ type: "text", text: formatIncoming(waited) }],
				details: { op: "wait", from: senderId, waited },
			};
		} catch (error) {
			if (signal?.aborted) {
				throw error;
			}
			return errorResult(error instanceof Error ? error.message : String(error), { op: "wait", from: senderId });
		} finally {
			stopLiveness();
			this.session.exitSubagentWait?.();
		}
	}

	#executeInbox(registry: AgentRegistryApi, senderId: string, params: IrcParams): AgentToolResult<IrcDetails> {
		const busMessages = IrcBus.global().inbox(senderId, { peek: params.peek });
		const session = registry.get(senderId)?.session;
		const pendingMessages =
			typeof session?.drainPendingIrcInboxMessages === "function"
				? session.drainPendingIrcInboxMessages(senderId)
				: [];
		const messages = [...busMessages, ...pendingMessages].sort((a, b) => a.ts - b.ts);
		if (messages.length === 0) {
			return {
				content: [{ type: "text", text: "Inbox empty." }],
				details: { op: "inbox", from: senderId, inbox: [] },
				// An empty inbox drain carries no information once consumed.
				useless: true,
			};
		}
		const header = params.peek ? `${messages.length} unread message(s):` : `${messages.length} message(s):`;
		const lines = [header, ...messages.map(msg => `- ${formatIncoming(msg)}`)];
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { op: "inbox", from: senderId, inbox: messages },
		};
	}

	#resolveTimeoutMs(params: IrcParams): number {
		if (params.timeoutMs !== undefined) {
			return normalizeIrcTimeoutMs(params.timeoutMs);
		}
		return normalizeIrcTimeoutMs(cfgIrcTimeoutMs.get(this.session.settings));
	}
}

function errorResult(text: string, details: IrcDetails): AgentToolResult<IrcDetails> {
	return {
		content: [{ type: "text", text }],
		details,
		isError: true,
	};
}

export function normalizeIrcTimeoutMs(value: number): number {
	if (value === 0) return IRC_MAX_WAIT_MS;
	// Negative or non-finite settings are misconfigurations — fall back to the
	// default instead of producing an instant 1 ms timeout.
	if (!Number.isFinite(value) || value < 0) return DEFAULT_IRC_TIMEOUT_MS;
	if (value > IRC_MAX_WAIT_MS) return IRC_MAX_WAIT_MS;
	return Math.max(1, Math.trunc(value));
}

function refreshLiveDirectTargetIrcCapability(ref: AgentRef | undefined): void {
	if (!ref || ref.ircEnabled || !ref.session) return;
	const session = ref.session as { getActiveToolNames?: () => string[] };
	const activeToolNames = typeof session.getActiveToolNames === "function" ? session.getActiveToolNames() : [];
	if (activeToolNames.includes("irc")) {
		ref.ircEnabled = true;
	}
}

async function refreshDirectTargetIrcCapability(ref: AgentRef | undefined): Promise<void> {
	if (!ref) return;
	if (ref.session) {
		refreshLiveDirectTargetIrcCapability(ref);
		return;
	}
	await refreshPersistedDirectTargetIrcCapability(ref);
}

// Parked custom agents may have no live session to advertise tools; peek the
// persisted session_init so non-irc agents fail fast instead of waking mute.
async function refreshPersistedDirectTargetIrcCapability(ref: AgentRef | undefined): Promise<void> {
	if (ref?.status !== "parked" || ref.session || !ref.sessionFile) return;
	const peek = await SessionManager.peekSessionInit(ref.sessionFile);
	ref.ircEnabled = Array.isArray(peek?.init?.tools) ? peek.init.tools.includes("irc") : false;
}

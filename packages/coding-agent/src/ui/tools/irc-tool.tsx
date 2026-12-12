/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * IRC tool (`irc`): agent-to-agent messaging as the call left it.
 *
 * The head carries the op's direction (`IRC ➤ peer` out, `IRC ⟵ peer` in) and
 * short facts; the body is the message (dim when we sent it), delivery
 * receipts, a waited reply, the inbox or the peer roster. Live traffic cards
 * (incoming DMs, auto-replies, relays) are `./irc.tsx`, not this module.
 *
 * Presented through the generic card look (label over body).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatAge, formatDuration } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { IrcDeliveryReceipt, IrcMessage } from "../../irc/irc-types";
import { type IrcDetails, receiptLabel } from "../../tools/irc";
import { cleanText, ErrorText, NoteText } from "./agent-common";
import type { ToolPresenter, ToolResult, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Streaming args of an `irc` call (any field may still be missing). */
export interface IrcArgs {
	readonly op?: string;
	readonly to?: string;
	readonly message?: string;
	readonly replyTo?: string;
	readonly await?: boolean;
	readonly from?: string;
	readonly timeoutMs?: number;
	readonly peek?: boolean;
}

/** Body lines shown while collapsed. */
const BODY_PREVIEW = { lines: 6 } as const;
const CALL_PREVIEW = { lines: 1 } as const;

const PEER_STATUS_ORDER: Readonly<Record<string, number>> = { running: 0, idle: 1, parked: 2 };

function glyph(key: string): string {
	return currentTheme().symbols.symbol(key);
}

/** Header title carrying the op direction: `IRC ➤ peer` out, `IRC ⟵ peer` in. */
function callTitle(args: IrcArgs | undefined): string {
	switch (args?.op) {
		case "send":
			return `IRC ${glyph("nav.selected")} ${cleanText(args.to?.trim() || "…")}`;
		case "wait":
			return `IRC ${glyph("nav.back")} ${cleanText(args.from?.trim() || "anyone")}`;
		case "inbox":
			return "IRC inbox";
		case "list":
			return "IRC peers";
		default:
			return "IRC";
	}
}

function callMeta(args: IrcArgs | undefined): string[] {
	const meta: string[] = [];
	if (args?.op === "send") {
		if (args.to === "all") meta.push("broadcast");
		if (args.await) meta.push("await reply");
		if (args.replyTo) meta.push("reply");
	}
	if (args?.op === "wait" && args.timeoutMs) meta.push(`timeout ${formatDuration(args.timeoutMs)}`);
	if (args?.op === "inbox" && args.peek) meta.push("peek");
	return meta;
}

function label(title: string, meta: readonly (string | TspSpan)[] = []): TspSpan[] {
	const spans: TspSpan[] = [{ s: "toolTitle strong", t: title }];
	for (const item of meta) spans.push({ t: " " }, typeof item === "string" ? { s: "muted", t: item } : item);
	return spans;
}

function age(ts: number | undefined): string {
	return ts ? formatAge(Math.max(1, Math.round((Date.now() - ts) / 1000))) : "";
}

/** Legacy persisted receipts can still say "revived"; anything unknown reads as a warning. */
function outcomeStyle(outcome: IrcDeliveryReceipt["outcome"] | string): string {
	switch (outcome) {
		case "woken":
			return "success";
		case "injected":
			return "accent";
		case "failed":
			return "error";
		default:
			return "warning";
	}
}

function peerStatus(status: string): TspSpan {
	switch (status) {
		case "running":
			return { s: "accent", t: `${glyph("status.running")} running` };
		case "idle":
			return { s: "success", t: `${glyph("status.enabled")} idle` };
		case "parked":
			return { s: "muted", t: `${glyph("status.shadowed")} parked` };
		default:
			return { s: "error", t: `${glyph("status.aborted")} ${cleanText(status)}` };
	}
}

/** A message body: `tone` separates what we sent (`dim`) from what we received (`toolOutput`). */
function Body(props: { readonly text: string; readonly tone?: "dim" | "toolOutput" }): JSXNode {
	return <text spans={[{ s: props.tone ?? "toolOutput", t: cleanText(props.text) }]} wrap="word" />;
}

/** A received message: its sender, age and reply mark over its body. */
function receivedNodes(props: {
	readonly from: string;
	readonly ts?: number;
	readonly replyTo?: string;
	readonly body: string;
}): JSXNode[] {
	const spans: TspSpan[] = [{ s: "accent", t: cleanText(props.from) }];
	const when = age(props.ts);
	if (when) spans.push({ s: "dim", t: ` ${when}` });
	if (props.replyTo) spans.push({ s: "muted", t: " reply" });
	return [
		<text spans={[{ s: "dim", t: `${glyph("nav.back")} ` }, ...spans]} wrap="word" />,
		<Body text={props.body} />,
	];
}

function failedView(result: ToolResult, args: IrcArgs | undefined, fallback: string): ToolView {
	return {
		label: label(callTitle(args), callMeta(args)),
		tone: "error",
		body: <ErrorText message={resultText(result).trim() || fallback} />,
	};
}

function sendView(result: ToolResult, details: Partial<IrcDetails>, args: IrcArgs | undefined): ToolView {
	const receipts = details.receipts ?? [];
	const to = cleanText(details.to ?? args?.to?.trim() ?? "?");
	const title = `IRC ${glyph("nav.selected")} ${to}`;

	// Pre-delivery failures (validation) and empty broadcasts carry no receipts.
	if (receipts.length === 0) {
		const text = resultText(result).trim() || (result.isError ? "Send failed." : "Nothing to deliver.");
		return {
			label: label(title),
			tone: result.isError ? "error" : "warning",
			body: result.isError ? <ErrorText message={text} /> : <NoteText message={text} />,
		};
	}

	const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
	const failedCount = receipts.length - delivered.length;
	const waited = details.waited;
	const timedOut = waited === null;

	const meta: (string | TspSpan)[] = [];
	if (to === "all") meta.push("broadcast");
	if (receipts.length === 1) {
		const receipt = receipts[0]!;
		meta.push({ s: outcomeStyle(receipt.outcome), t: receiptLabel(receipt) });
	} else {
		if (delivered.length > 0) meta.push({ s: "success", t: `${delivered.length} delivered` });
		if (failedCount > 0) meta.push({ s: "error", t: `${failedCount} failed` });
	}
	if (timedOut) meta.push({ s: "warning", t: "no reply" });

	const sent = args?.message?.trim();
	const body: (JSXNode | undefined)[] = [sent ? <Body text={sent} tone="dim" /> : undefined];
	if (receipts.length > 1 || failedCount > 0) {
		body.push(
			<list>
				{receipts.map((receipt, i) => (
					<item
						key={`${i}:${receipt.to}`}
						label={[
							{ s: "toolOutput", t: cleanText(receipt.to) },
							{ s: outcomeStyle(receipt.outcome), t: ` [${receiptLabel(receipt)}]` },
							...(receipt.outcome === "failed" && receipt.error
								? [{ s: "error", t: ` ${glyph("format.dash")} ${cleanText(receipt.error)}` }]
								: []),
						]}
					/>
				))}
			</list>,
		);
	}
	if (waited) {
		body.push(...receivedNodes({ from: waited.from, ts: waited.ts, body: waited.body }));
	} else if (timedOut) {
		body.push(
			<NoteText message="No reply yet — they may answer later; check inbox or wait again." token="warning" />,
		);
	}
	return {
		label: label(title, meta),
		tone: result.isError ? "error" : timedOut ? "warning" : undefined,
		preview: BODY_PREVIEW,
		body,
	};
}

function waitView(result: ToolResult, details: Partial<IrcDetails>, args: IrcArgs | undefined): ToolView {
	const waited = details.waited;
	if (!waited) {
		return {
			label: label(`IRC ${glyph("nav.back")} ${cleanText(args?.from?.trim() || "anyone")}`, ["timed out"]),
			tone: "warning",
			body: <NoteText message={resultText(result).trim() || "No message arrived."} />,
		};
	}
	const meta = [age(waited.ts)];
	if (waited.replyTo) meta.push("reply");
	return {
		label: label(`IRC ${glyph("nav.back")} ${cleanText(waited.from)}`, meta.filter(Boolean)),
		preview: BODY_PREVIEW,
		body: <Body text={waited.body} />,
	};
}

function inboxView(details: Partial<IrcDetails>, args: IrcArgs | undefined): ToolView {
	const messages: readonly IrcMessage[] = details.inbox ?? [];
	if (messages.length === 0) return { label: label("IRC inbox", ["empty"]) };
	const meta = [`${messages.length} ${messages.length === 1 ? "message" : "messages"}`];
	if (args?.peek) meta.push("peek");
	return {
		label: label("IRC inbox", meta),
		preview: BODY_PREVIEW,
		body: messages.flatMap(msg =>
			receivedNodes({ from: msg.from, ts: msg.ts, replyTo: msg.replyTo, body: msg.body }),
		),
	};
}

function listView(details: Partial<IrcDetails>): ToolView {
	const peers = [...(details.peers ?? [])].sort(
		(a, b) =>
			(PEER_STATUS_ORDER[a.status] ?? 9) - (PEER_STATUS_ORDER[b.status] ?? 9) || b.lastActivity - a.lastActivity,
	);
	if (peers.length === 0) return { label: label("IRC peers", ["no other agents"]), tone: "info" };
	const counts = new Map<string, number>();
	for (const peer of peers) counts.set(peer.status, (counts.get(peer.status) ?? 0) + 1);
	const meta: (string | TspSpan)[] = [...counts].map(([status, count]) => `${count} ${cleanText(status)}`);
	const unreadTotal = peers.reduce((sum, peer) => sum + peer.unread, 0);
	if (unreadTotal > 0) meta.push({ s: "warning", t: `${unreadTotal} unread` });
	return {
		label: label("IRC peers", meta),
		preview: BODY_PREVIEW,
		body: (
			<list>
				{peers.map(peer => {
					const kind = peer.parentId ? `${peer.kind}${glyph("sep.dot")}of ${peer.parentId}` : peer.kind;
					const when = age(peer.lastActivity);
					const spans: TspSpan[] = [
						peerStatus(peer.status),
						{ s: "strong", t: ` ${cleanText(peer.id)}` },
						{ s: "dim", t: ` ${cleanText(peer.displayName)} ${cleanText(kind)}` },
					];
					if (peer.unread > 0) spans.push({ s: "warning", t: ` ${peer.unread} unread` });
					if (when) spans.push({ s: "dim", t: ` ${when}` });
					return (
						<item key={peer.id} label={spans} detail={peer.activity ? cleanText(peer.activity) : undefined} />
					);
				})}
			</list>
		),
	};
}

export const ircPresenter: ToolPresenter<IrcArgs, IrcDetails> = {
	inline: true,
	merge: true,
	call(args) {
		const message = args?.op === "send" ? args.message?.trim() : undefined;
		return {
			label: label(callTitle(args), callMeta(args)),
			preview: CALL_PREVIEW,
			body: message ? <Body text={message} tone="dim" /> : undefined,
		};
	},
	result(result, _state, args): ToolView {
		const details: Partial<IrcDetails> = result.details ?? {};
		switch (details.op ?? args?.op) {
			case "send":
				return sendView(result, details, args);
			case "wait":
				return waitView(result, details, args);
			case "inbox":
				return result.isError ? failedView(result, args, "IRC call failed.") : inboxView(details, args);
			case "list":
				return result.isError ? failedView(result, args, "IRC call failed.") : listView(details);
			default: {
				if (result.isError) return failedView(result, args, "IRC call failed.");
				return {
					label: label(callTitle(args)),
					body: <NoteText message={resultText(result).trim() || "Done."} />,
				};
			}
		}
	},
};

registerToolPresenter("irc", ircPresenter);

import type { ToolSession } from "./registry";
import type { AnnotationSubmission } from "./browser/tab-protocol";
import type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";
import { dropHeadlessTabs, setWebKitTabsShown } from "./browser/tab-supervisor";

export { createBrowserPrelude } from "./browser/host-prelude";
export { resolveBrowserKind } from "./browser/select-kind";
export type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";

/** First-use boundary for the generated Playwright ARIA evaluator bundle. */
export function buildAriaSnapshotScript(selector: string | undefined, options: AriaSnapshotOptions = {}): string {
	return require("./browser/aria/aria-snapshot").buildAriaSnapshotScript(selector, options);
}

/** First-use boundary for ARIA-ref parsing; keeps evaluator construction out of tool registration. */
export function parseAriaRefSelector(selector: string): string | null {
	return require("./browser/aria/aria-snapshot").parseAriaRefSelector(selector);
}

export { cmuxSnapshotToObservation, mapWaitUntil, resolveCmuxKind, serializeEval } from "./browser/cmux/rpc";
export { CmuxSocketClient } from "./browser/cmux/socket-client";
export * from "./browser/readable";
export * from "./browser/snapshot-plus";
export { isRelayOnly, type RelayKind, resolveRelayKind } from "./browser/relay/kind";
export { type TernKind, resolveTernKind } from "./browser/tern/kind";
export { resolveWebKitKind, type WebKitKind } from "./browser/webkit/kind";
export type { Observation, ObservationEntry } from "./browser/tab-protocol";

/**
 * Apply `/browser headless|visible`: WebKit tabs gain or lose their window in place; a running Chromium
 * cannot switch, so its headless tabs are dropped and the next open launches in the new mode.
 */
export async function applyBrowserModeChange(headless: boolean): Promise<void> {
	try {
		await setWebKitTabsShown(!headless);
	} finally {
		await dropHeadlessTabs();
	}
}

export function createBrowserAnnotationListener(
	session: Pick<ToolSession, "queueBrowserAnnotation">,
	tab: string,
): ((submission: AnnotationSubmission) => void) | undefined {
	if (!session.queueBrowserAnnotation) return undefined;
	return (submission: AnnotationSubmission): void => {
		const entry = {
			tab,
			url: submission.payload.url,
			text: formatAnnotationSubmission(submission),
			screenshot: submission.screenshot,
			timestamp: submission.ts,
		};
		session.queueBrowserAnnotation?.(
			submission.payload.title === undefined ? entry : { ...entry, title: submission.payload.title },
		);
	};
}

export function formatAnnotationSubmission(submission: AnnotationSubmission): string {
	const title = submission.payload.title?.trim();
	const lines = [`Human feedback from ${submission.payload.url}${title ? ` — ${title}` : ""}`];
	const comment = submission.payload.comment.trim();
	if (comment) {
		lines.push(`Comment: ${comment}`);
	}
	if (submission.payload.rects.length) {
		for (const [index, rect] of submission.payload.rects.entries()) {
			const note = rect.note ? ` — ${rect.note}` : "";
			lines.push(
				`[${index + 1}] x=${Math.round(rect.x)} y=${Math.round(rect.y)} w=${Math.round(rect.width)} h=${Math.round(rect.height)}${note}`,
			);
			const element = rect.element;
			if (element) {
				const role = element.role ? `  (role=${element.role})` : "";
				const label = element.name ?? element.text;
				const quoted = label ? ` "${label.length > 80 ? `${label.slice(0, 79)}…` : label}"` : "";
				lines.push(`    ↳ ${element.selector}${role}${quoted}`);
			}
		}
	} else {
		lines.push("(no regions marked)");
	}
	return lines.join("\n");
}

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Shake: `Shake <reason>` while the call streams, then the reason with the
 * mode and `scheduled` (or a warning `already scheduled`).
 */
import type { ShakeToolDetails } from "../../tools/shake";
import { ErrorText, oneLine } from "./agent-common";
import type { ToolHead, ToolPresenter } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Streaming args of a `shake` call. */
export interface ShakeArgs {
	readonly mode?: string;
	readonly reason?: string;
}

/** Characters of the reason the head shows. */
const REASON_CHARS = 120;

function shakeHead(reason: string | undefined, meta?: readonly string[]): ToolHead {
	const target = oneLine(reason ?? "", REASON_CHARS);
	return { title: "Shake", ...(target ? { target, targetKind: "text" as const } : {}), ...(meta ? { meta } : {}) };
}

export const shakePresenter: ToolPresenter<ShakeArgs, ShakeToolDetails> = {
	inline: true,
	merge: true,
	call: args => ({ head: shakeHead(args?.reason) }),
	result(result, _state, args) {
		if (result.isError) {
			return {
				head: shakeHead(args?.reason),
				tone: "error",
				body: <ErrorText message={resultText(result).trim() || "Shake failed"} />,
			};
		}
		const details = result.details;
		const already = details?.status === "already-scheduled";
		const mode = details?.mode ?? args?.mode ?? "elide";
		return {
			head: shakeHead(details?.reason ?? args?.reason, [mode, already ? "already scheduled" : "scheduled"]),
			...(already ? { tone: "warning" as const } : {}),
		};
	},
};

registerToolPresenter("shake", shakePresenter);

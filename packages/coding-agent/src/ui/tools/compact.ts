import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { CompactToolDetails } from "../../tools/details/compact";
import { defaultPresenter } from "./default";
import { registerToolPresenter } from "./registry";

registerToolPresenter<{ reason?: string }, CompactToolDetails>("compact", {
	inline: true,
	merge: true,
	call: args => ({
		label: [
			{ t: "Compact", s: "toolTitle" },
			{ t: replaceTabs(args.reason ?? ""), s: "muted" },
		],
	}),
	result(result, state, args) {
		if (result.isError || !result.details) return defaultPresenter.result?.(result, state, args);
		return {
			label: [
				{ t: "Compact", s: "toolTitle" },
				{ t: replaceTabs(result.details.reason ?? args?.reason ?? ""), s: "muted" },
				{ t: result.details.status === "already-scheduled" ? "already scheduled" : "scheduled", s: "dim" },
			],
		};
	},
});

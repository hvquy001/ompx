import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";

// Streamed-token counter for the compaction working row. The row itself (spinner,
// m:ss elapsed clock, indeterminate bar, cancel hint) is drawn by `WorkingRow`
// (ui/dock/working.tsx) for `variant: { kind: "compaction" }`. Remote (OpenAI V2
// SSE) compaction gives no completion total, so the bar stays indeterminate and we
// never fabricate a percentage; this only supplies the live label, which gains a
// `~N tok` suffix once a progress update with bytes>0 arrives. The row re-reads a
// function label every second (and per terminal frame), so no timer lives here.

/** Plain progress fields (not the event type) so the tracker is testable in isolation. */
export interface CompactionProgressFields {
	events: number;
	bytes: number;
	estTokens?: number;
}

/**
 * Live label for one compaction run's working row. Pass {@link CompactionProgress.label}
 * as `WorkingSpec.label`; feed it cumulative counters with {@link CompactionProgress.update}.
 * The counter is suppressed until real payload bytes have streamed.
 */
export class CompactionProgress {
	// Tabs stripped once up front; the row clips to its width.
	readonly #base: string;
	#bytes = 0;
	#estTokens: number | undefined;
	#hasProgress = false;

	constructor(label: string) {
		this.#base = replaceTabs(label);
	}

	/** Feed cumulative SSE counters from a CompactionProgressUpdate. */
	update(fields: CompactionProgressFields): void {
		// `fields.events` is part of the contract but not rendered.
		this.#bytes = fields.bytes;
		this.#estTokens = fields.estTokens;
		if (fields.bytes > 0) this.#hasProgress = true;
	}

	/** The row's label: the base text plus `· ~N tok` once streamed payload arrived. */
	readonly label = (): string => {
		if (!this.#hasProgress) return this.#base;
		// Prefer the provider estimate; fall back to a bytes/4 heuristic.
		const tokens = this.#estTokens ?? Math.ceil(this.#bytes / 4);
		return `${this.#base} · ~${tokens} tok`;
	};
}

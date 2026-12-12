import type { OutputMeta } from "../output-meta-format";

/** Details carried by a `compact` tool result. */
export interface CompactToolDetails {
	reason: string;
	status: "scheduled" | "already-scheduled";
	meta?: OutputMeta;
}

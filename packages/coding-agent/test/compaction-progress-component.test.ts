import { describe, expect, it } from "bun:test";
import { CompactionProgress } from "@oh-my-pi/pi-coding-agent/modes/components/compaction-progress";
import { type WorkingSpec, workingMessage } from "../src/ui/dock/working";

describe("CompactionProgress", () => {
	it("labels the row with the base text and no token counter or percentage", () => {
		const progress = new CompactionProgress("Auto-compacting context");
		expect(progress.label()).toBe("Auto-compacting context");
	});

	it("shows the ~N tok counter only after a progress update with bytes>0", () => {
		const progress = new CompactionProgress("Compacting");
		expect(progress.label()).not.toContain("tok");
		progress.update({ events: 1, bytes: 400, estTokens: 100 });
		expect(progress.label()).toBe("Compacting · ~100 tok");
	});

	it("suppresses the token counter when an update carries zero bytes", () => {
		const progress = new CompactionProgress("Compacting");
		progress.update({ events: 2, bytes: 0 });
		expect(progress.label()).not.toContain("tok");
	});

	it("falls back to bytes/4 when the provider gives no token estimate", () => {
		const progress = new CompactionProgress("Compacting");
		progress.update({ events: 1, bytes: 401 });
		expect(progress.label()).toContain("~101 tok");
	});

	it("strips tabs from the label", () => {
		expect(new CompactionProgress("a\tb").label()).not.toContain("\t");
	});

	it("is a live label the working row re-reads, ahead of the cancel hint", () => {
		const progress = new CompactionProgress("Compacting context…");
		const spec: WorkingSpec = {
			label: progress.label,
			startedAt: 0,
			variant: { kind: "compaction" },
			interruptKey: "escape",
		};
		expect(workingMessage(spec, 0, key => key)).toBe("Compacting context… (escape to cancel)");
		progress.update({ events: 1, bytes: 400, estTokens: 100 });
		expect(workingMessage(spec, 1000, key => key)).toBe("Compacting context… · ~100 tok (escape to cancel)");
	});
});

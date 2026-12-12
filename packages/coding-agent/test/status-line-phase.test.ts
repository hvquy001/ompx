import { describe, expect, it } from "bun:test";
import { segmentText, statusFacts } from "./helpers/session-status-line";

describe("phase status-line segment", () => {
	it("renders the classified work phase", () => {
		const text = segmentText("phase", statusFacts({ workPhase: { phase: "implementing", confidence: 0.92 } }));

		expect(text).toBe("implementing");
	});

	it("stays hidden before the first classification and while signals are off", () => {
		expect(segmentText("phase", statusFacts())).toBeNull();
	});
});

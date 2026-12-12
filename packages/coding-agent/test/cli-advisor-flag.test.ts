import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";

describe("parseArgs — --advisor flag", () => {
	it.each([[["--advisor", "prompt"]], [["prompt", "--advisor"]], [["--model", "opus", "--advisor", "prompt"]]])(
		"parses --advisor in any position: %p",
		argv => {
			expect(parseArgs(argv).advisor).toBe(true);
		},
	);

	it("does not consume a value after --advisor", () => {
		expect(parseArgs(["--advisor", "--model", "opus"])).toMatchObject({ advisor: true, model: "opus", messages: [] });
	});

	it("parses --duo as a valueless flag alongside --advisor", () => {
		const result = parseArgs(["--duo", "--model", "opus", "hello"]);
		expect(result.duo).toBe(true);
		expect(result.advisor).toBeUndefined();
		expect(result.model).toBe("opus");
		expect(result.messages).toContain("hello");
	});
});

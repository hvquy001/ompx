import { describe, expect, test, vi } from "bun:test";
import {
	consumeLoopIteration,
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	createLoopRuntime,
	formatAgentLoopList,
	isLoopDurationExpired,
	MAX_LOOP_INTERVAL_MS,
	parseLoopArgs,
	parseLoopLimitArgs,
	parseLoopManagementArgs,
} from "@oh-my-pi/pi-coding-agent/modes/loop-limit";
import type { BuiltinSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

test.each([
	["10s 3", undefined, true],
	["10min", undefined, true],
	["10m fix the tests", "fix the tests", "fix the tests"],
] as const)("forwards the full /loop residual %s", async (residual, prompt, result) => {
	const handleLoopCommand = vi.fn(async (_args?: string) => prompt);
	const clearDraft = vi.fn();
	const runtime = { ctx: { handleLoopCommand, composer: { clearDraft } } } as unknown as BuiltinSlashCommandRuntime;
	expect(await executeBuiltinSlashCommand(`/loop ${residual}`, runtime)).toBe(result);
	expect(handleLoopCommand).toHaveBeenCalledWith(residual);
	if (prompt) expect(clearDraft).toHaveBeenCalledWith({ recall: false });
});

describe("loop argument parsing", () => {
	test("defaults to the existing 800ms interval with unlimited iterations", () => {
		expect(parseLoopArgs("")).toEqual({ limit: { intervalMs: 800 } });
	});

	test("parses a bare positive integer as the iteration count at the default interval", () => {
		expect(parseLoopArgs("10")).toEqual({ limit: { intervalMs: 800, iterations: 10 } });
	});

	test("parses interval aliases with an optional iteration limit in either order", () => {
		expect(parseLoopArgs("500ms")).toEqual({ limit: { intervalMs: 500 } });
		expect(parseLoopArgs("10s 3")).toEqual({ limit: { intervalMs: 10_000, iterations: 3 } });
		expect(parseLoopArgs("3 10s")).toEqual({ limit: { intervalMs: 10_000, iterations: 3 } });
		expect(parseLoopArgs("2 minutes 5")).toEqual({ limit: { intervalMs: 120_000, iterations: 5 } });
	});

	test("parses context options with their aliases", () => {
		expect(parseLoopArgs("clean")).toEqual({ limit: { intervalMs: 800, context: "reset" } });
		expect(parseLoopArgs("--clear 5")).toEqual({ limit: { intervalMs: 800, iterations: 5, context: "reset" } });
		expect(parseLoopArgs("compact 30s")).toEqual({ limit: { intervalMs: 30_000, context: "compact" } });
		expect(parseLoopArgs("--keep")).toEqual({ limit: { intervalMs: 800, context: "prompt" } });
		expect(parseLoopArgs("clean compact")).toBe("Loop context option may only be given once.");
	});

	test("rejects invalid intervals and iteration counts", () => {
		expect(parseLoopArgs("0")).toBe("Loop iteration count must be a positive integer.");
		expect(parseLoopArgs("0s")).toBe("Loop sleep time must be positive.");
		expect(parseLoopArgs("-1")).toContain("Usage: /loop");
		expect(parseLoopArgs("10fortnights")).toBe(
			"Loop sleep time unit must be milliseconds, seconds, minutes, or hours.",
		);
		expect(parseLoopArgs("10s 0")).toBe("Loop iteration count must be a positive integer.");
		expect(parseLoopArgs(`${MAX_LOOP_INTERVAL_MS + 1}ms`)).toBe(
			`Loop sleep time must be at most ${MAX_LOOP_INTERVAL_MS} milliseconds.`,
		);
		expect(parseLoopArgs("2147484 s")).toBe(`Loop sleep time must be at most ${MAX_LOOP_INTERVAL_MS} milliseconds.`);
	});
});

describe("loop limit parsing", () => {
	test("empty args produce neither a limit nor a prompt", () => {
		expect(parseLoopArgs("")).toEqual({ limit: { intervalMs: 800 } });
		expect(parseLoopArgs("   ")).toEqual({ limit: { intervalMs: 800 } });
	});

	test("parses a bare positive integer as the iteration count", () => {
		expect(parseLoopLimitArgs("10")).toEqual({ limit: { intervalMs: 800, iterations: 10 } });
	});

	test("parses minute duration aliases as loop intervals", () => {
		expect(parseLoopLimitArgs("10m")).toEqual({ limit: { intervalMs: 600_000 } });
		expect(parseLoopLimitArgs("10min")).toEqual({ limit: { intervalMs: 600_000 } });
		expect(parseLoopLimitArgs("10 minutes")).toEqual({ limit: { intervalMs: 600_000 } });
	});

	test("parses compound durations like 1h30m as loop intervals", () => {
		expect(parseLoopLimitArgs("1h30m")).toEqual({ limit: { intervalMs: 5_400_000 } });
		expect(parseLoopLimitArgs("2h30min")).toEqual({ limit: { intervalMs: 9_000_000 } });
	});

	test("treats trailing text after the options as an inline prompt", () => {
		expect(parseLoopLimitArgs("10m keep refactoring")).toEqual({
			limit: { intervalMs: 600_000 },
			prompt: "keep refactoring",
		});
		expect(parseLoopLimitArgs("5 fix the bug")).toEqual({
			limit: { intervalMs: 800, iterations: 5 },
			prompt: "fix the bug",
		});
		expect(parseLoopLimitArgs("clean 10 fix the bug")).toEqual({
			limit: { intervalMs: 800, iterations: 10, context: "reset" },
			prompt: "fix the bug",
		});
		expect(parseLoopLimitArgs("10 30s --compact fix the bug")).toEqual({
			limit: { intervalMs: 30_000, iterations: 10, context: "compact" },
			prompt: "fix the bug",
		});
		// A second bare number is prompt text, not a second count.
		expect(parseLoopLimitArgs("3 5 things")).toEqual({
			limit: { intervalMs: 800, iterations: 3 },
			prompt: "5 things",
		});
		// Space-separated unit must win over treating the number as an iteration count.
		expect(parseLoopLimitArgs("10 minutes keep going")).toEqual({
			limit: { intervalMs: 600_000 },
			prompt: "keep going",
		});
	});

	test("treats non-limit prose as an unbounded loop with an inline prompt", () => {
		expect(parseLoopArgs("keep going")).toEqual({ limit: { intervalMs: 800 }, prompt: "keep going" });
		expect(parseLoopArgs("fix the failing tests")).toEqual({
			limit: { intervalMs: 800 },
			prompt: "fix the failing tests",
		});
	});

	test("rejects zero, negative, and unknown interval-shaped tokens", () => {
		expect(parseLoopLimitArgs("0")).toBe("Loop iteration count must be a positive integer.");
		expect(parseLoopLimitArgs("-1")).toContain("Usage: /loop");
		expect(parseLoopLimitArgs("10fortnights")).toBe(
			"Loop sleep time unit must be milliseconds, seconds, minutes, or hours.",
		);
	});
});

describe("agent loop management arguments", () => {
	test("reserves exact list, stop, and cancel forms from inline loop prompts", () => {
		expect(parseLoopManagementArgs("list")).toEqual({ kind: "management", action: "list" });
		expect(parseLoopManagementArgs("stop l1")).toEqual({ kind: "management", action: "stop", target: "l1" });
		expect(parseLoopManagementArgs("cancel all")).toEqual({ kind: "management", action: "cancel", target: "all" });
		expect(parseLoopManagementArgs("keep going")).toEqual({ kind: "non-management" });
	});

	test("rejects malformed reserved management forms", () => {
		expect(parseLoopManagementArgs("list extra")).toEqual({ kind: "error", message: "Usage: /loop list" });
		expect(parseLoopManagementArgs("stop")).toEqual({ kind: "error", message: "Usage: /loop stop <id|all>" });
		expect(parseLoopManagementArgs("cancel l1 extra")).toEqual({
			kind: "error",
			message: "Usage: /loop cancel <id|all>",
		});
	});

	test("formats active agent-loop snapshots for status output", () => {
		expect(formatAgentLoopList([])).toBe("No agent loops are active.");
		expect(
			formatAgentLoopList([
				{ id: "l1", prompt: "continue", intervalMs: 2_000, count: 3, iteration: 1, state: "running" },
			]),
		).toContain("l1 running 1/3 every 2 seconds continue");

		const metadata = "l2 running 2/3 every 2 seconds ";
		const output = formatAgentLoopList([
			{
				id: "l2",
				prompt: `\u001b[31mimportant\u001b[0m\tstatus\n${"x".repeat(100)}`,
				intervalMs: 2_000,
				count: 3,
				iteration: 2,
				state: "running",
			},
		]);

		expect(output).toStartWith(`${metadata}important status `);
		expect(output).toEndWith("…");
		expect(output).toHaveLength(metadata.length + 80);
		expect(output).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
	});
});

describe("loop runtime", () => {
	test("allows exactly the configured number of auto-submitted iterations", () => {
		const config = parseLoopArgs("1s 3");
		expect(config).toEqual({ limit: { intervalMs: 1_000, iterations: 3 } });
		if (typeof config === "string") throw new Error("expected parsed config");

		const runtime = createLoopRuntime(config.limit);
		expect(consumeLoopIteration(runtime)).toBe(true);
		expect(consumeLoopIteration(runtime)).toBe(true);
		expect(consumeLoopIteration(runtime)).toBe(true);
		expect(consumeLoopIteration(runtime)).toBe(false);
		expect(consumeLoopIteration(runtime)).toBe(false);
	});

	test("leaves loops unlimited when no iteration count is configured", () => {
		const config = parseLoopArgs("250ms");
		expect(config).toEqual({ limit: { intervalMs: 250 } });
		if (typeof config === "string") throw new Error("expected parsed config");

		const runtime = createLoopRuntime(config.limit);
		expect(consumeLoopIteration(runtime)).toBe(true);
		expect(consumeLoopIteration(runtime)).toBe(true);
		expect(consumeLoopIteration(runtime)).toBe(true);
	});
});

const interval = (intervalMs: number, iterations?: number) => ({
	intervalMs,
	...(iterations === undefined ? {} : { iterations }),
});
const condition = (command: string, until = true) => ({ command, until });

describe("loop condition and inline prompt parsing", () => {
	test.each([
		["   ", { limit: interval(800) }],
		["10", { limit: interval(800, 10) }],
		["10min", { limit: interval(600_000) }],
		["1h30m", { limit: interval(5_400_000) }],
		["5 fix the bug", { limit: interval(800, 5), prompt: "fix the bug" }],
		["keep going --until it works", { limit: interval(800), prompt: "keep going --until it works" }],
		[
			"20 --until 'bun test' fix the tests",
			{ limit: interval(800, 20), condition: condition("bun test"), prompt: "fix the tests" },
		],
		["--while 'test -f GO'", { limit: interval(800), condition: condition("test -f GO", false) }],
		["--until='bun test'", { limit: interval(800), condition: condition("bun test") }],
		["--until true keep going", { limit: interval(800), condition: condition("true"), prompt: "keep going" }],
		["--until '--foo'", { limit: interval(800), condition: condition("--foo") }],
		['10 minutes --until "a  b" go', { limit: interval(600_000), condition: condition("a  b"), prompt: "go" }],
		['10m --until "a  b" go', { limit: interval(600_000), condition: condition("a  b"), prompt: "go" }],
		[
			`--until "node -e \\"process.exit(0)\\"" fix it`,
			{ limit: interval(800), condition: condition('node -e "process.exit(0)"'), prompt: "fix it" },
		],
		[
			"--until 'bun test'\nfix the tests",
			{ limit: interval(800), condition: condition("bun test"), prompt: "fix the tests" },
		],
	] as const)("parses %s", (args, expected) => {
		expect(parseLoopArgs(args)).toEqual(expected);
	});

	test.each([
		["0", "Loop iteration count must be a positive integer."],
		["-1", "Usage: /loop"],
		["10fortnights", "Loop sleep time unit must be milliseconds, seconds, minutes, or hours."],
		["--until --while 'bun test'", "needs a shell command"],
		["--until -f GO", "needs a shell command"],
		["--until", "needs a shell command"],
		["--until ''", "needs a shell command"],
		["--until 'bun test", "--until has an unterminated quote."],
		["--until 'a' --while 'b'", "Use only one of --while or --until."],
		["--untl 'bun test'", "Unknown /loop flag --untl"],
		["--until-ish 'bun test'", "Unknown /loop flag --until-ish"],
		["--until123 fix", "Unknown /loop flag --until123"],
		["--until, keep going", "Unknown /loop flag --until,"],
	] as const)("rejects %s", (args, error) => {
		expect(parseLoopArgs(args)).toContain(error);
	});
});

describe("loop limit runtime", () => {
	test("allows exactly the configured number of auto-submitted iterations", () => {
		const parsed = parseLoopLimitArgs("1s 3");
		if (typeof parsed === "string" || !parsed.limit) throw new Error("expected parsed limit");
		expect(parsed.limit).toEqual({ intervalMs: 1_000, iterations: 3 });

		const limit = createLoopLimitRuntime(parsed.limit);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(false);
		expect(limit).toEqual({ intervalMs: 1_000, initialIterations: 3, remainingIterations: 0 });
	});

	test("leaves duration-style interval aliases unlimited without an iteration count", () => {
		const parsed = parseLoopLimitArgs("10m");
		if (typeof parsed === "string" || !parsed.limit) throw new Error("expected parsed limit");
		expect(parsed.limit).toEqual({ intervalMs: 600_000 });

		const limit = createLoopLimitRuntime(parsed.limit);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(limit).toEqual({ intervalMs: 600_000 });
	});
});

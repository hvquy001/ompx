import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import shakeDescription from "../prompts/tools/shake.md" with { type: "text" };
import type { ShakeMode } from "../session/compaction/types";
import type { ToolSession, ToolShakeRequest } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const shakeSchema = type({
	"mode?": type("'elide' | 'images'").describe("shake mode to run; defaults to elide"),
	reason: type("string")
		.atLeastLength(1)
		.atMostLength(500)
		.describe("why shake is appropriate now — the phase or task transition"),
});

type ShakeParams = typeof shakeSchema.infer;

export interface ShakeToolDetails {
	mode: ShakeMode;
	reason: string;
	status: "scheduled" | "already-scheduled";
	meta?: OutputMeta;
}

export class ShakeTool implements AgentTool<typeof shakeSchema, ShakeToolDetails> {
	readonly name = "shake";
	readonly approval = "read" as const;
	readonly label = "Shake";
	readonly summary = "Shed stale bulky context after the current turn ends";
	readonly description: string;
	readonly parameters = shakeSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<ShakeParams>) => (args.reason ? `shaking: ${args.reason}` : "shaking");

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(shakeDescription);
	}

	static createIf(session: ToolSession): ShakeTool | null {
		if (session.requestShake === undefined) return null;
		return new ShakeTool(session);
	}

	async execute(
		_toolCallId: string,
		params: ShakeParams,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<ShakeToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<ShakeToolDetails>> {
		const requestShake = this.session.requestShake;
		if (requestShake === undefined) {
			throw new ToolError("Shake is not available in this session.");
		}

		const mode = params.mode ?? "elide";
		const result: ToolShakeRequest = requestShake(mode);
		if (result.status === "unavailable") {
			throw new ToolError(`Cannot shake: ${result.detail}`);
		}

		const details: ShakeToolDetails = { mode, reason: params.reason, status: result.status };
		if (result.status === "already-scheduled") {
			return toolResult<ShakeToolDetails>(details)
				.text("Shake already scheduled — it runs when the current turn ends. Do not call again.")
				.done();
		}

		return toolResult<ShakeToolDetails>(details)
			.text(
				"Shake scheduled. It runs automatically when this turn ends — finish in-flight work and yield. Older bulky tool results and large blocks may be replaced with artifact recovery links; images mode drops images.",
			)
			.done();
	}
}

import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgMessageDelivery } from "../src/modes/settings";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

function makeContext(options: { messageDelivery?: "steer" | "queue"; isCompacting?: boolean } = {}) {
	const queueCompactionMessage = vi.fn();
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated(
				options.messageDelivery === undefined ? {} : { messageDelivery: options.messageDelivery },
			),
			queueCompactionMessage,
		},
		session: { isStreaming: true, isCompacting: options.isCompacting ?? false },
	});
	return { ctx: t.ctx, editor: t.editor, prompt: t.session.prompt, queueCompactionMessage };
}

describe("message delivery setting", () => {
	it("defines steer as the default interaction channel", () => {
		expect(cfgMessageDelivery.default).toBe("steer");
		expect(cfgMessageDelivery.enumValues).toEqual(["steer", "queue"]);
		expect(cfgMessageDelivery.ui).toMatchObject({
			label: "Message Delivery",
			tab: "interaction",
		});
	});

	it("routes ordinary streaming input through default steering", async () => {
		const { ctx, editor, prompt } = makeContext();
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await submitDraft(editor, "steer this turn");

		expect(prompt).toHaveBeenCalledWith(
			"steer this turn",
			expect.objectContaining({ streamingBehavior: "steer", images: undefined }),
		);
	});

	it("routes ordinary streaming input through the follow-up behavior when queued", async () => {
		const { ctx, editor, prompt } = makeContext({ messageDelivery: "queue" });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await submitDraft(editor, "send after this turn");

		expect(prompt).toHaveBeenCalledWith(
			"send after this turn",
			expect.objectContaining({ streamingBehavior: "followUp", images: undefined }),
		);
	});

	it("uses the selected channel for ordinary input queued during compaction", async () => {
		const { ctx, editor, queueCompactionMessage } = makeContext({ messageDelivery: "queue", isCompacting: true });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await submitDraft(editor, "send after compaction");

		expect(queueCompactionMessage).toHaveBeenCalledWith(
			"send after compaction",
			"followUp",
			undefined,
			expect.anything(),
		);
	});
});

import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageEditApplyError } from "../../src/core/message-edit.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("AgentSession unchanged message edits", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		vi.restoreAllMocks();
	});

	it("consumes an identical latest edit without creating a swipe", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		const xml = harness.session.formatEditableMessageForEdit(0)!;

		const result = harness.session.applyMessageEdits(xml);

		expect(result).toEqual({ edited: 0, added: 0, versioned: 0, swiped: 0, unchanged: 1 });
		expect(harness.session.getSwipeGroup()?.versions).toHaveLength(1);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("answer");
	});

	it("consumes unchanged blocks alongside changed blocks in a multi-message edit", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const unchanged = harness.session.formatEditableMessageForEdit(0)!;
		const changed = harness.session.formatEditableMessageForEdit(1)!.replace("second question", "edited question");

		const result = harness.session.applyMessageEdits(`${unchanged}\n${changed}`);

		expect(result).toEqual({ edited: 1, added: 0, versioned: 0, swiped: 0, unchanged: 1 });
		expect(harness.session.getSwipeGroup()?.versions).toHaveLength(1);
		expect(harness.session.messages.filter((message) => message.role === "user").map(getMessageText)).toEqual([
			"first question",
			"edited question",
		]);
	});

	it("does not replace an identical past message", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const xml = harness.session.formatEditableMessageForEdit(1)!;
		const replace = vi.spyOn(harness.sessionManager, "replaceMessages");

		const result = harness.session.applyMessageEdits(xml);

		expect(result).toEqual({ edited: 0, added: 0, versioned: 0, swiped: 0, unchanged: 1 });
		expect(replace).not.toHaveBeenCalled();
	});

	it("does not replace an identical existing swipe", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		const version = harness.session.getSwipeGroup()!.versions[0];
		const xml = harness.session.formatSwipeMessageForEdit(version.id)!;
		const replace = vi.spyOn(harness.sessionManager, "replaceMessages");

		const result = harness.session.applyMessageEdits(xml);

		expect(result).toEqual({ edited: 0, added: 0, versioned: 0, swiped: 0, unchanged: 1 });
		expect(replace).not.toHaveBeenCalled();
	});

	it("preserves raw tool tokens and identical tool results by keeping the original entry", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "question" }],
			timestamp: Date.now(),
		});
		const call = { ...fauxToolCall("read", { path: "a" }), raw: "<partial>" };
		const original = fauxAssistantMessage([call], {
			stopReason: "aborted",
		});
		const originalId = harness.sessionManager.appendMessage(original as Message);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			content: [{ type: "text", text: "result" }],
			isError: false,
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const xml = harness.session.formatEditableMessageForEdit(0)!;

		const result = harness.session.applyMessageEdits(xml);

		expect(result).toEqual({ edited: 0, added: 0, versioned: 0, swiped: 0, unchanged: 1 });
		expect(harness.session.getSwipeGroup()?.versions).toHaveLength(1);
		expect(harness.sessionManager.getEntry(originalId)).toBeDefined();
		const current = harness.session.messages.find((message) => message.role === "assistant");
		expect(current).toBe(original);
		expect(current?.content[0]).toMatchObject({ raw: "<partial>" });
	});

	it("consumes an unchanged block when another block fails", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		const unchanged = harness.session.formatEditableMessageForEdit(0)!;
		const stale = '<pi_swipe timestamp="stale" role="assistant">other</pi_swipe>';
		let failure: MessageEditApplyError | undefined;
		try {
			harness.session.applyMessageEdits(`${unchanged}\n${stale}`);
		} catch (error: unknown) {
			expect(error).toBeInstanceOf(MessageEditApplyError);
			failure = error as MessageEditApplyError;
		}

		expect(failure?.unappliedText).toBe(stale);
		expect(harness.session.getSwipeGroup()?.versions).toHaveLength(1);
	});
});

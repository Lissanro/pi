import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	fauxAssistantMessage,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function responseStream(message: AssistantMessage): EventStream<AssistantMessageEvent, AssistantMessage> {
	const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
		(event) => event.type === "done" || event.type === "error",
		(event) => {
			if (event.type === "done") return event.message;
			if (event.type === "error") return event.error;
			throw new Error("Unexpected event type");
		},
	);
	queueMicrotask(() => {
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

describe("AgentSession prefill restoration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("stops on echo mismatch and prefill-continues the restored original on a later attempt", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");
		const originalEntry = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(originalEntry).toBeDefined();

		const returnPrefills: Array<boolean | undefined> = [];
		let attempts = 0;
		harness.session.agent.streamFunction = ((_model, _context, options) => {
			attempts++;
			returnPrefills.push(options?.returnPrefill);
			return responseStream(fauxAssistantMessage(attempts === 1 ? "Different text" : "Partial response continued"));
		}) as StreamFn;

		await expect(harness.session.continue()).rejects.toThrow(/echo mismatch/i);
		expect(attempts).toBe(1);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("Partial response");
		expect(harness.sessionManager.getEntry(originalEntry!.id)).toBeDefined();

		await harness.session.continue();

		expect(attempts).toBe(2);
		expect(returnPrefills).toEqual([true, true]);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("Partial response continued");
		expect(harness.sessionManager.getEntry(originalEntry!.id)).toBeDefined();
	});

	it("resolves a candidate on its current branch instead of its stale mapped entry", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");
		const candidate = harness.session.messages.at(-1)!;
		if (candidate.role !== "assistant") throw new Error("expected an assistant candidate");
		const originalEntry = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!originalEntry || !originalEntry.parentId) throw new Error("expected an anchored original entry");

		// The map learned the original entry during the run. Reusing the candidate on a new branch
		// leaves that mapping stale while the candidate has a perfectly valid current entry.
		harness.sessionManager.branch(originalEntry.parentId);
		harness.sessionManager.appendMessage(candidate);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		let returnPrefill: boolean | undefined;
		harness.session.agent.streamFunction = ((_model, _context, options) => {
			returnPrefill = options?.returnPrefill;
			return responseStream(fauxAssistantMessage("Partial response continued"));
		}) as StreamFn;

		await harness.session.continue();
		expect(returnPrefill).toBe(true);
	});

	it("refuses prefill capture for an unpersisted candidate without deleting it", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		harnesses.push(harness);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Hello" }],
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const unpersisted = fauxAssistantMessage("Partial response", { stopReason: "aborted" });
		harness.session.agent.state.messages.push(unpersisted);
		const before = harness.session.messages.map(getMessageText);

		await expect(harness.session.continue()).rejects.toThrow(/capture.*prefill/i);

		expect(harness.session.messages.map(getMessageText)).toEqual(before);
		expect(harness.session.agent.state.messages.at(-1)).toBe(unpersisted);
	});
});

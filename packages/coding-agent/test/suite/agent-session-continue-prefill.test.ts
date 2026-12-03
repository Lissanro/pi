import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type Message,
} from "@earendil-works/pi-ai/compat";

const SUMMARY_TEXT = "## Summary\n- The user started a task.";

function setOpenaiCompletions(harness: Harness): void {
	harness.session.agent.state.model = {
		...harness.session.agent.state.model,
		api: "openai-completions",
		compat: { supportsPrefillContinuation: true },
	};
}

function pushAbortedResult(
	stream: EventStream<AssistantMessageEvent, AssistantMessage>,
	partial: AssistantMessage,
): void {
	queueMicrotask(() => {
		stream.push({ type: "error", reason: "aborted", error: partial });
	});
}

import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

describe("AgentSession continue with prefill", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("deletes the prefill from the session and continues with returnPrefill", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		// Initial prompt to get an assistant message in the session.
		harness.setResponses([fauxAssistantMessage("Partial response")]);
		await harness.session.prompt("Hello");

		// The session has [user, assistant].
		expect(harness.session.messages.filter((m) => m.role !== "system").map((message) => message.role)).toEqual([
			"user",
			"assistant",
		]);
		const prefill = harness.session.messages[2];
		expect(prefill?.role).toBe("assistant");

		// Switch to an openai-completions model and a mock stream that captures
		// returnPrefill and the LLM context messages.
		let capturedReturnPrefill: boolean | undefined;
		let capturedContextMessages: Message[] | undefined;
		const prefillText = getMessageText(prefill!);
		harness.session.agent.streamFunction = ((_model, context, options) => {
			capturedReturnPrefill = options?.returnPrefill;
			capturedContextMessages = context.messages;
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			queueMicrotask(() => {
				// With return_prefill the provider echoes the prefill before new tokens.
				stream.push({
					type: "done",
					reason: "stop",
					message: fauxAssistantMessage(`${prefillText} continued`),
				});
			});
			return stream;
		}) as StreamFn;
		harness.session.agent.state.model = { ...harness.session.agent.state.model, api: "openai-completions" };

		// Delete the prefill (last assistant message) from the session log and agent state.
		const removed = harness.session.deleteLastMessages(1);
		expect(removed).toBe(1);
		expect(harness.session.messages.filter((m) => m.role !== "system").map((message) => message.role)).toEqual([
			"user",
		]);

		// Continue with the prefill.
		await harness.session.agent.continue(prefill!);

		// returnPrefill was forwarded to the stream function.
		expect(capturedReturnPrefill).toBe(true);
		// The prefill was the last assistant message in the LLM context (after the system message).
		expect(capturedContextMessages?.length).toBe(3);
		const contextLast = capturedContextMessages?.[2];
		expect(contextLast?.role).toBe("assistant");
		expect(getMessageText(contextLast)).toBe("Partial response");
		// The session has the echoed prefill plus newly generated tokens.
		expect(harness.session.messages.filter((m) => m.role !== "system").map((message) => message.role)).toEqual([
			"user",
			"assistant",
		]);
		expect(getMessageText(harness.session.messages[2]!)).toBe("Partial response continued");
	});

	it("resumes an interrupted tool call without losing the original reasoning or raw tokens", async () => {
		const writeSchema = {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
		};
		const writeTool: AgentTool = {
			name: "write",
			label: "Write",
			description: "Write a file",
			parameters: writeSchema,
			async execute() {
				return { content: [{ type: "text", text: "written" }], details: {}, terminate: true };
			},
		};
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			tools: [writeTool],
		});
		harnesses.push(harness);

		const partialRaw = "<tool_call><function=write><parameter=content>hel";
		const completeRaw = `${partialRaw}lo</parameter></function></tool_call>`;
		const partialCall = {
			...fauxToolCall("write", { path: "a.txt", content: "hel" }, { id: "call-1" }),
			raw: partialRaw,
		};
		let capturedReturnPrefill: boolean | undefined;
		let capturedRaw: string | undefined;
		harness.setResponses([
			fauxAssistantMessage(
				[fauxThinking("preserve this reasoning"), fauxText("preserve this content"), partialCall],
				{
					stopReason: "aborted",
				},
			),
			(context, options) => {
				capturedReturnPrefill = options?.returnPrefill;
				const last = context.messages.at(-1);
				if (last?.role === "assistant" && Array.isArray(last.content)) {
					capturedRaw = last.content.find((block) => block.type === "toolCall")?.raw;
				}
				return fauxAssistantMessage(
					[
						fauxThinking("preserve this reasoning"),
						fauxText("preserve this content"),
						{
							...fauxToolCall("write", { path: "a.txt", content: "hello" }, { id: "call-1" }),
							raw: completeRaw,
						},
					],
					{ stopReason: "toolUse" },
				);
			},
		]);
		await harness.session.prompt("write a file");
		const originalEntry = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(originalEntry).toBeDefined();

		await harness.session.continue();

		expect(capturedReturnPrefill).toBe(true);
		expect(capturedRaw).toBe(partialRaw);
		const continued = harness.session.messages.filter((message) => message.role === "assistant").at(-1);
		expect(continued?.role).toBe("assistant");
		if (continued?.role === "assistant") {
			expect(continued.content).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "thinking", thinking: "preserve this reasoning" }),
					expect.objectContaining({ type: "text", text: "preserve this content" }),
					expect.objectContaining({ type: "toolCall", raw: completeRaw }),
				]),
			);
		}
		const preservedOriginal = originalEntry && harness.sessionManager.getEntry(originalEntry.id);
		expect(preservedOriginal).toBeDefined();
		expect(preservedOriginal?.deletedAt).toBeUndefined();
		if (preservedOriginal?.type === "message" && preservedOriginal.message.role === "assistant") {
			expect(preservedOriginal.message.content).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "thinking", thinking: "preserve this reasoning" }),
					expect.objectContaining({ type: "toolCall", raw: partialRaw }),
				]),
			);
		}
	});

	it("starts a fresh response after a completed message, keeping the original as an earlier swipe version", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		harnesses.push(harness);
		let capturedReturnPrefill: boolean | undefined;
		let capturedLastRole: string | undefined;
		harness.setResponses([
			fauxAssistantMessage([fauxThinking("completed reasoning"), fauxText("completed response")]),
			(context, options) => {
				capturedReturnPrefill = options?.returnPrefill;
				capturedLastRole = context.messages.at(-1)?.role;
				return fauxAssistantMessage("fresh response");
			},
		]);
		await harness.session.prompt("Hello");
		const originalEntry = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(originalEntry).toBeDefined();

		await harness.session.continue();

		expect(capturedReturnPrefill).toBeFalsy();
		expect(capturedLastRole).toBe("user");
		// The original is set aside as an earlier version of the fresh response, not erased.
		expect(
			harness.session.messages
				.filter((message) => message.role === "assistant")
				.map((message) => getMessageText(message)),
		).toEqual(["fresh response"]);
		const group = harness.session.getSwipeGroup();
		expect(group?.versions.map((entry) => getMessageText(entry.message))).toEqual([
			"completed response",
			"fresh response",
		]);
		expect(group?.currentIndex).toBe(1);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(0);
		const originalAfterContinue = originalEntry && harness.sessionManager.getEntry(originalEntry.id);
		expect(originalAfterContinue).toBeDefined();
		expect(originalAfterContinue?.deletedAt).toBeUndefined();

		// The original and the fresh response are versions of one response now: /delete removes
		// the whole version unit, and /restore brings it back with the earlier thought intact.
		harness.session.softDeleteLastMessages(1);
		const originalAfterDelete = originalEntry && harness.sessionManager.getEntry(originalEntry.id);
		expect(originalAfterDelete).toBeDefined();
		expect(originalAfterDelete?.deletedAt).toBeDefined();
		if (originalAfterDelete?.type === "message" && originalAfterDelete.message.role === "assistant") {
			expect(originalAfterDelete.message.content).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "thinking", thinking: "completed reasoning" }),
					expect.objectContaining({ type: "text", text: "completed response" }),
				]),
			);
		}
		harness.session.restoreDeletedMessages(2);
		expect(harness.sessionManager.getEntry(originalEntry!.id)?.deletedAt).toBeUndefined();
		expect(harness.session.messages.filter((m) => m.role === "assistant").map((m) => getMessageText(m))).toEqual([
			"fresh response",
		]);
	});

	it("preserves an interrupted tool call that lacks raw tokens when starting a fresh response", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		harnesses.push(harness);
		let capturedReturnPrefill: boolean | undefined;
		let capturedLastRole: string | undefined;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxThinking("interrupted reasoning"),
					fauxToolCall("write", { path: "a.txt", content: "hel" }, { id: "call-1" }),
				],
				{ stopReason: "aborted" },
			),
			(context, options) => {
				capturedReturnPrefill = options?.returnPrefill;
				capturedLastRole = context.messages.at(-1)?.role;
				return fauxAssistantMessage("fresh response");
			},
		]);
		await harness.session.prompt("write a file");
		// A trailing harness notification stays in raw history and is stripped
		// from the fresh request together with the interrupted assistant.
		harness.sessionManager.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const originalEntry = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(originalEntry).toBeDefined();

		await harness.session.continue();

		expect(capturedReturnPrefill).toBeFalsy();
		expect(capturedLastRole).toBe("user");
		// The partial is set aside as an earlier swipe version; the fresh response regenerates.
		expect(
			harness.session.messages
				.filter((message) => message.role === "assistant")
				.map((message) => getMessageText(message)),
		).toEqual(["fresh response"]);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(0);
		const preservedOriginal = originalEntry && harness.sessionManager.getEntry(originalEntry.id);
		expect(preservedOriginal).toBeDefined();
		expect(preservedOriginal?.deletedAt).toBeUndefined();
		if (preservedOriginal?.type === "message" && preservedOriginal.message.role === "assistant") {
			expect(preservedOriginal.message.content).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "thinking", thinking: "interrupted reasoning" }),
					expect.objectContaining({ type: "toolCall", id: "call-1" }),
				]),
			);
		}
	});

	it("continues a partial that another model produced when the selected endpoint echoes the prefill", async () => {
		// The flag describes the selected endpoint's echo behavior, not the model that produced the
		// partial: a thought started on one core can be continued on another. The echo check verifies
		// every continuation, so cross-model capture is attempted and verified, not assumed.
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			models: [{ id: "first" }, { id: "second" }],
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");
		expect(harness.session.messages.at(-1)).toMatchObject({ model: "first" });

		// Switch to the other flagged model before continuing.
		await harness.session.setModel(harness.getModel("second")!);
		let capturedReturnPrefill: boolean | undefined;
		let capturedLastRole: string | undefined;
		harness.setResponses([
			(context, options) => {
				capturedReturnPrefill = options?.returnPrefill;
				capturedLastRole = context.messages.at(-1)?.role;
				return fauxAssistantMessage("Partial response continued");
			},
		]);

		await harness.session.continue();

		expect(capturedReturnPrefill).toBe(true);
		expect(capturedLastRole).toBe("assistant");
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("Partial response continued");
	});

	it("regenerates on a model without prefill support instead of sending the partial", async () => {
		const harness = await createHarness({ fauxApi: "openai-completions" });
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");

		let capturedReturnPrefill: boolean | undefined;
		let capturedLastRole: string | undefined;
		harness.setResponses([
			(context, options) => {
				capturedReturnPrefill = options?.returnPrefill;
				capturedLastRole = context.messages.at(-1)?.role;
				return fauxAssistantMessage("Fresh response");
			},
		]);

		await harness.session.continue();

		expect(capturedReturnPrefill).toBeFalsy();
		// The partial is set aside (not sent as a prefill); the request regenerates from the user message.
		expect(capturedLastRole).toBe("user");
		// The partial is not erased: it becomes an earlier swipe version of the fresh response.
		const texts = harness.session.messages.filter((m) => m.role === "assistant").map(getMessageText);
		expect(texts).toEqual(["Fresh response"]);
		const group = harness.session.getSwipeGroup();
		expect(group?.versions.map((entry) => getMessageText(entry.message))).toEqual([
			"Partial response",
			"Fresh response",
		]);
		expect(group?.currentIndex).toBe(1);
	});

	it("announces the transcript change before regenerating, so the UI drops the set-aside partial", async () => {
		const harness = await createHarness({ fauxApi: "openai-completions" });
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");
		const order: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "transcript_changed" || event.type === "agent_start") order.push(event.type);
		});
		harness.setResponses([fauxAssistantMessage("Fresh response")]);

		await harness.session.continue();

		expect(order).toEqual(["transcript_changed", "agent_start"]);
	});

	it("leaves a partial that follows a completed response in place when it cannot be regenerated", async () => {
		const harness = await createHarness({ fauxApi: "openai-completions" });
		harnesses.push(harness);

		// After a compaction the kept range can start at a completed response, directly before the partial.
		harness.sessionManager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
		harness.sessionManager.appendMessage(fauxAssistantMessage("Complete response"));
		harness.sessionManager.appendMessage(fauxAssistantMessage("Partial response", { stopReason: "length" }));
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		await expect(harness.session.continue()).rejects.toThrow("Cannot continue from message role: assistant");

		// Nothing to regenerate from: the partial stays where it was, not set aside.
		const partial = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && getMessageText(entry.message) === "Partial response");
		expect(partial).toBeDefined();
		expect(partial).not.toHaveProperty("deletedAt");
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("Partial response");
	});

	it("sets aside a partial that follows a completed response when a follow-up is queued", async () => {
		const harness = await createHarness({ fauxApi: "openai-completions" });
		harnesses.push(harness);

		harness.sessionManager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
		harness.sessionManager.appendMessage(fauxAssistantMessage("Complete response"));
		harness.sessionManager.appendMessage(fauxAssistantMessage("Partial response", { stopReason: "length" }));
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		// The queued follow-up is delivered after the completed response, without the partial in its context.
		harness.session.agent.followUp({ role: "user", content: "Next question", timestamp: Date.now() });
		let sent: string[] = [];
		harness.setResponses([
			(context) => {
				sent = context.messages
					.filter((m) => m.role === "user" || m.role === "assistant")
					.map((m) => getMessageText(m));
				return fauxAssistantMessage("Answer");
			},
		]);

		await harness.session.continue();

		expect(sent).toEqual(["Hello", "Complete response", "Next question"]);
	});

	it("keeps a model switch made after the partial when regenerating it", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			models: [{ id: "first" }, { id: "second" }],
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");
		// Interrupted, then the user switches models before continuing.
		await harness.session.setModel(harness.getModel("second")!);
		let requestedModel: string | undefined;
		harness.setResponses([
			(_context, _options, _state, model) => {
				requestedModel = model.id;
				return fauxAssistantMessage("Fresh response");
			},
		]);

		await harness.session.continue();

		expect(requestedModel).toBe("second");
		const branch = harness.sessionManager.getBranch();
		expect(branch.some((entry) => entry.type === "model_change" && entry.modelId === "second")).toBe(true);
		const chat = harness.session.messages.filter((m) => m.role === "user" || m.role === "assistant");
		expect(chat.map(getMessageText)).toEqual(["Hello", "Fresh response"]);
		// The partial is soft-deleted: /restore brings it back.
		const partial = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && getMessageText(entry.message) === "Partial response");
		expect(partial).toMatchObject({ deletedAt: expect.any(String) });
	});

	it("keeps earlier swipe versions when regenerating an interrupted version without prefill support", async () => {
		const harness = await createHarness({ fauxApi: "openai-completions" });
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("answer v1")]);
		await harness.session.prompt("question");
		harness.appendResponses([fauxAssistantMessage("partial v2", { stopReason: "aborted" })]);
		await harness.session.regenerateSwipe(harness.session.getSwipeGroup()!);
		harness.appendResponses([fauxAssistantMessage("answer v3")]);

		await harness.session.continue();

		const group = harness.session.getSwipeGroup()!;
		expect(group.versions.map((entry) => getMessageText(entry.message))).toEqual([
			"answer v1",
			"partial v2",
			"answer v3",
		]);
		expect(group.currentIndex).toBe(2);
	});

	it("falls back to normal continue when the last message is a user message", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("First response"), fauxAssistantMessage("Second response")]);
		await harness.session.prompt("Hello");

		// Session has [user, assistant]. Continue normally (no prefill) from the
		// assistant message is not the path here — we test user-last continue by
		// deleting the assistant and continuing from the user message.
		harness.session.deleteLastMessages(1);
		expect(harness.session.messages.filter((m) => m.role !== "system").map((message) => message.role)).toEqual([
			"user",
		]);

		await harness.session.agent.continue();

		expect(harness.session.messages.filter((m) => m.role !== "system").map((message) => message.role)).toEqual([
			"user",
			"assistant",
		]);
		expect(getMessageText(harness.session.messages[2]!)).toBe("Second response");
	});

	it("restores the original message when the continuation is aborted mid-echo", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		// An interrupted message is the prefill candidate for continuation.
		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");
		const prefillText = getMessageText(harness.session.messages[2]!);
		expect(prefillText).toBe("Partial response");

		setOpenaiCompletions(harness);
		harness.session.agent.streamFunction = ((_model, _context, _options) => {
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			// The abort arrived before the echo completed: the streamed partial
			// contains only a prefix of the prefill.
			pushAbortedResult(stream, fauxAssistantMessage("Part", { stopReason: "aborted" }));
			return stream;
		}) as StreamFn;

		await harness.session.continue();

		// The original message is back; nothing was lost.
		expect(getMessageText(harness.session.messages[2]!)).toBe("Partial response");
	});

	it("keeps the streamed replacement when the abort arrives after the echo completed", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");

		setOpenaiCompletions(harness);
		harness.session.agent.streamFunction = ((_model, _context, _options) => {
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			// The abort arrived after the echo completed: the streamed partial
			// contains the full prefill plus new tokens, so it is kept.
			pushAbortedResult(stream, fauxAssistantMessage("Partial response continued", { stopReason: "aborted" }));
			return stream;
		}) as StreamFn;

		await harness.session.continue();

		// The streamed replacement with its new tokens is kept.
		expect(getMessageText(harness.session.messages[2]!)).toBe("Partial response continued");
	});

	it("restores the original message when the echoed content does not match the prefill", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		// An interrupted message is the prefill candidate for continuation.
		harness.setResponses([fauxAssistantMessage("Partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("Hello");

		setOpenaiCompletions(harness);
		harness.session.agent.streamFunction = ((_model, _context, _options) => {
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			queueMicrotask(() => {
				// The model did not reproduce the prefill; the echo mismatches.
				stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("Different text") });
			});
			return stream;
		}) as StreamFn;

		await expect(harness.session.continue()).rejects.toThrow(/echo mismatch/i);

		// The original message is restored; the mismatched echo is not kept.
		expect(getMessageText(harness.session.messages[2]!)).toBe("Partial response");
	});

	it("does not re-send the prefill on later turns of a multi-turn continuation", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		// An interrupted message: text only, aborted mid-run. A text prefill is
		// continuable; the continuation response may add a tool call of its own.
		harness.setResponses([
			fauxAssistantMessage([fauxText("partial ")], {
				stopReason: "aborted",
			}),
		]);
		await harness.session.prompt("Hello");

		setOpenaiCompletions(harness);
		const turnCaptures: Array<{ returnPrefill: boolean | undefined; lastRole: string }> = [];
		harness.session.agent.streamFunction = ((_model, context, options) => {
			turnCaptures.push({
				returnPrefill: options?.returnPrefill,
				lastRole: context.messages[context.messages.length - 1]?.role ?? "none",
			});
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			queueMicrotask(() => {
				if (turnCaptures.length === 1) {
					// Turn 1 of the continuation: echo the prefill text, then call a
					// tool as new content after the echo.
					stream.push({
						type: "done",
						reason: "toolUse",
						message: fauxAssistantMessage(
							[fauxText("partial "), fauxToolCall("doesnotexist", {}, { id: "tc1" })],
							{ stopReason: "toolUse" },
						),
					});
				} else {
					stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("answer") });
				}
			});
			return stream;
		}) as StreamFn;

		await harness.session.continue();

		expect(turnCaptures.length).toBe(2);
		// Turn 1 carries the prefill continuation request.
		expect(turnCaptures[0].returnPrefill).toBe(true);
		expect(turnCaptures[0].lastRole).toBe("assistant");
		// Turn 2 must not carry returnPrefill, and the request must not end with
		// the stale prefill assistant message re-appended after the tool result.
		// With both bugs the provider kept re-echoing the old partial on every
		// turn of the continued run instead of answering the tool result.
		expect(turnCaptures[1].returnPrefill).toBeFalsy();
		expect(turnCaptures[1].lastRole).toBe("toolResult");
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("answer");
	});

	it("continues a trailing edited assistant message via prefill", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("original answer")]);
		await harness.session.prompt("question");

		// A trailing edited message marked aborted=true via the edit tag is resumed
		// from the edit point via prefill continuation instead of regenerating.
		harness.session.applyMessageEdits(
			'<pi_edit id="0" role="assistant" aborted="true"><pi_content>edited answer</pi_content></pi_edit>',
		);

		setOpenaiCompletions(harness);
		let capturedReturnPrefill: boolean | undefined;
		harness.session.agent.streamFunction = ((_model, _context, options) => {
			capturedReturnPrefill = options?.returnPrefill;
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("edited answer continued") });
			});
			return stream;
		}) as StreamFn;

		await harness.session.continue();
		expect(capturedReturnPrefill).toBe(true);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("edited answer continued");
	});

	it("continues successfully after a previous run was aborted", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		setOpenaiCompletions(harness);

		// First run: the stream stays open until aborted, simulating Esc
		// mid-stream. The aborted partial becomes the prefill candidate, and the
		// abort request flag must not leak into the continuation below.
		harness.session.agent.streamFunction = ((_model, _context, options) => {
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			options?.signal?.addEventListener("abort", () => {
				stream.push({
					type: "error",
					reason: "aborted",
					error: fauxAssistantMessage("Partial response", { stopReason: "aborted" }),
				});
			});
			queueMicrotask(() => {
				void harness.session.abort();
			});
			return stream;
		}) as StreamFn;
		await harness.session.prompt("Hello");
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("Partial response");

		// A stale abort request from the aborted run would kill this continuation
		// at agent_start, leaving an aborted message instead of the echoed
		// prefill plus new tokens. The abort lands before the stream function is
		// invoked, so the stream sees an already-aborted signal rather than an
		// abort event (which never re-fires on an already-aborted signal).
		harness.session.agent.streamFunction = ((_model, _context, options) => {
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			queueMicrotask(() => {
				if (options?.signal?.aborted) {
					stream.push({
						type: "error",
						reason: "aborted",
						error: fauxAssistantMessage("", { stopReason: "aborted" }),
					});
					return;
				}
				stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("Partial response continued") });
			});
			return stream;
		}) as StreamFn;
		await harness.session.continue();

		const last = harness.session.messages.at(-1)! as AssistantMessage;
		expect(getMessageText(last)).toBe("Partial response continued");
		expect(last.stopReason).toBe("stop");
	});

	it("resumes after a queued compaction without prefill-continuing the tool-result turn", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(harness);

		let resumeReturnPrefill: boolean | undefined;
		let resumeLastRole: string | undefined;
		harness.setResponses([
			// The prompt's turn ends with a tool call whose result is pending.
			fauxAssistantMessage(fauxToolCall("doesnotexist", {}), { stopReason: "toolUse" }),
			// The queued compaction's summarization request.
			fauxAssistantMessage(SUMMARY_TEXT),
			(context, options) => {
				// The resumed run continues plainly from the tool result.
				resumeReturnPrefill = options?.returnPrefill;
				const last = context.messages[context.messages.length - 1];
				resumeLastRole = last?.role ?? "none";
				return fauxAssistantMessage("resumed");
			},
		]);

		harness.session.queueCompact();
		await harness.session.prompt("start");

		// Exactly one compaction entry: the resume must not duplicate it.
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		// The resume ran as a plain continuation from the tool result.
		expect(resumeReturnPrefill).toBeFalsy();
		expect(resumeLastRole).toBe("toolResult");
		expect(getAssistantTexts(harness)).toContain("resumed");
	});

	it("regenerating without prefill support keeps the compaction and the partial", async () => {
		// An endpoint without supportsPrefillContinuation: the partial cannot be continued.
		const harness = await createHarness({
			fauxApi: "openai-completions",
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("partial response", { stopReason: "aborted" })]);
		await harness.session.prompt("second question");

		harness.setResponses([fauxAssistantMessage("compact summary")]);
		await harness.session.compact();
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);

		let sent: string[] = [];
		harness.setResponses([
			(context) => {
				// The leading system message stays in the request; check the conversation only.
				sent = context.messages.filter((m) => m.role !== "system").map((m) => getMessageText(m));
				return fauxAssistantMessage("fresh response");
			},
		]);

		await expect(harness.session.continue()).resolves.toBeUndefined();

		// The compaction stays in effect: with keepRecentTokens 1 it kept only the partial, so the
		// request is its summary alone, without the summarized history or the partial.
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("compact summary");
		expect(sent).not.toContain("second question");
		// The partial is set aside, not erased: /restore brings it back.
		const partial = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && getMessageText(entry.message) === "partial response");
		expect(partial).toMatchObject({ deletedAt: expect.any(String) });
	});

	it("regenerating a partial the compaction kept first does not bring back the summarized history", async () => {
		const harness = await createHarness({ fauxApi: "openai-completions" });
		harnesses.push(harness);
		const now = Date.now();
		harness.sessionManager.appendMessage({ role: "user", content: "old question", timestamp: now - 2000 });
		harness.sessionManager.appendMessage(fauxAssistantMessage("old answer", { timestamp: now - 1000 }));
		const partialId = harness.sessionManager.appendMessage(
			fauxAssistantMessage("partial response", { stopReason: "length", timestamp: now }),
		);
		// The compaction kept only the partial; everything before it is in the summary.
		harness.sessionManager.appendCompaction("compact summary", partialId, 1000);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		let sent: string[] = [];
		harness.setResponses([
			(context) => {
				// The leading system message stays in the request; check the conversation only.
				sent = context.messages.filter((m) => m.role !== "system").map((m) => getMessageText(m));
				return fauxAssistantMessage("fresh response");
			},
		]);

		await expect(harness.session.continue()).resolves.toBeUndefined();

		// The request carries the summary only, not the summarized history.
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("compact summary");
		expect(sent).not.toContain("old question");
		expect(sent).not.toContain("partial response");
	});
});

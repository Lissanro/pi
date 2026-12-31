import type { StreamFn } from "@earendil-works/pi-agent-core";
import { fauxThinking } from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	fauxAssistantMessage,
	type Message,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("AgentSession identity prefill", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	function captureStream(harness: Harness): {
		contexts: Message[][];
		options: Array<Record<string, unknown> | undefined>;
	} {
		const contexts: Message[][] = [];
		const options: Array<Record<string, unknown> | undefined> = [];
		harness.session.agent.streamFunction = ((_model, context, streamOptions) => {
			contexts.push(context.messages);
			options.push(streamOptions as Record<string, unknown> | undefined);
			const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
				(event) => event.type === "done" || event.type === "error",
				(event) => {
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					throw new Error("Unexpected event type");
				},
			);
			queueMicrotask(() => {
				stream.push({
					type: "done",
					reason: "stop",
					message: fauxAssistantMessage("Response"),
				});
			});
			return stream;
		}) as StreamFn;
		return { contexts, options };
	}

	it("sends the sampled assistant reasoning as the trailing context message with returnPrefill", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: {
				incomingMessagePrefixes: [{ class: "assistant", prefix: "I am Lissanro.", probability: 1 }],
			},
		});
		harnesses.push(harness);
		const { contexts, options } = captureStream(harness);

		await harness.session.prompt("Hello");

		// The request context ended with the synthetic prefill after the user message.
		const last = contexts[0]?.at(-1);
		expect(last?.role).toBe("assistant");
		const content = (last?.content as Array<{ type: string; thinking?: string; thinkingSignature?: string }>) ?? [];
		const thinking = content.find((block) => block.type === "thinking");
		expect(thinking?.thinking).toBe("I am Lissanro.");
		expect(thinking?.thinkingSignature).toBe("reasoning_content");
		expect(options[0]?.returnPrefill).toBe(true);

		// The prefill never entered the transcript: [system, user, assistant(response)].
		const roles = harness.session.messages.map((message) => message.role);
		expect(roles.filter((role) => role !== "system")).toEqual(["user", "assistant"]);
		expect(harness.session.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
	});

	it("sends nothing when no assistant item is configured", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		harnesses.push(harness);
		const { contexts, options } = captureStream(harness);

		await harness.session.prompt("Hello");

		expect(contexts[0]?.at(-1)?.role).toBe("user");
		expect(options[0]?.returnPrefill).toBeUndefined();
	});

	it("skips the prefill for models without prefill support", async () => {
		const harness = await createHarness({
			settings: {
				incomingMessagePrefixes: [{ class: "assistant", prefix: "I am Lissanro.", probability: 1 }],
			},
		});
		harnesses.push(harness);
		const { contexts, options } = captureStream(harness);

		await harness.session.prompt("Hello");

		expect(contexts[0]?.at(-1)?.role).toBe("user");
		expect(options[0]?.returnPrefill).toBeUndefined();
	});

	it("records the user prefix on the message entry and the assistant prefill as a custom entry", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: {
				incomingMessagePrefixes: [
					{ class: "user", prefix: "P: ", probability: 1 },
					{ class: "assistant", prefix: "I am Lissanro.", probability: 1 },
				],
			},
		});
		harnesses.push(harness);
		captureStream(harness);

		await harness.session.prompt("Hello");

		const entries = harness.sessionManager.getEntries();
		const userEntry = entries.find(
			(entry): entry is Extract<SessionEntry, { type: "message" }> =>
				entry.type === "message" && entry.message.role === "user",
		);
		if (!userEntry) throw new Error("expected a user message entry");
		const userMessage = userEntry.message;
		if (userMessage.role !== "user") throw new Error("expected a user message");
		expect(userMessage.incomingPrefix).toBe("P: ");

		const recordIndex = entries.findIndex(
			(entry) => entry.type === "custom" && entry.customType === "incoming-prefix",
		);
		expect(recordIndex).toBeGreaterThan(-1);
		const record = entries[recordIndex] as Extract<SessionEntry, { type: "custom" }>;
		expect(record.data).toEqual({ class: "assistant", text: "I am Lissanro." });
		// The record sits after the user message entry, matching the request order.
		expect(recordIndex).toBeGreaterThan(entries.indexOf(userEntry));

		// The record is a custom entry: it never becomes an LLM message.
		const roles = harness.session.messages.map((message) => message.role);
		expect(roles.filter((role) => role !== "system")).toEqual(["user", "assistant"]);
	});

	it("records no prefix entries when no items are configured", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		harnesses.push(harness);
		captureStream(harness);

		await harness.session.prompt("Hello");

		const entries = harness.sessionManager.getEntries();
		expect(entries.some((entry) => entry.type === "custom" && entry.customType === "incoming-prefix")).toBe(false);
		const userEntry = entries.find(
			(entry): entry is Extract<SessionEntry, { type: "message" }> =>
				entry.type === "message" && entry.message.role === "user",
		);
		const userMessage = userEntry?.message;
		if (userMessage?.role !== "user") throw new Error("expected a user message");
		expect(userMessage.incomingPrefix).toBeUndefined();
	});

	it("attaches the sampled prefix to the run's first assistant response", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: {
				incomingMessagePrefixes: [{ class: "assistant", prefix: "I am Lissanro.", probability: 1 }],
			},
		});
		harnesses.push(harness);
		captureStream(harness);

		await harness.session.prompt("Hello");

		const assistantEntries = harness.sessionManager
			.getEntries()
			.filter(
				(entry): entry is Extract<SessionEntry, { type: "message" }> =>
					entry.type === "message" && entry.message.role === "assistant",
			);
		expect(assistantEntries).toHaveLength(1);
		const response = assistantEntries[0].message;
		if (response.role !== "assistant") throw new Error("expected an assistant message");
		expect(response.incomingPrefix).toBe("I am Lissanro.");

		// The streamed faux response does not echo the prefill; the field records
		// the seam independently of the echo and never adds reasoning text.
		expect(response.content.some((block) => block.type === "thinking")).toBe(false);
	});

	it("marks the streamed start and update copies with the pending prefix before first render", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: {
				incomingMessagePrefixes: [{ class: "assistant", prefix: "I am Lissanro.", probability: 1 }],
			},
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage([fauxThinking("I am Lissanro. My own thought continues.")])]);

		await harness.session.prompt("Hello");

		// The UI renders each delta from the start/update copies, so the copies
		// carry the seam before first render and the streaming component strips
		// the echoed prefill mid-stream instead of self-healing at message_end.
		const streamedCopies = [...harness.eventsOfType("message_start"), ...harness.eventsOfType("message_update")]
			.map((event) => event.message)
			.filter((message): message is AssistantMessage => message.role === "assistant");
		expect(streamedCopies.length).toBeGreaterThan(0);
		for (const copy of streamedCopies) {
			expect(copy.incomingPrefix).toBe("I am Lissanro.");
		}
	});

	it("re-applies a fresh prefill per run and never stores one in the transcript", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
			settings: {
				incomingMessagePrefixes: [{ class: "assistant", prefix: "I am Lissanro.", probability: 1 }],
			},
		});
		harnesses.push(harness);
		const { contexts } = captureStream(harness);

		await harness.session.prompt("Hello");
		await harness.session.prompt("Again");

		// Each run start samples a prefill trailing after its user message.
		expect(contexts.length).toBe(2);
		for (const context of contexts) {
			const last = context.at(-1);
			expect(last?.role).toBe("assistant");
			expect((last?.content as Array<{ type: string; thinking?: string }>).some((b) => b.type === "thinking")).toBe(
				true,
			);
		}

		// The transcript keeps only real messages: no prefill ever persists.
		const stored = harness.session.messages.filter((message) => message.role !== "system");
		expect(stored.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		for (const message of stored) {
			if (message.role !== "assistant") continue;
			const content = message.content as Array<{ type: string }>;
			expect(content.some((block) => block.type === "thinking")).toBe(false);
		}
	});
});

import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	fauxAssistantMessage,
	type Message,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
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

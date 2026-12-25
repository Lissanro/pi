import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { createUserPrefixApplier, incomingPrefixText, sampleIncomingPrefixItem } from "../src/core/incoming-prefix.ts";
import type { IncomingMessagePrefixItem } from "../src/core/settings-schema.ts";

function userMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function textOf(message: AgentMessage): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function item(
	class_: "user" | "assistant",
	prefix: string | null,
	probability: number | null,
): IncomingMessagePrefixItem {
	return { class: class_, prefix, probability };
}

describe("sampleIncomingPrefixItem", () => {
	it("normalizes weights within a class: 1.0 and 1.0 become 0.5 and 0.5", () => {
		const items = [item("user", "a", 1.0), item("user", "b", 1.0)];
		vi.spyOn(Math, "random").mockReturnValue(0.25);
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("a");
		vi.mocked(Math.random).mockReturnValue(0.75);
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("b");
		vi.restoreAllMocks();
	});

	it("weights scale proportionally: 3.0 wins three quarters against 1.0", () => {
		const items = [item("user", "heavy", 3.0), item("user", "light", 1.0)];
		vi.spyOn(Math, "random").mockReturnValue(0.7);
		// roll = 0.7 * 4 = 2.8; heavy takes [0, 3) -> heavy
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("heavy");
		vi.mocked(Math.random).mockReturnValue(0.9);
		// roll = 3.6; heavy leaves 0.6; light takes [3, 4) -> light
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("light");
		vi.restoreAllMocks();
	});

	it("classes sample independently", () => {
		const items = [item("user", "u", 1.0), item("assistant", "s", 1.0)];
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("u");
		expect(sampleIncomingPrefixItem(items, "assistant")?.prefix).toBe("s");
	});

	it("null probability disables an item while keeping it around", () => {
		const items = [item("user", "disabled", null), item("user", "enabled", 1.0)];
		vi.spyOn(Math, "random").mockReturnValue(0.99);
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("enabled");
		vi.restoreAllMocks();
	});

	it("zero and negative weights never win", () => {
		const items = [item("user", "zero", 0), item("user", "negative", -1), item("user", "live", 1.0)];
		vi.spyOn(Math, "random").mockReturnValue(0.99);
		expect(sampleIncomingPrefixItem(items, "user")?.prefix).toBe("live");
		vi.restoreAllMocks();
	});

	it("returns undefined with no items, no enabled items, or no positive weight", () => {
		expect(sampleIncomingPrefixItem(undefined, "user")).toBeUndefined();
		expect(sampleIncomingPrefixItem([], "user")).toBeUndefined();
		expect(sampleIncomingPrefixItem([item("user", "a", null)], "user")).toBeUndefined();
		expect(sampleIncomingPrefixItem([item("user", "a", 0)], "user")).toBeUndefined();
	});

	it("sampled items with null or empty prefix come back for the caller to omit", () => {
		vi.spyOn(Math, "random").mockReturnValue(0.0);
		const items = [item("assistant", null, 1.0), item("assistant", "", 1.0), item("assistant", "real", 1.0)];
		// roll 0 -> first candidate (null prefix)
		expect(sampleIncomingPrefixItem(items, "assistant")?.prefix).toBeNull();
		vi.mocked(Math.random).mockReturnValue(0.5);
		// roll 1.5 -> second candidate (empty prefix)
		expect(sampleIncomingPrefixItem(items, "assistant")?.prefix).toBe("");
		vi.restoreAllMocks();
	});

	it("ignores items whose shape does not match the settings schema", () => {
		// Settings files are JSON parsed without schema validation; malformed
		// items must be skipped, not crash or corrupt the draw.
		const malformed = [
			{ class: "user", prefix: "a", probability: "1.0" },
			{ class: "user", prefix: "b", probability: null },
			{ class: 42, prefix: "c", probability: 1.0 },
			{ prefix: "d", probability: 1.0 },
		] as unknown as IncomingMessagePrefixItem[];
		expect(sampleIncomingPrefixItem(malformed, "user")).toBeUndefined();
	});
});

describe("incomingPrefixText", () => {
	it("returns undefined for undefined items, null and empty prefixes", () => {
		expect(incomingPrefixText(undefined)).toBeUndefined();
		expect(incomingPrefixText(item("user", null, 1.0))).toBeUndefined();
		expect(incomingPrefixText(item("user", "", 1.0))).toBeUndefined();
	});

	it("returns the prefix text of a contributing item", () => {
		expect(incomingPrefixText(item("user", "text", 1.0))).toBe("text");
	});
});

describe("createUserPrefixApplier", () => {
	it("prepends the sampled prefix to user message text and leaves other messages alone", () => {
		const applier = createUserPrefixApplier(() => [item("user", "P: ", 1.0)]);
		const assistant: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Hi" }],
			api: "openai-completions",
			provider: "p",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const stringUser: AgentMessage = { role: "user", content: "raw", timestamp: Date.now() };
		const result = applier([userMessage("Hello"), assistant, stringUser]);

		expect(textOf(result[0])).toBe("P: Hello");
		expect(result[1]).toBe(assistant);
		// String-content user messages have no text blocks to prefix.
		expect(result[2]).toBe(stringUser);
	});

	describe("createUserPrefixApplier sampling", () => {
		it("samples once: later setting changes do not rewrite rendered history", () => {
			let items: IncomingMessagePrefixItem[] | undefined = [item("user", "first ", 1.0)];
			const applier = createUserPrefixApplier(() => items);
			expect(textOf(applier([userMessage("one")])[0])).toBe("first one");

			items = [item("user", "second ", 1.0)];
			expect(textOf(applier([userMessage("two")])[0])).toBe("first two");
		});

		it("passes messages through unchanged when no item is configured", () => {
			let items: IncomingMessagePrefixItem[] | undefined;
			const applier = createUserPrefixApplier(() => items);
			const messages = [userMessage("Hello")];
			expect(applier(messages)).toBe(messages);

			items = [item("user", null, 1.0)];
			expect(applier(messages)).toBe(messages);
		});
	});
});

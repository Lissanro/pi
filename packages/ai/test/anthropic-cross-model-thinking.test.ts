import { describe, expect, it } from "vitest";
import { stream } from "../src/api/anthropic-messages.ts";
import type { AssistantMessage, FetchFunction, Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Test Claude",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
};

const compatModel: Model<"anthropic-messages"> = {
	...model,
	compat: { allowEmptySignature: true },
};

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(
	source: { model: string; provider: string },
	content: AssistantMessage["content"],
): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: source.provider,
		model: source.model,
		content,
		usage,
		stopReason: "toolUse",
		timestamp: 0,
	};
}

function messages(previous: AssistantMessage): Message[] {
	return [
		{ role: "user", content: "Read a.py", timestamp: 0 },
		previous,
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read_file",
			content: [{ type: "text", text: "x = 1" }],
			isError: false,
			timestamp: 0,
		},
		{ role: "user", content: "Explain.", timestamp: 0 },
	];
}

async function sentBlocks(
	model: Model<"anthropic-messages">,
	history: Message[],
): Promise<Array<{ type: string; [key: string]: unknown }>> {
	let body = "";
	const fetch: FetchFunction = async (_url, init) => {
		body = String(init?.body);
		return new Response("", { status: 500 });
	};
	await stream(model, normalizeContext({ messages: history }), {
		headers: { "x-api-key": "token" },
		fetch,
	}).result();
	const parsed = JSON.parse(body) as { messages: Array<{ content: Array<{ type: string }> }> };
	// The converted history: user, assistant, tool result, user. The assistant turn is index 1.
	return parsed.messages[1]!.content as Array<{ type: string }>;
}

describe("anthropic thinking replay across models", () => {
	it("replays the same model's signed thinking as thinking", async () => {
		const blocks = await sentBlocks(
			model,
			messages(
				assistant({ model: "claude-test", provider: "anthropic" }, [
					{ type: "thinking", thinking: "Read the file first.", thinkingSignature: "sig-of-this-model" },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
				]),
			),
		);
		expect(blocks).toEqual([
			{ type: "thinking", thinking: "Read the file first.", signature: "sig-of-this-model" },
			{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.py" } },
		]);
	});

	it("keeps another model's signed thinking as thinking with the signature dropped when the target accepts unsigned thinking", async () => {
		const blocks = await sentBlocks(
			compatModel,
			messages(
				assistant({ model: "claude-other", provider: "anthropic" }, [
					{ type: "thinking", thinking: "Read the file first.", thinkingSignature: "sig-of-another-model" },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
				]),
			),
		);
		expect(blocks).toEqual([
			{ type: "thinking", thinking: "Read the file first.", signature: "" },
			{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.py" } },
		]);
	});

	it("keeps another model's unsigned thinking as thinking when the target accepts unsigned thinking", async () => {
		const blocks = await sentBlocks(
			compatModel,
			messages(
				assistant({ model: "claude-other", provider: "anthropic" }, [
					{ type: "thinking", thinking: "Read the file first." },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
				]),
			),
		);
		expect(blocks).toEqual([
			{ type: "thinking", thinking: "Read the file first.", signature: "" },
			{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.py" } },
		]);
	});

	it("falls another model's signed thinking back to text only when the target requires signatures it cannot match", async () => {
		const blocks = await sentBlocks(
			model,
			messages(
				assistant({ model: "claude-other", provider: "anthropic" }, [
					{ type: "thinking", thinking: "Read the file first.", thinkingSignature: "sig-of-another-model" },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
				]),
			),
		);
		expect(blocks).toEqual([
			{ type: "text", text: "Read the file first." },
			{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.py" } },
		]);
	});

	it("drops another model's redacted thinking: the payload is bound to its model", async () => {
		const blocks = await sentBlocks(
			model,
			messages(
				assistant({ model: "claude-other", provider: "anthropic" }, [
					{ type: "thinking", thinking: "", thinkingSignature: "cmVkYWN0ZWQtcGF5bG9hZA==", redacted: true },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
				]),
			),
		);
		expect(blocks).toEqual([{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.py" } }]);
	});

	it("keeps the same model's redacted thinking for multi-turn continuity", async () => {
		const blocks = await sentBlocks(
			model,
			messages(
				assistant({ model: "claude-test", provider: "anthropic" }, [
					{ type: "thinking", thinking: "", thinkingSignature: "cmVkYWN0ZWQtcGF5bG9hZA==", redacted: true },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
				]),
			),
		);
		expect(blocks).toEqual([
			{ type: "redacted_thinking", data: "cmVkYWN0ZWQtcGF5bG9hZA==" },
			{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.py" } },
		]);
	});
});

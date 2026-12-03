import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type { AssistantMessage, Model, OpenAICompletionsCompat } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const emptyUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const compat = {
	supportsStore: true,
	supportsDeveloperRole: true,
	supportsReasoningEffort: true,
	supportsUsageInStreaming: true,
	supportsPrefillContinuation: false,
	supportsFinishReason: true,
	maxTokensField: "max_completion_tokens",
	requiresToolResultName: false,
	requiresAssistantAfterToolResult: false,
	requiresNonNullAssistantContent: false,
	requiresToolsWithToolHistory: false,
	requiresThinkingAsText: false,
	requiresReasoningContentOnAssistantMessages: false,
	thinkingFormat: "qwen-chat-template",
	openRouterRouting: {},
	vercelGatewayRouting: {},
	chatTemplateKwargs: {},
	chatTemplateArgs: {},
	zaiToolStream: false,
	supportsThinkingTokenBudget: false,
	thinkingTokenBudgetField: undefined,
	supportsStrictMode: true,
	supportsOpenAIGrammarTools: false,
	supportsMidConvoSystemMessages: false,
	supportsMidConvoToolAdditions: false,
	cacheControlFormat: undefined,
	sendSessionAffinityHeaders: false,
	sessionAffinityFormat: "openai",
	supportsLongCacheRetention: true,
} satisfies Omit<
	Required<OpenAICompletionsCompat>,
	"cacheControlFormat" | "promptCacheKeyMode" | "thinkingTokenBudgetField" | "vllmPriority"
> & {
	cacheControlFormat?: OpenAICompletionsCompat["cacheControlFormat"];
	thinkingTokenBudgetField?: OpenAICompletionsCompat["thinkingTokenBudgetField"];
};

function buildModel(baseUrl: string): Model<"openai-completions"> {
	return {
		id: "partial-model",
		name: "Partial Model",
		api: "openai-completions",
		provider: "partial-provider",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: emptyUsage,
		contextWindow: 128000,
		maxTokens: 4096,
		compat,
	};
}

function chunk(delta: unknown): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-partial",
		object: "chat.completion.chunk",
		created: 0,
		model: "partial-model",
		choices: [{ index: 0, finish_reason: null, delta }],
	})}\n\n`;
}

/**
 * Server that starts a write tool call and streams its content argument in distinct
 * pieces, then never finishes the call. `dieAfterPieces` destroys the connection
 * mid-stream instead, simulating a server-side failure such as context overflow.
 */
async function startToolCallServer(dieAfterPieces: number | undefined): Promise<{ port: number; server: http.Server }> {
	const server = http.createServer(async (req, res) => {
		if (req.method !== "POST" || req.url !== "/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		for await (const _chunk of req) void _chunk;
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		res.write(chunk({ role: "assistant", content: null }));
		res.write(
			chunk({
				tool_calls: [
					{
						index: 0,
						id: "call_1",
						type: "function",
						function: { name: "write", arguments: `{"path":"big.txt","content":"` },
					},
				],
			}),
		);
		// Pieces stay valid JSON-so-far: one open content string that only grows, like a model
		// streaming a large file argument.
		let piece = 0;
		const timer = setInterval(() => {
			piece++;
			res.write(
				chunk({
					tool_calls: [{ index: 0, function: { arguments: `piece ${piece} of the file body; more is coming. ` } }],
				}),
			);
			if (dieAfterPieces !== undefined && piece >= dieAfterPieces) {
				clearInterval(timer);
				// Let the last write flush before tearing the connection down.
				setTimeout(() => res.destroy(), 30);
			}
		}, 10);
		req.on("close", () => clearInterval(timer));
	});
	await once(server.listen(0), "listening");
	const port = (server.address() as AddressInfo).port;
	return { port, server };
}

function streamedToolCallArguments(partial: unknown): string {
	const message = (partial as { content?: Array<{ type: string; arguments?: Record<string, unknown> }> }).content;
	const toolCall = message?.find((block) => block.type === "toolCall");
	return String(toolCall?.arguments?.content ?? "");
}

async function finalMessage(
	response: AsyncIterable<{ type: string; [key: string]: unknown }>,
	onEvent?: (event: { type: string; [key: string]: unknown }) => void,
): Promise<AssistantMessage> {
	for await (const event of response) {
		onEvent?.(event);
		if (event.type === "error") return (event as unknown as { error: AssistantMessage }).error;
		if (event.type === "done") return (event as unknown as { message: AssistantMessage }).message;
	}
	throw new Error("stream ended without a final message");
}

describe("openai-completions interrupted tool call arguments", () => {
	it("keeps the streamed partial arguments when the request is aborted mid-call", async () => {
		const { port, server } = await startToolCallServer(undefined);
		const controller = new AbortController();
		const response = streamOpenAICompletions(
			buildModel(`http://127.0.0.1:${port}`),
			normalizeContext({ messages: [{ role: "user", content: "write the file", timestamp: 1 }] }),
			{ apiKey: "test-key", signal: controller.signal },
		);
		let sawThirdPiece = false;
		const message = await finalMessage(response, (event) => {
			if (sawThirdPiece) return;
			if (event.type === "toolcall_delta" && streamedToolCallArguments((event as any).partial).includes("piece 3")) {
				sawThirdPiece = true;
				controller.abort();
			}
		});
		server.close();
		server.closeAllConnections();

		expect(sawThirdPiece).toBe(true);
		expect(message.stopReason).toBe("aborted");
		const toolCall = message.content.find((block) => block.type === "toolCall");
		expect(toolCall).toBeDefined();
		const args = (toolCall as { arguments: Record<string, unknown> }).arguments;
		expect(args.path).toBe("big.txt");
		expect(String(args.content)).toContain("piece 3");
	});

	it("keeps the streamed partial arguments when the server dies mid-call", async () => {
		const { port, server } = await startToolCallServer(1);
		const response = streamOpenAICompletions(
			buildModel(`http://127.0.0.1:${port}`),
			normalizeContext({ messages: [{ role: "user", content: "write the file", timestamp: 1 }] }),
			{ apiKey: "test-key" },
		);
		const message = await finalMessage(response);
		server.close();
		server.closeAllConnections();

		expect(message.stopReason).toBe("error");
		const toolCall = message.content.find((block) => block.type === "toolCall");
		expect(toolCall).toBeDefined();
		const args = (toolCall as { arguments: Record<string, unknown> }).arguments;
		expect(args.path).toBe("big.txt");
		expect(String(args.content)).toContain("piece 1");
	});
});

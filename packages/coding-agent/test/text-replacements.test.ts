import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	Provider,
	Tool,
	ToolCall,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { lazyStream, normalizeContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, test } from "vitest";
import { ModelConfig } from "../src/core/model-config.ts";
import { composeModelProvider } from "../src/core/provider-composer.ts";
import { encodePromptContext, type TextReplacement } from "../src/core/text-replacements.ts";
import { createEditTool, type EditToolInput } from "../src/core/tools/edit.ts";
import { createWriteTool, type WriteToolInput } from "../src/core/tools/write.ts";

const PROVIDER_ID = "replacement-test";
const BASE_URL = "http://localhost:5000/v1";
const MARKER = "<marker>";
const QUOTED = '<quoted"token>';
const RULES: TextReplacement[] = [
	{ from: MARKER, to: "#_#marker#_#" },
	{ from: QUOTED, to: "#_#quoted#_#" },
];

function fakeModel(): Model<Api> {
	return {
		id: "test-model",
		name: "Test model",
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
		reasoning: true,
	};
}

function emptyAssistant(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function splitEveryCharacter(text: string): string[] {
	return text.split("");
}

/** Build a realistic provider stream whose visible text and JSON arguments contain encoded placeholders. */
function replacementStream(
	model: Model<Api>,
	options: { toolName?: string; argumentsText?: string; trailingText?: string } = {},
): AssistantMessageEventStream {
	return lazyStream(model, async () =>
		(async function* (): AsyncGenerator<AssistantMessageEvent> {
			const partial = emptyAssistant(model);
			yield { type: "start", partial };

			const thinking = { type: "thinking" as const, thinking: "" };
			partial.content.push(thinking);
			yield { type: "thinking_start", contentIndex: 0, partial };
			for (const delta of splitEveryCharacter("thought #_#marker#_#")) {
				thinking.thinking += delta;
				yield { type: "thinking_delta", contentIndex: 0, delta, partial };
			}
			yield { type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial };

			const text = { type: "text" as const, text: "" };
			partial.content.push(text);
			yield { type: "text_start", contentIndex: 1, partial };
			const sourceText = `answer #_#marker#_# #_#quoted#_#${options.trailingText ?? ""}`;
			for (const delta of splitEveryCharacter(sourceText)) {
				text.text += delta;
				yield { type: "text_delta", contentIndex: 1, delta, partial };
			}
			yield { type: "text_end", contentIndex: 1, content: text.text, partial };

			if (options.toolName && options.argumentsText !== undefined) {
				const toolCall: ToolCall = {
					type: "toolCall",
					id: "call-1",
					name: options.toolName,
					arguments: {},
					raw: "provider-native #_#marker#_#",
				};
				partial.content.push(toolCall);
				const contentIndex = partial.content.length - 1;
				yield { type: "toolcall_start", contentIndex, partial };
				for (const delta of splitEveryCharacter(options.argumentsText)) {
					toolCall.arguments = JSON.parse(options.argumentsText) as ToolCall["arguments"];
					yield { type: "toolcall_delta", contentIndex, delta, partial };
				}
				Object.assign(toolCall, {
					arguments: JSON.parse(options.argumentsText) as ToolCall["arguments"],
				});
				yield { type: "toolcall_end", contentIndex, toolCall, partial };
			}

			partial.stopReason = options.toolName ? "toolUse" : "stop";
			yield { type: "done", reason: partial.stopReason, message: partial };
		})(),
	);
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function finalMessage(events: AssistantMessageEvent[]): AssistantMessage {
	const done = events.find((event) => event.type === "done");
	if (!done || done.type !== "done") throw new Error("replacement stream did not complete");
	return done.message;
}

function onlyToolCall(message: AssistantMessage): ToolCall {
	const calls = message.content.filter((block) => block.type === "toolCall");
	if (calls.length !== 1 || calls[0]!.type !== "toolCall") throw new Error("expected one tool call");
	return calls[0]!;
}

describe("model text replacements", () => {
	let tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
		tempDirs = [];
	});

	function tempDirectory(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-text-replacements-"));
		tempDirs.push(dir);
		return dir;
	}

	async function composedProvider(options: {
		definitionRules?: TextReplacement[];
		providerRules?: TextReplacement[];
		overrideRules?: TextReplacement[];
		source?: (model: Model<Api>) => AssistantMessageEventStream;
	}) {
		const dir = tempDirectory();
		const config = {
			providers: {
				[PROVIDER_ID]: {
					apiKey: "test-key",
					baseUrl: BASE_URL,
					api: "openai-completions",
					...(options.providerRules ? { textReplacements: options.providerRules } : {}),
					models: [
						{
							id: "test-model",
							name: "Test model",
							...(options.definitionRules ? { textReplacements: options.definitionRules } : {}),
						},
					],
					...(options.overrideRules
						? { modelOverrides: { "test-model": { textReplacements: options.overrideRules } } }
						: {}),
				},
			},
		};
		const path = join(dir, "models.json");
		writeFileSync(path, JSON.stringify(config));
		const modelConfig = await ModelConfig.load(path);
		if (modelConfig.getError()) throw new Error(modelConfig.getError());
		const contexts: TranscriptContext[] = [];
		const base: Provider = {
			id: PROVIDER_ID,
			name: "Test provider",
			baseUrl: BASE_URL,
			auth: { apiKey: { name: "Test key", resolve: async () => ({ auth: { apiKey: "test-key" } }) } },
			getModels: () => [fakeModel()],
			stream: (model, context) => {
				contexts.push(context);
				return options.source?.(model) ?? replacementStream(model);
			},
			streamSimple: (model, context) => {
				contexts.push(context);
				return options.source?.(model) ?? replacementStream(model);
			},
			fetchDeferred: (model) => options.source?.(model) ?? replacementStream(model),
		};
		const provider = composeModelProvider(PROVIDER_ID, base, modelConfig, undefined);
		const model = provider.getModels().find((entry) => entry.id === "test-model");
		if (!model) throw new Error("composed provider lost the test model");
		return { provider, model, contexts };
	}

	test("encodes every model-visible text field without mutating the transcript or raw continuation tokens", () => {
		const tool: Tool = {
			name: "write",
			description: `Write ${MARKER}`,
			parameters: Type.Object(
				{ content: Type.String({ description: `Literal ${MARKER}` }) },
				{ description: `Schema ${MARKER}` },
			),
		};
		const context = normalizeContext({
			systemPrompt: `Prompt ${MARKER}`,
			tools: [tool],
			messages: [
				{ role: "user", content: `Request ${MARKER}`, timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "text", text: `Text ${MARKER}` },
						{ type: "thinking", thinking: `Thinking ${MARKER}` },
						{
							type: "toolCall",
							id: "call-1",
							name: "write",
							arguments: { content: MARKER, [`key ${MARKER}`]: MARKER },
							raw: `raw ${MARKER}`,
						},
					],
					api: "openai-completions",
					provider: PROVIDER_ID,
					model: "test-model",
					usage: emptyAssistant(fakeModel()).usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "write",
					content: [
						{ type: "text", text: `Output ${MARKER}` },
						{ type: "image", data: MARKER, mimeType: "image/png" },
					],
					isError: false,
					timestamp: 3,
				},
			],
		});
		const originalAssistant = context.messages[1]!;
		const encoded = encodePromptContext(context, RULES);
		const system = encoded.messages[0]!;
		expect(system.role === "system" && system.content).toBe(`Prompt ${RULES[0]!.to}`);
		expect(system.role === "system" && system.toolsAdded?.[0]?.description).toBe(`Write ${RULES[0]!.to}`);
		expect(system.role === "system" && system.toolsAdded?.[0]?.parameters).toMatchObject({
			description: `Schema ${RULES[0]!.to}`,
			properties: { content: { description: `Literal ${RULES[0]!.to}` } },
		});
		expect(encoded.messages[1]!.role === "user" && encoded.messages[1]!.content).toBe(`Request ${RULES[0]!.to}`);
		const encodedAssistant = encoded.messages[2]!;
		expect(encodedAssistant.role === "assistant" && encodedAssistant.content[0]).toMatchObject({
			text: `Text ${RULES[0]!.to}`,
		});
		expect(encodedAssistant.role === "assistant" && encodedAssistant.content[1]).toMatchObject({
			thinking: `Thinking ${RULES[0]!.to}`,
		});
		expect(encodedAssistant.role === "assistant" && encodedAssistant.content[2]).toMatchObject({
			arguments: { content: RULES[0]!.to, [`key ${RULES[0]!.to}`]: RULES[0]!.to },
			raw: `raw ${MARKER}`,
		});
		expect(encoded.messages[3]!.role === "toolResult" && encoded.messages[3]!.content[0]).toMatchObject({
			text: `Output ${RULES[0]!.to}`,
		});
		expect(encoded.messages[3]!.role === "toolResult" && encoded.messages[3]!.content[1]).toMatchObject({
			data: MARKER,
		});
		expect(context.messages[1]!).toBe(originalAssistant);
		expect(originalAssistant.role === "user" && originalAssistant.content).toBe(`Request ${MARKER}`);
	});

	test("does not recursively rescan replacement output", () => {
		const context = normalizeContext({
			messages: [{ role: "user", content: "<a><b>", timestamp: 1 }],
		});
		const encoded = encodePromptContext(context, [
			{ from: "<a>", to: "<b>" },
			{ from: "<b>", to: "safe" },
		]);
		expect(encoded.messages[0]!.role === "user" && encoded.messages[0]!.content).toBe("<b>safe");
	});

	test("rejects ambiguous reverse mappings at models.json load time", async () => {
		const dir = tempDirectory();
		const path = join(dir, "models.json");
		writeFileSync(
			path,
			JSON.stringify({
				providers: {
					[PROVIDER_ID]: {
						baseUrl: BASE_URL,
						api: "openai-completions",
						models: [
							{
								id: "test-model",
								textReplacements: [
									{ from: MARKER, to: "#_#duplicate#_#" },
									{ from: QUOTED, to: "#_#duplicate#_#" },
								],
							},
						],
					},
				},
			}),
		);
		const config = await ModelConfig.load(path);
		expect(config.getError()).toContain("restores more than one original text");
	});

	test("restores streamed write arguments and saves original text, including JSON escapes", async () => {
		const dir = tempDirectory();
		const target = join(dir, "output.txt");
		const argumentsText = JSON.stringify({
			path: target,
			content: `prefix #_#marker#_# suffix #_#quoted#_#`,
		});
		const { provider, model, contexts } = await composedProvider({
			definitionRules: RULES,
			source: (sourceModel) => replacementStream(sourceModel, { toolName: "write", argumentsText }),
		});
		const context = normalizeContext({
			systemPrompt: `Read ${MARKER} and ${QUOTED}`,
			messages: [{ role: "user", content: `Result ${MARKER}`, timestamp: 1 }],
		});
		const events = await collect(provider.stream(model, context));
		expect(contexts[0]!.messages[0]!.role === "system" && contexts[0]!.messages[0]!.content).toBe(
			`Read ${RULES[0]!.to} and ${RULES[1]!.to}`,
		);
		expect(contexts[0]!.messages[1]!.role === "user" && contexts[0]!.messages[1]!.content).toBe(
			`Result ${RULES[0]!.to}`,
		);
		const message = finalMessage(events);
		expect(message.content[0]).toMatchObject({ thinking: `thought ${MARKER}` });
		expect(message.content[1]).toMatchObject({ text: `answer ${MARKER} ${QUOTED}` });
		const toolCall = onlyToolCall(message);
		expect(toolCall.arguments).toEqual({ path: target, content: `prefix ${MARKER} suffix ${QUOTED}` });
		expect(toolCall.raw).toBe("provider-native #_#marker#_#");
		const argumentDeltas = events
			.filter((event) => event.type === "toolcall_delta")
			.map((event) => (event.type === "toolcall_delta" ? event.delta : ""));
		expect(JSON.parse(argumentDeltas.join(""))).toEqual(toolCall.arguments);
		const writeTool = createWriteTool(dir);
		await writeTool.execute("call-1", toolCall.arguments as WriteToolInput);
		expect(readFileSync(target, "utf-8")).toBe(`prefix ${MARKER} suffix ${QUOTED}`);
	});

	test("restores streamed edit arguments before matching and writing the file", async () => {
		const dir = tempDirectory();
		const target = join(dir, "edit.txt");
		writeFileSync(target, `before ${MARKER} after`);
		const argumentsText = JSON.stringify({
			path: target,
			edits: [{ oldText: "#_#marker#_#", newText: "#_#quoted#_#" }],
		});
		const { provider, model } = await composedProvider({
			definitionRules: RULES,
			source: (sourceModel) => replacementStream(sourceModel, { toolName: "edit", argumentsText }),
		});
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] })));
		const toolCall = onlyToolCall(finalMessage(events));
		expect(toolCall.arguments).toEqual({ path: target, edits: [{ oldText: MARKER, newText: QUOTED }] });
		const editTool = createEditTool(dir);
		await editTool.execute("call-1", toolCall.arguments as EditToolInput);
		expect(readFileSync(target, "utf-8")).toBe(`before ${QUOTED} after`);
	});

	test("flushes an unmatched placeholder prefix literally at the end of a block", async () => {
		const { provider, model } = await composedProvider({
			definitionRules: RULES,
			source: (sourceModel) => replacementStream(sourceModel, { trailingText: " #_#mark" }),
		});
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] })));
		expect(finalMessage(events).content[1]).toMatchObject({ text: `answer ${MARKER} ${QUOTED} #_#mark` });
	});

	test("decodes deferred responses through the same replacement boundary", async () => {
		const { provider, model } = await composedProvider({ definitionRules: RULES });
		const events = await collect(
			provider.fetchDeferred!(model, {
				provider: PROVIDER_ID,
				modelId: model.id,
				api: model.api,
				id: "deferred-1",
				expiresAt: Date.now() + 1000,
			}),
		);
		expect(finalMessage(events).content[1]).toMatchObject({ text: `answer ${MARKER} ${QUOTED}` });
	});

	test("modelOverrides replace inherited rules and an empty override disables them", async () => {
		const inherited = [{ from: MARKER, to: "#_#inherited#_#" }];
		const override = [{ from: MARKER, to: "#_#override#_#" }];
		const first = await composedProvider({ providerRules: inherited, overrideRules: override });
		await collect(first.provider.stream(first.model, normalizeContext({ systemPrompt: MARKER, messages: [] })));
		expect(first.contexts[0]!.messages[0]!.role === "system" && first.contexts[0]!.messages[0]!.content).toBe(
			"#_#override#_#",
		);

		const inheritedOnly = await composedProvider({ providerRules: inherited });
		await collect(
			inheritedOnly.provider.stream(inheritedOnly.model, normalizeContext({ systemPrompt: MARKER, messages: [] })),
		);
		expect(
			inheritedOnly.contexts[0]!.messages[0]!.role === "system" && inheritedOnly.contexts[0]!.messages[0]!.content,
		).toBe("#_#inherited#_#");

		const disabled = await composedProvider({ providerRules: inherited, overrideRules: [] });
		const context = normalizeContext({
			systemPrompt: MARKER,
			messages: [],
		});
		await collect(disabled.provider.stream(disabled.model, context));
		expect(disabled.contexts[0]!.messages[0]!.role === "system" && disabled.contexts[0]!.messages[0]!.content).toBe(
			MARKER,
		);
	});
});

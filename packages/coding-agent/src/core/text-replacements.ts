/** Bidirectional literal text replacements for model prompts and streamed responses. */

import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type JsonObject,
	type JsonValue,
	type Message,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	ToolCallArgumentsStream,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

export interface TextReplacement {
	from: string;
	to: string;
}

interface ReplacementPair {
	needle: string;
	replacement: string;
}

type AssistantContent = AssistantMessage["content"][number];

function forwardPairs(replacements: readonly TextReplacement[]): ReplacementPair[] {
	return replacements.map((rule) => ({ needle: rule.from, replacement: rule.to }));
}

function reversePairs(replacements: readonly TextReplacement[]): ReplacementPair[] {
	return replacements.map((rule) => ({ needle: rule.to, replacement: rule.from }));
}

function reverseJsonPairs(replacements: readonly TextReplacement[]): ReplacementPair[] {
	return replacements.map((rule) => ({
		needle: JSON.stringify(rule.to).slice(1, -1),
		replacement: JSON.stringify(rule.from).slice(1, -1),
	}));
}

function compilePairs(pairs: readonly ReplacementPair[]): Map<string, ReplacementPair[]> {
	const byFirstCharacter = new Map<string, ReplacementPair[]>();
	for (const pair of pairs) {
		const first = pair.needle[0]!;
		const candidates = byFirstCharacter.get(first) ?? [];
		candidates.push(pair);
		byFirstCharacter.set(first, candidates);
	}
	for (const candidates of byFirstCharacter.values()) {
		candidates.sort((left, right) => right.needle.length - left.needle.length);
	}
	return byFirstCharacter;
}

/** Replace all matches in one pass; replacement text itself is never scanned again. */
function replaceText(text: string, pairs: readonly ReplacementPair[]): string {
	if (text.length === 0 || pairs.length === 0) return text;
	const byFirstCharacter = compilePairs(pairs);
	const output: string[] = [];
	let cursor = 0;
	let plainStart = 0;
	while (cursor < text.length) {
		const candidates = byFirstCharacter.get(text[cursor]!);
		const match = candidates?.find((pair) => text.startsWith(pair.needle, cursor));
		if (match) {
			if (plainStart < cursor) output.push(text.slice(plainStart, cursor));
			output.push(match.replacement);
			cursor += match.needle.length;
			plainStart = cursor;
		} else {
			cursor++;
		}
	}
	if (plainStart < text.length) output.push(text.slice(plainStart));
	return output.join("");
}

/** Incremental replacement that holds only text which may still complete a placeholder. */
class StreamingTextReplacement {
	private pending = "";
	private readonly pairs: readonly ReplacementPair[];
	private readonly byFirstCharacter: Map<string, ReplacementPair[]>;

	constructor(pairs: readonly ReplacementPair[]) {
		this.pairs = pairs;
		this.byFirstCharacter = compilePairs(pairs);
	}

	push(delta: string): string {
		return this.consume(delta, true);
	}

	finish(): string {
		return this.consume("", false);
	}

	private consume(delta: string, holdPartial: boolean): string {
		if (this.pairs.length === 0) return this.pending + delta;
		const input = this.pending + delta;
		this.pending = "";
		const byFirstCharacter = this.byFirstCharacter;
		const output: string[] = [];
		let cursor = 0;
		let plainStart = 0;
		while (cursor < input.length) {
			const candidates = byFirstCharacter.get(input[cursor]!);
			const match = candidates?.find((pair) => input.startsWith(pair.needle, cursor));
			if (match) {
				if (plainStart < cursor) output.push(input.slice(plainStart, cursor));
				output.push(match.replacement);
				cursor += match.needle.length;
				plainStart = cursor;
				continue;
			}
			if (holdPartial && candidates) {
				const rest = input.slice(cursor);
				if (candidates.some((pair) => pair.needle.length > rest.length && pair.needle.startsWith(rest))) {
					if (plainStart < cursor) output.push(input.slice(plainStart, cursor));
					this.pending = rest;
					return output.join("");
				}
			}
			cursor++;
		}
		if (plainStart < input.length) output.push(input.slice(plainStart));
		return output.join("");
	}
}

function replaceJsonValue(value: JsonValue, pairs: readonly ReplacementPair[]): JsonValue {
	if (typeof value === "string") return replaceText(value, pairs);
	if (Array.isArray(value)) return value.map((entry) => replaceJsonValue(entry, pairs));
	if (value !== null && typeof value === "object") return replaceJsonObject(value as JsonObject, pairs);
	return value;
}

function replaceJsonObject(object: JsonObject, pairs: readonly ReplacementPair[]): JsonObject {
	return Object.fromEntries(
		Object.entries(object).map(([key, value]) => [replaceText(key, pairs), replaceJsonValue(value, pairs)]),
	);
}

/**
 * Transform schema text while preserving TypeBox's symbol metadata and property descriptors.
 * Schemas are JSON-shaped objects; retaining their prototypes and symbols lets provider conversion
 * continue to recognize them after the model-visible strings are replaced.
 */
function replaceSchemaNode(node: unknown, pairs: readonly ReplacementPair[]): unknown {
	if (typeof node === "string") return replaceText(node, pairs);
	if (Array.isArray(node)) {
		const array = node.map((entry) => replaceSchemaNode(entry, pairs));
		for (const symbol of Object.getOwnPropertySymbols(node)) {
			Object.defineProperty(array, symbol, Object.getOwnPropertyDescriptor(node, symbol)!);
		}
		return array;
	}
	if (node === null || typeof node !== "object") return node;
	const clone = Object.create(Object.getPrototypeOf(node)) as object;
	for (const key of Object.getOwnPropertyNames(node)) {
		const descriptor = Object.getOwnPropertyDescriptor(node, key)!;
		if ("value" in descriptor) descriptor.value = replaceSchemaNode(descriptor.value, pairs);
		Object.defineProperty(clone, replaceText(key, pairs), descriptor);
	}
	for (const symbol of Object.getOwnPropertySymbols(node)) {
		Object.defineProperty(clone, symbol, Object.getOwnPropertyDescriptor(node, symbol)!);
	}
	return clone;
}

function replaceTool(tool: Tool, pairs: readonly ReplacementPair[]): Tool {
	const constrainedSampling =
		tool.constrainedSampling && tool.constrainedSampling.type === "grammar"
			? {
					type: "grammar" as const,
					variants: Object.fromEntries(
						Object.entries(tool.constrainedSampling.variants).map(([format, definition]) => [
							format,
							replaceText(definition, pairs),
						]),
					),
				}
			: tool.constrainedSampling;
	return {
		...tool,
		description: replaceText(tool.description, pairs),
		parameters: replaceSchemaNode(tool.parameters, pairs) as Tool["parameters"],
		...(constrainedSampling === tool.constrainedSampling ? {} : { constrainedSampling }),
	};
}

function replaceAssistantBlock(block: AssistantContent, pairs: readonly ReplacementPair[]): AssistantContent {
	switch (block.type) {
		case "text":
			return { ...block, text: replaceText(block.text, pairs) };
		case "thinking":
			return { ...block, thinking: replaceText(block.thinking, pairs) };
		case "toolCall":
			// Raw tokens are provider-native continuation state. Their structural tokens and
			// encoded argument text stay opaque; structured arguments carry the decoded form.
			return { ...block, arguments: replaceJsonObject(block.arguments, pairs) };
	}
}

function replaceMessage(message: Message, pairs: readonly ReplacementPair[]): Message {
	switch (message.role) {
		case "system":
			return {
				...message,
				content:
					typeof message.content === "string"
						? replaceText(message.content, pairs)
						: message.content.map((block) => ({ ...block, text: replaceText(block.text, pairs) })),
				...(message.sections
					? {
							sections: Object.fromEntries(
								Object.entries(message.sections).map(([name, section]) => [
									name,
									section === null ? null : replaceText(section, pairs),
								]),
							),
						}
					: {}),
				...(message.toolsAdded ? { toolsAdded: message.toolsAdded.map((tool) => replaceTool(tool, pairs)) } : {}),
			};
		case "user":
			return {
				...message,
				content:
					typeof message.content === "string"
						? replaceText(message.content, pairs)
						: message.content.map((block) =>
								block.type === "text" ? { ...block, text: replaceText(block.text, pairs) } : block,
							),
			};
		case "assistant":
			return { ...message, content: message.content.map((block) => replaceAssistantBlock(block, pairs)) };
		case "toolResult":
			return {
				...message,
				content: message.content.map((block) =>
					block.type === "text" ? { ...block, text: replaceText(block.text, pairs) } : block,
				),
			};
	}
}

/** Encode all model-visible transcript text without modifying the stored session context. */
export function encodePromptContext(
	context: TranscriptContext,
	replacements: readonly TextReplacement[],
): TranscriptContext {
	const pairs = forwardPairs(replacements);
	return { messages: context.messages.map((message) => replaceMessage(message, pairs)) } as TranscriptContext;
}

function syncMessageMetadata(target: AssistantMessage, source: AssistantMessage): void {
	const content = target.content;
	Object.assign(target, source);
	target.content = content;
}

function syncBlockMetadata(target: AssistantContent, source: AssistantContent): void {
	if (target.type !== source.type) return;
	if (target.type === "text" && source.type === "text") {
		const text = target.text;
		Object.assign(target, source);
		target.text = text;
	} else if (target.type === "thinking" && source.type === "thinking") {
		const thinking = target.thinking;
		Object.assign(target, source);
		target.thinking = thinking;
	} else if (target.type === "toolCall" && source.type === "toolCall") {
		const arguments_ = target.arguments;
		const argumentsError = target.argumentsError;
		Object.assign(target, source);
		target.arguments = arguments_;
		target.argumentsError = argumentsError;
	}
}

interface ToolDecoderState {
	text: StreamingTextReplacement;
	arguments: ToolCallArgumentsStream;
}

/** Decode a provider stream before the agent, UI, or tool execution sees it. */
export async function* decodeAssistantEvents(
	source: AsyncIterable<AssistantMessageEvent>,
	replacements: readonly TextReplacement[],
): AsyncGenerator<AssistantMessageEvent> {
	const textPairs = reversePairs(replacements);
	const jsonPairs = reverseJsonPairs(replacements);
	const contentDecoders = new Map<number, StreamingTextReplacement>();
	const toolDecoders = new Map<number, ToolDecoderState>();
	let partial: AssistantMessage | undefined;

	const getBlock = (sourceMessage: AssistantMessage, index: number): AssistantContent => {
		if (!partial) partial = { ...sourceMessage, content: [] };
		const sourceBlock = sourceMessage.content[index]!;
		let block = partial.content[index];
		if (!block || block.type !== sourceBlock.type) {
			// Provider partials are live and may already contain later deltas by the time
			// this start event is consumed. Initialize from the event protocol's empty start
			// instead of decoding that later text a second time. Redacted thinking is the
			// documented exception: it is complete at start and receives no deltas.
			block =
				sourceBlock.type === "text"
					? { ...sourceBlock, text: "" }
					: sourceBlock.type === "thinking"
						? sourceBlock.redacted
							? replaceAssistantBlock(sourceBlock, textPairs)
							: { ...sourceBlock, thinking: "" }
						: { ...sourceBlock, arguments: {}, argumentsError: undefined };
			partial.content[index] = block;
		}
		return block;
	};

	const flushContent = (index: number, block: TextContent | ThinkingContent): void => {
		const decoder = contentDecoders.get(index);
		if (!decoder) return;
		const delta = decoder.finish();
		if (block.type === "text") block.text += delta;
		else block.thinking += delta;
		contentDecoders.delete(index);
	};

	const flushTool = (index: number, block: ToolCall, complete: boolean): void => {
		const state = toolDecoders.get(index);
		if (!state) return;
		const delta = state.text.finish();
		if (delta.length > 0) block.arguments = state.arguments.append(delta);
		if (complete && state.arguments.text.length > 0) {
			const finished = state.arguments.finish();
			block.arguments = finished.arguments;
			block.argumentsError = finished.argumentsError;
		}
		toolDecoders.delete(index);
	};

	const settleFinalMessage = (source: AssistantMessage, complete: boolean): AssistantMessage => {
		if (!partial)
			return { ...source, content: source.content.map((block) => replaceAssistantBlock(block, textPairs)) };
		for (const [index, decoderBlock] of partial.content.entries()) {
			if (!decoderBlock) continue;
			if (decoderBlock.type === "text" || decoderBlock.type === "thinking") {
				flushContent(index, decoderBlock);
			} else if (decoderBlock.type === "toolCall") {
				flushTool(index, decoderBlock, complete);
			}
		}
		for (let index = 0; index < source.content.length; index++) {
			const sourceBlock = source.content[index]!;
			let block = partial.content[index];
			if (!block || block.type !== sourceBlock.type) {
				block = replaceAssistantBlock(sourceBlock, textPairs);
				partial.content[index] = block;
			}
			syncBlockMetadata(block, sourceBlock);
		}
		syncMessageMetadata(partial, source);
		return partial;
	};

	for await (const event of source) {
		switch (event.type) {
			case "start": {
				const content: AssistantContent[] = [];
				for (let index = 0; index < event.partial.content.length; index++) {
					const block = event.partial.content[index]!;
					if (block.type === "thinking" && block.redacted) {
						content[index] = replaceAssistantBlock(block, textPairs);
					}
				}
				partial = { ...event.partial, content };
				yield { ...event, partial };
				break;
			}
			case "text_start":
			case "thinking_start": {
				if (!partial) partial = { ...event.partial, content: [] };
				syncMessageMetadata(partial, event.partial);
				getBlock(event.partial, event.contentIndex);
				yield { ...event, partial };
				break;
			}
			case "text_delta":
			case "thinking_delta": {
				if (!partial) partial = { ...event.partial, content: [] };
				syncMessageMetadata(partial, event.partial);
				const block = getBlock(event.partial, event.contentIndex);
				const decoder = contentDecoders.get(event.contentIndex) ?? new StreamingTextReplacement(textPairs);
				contentDecoders.set(event.contentIndex, decoder);
				const delta = decoder.push(event.delta);
				if (block.type === "text") block.text += delta;
				else if (block.type === "thinking") block.thinking += delta;
				syncBlockMetadata(block, event.partial.content[event.contentIndex]!);
				yield { ...event, delta, partial };
				break;
			}
			case "text_end":
			case "thinking_end": {
				if (!partial) partial = { ...event.partial, content: [] };
				syncMessageMetadata(partial, event.partial);
				const block = getBlock(event.partial, event.contentIndex);
				if (block.type === "text" || block.type === "thinking") {
					if (!contentDecoders.has(event.contentIndex)) {
						if (block.type === "text") block.text = replaceText(event.content, textPairs);
						else block.thinking = replaceText(event.content, textPairs);
					}
					flushContent(event.contentIndex, block);
					syncBlockMetadata(block, event.partial.content[event.contentIndex]!);
				}
				yield {
					...event,
					content: block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : event.content,
					partial,
				};
				break;
			}
			case "toolcall_start": {
				if (!partial) partial = { ...event.partial, content: [] };
				syncMessageMetadata(partial, event.partial);
				getBlock(event.partial, event.contentIndex);
				yield { ...event, partial };
				break;
			}
			case "toolcall_delta": {
				if (!partial) partial = { ...event.partial, content: [] };
				syncMessageMetadata(partial, event.partial);
				const block = getBlock(event.partial, event.contentIndex);
				if (block.type === "toolCall") {
					const state = toolDecoders.get(event.contentIndex) ?? {
						text: new StreamingTextReplacement(jsonPairs),
						arguments: new ToolCallArgumentsStream(),
					};
					toolDecoders.set(event.contentIndex, state);
					const delta = state.text.push(event.delta);
					if (delta.length > 0) block.arguments = state.arguments.append(delta);
					syncBlockMetadata(block, event.partial.content[event.contentIndex]!);
					yield { ...event, delta, partial };
				} else {
					yield { ...event, partial };
				}
				break;
			}
			case "toolcall_end": {
				if (!partial) partial = { ...event.partial, content: [] };
				syncMessageMetadata(partial, event.partial);
				const block = getBlock(event.partial, event.contentIndex);
				if (block.type === "toolCall") {
					const state = toolDecoders.get(event.contentIndex);
					if (state) {
						flushTool(event.contentIndex, block, true);
						if (state.arguments.text.length === 0) {
							block.arguments = replaceJsonObject(event.toolCall.arguments, textPairs);
							block.argumentsError = event.toolCall.argumentsError
								? replaceText(event.toolCall.argumentsError, textPairs)
								: undefined;
						}
					} else {
						block.arguments = replaceJsonObject(event.toolCall.arguments, textPairs);
						block.argumentsError = event.toolCall.argumentsError
							? replaceText(event.toolCall.argumentsError, textPairs)
							: undefined;
					}
					syncBlockMetadata(block, event.toolCall);
					yield { ...event, toolCall: block, partial };
				} else {
					yield { ...event, partial };
				}
				break;
			}
			case "done": {
				const message = settleFinalMessage(event.message, true);
				yield { ...event, message };
				break;
			}
			case "error": {
				const error = settleFinalMessage(event.error, false);
				yield { ...event, error };
				break;
			}
		}
	}
}

/**
 * Message edit XML format for the `/edit` command.
 *
 * Edit messages start with `<pi_edit>` and contain one or more blocks like
 * `<pi_edit id="N" role="assistant">...</pi_edit>` or
 * `<pi_edit id="N" role="user">...</pi_edit>`. Positive ids replace existing
 * messages counting from the latest message (0 = latest). Negative ids add new
 * messages, sorted by id in descending order.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	JsonObject,
	JsonValue,
	Message,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import { parseStreamingJson } from "@earendil-works/pi-ai/compat";

export interface ParsedEditBlock {
	id: number;
	role: "user" | "assistant";
	/** Explicit aborted state from the `<pi_edit>` tag; undefined when not present. */
	aborted?: "true" | "false";
	content: (TextContent | ThinkingContent | ToolCall | ImageContent)[];
	/** Tool results carried with their tool calls; undefined when the block has none. */
	toolResults?: ParsedToolResult[];
	/**
	 * Assistant-class incoming prefix, serialized as its own tag so the prefilled
	 * prefix stays separate from the edited reasoning. The parsed thinking is
	 * re-fused: the prefix precedes the first reasoning block's text, exactly as
	 * the provider's echo produced it.
	 */
	incomingPrefix?: string;
	/** A validation failure to report on apply, preserving this block's draft. */
	parseError?: string;
}

/**
 * A `<pi_swipe timestamp="..." role="...">` block: an in-place edit of one
 * existing swipe version. The timestamp identifies the version (its entry
 * timestamp); applying the block never creates a new version and never
 * changes the version's position.
 */
export interface ParsedSwipeBlock {
	timestamp: string;
	role: "user" | "assistant";
	/** Explicit aborted state from the `<pi_swipe>` tag; undefined when not present. */
	aborted?: "true" | "false";
	content: (TextContent | ThinkingContent | ToolCall | ImageContent)[];
	/** Tool results carried with their tool calls; undefined when the block has none. */
	toolResults?: ParsedToolResult[];
	/**
	 * Assistant-class incoming prefix, serialized as its own tag so the prefilled
	 * prefix stays separate from the edited reasoning. See ParsedEditBlock.
	 */
	incomingPrefix?: string;
	/** A validation failure to report on apply, preserving this block's draft. */
	parseError?: string;
}

/**
 * A tool result carried by an edit block next to its tool call, so the call
 * and its result are offered and applied as one unit.
 */
export interface ParsedToolResult {
	/** The tool call id the result answers. */
	id: string;
	content: (TextContent | ImageContent)[];
	/** True when the result is an error result. */
	isError: boolean;
}

export interface ParsedEditBlockWithSource {
	block: ParsedEditBlock;
	source: string;
	order: number;
}

export interface ParsedSwipeBlockWithSource {
	block: ParsedSwipeBlock;
	source: string;
	order: number;
}

/** A failed edit application that preserves the source blocks which did not apply. */
export class MessageEditApplyError extends Error {
	readonly unappliedText: string;
	readonly hasApplied: boolean;

	constructor(cause: unknown, unappliedText: string, hasApplied = false) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "MessageEditApplyError";
		this.unappliedText = unappliedText;
		this.hasApplied = hasApplied;
	}
}

interface TagMatch {
	name: string;
	attributes: Record<string, string>;
	start: number;
	end: number;
	isClosing: boolean;
}

const KNOWN_PI_TAGS = new Set([
	"pi_edit",
	"pi_swipe",
	"pi_reasoning_content",
	"pi_content",
	"pi_tool_call",
	"pi_tool_result",
	"pi_image",
]);

function escapeXmlAttr(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Normalize an `aborted` attribute value (true/false or 1/0) to a canonical boolean string. */
function parseAbortedAttr(value: string | undefined): "true" | "false" | undefined {
	if (value === "true" || value === "1") return "true";
	if (value === "false" || value === "0") return "false";
	return undefined;
}

function parseTag(tagText: string): { name: string; attributes: Record<string, string>; isClosing: boolean } {
	const isClosing = tagText.startsWith("</");
	const inner = tagText.slice(isClosing ? 2 : 1, -1).trim();
	const nameMatch = inner.match(/^[\w:-]+/);
	const name = nameMatch?.[0] ?? "";
	const attrString = inner.slice(name.length).trim();
	const attributes: Record<string, string> = {};
	const attrRegex = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
	let match: RegExpExecArray | null = attrRegex.exec(attrString);
	while (match !== null) {
		const attrName = match[1];
		const attrValue = match[2] ?? match[3] ?? "";
		attributes[attrName] = attrValue;
		match = attrRegex.exec(attrString);
	}
	return { name, attributes, isClosing };
}

/** Find the next complete known pi tag, leaving unknown and malformed tag-like text literal. */
function findNextTag(text: string, pos: number): TagMatch | undefined {
	let searchPos = pos;
	while (searchPos < text.length) {
		const start = text.indexOf("<", searchPos);
		if (start === -1) return undefined;
		const nameStart = start + (text[start + 1] === "/" ? 2 : 1);
		let nameEnd = nameStart;
		while (nameEnd < text.length && /[\w:-]/.test(text[nameEnd])) nameEnd++;
		const name = text.slice(nameStart, nameEnd);
		if (!KNOWN_PI_TAGS.has(name) && !name.startsWith("pi_tool_call_")) {
			searchPos = start + 1;
			continue;
		}

		let i = nameEnd;
		let inQuote: string | undefined;
		let malformed = false;
		while (i < text.length) {
			const ch = text[i];
			if (inQuote) {
				if (ch === inQuote) inQuote = undefined;
			} else if (ch === '"' || ch === "'") {
				inQuote = ch;
			} else if (ch === "<") {
				// A new tag start makes the candidate unterminated. Rescan from
				// that start so literal text cannot consume the real closing tag.
				malformed = true;
				break;
			} else if (ch === ">") {
				break;
			}
			i++;
		}
		if (malformed) {
			searchPos = start + 1;
			continue;
		}
		if (i >= text.length) return undefined;

		const tagText = text.slice(start, i + 1);
		const parsed = parseTag(tagText);
		return { ...parsed, start, end: i + 1 };
	}
	return undefined;
}

function findBlockClose(text: string, startPos: number, tagName: string): { start: number; end: number } | undefined {
	let pos = startPos;
	while (pos < text.length) {
		const tag = findNextTag(text, pos);
		if (!tag) return undefined;
		if (tag.name === tagName && tag.isClosing) {
			let after = tag.end;
			while (after < text.length && /\s/.test(text[after])) after++;
			const follower = after < text.length ? findNextTag(text, after) : undefined;
			if (
				after >= text.length ||
				(follower?.start === after &&
					!follower.isClosing &&
					(follower.name === "pi_edit" || follower.name === "pi_swipe"))
			) {
				return { start: tag.start, end: tag.end };
			}
		}
		pos = tag.end;
	}
	return undefined;
}

function findFirstOpeningTag(
	text: string,
	pos: number,
	tagName: string,
): { start: number; end: number; attributes: Record<string, string> } | undefined {
	let p = pos;
	while (p < text.length) {
		const tag = findNextTag(text, p);
		if (!tag) return undefined;
		if (tag.name === tagName && !tag.isClosing) {
			return { start: tag.start, end: tag.end, attributes: tag.attributes };
		}
		p = tag.end;
	}
	return undefined;
}

function findFirstClosingTag(text: string, pos: number, tagName: string): { start: number; end: number } | undefined {
	let p = pos;
	while (p < text.length) {
		const tag = findNextTag(text, p);
		if (!tag) return undefined;
		if (tag.name === tagName && tag.isClosing) return { start: tag.start, end: tag.end };
		p = tag.end;
	}
	return undefined;
}

/** A close is structural only at the section end or before an allowed opening tag. */
function closingHasValidFollower(
	text: string,
	closeEnd: number,
	beforePos: number,
	followers: readonly string[],
): boolean {
	let after = closeEnd;
	while (after < beforePos && /\s/.test(text[after])) after++;
	if (after >= beforePos) return true;
	const follower = findNextTag(text, after);
	return (
		follower !== undefined && follower.start === after && !follower.isClosing && followers.includes(follower.name)
	);
}

/** Find the last context-valid closing tag before the next section boundary. */
function findLastClosingTagBefore(
	text: string,
	fromPos: number,
	beforePos: number,
	tagName: string,
	followers: readonly string[],
): { start: number; end: number } | undefined {
	let last: { start: number; end: number } | undefined;
	let p = fromPos;
	while (p < beforePos && p < text.length) {
		const tag = findNextTag(text, p);
		if (!tag || tag.start >= beforePos) break;
		if (tag.name === tagName && tag.isClosing && closingHasValidFollower(text, tag.end, beforePos, followers)) {
			last = { start: tag.start, end: tag.end };
		}
		p = tag.end;
	}
	return last;
}

/**
 * Returns true if the given text starts with a `<pi_edit>` or `<pi_swipe>`
 * tag (after optional leading whitespace). Messages that contain one later in
 * the text are treated as normal messages, not edit commands.
 */
export function isMessageEdit(text: string): boolean {
	return /^<pi_(edit|swipe)[>\s/]/.test(text.trimStart());
}

/**
 * Parse all `<pi_edit>` and `<pi_swipe>` blocks from the start of the text.
 * Returns empty blocks if parsing fails or no valid blocks are found; any
 * invalid block or trailing content invalidates the whole text.
 */
export function parseMessageEditsAndSwipes(text: string): { edits: ParsedEditBlock[]; swipes: ParsedSwipeBlock[] } {
	const parsed = parseMessageEditsAndSwipesWithSources(text);
	const strip = <T extends ParsedEditBlock | ParsedSwipeBlock>(block: T): T => ({
		...block,
		content: block.content.map((content) => {
			if (content.type !== "toolCall") return content;
			const { editState: _state, ...toolCall } = content as EditableToolCall;
			return toolCall;
		}),
	});
	return {
		edits: parsed.edits.map((entry) => strip(entry.block)),
		swipes: parsed.swipes.map((entry) => strip(entry.block)),
	};
}

/** Parse edit blocks together with their exact source XML and original ordering. */
export function parseMessageEditsAndSwipesWithSources(text: string): {
	edits: ParsedEditBlockWithSource[];
	swipes: ParsedSwipeBlockWithSource[];
} {
	const empty: { edits: ParsedEditBlockWithSource[]; swipes: ParsedSwipeBlockWithSource[] } = {
		edits: [],
		swipes: [],
	};
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("<pi_edit") && !trimmed.startsWith("<pi_swipe")) return empty;

	const result = {
		edits: [] as ParsedEditBlockWithSource[],
		swipes: [] as ParsedSwipeBlockWithSource[],
	};
	let pos = 0;
	let order = 0;

	while (pos < trimmed.length) {
		const openTag = findNextTag(trimmed, pos);
		if (!openTag || openTag.isClosing || (openTag.name !== "pi_edit" && openTag.name !== "pi_swipe")) return empty;

		const role = openTag.attributes.role;
		if (role !== "user" && role !== "assistant") return empty;

		const close = findBlockClose(trimmed, openTag.end, openTag.name);
		if (!close) return empty;

		const content = trimmed.slice(openTag.end, close.start);
		const parsed = parseInnerContent(content, role);
		const aborted = parseAbortedAttr(openTag.attributes.aborted);
		const source = trimmed.slice(openTag.start, close.end);
		if (openTag.name === "pi_edit") {
			const id = Number.parseInt(openTag.attributes.id ?? "", 10);
			if (Number.isNaN(id)) return empty;
			const block: ParsedEditBlock = { id, role, aborted, content: parsed.content };
			if (parsed.incomingPrefix !== undefined) block.incomingPrefix = parsed.incomingPrefix;
			if (parsed.parseError) block.parseError = parsed.parseError;
			if (parsed.toolResults.length > 0) block.toolResults = parsed.toolResults;
			result.edits.push({ block, source, order: order++ });
		} else {
			const timestamp = openTag.attributes.timestamp ?? "";
			if (timestamp === "") return empty;
			const block: ParsedSwipeBlock = { timestamp, role, aborted, content: parsed.content };
			if (parsed.incomingPrefix !== undefined) block.incomingPrefix = parsed.incomingPrefix;
			if (parsed.parseError) block.parseError = parsed.parseError;
			if (parsed.toolResults.length > 0) block.toolResults = parsed.toolResults;
			result.swipes.push({ block, source, order: order++ });
		}

		pos = close.end;
		while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++;
	}

	return result;
}

/**
 * Parse all `<pi_edit>` blocks from the start of the text. Returns an empty
 * array if parsing fails or no valid blocks are found.
 */
export function parseMessageEdits(text: string): ParsedEditBlock[] {
	return parseMessageEditsAndSwipes(text).edits;
}

function parseInnerContent(
	content: string,
	role: "user" | "assistant",
): {
	content: (TextContent | ThinkingContent | ToolCall | ImageContent)[];
	incomingPrefix?: string;
	toolResults: ParsedToolResult[];
	parseError?: string;
} {
	const blocks: (TextContent | ThinkingContent | ToolCall | ImageContent)[] = [];
	let rest = content;
	let incomingPrefix: string | undefined;

	if (role === "assistant") {
		// The incoming prefix rides as its own tag at the body start, before the
		// reasoning section. A prefix tag anywhere else is model text and stays
		// literal.
		const prefixMatch = rest.match(/^<pi_incoming_prefix>([\s\S]*?)<\/pi_incoming_prefix>/);
		if (prefixMatch) {
			incomingPrefix = prefixMatch[1];
			rest = rest.slice(prefixMatch[0].length);
		}
		const leadingWhitespace = rest.match(/^\s*/)?.[0] ?? "";
		// The formatted tag may carry attributes (`signature="..."` and/or
		// `redacted="true"`), so match the opening tag with optional attributes
		// rather than the exact attribute-less tag.
		const reasoningOpenMatch = rest.slice(leadingWhitespace.length).match(/^<pi_reasoning_content(\s[^>]*)?>/);
		if (reasoningOpenMatch) {
			const openStart = leadingWhitespace.length;
			const openEnd = openStart + reasoningOpenMatch[0].length;
			// The first closing is found without treating any other tag as a
			// boundary: until it is found, `<pi_content>` / `<pi_tool_call>` tags
			// inside the reasoning text are stray content being discussed.
			const firstClose = findFirstClosingTag(rest, openEnd, "pi_reasoning_content");
			if (firstClose) {
				// With the reasoning block confirmed, later sections become valid
				// boundaries. The reasoning close is the furthest one that is still
				// before the main content / tool call sections, so stray reasoning
				// tags inside the reasoning text do not split it and stray tags in
				// the main content are excluded.
				const contentOpen = findFirstOpeningTag(rest, firstClose.end, "pi_content");
				const toolOpen = findFirstOpeningTag(rest, firstClose.end, "pi_tool_call");
				const boundary = Math.min(contentOpen?.start ?? rest.length, toolOpen?.start ?? rest.length);
				const reasoningClose = findLastClosingTagBefore(rest, openEnd, boundary, "pi_reasoning_content", [
					"pi_content",
					"pi_tool_call",
				]);
				if (reasoningClose) {
					const thinking = rest.slice(openEnd, reasoningClose.start);
					const reasoningOpen = findNextTag(rest, openStart);
					const reasoningAttrs = reasoningOpen?.attributes ?? {};
					const block: ThinkingContent = { type: "thinking", thinking };
					if (reasoningAttrs.signature) block.thinkingSignature = reasoningAttrs.signature;
					if (reasoningAttrs.redacted === "true") block.redacted = true;
					if (incomingPrefix !== undefined) {
						// Re-fuse the prefix the provider's echo produced: the stored
						// reasoning text starts with the prefix.
						block.thinking = incomingPrefix + thinking;
					}
					blocks.push(block);
					rest = rest.slice(reasoningClose.end);
				}
			}
		}
	}

	// Main content section. Current format wraps it in `<pi_content>...</pi_content>`;
	// older messages used bare text followed by trailing special blocks, which is
	// still supported below as a fallback.
	const leadingWs = rest.match(/^\s*/)?.[0] ?? "";
	const contentOpenMatch = rest.slice(leadingWs.length).match(/^<pi_content(\s[^>]*)?>/);
	if (contentOpenMatch) {
		const openStart = leadingWs.length;
		const openEnd = openStart + contentOpenMatch[0].length;
		const firstClose = findFirstClosingTag(rest, openEnd, "pi_content");
		if (firstClose) {
			const specialOpen =
				role === "assistant"
					? findFirstSpecialTagOpen(rest, firstClose.end, ["pi_tool_call", "pi_tool_result"])
					: findFirstOpeningTag(rest, firstClose.end, "pi_image");
			const boundary = specialOpen?.start ?? rest.length;
			const contentClose = findLastClosingTagBefore(rest, openEnd, boundary, "pi_content", [
				"pi_tool_call",
				"pi_tool_result",
			]);
			if (contentClose) {
				const text = rest.slice(openEnd, contentClose.start);
				if (text.trim().length > 0) blocks.push({ type: "text", text });
				if (role === "assistant") {
					const parsed = parseAssistantSpecialBlocks(rest.slice(contentClose.end));
					if (parsed === undefined) {
						return { content: [{ type: "text", text: content }], toolResults: [] };
					}
					blocks.push(...parsed.toolCalls);
					return {
						content: blocks,
						toolResults: parsed.toolResults,
						parseError: parsed.parseError,
						incomingPrefix,
					};
				}
				const specialBlocks = parseSpecialBlocksForward(rest.slice(contentClose.end), "pi_image", role);
				if (specialBlocks === undefined) {
					return { content: [{ type: "text", text: content }], toolResults: [] };
				}
				blocks.push(...specialBlocks);
				return { content: blocks, toolResults: [], incomingPrefix };
			}
		}
		// No closing `<pi_content>`: treat everything as raw text.
		const text = rest.slice(openEnd);
		if (text.trim().length > 0) blocks.push({ type: "text", text });
		return { content: blocks, toolResults: [], incomingPrefix };
	}

	// Legacy bare-text format: text runs up to the trailing special blocks.
	if (role === "assistant") {
		const { toolCalls, toolResults, textEnd, parseError } = parseTrailingAssistantSpecialBlocks(rest);
		const text = rest.slice(0, textEnd);
		if (text.trim().length > 0) blocks.push({ type: "text", text });
		blocks.push(...toolCalls);
		return { content: blocks, toolResults, parseError, incomingPrefix };
	}
	const { specialBlocks, textEnd } = parseTrailingSpecialBlocks(rest, "pi_image", role);
	const text = rest.slice(0, textEnd);
	if (text.trim().length > 0) blocks.push({ type: "text", text });
	blocks.push(...specialBlocks);
	return { content: blocks, toolResults: [], incomingPrefix };
}

/** Find the first opening tag of one of the given tag names at or after `pos`. */
function findFirstSpecialTagOpen(text: string, pos: number, tagNames: string[]): TagMatch | undefined {
	let p = pos;
	while (p < text.length) {
		const tag = findNextTag(text, p);
		if (!tag) return undefined;
		if (!tag.isClosing && tagNames.includes(tag.name)) return tag;
		p = tag.end;
	}
	return undefined;
}

/** Whether a tool-argument closing tag is at the field's end, before another field or the body end. */
function argumentClosingHasValidFollower(text: string, closeEnd: number): boolean {
	let after = closeEnd;
	while (after < text.length && /\s/.test(text[after])) after++;
	if (after >= text.length) return true;
	const follower = findNextTag(text, after);
	return (
		follower !== undefined &&
		follower.start === after &&
		!follower.isClosing &&
		follower.name.startsWith("pi_tool_call_")
	);
}

/** Find the first context-valid closing tag for a nested structured field. */
function findFirstArgumentClosingTag(
	text: string,
	fromPos: number,
	tagName: string,
): { start: number; end: number } | undefined {
	let pos = fromPos;
	while (pos < text.length) {
		const tag = findNextTag(text, pos);
		if (!tag) break;
		if (tag.name === tagName && tag.isClosing && argumentClosingHasValidFollower(text, tag.end)) {
			return tag;
		}
		pos = tag.end;
	}
	return undefined;
}

/** Find the last context-valid closing tag for a `pi_tool_call_<field>` body. */
function findLastArgumentClosingTag(
	text: string,
	fromPos: number,
	tagName: string,
): { start: number; end: number } | undefined {
	let last: { start: number; end: number } | undefined;
	let pos = fromPos;
	while (pos < text.length) {
		const tag = findNextTag(text, pos);
		if (!tag) break;
		if (tag.name === tagName && tag.isClosing && argumentClosingHasValidFollower(text, tag.end)) {
			last = { start: tag.start, end: tag.end };
		}
		pos = tag.end;
	}
	return last;
}

/** Parse one typed tool argument, returning a validation error instead of silently coercing bad text. */
function parseToolCallArgumentValue(
	field: string,
	type: string | undefined,
	text: string,
): { value?: JsonValue; error?: string } {
	if (type === undefined || type === "string") return { value: text };
	try {
		const parsed = JSON.parse(text) as JsonValue;
		if (type === "number" && typeof parsed === "number" && Number.isFinite(parsed)) return { value: parsed };
		if (type === "boolean" && typeof parsed === "boolean") return { value: parsed };
		if (type === "json") return { value: parsed };
		return { error: `<pi_tool_call_${field}> expects ${type}, but its body is not a valid ${type} value` };
	} catch {
		return { error: `<pi_tool_call_${field}> expects ${type}, but its body is not a valid ${type} value` };
	}
}

/** Parse a nested literal field, reconstructing arrays and objects without a JSON escape blob. */
function parseStructuredToolCallValue(
	field: string,
	type: string | undefined,
	text: string,
): { value?: JsonValue; error?: string } {
	if (type === "null") {
		return text.trim()
			? { error: `<pi_tool_call_${field}> expects null, but its body is not empty` }
			: { value: null };
	}
	if (type !== "array" && type !== "object") return parseToolCallArgumentValue(field, type, text);
	const items: JsonValue[] = [];
	const fields: JsonObject = {};
	let pos = 0;
	while (pos < text.length) {
		const open = findNextTag(text, pos);
		if (!open) break;
		if (text.slice(pos, open.start).trim()) return { error: "unexpected literal text between tool argument fields" };
		if (open.isClosing || !open.name.startsWith("pi_tool_call_")) {
			pos = open.end;
			continue;
		}
		if (type === "array" && open.name !== "pi_tool_call_item") {
			return { error: `<pi_tool_call_${field}> expects array items, not <${open.name}>` };
		}
		const close = findFirstArgumentClosingTag(text, open.end, open.name);
		if (!close) return { error: `<${open.name}> has no context-valid closing tag` };
		const nested = open.name.slice("pi_tool_call_".length);
		const parsed = parseStructuredToolCallValue(nested, open.attributes.type, text.slice(open.end, close.start));
		if (parsed.error) return { error: parsed.error };
		if (type === "array") items.push(parsed.value!);
		else fields[nested] = parsed.value!;
		pos = close.end;
	}
	if (text.slice(pos).trim()) return { error: "unexpected literal text between tool argument fields" };
	return { value: type === "array" ? items : fields };
}

/**
 * Parse a tool call body. Current edits use `<pi_tool_call_<field>>` arguments with literal text,
 * `type="number"|"boolean"|"json"` for non-string values, and reserved `<pi_tool_call_raw>` for
 * the raw stream tokens a partial call resumes from. Legacy JSON bodies remain accepted.
 */
type ToolCallEditState = "partial" | "aborted" | "done";
type EditableToolCall = ToolCall & { editState?: ToolCallEditState };

function parseToolCallBody(
	inner: string,
	attributes: Record<string, string>,
): { toolCall: EditableToolCall; parseError?: string } {
	const args: JsonObject = {};
	let parseError: string | undefined;
	const state = attributes.state as ToolCallEditState | undefined;
	if (state !== undefined && !["partial", "aborted", "done"].includes(state)) {
		parseError = `invalid tool call state "${state}"`;
	}
	if (inner.trimStart().startsWith("{") || inner.trim() === "") {
		Object.assign(args, parseStreamingJson(inner));
	} else {
		let pos = 0;
		let sawField = false;
		while (pos < inner.length) {
			const open = findNextTag(inner, pos);
			if (!open) break;
			if (inner.slice(pos, open.start).trim()) {
				parseError = "unexpected literal text between tool argument fields";
				break;
			}
			if (open.isClosing || !open.name.startsWith("pi_tool_call_")) {
				pos = open.end;
				continue;
			}
			const field = open.name.slice("pi_tool_call_".length);
			const close = findLastArgumentClosingTag(inner, open.end, open.name);
			if (!close) {
				parseError = `<pi_tool_call_${field}> has no context-valid closing tag`;
				break;
			}
			const text = inner.slice(open.end, close.start);
			const parsed = parseStructuredToolCallValue(field, open.attributes.type, text);
			if (parsed.error) {
				parseError = parsed.error;
				break;
			}
			args[field] = parsed.value!;
			sawField = true;
			pos = close.end;
		}
		if (!sawField && !parseError) parseError = "the tool call has no readable argument fields";
		if (!parseError && inner.slice(pos).trim()) parseError = "unexpected literal text between tool argument fields";
	}
	const toolCall: EditableToolCall = {
		type: "toolCall",
		id: attributes.id ?? "",
		name: attributes.name ?? "",
		arguments: args,
	};
	if (attributes.thoughtSignature) toolCall.thoughtSignature = attributes.thoughtSignature;
	if (state !== undefined) toolCall.editState = state;
	return { toolCall, parseError };
}

/**
 * Parse the assistant special-block region (everything after the
 * `<pi_content>` wrapper): `<pi_tool_call>` blocks, each optionally followed
 * by its `<pi_tool_result>`, in document order. Each block's closing tag is
 * the furthest closing still before the next block opening, so stray closing
 * tags inside a block body (e.g. in tool call JSON or result text) are
 * ignored.
 */
function parseAssistantSpecialBlocks(
	region: string,
): { toolCalls: ToolCall[]; toolResults: ParsedToolResult[]; parseError?: string } | undefined {
	const toolCalls: ToolCall[] = [];
	const toolResults: ParsedToolResult[] = [];
	let parseError: string | undefined;
	let pos = 0;
	while (pos < region.length) {
		const open = findNextTag(region, pos);
		if (!open) break;
		if (open.isClosing || (open.name !== "pi_tool_call" && open.name !== "pi_tool_result")) {
			pos = open.end;
			continue;
		}
		const firstClose = findFirstClosingTag(region, open.end, open.name);
		if (!firstClose) break;
		const nextBlockOpen = findFirstSpecialTagOpen(region, firstClose.end, ["pi_tool_call", "pi_tool_result"]);
		const boundary = nextBlockOpen?.start ?? region.length;
		const close = findLastClosingTagBefore(region, open.end, boundary, open.name, ["pi_tool_call", "pi_tool_result"]);
		if (!close) return undefined;
		const inner = region.slice(open.end, close.start);
		if (open.name === "pi_tool_call") {
			const body = parseToolCallBody(inner, open.attributes);
			toolCalls.push(body.toolCall);
			parseError ??= body.parseError;
		} else {
			toolResults.push({
				id: open.attributes.id ?? "",
				content: parseToolResultContent(inner),
				isError: open.attributes.isError === "true",
			});
		}
		pos = close.end;
	}
	return { toolCalls, toolResults, parseError };
}

/**
 * Parse the text and `<pi_image>` blocks of a `<pi_tool_result>` body, in
 * document order.
 */
function parseToolResultContent(inner: string): (TextContent | ImageContent)[] {
	const blocks: (TextContent | ImageContent)[] = [];
	let textStart = 0;
	let pos = 0;
	while (pos < inner.length) {
		const open = findNextTag(inner, pos);
		if (!open || open.isClosing || open.name !== "pi_image") break;
		const text = inner.slice(textStart, open.start);
		if (text.trim().length > 0) blocks.push({ type: "text", text });
		const firstClose = findFirstClosingTag(inner, open.end, "pi_image");
		if (!firstClose) break;
		const nextOpen = findFirstOpeningTag(inner, firstClose.end, "pi_image");
		const boundary = nextOpen?.start ?? inner.length;
		const close = findLastClosingTagBefore(inner, open.end, boundary, "pi_image", ["pi_image"]);
		if (!close) break;
		blocks.push({
			type: "image",
			data: inner.slice(open.end, close.start),
			mimeType: open.attributes.mimeType || open.attributes.mime_type || "image/png",
		});
		pos = close.end;
		textStart = pos;
	}
	const text = inner.slice(textStart);
	if (text.trim().length > 0) blocks.push({ type: "text", text });
	return blocks;
}

/**
 * Parse the trailing assistant special blocks (legacy bare-text format):
 * `<pi_tool_call>` and `<pi_tool_result>` blocks at the end of the content.
 * Returns their text end and the blocks oldest-first.
 */
function parseTrailingAssistantSpecialBlocks(content: string): {
	toolCalls: ToolCall[];
	toolResults: ParsedToolResult[];
	textEnd: number;
	parseError?: string;
} {
	const toolCalls: ToolCall[] = [];
	const toolResults: ParsedToolResult[] = [];
	let parseError: string | undefined;
	let end = content.length;
	while (true) {
		while (end > 0 && /\s/.test(content[end - 1])) end--;
		const tagName =
			end >= 15 && content.slice(end - 15, end) === "</pi_tool_call>"
				? ("pi_tool_call" as const)
				: end >= 17 && content.slice(end - 17, end) === "</pi_tool_result>"
					? ("pi_tool_result" as const)
					: undefined;
		if (!tagName) break;
		const closeStart = end - `</${tagName}>`.length;
		const open = findPreviousOpeningTag(content, closeStart, tagName);
		if (!open) break;
		const inner = content.slice(open.end, closeStart);
		if (tagName === "pi_tool_call") {
			const body = parseToolCallBody(inner, open.attributes);
			toolCalls.unshift(body.toolCall);
			parseError ??= body.parseError;
		} else {
			toolResults.unshift({
				id: open.attributes.id ?? "",
				content: parseToolResultContent(inner),
				isError: open.attributes.isError === "true",
			});
		}
		end = open.start;
	}
	return { toolCalls, toolResults, textEnd: end, parseError };
}

/**
 * Parse special blocks (`<pi_tool_call>` / `<pi_image>`) from a region that
 * contains only special blocks (the content after a `<pi_content>` wrapper).
 * Each block's closing tag is the furthest closing still before the next block
 * opening, so stray closing tags inside a block body (e.g. in tool call JSON)
 * are ignored.
 */
function parseSpecialBlocksForward(
	region: string,
	tagName: string,
	role: "user" | "assistant",
): (ToolCall | ImageContent)[] | undefined {
	const blocks: (ToolCall | ImageContent)[] = [];
	let pos = 0;
	while (pos < region.length) {
		const open = findFirstOpeningTag(region, pos, tagName);
		if (!open) break;
		const firstClose = findFirstClosingTag(region, open.end, tagName);
		if (!firstClose) break;
		const nextOpen = findFirstOpeningTag(region, firstClose.end, tagName);
		const boundary = nextOpen?.start ?? region.length;
		const close = findLastClosingTagBefore(region, open.end, boundary, tagName, [tagName]);
		if (!close) return undefined;
		const inner = region.slice(open.end, close.start);

		if (role === "assistant") {
			const toolCall: ToolCall = {
				type: "toolCall",
				id: open.attributes.id ?? "",
				name: open.attributes.name ?? "",
				arguments: parseStreamingJson<JsonObject>(inner),
			};
			if (open.attributes.thoughtSignature) toolCall.thoughtSignature = open.attributes.thoughtSignature;
			blocks.push(toolCall);
		} else {
			const mimeType = open.attributes.mimeType || open.attributes.mime_type || "image/png";
			blocks.push({ type: "image", data: inner, mimeType });
		}
		pos = close.end;
	}
	return blocks;
}

function parseTrailingSpecialBlocks(
	content: string,
	tagName: string,
	role: "user" | "assistant",
): { specialBlocks: (ToolCall | ImageContent)[]; textEnd: number } {
	const specialBlocks: (ToolCall | ImageContent)[] = [];
	let end = content.length;

	while (true) {
		while (end > 0 && /\s/.test(content[end - 1])) end--;
		const closeText = `</${tagName}>`;
		if (end < closeText.length || content.slice(end - closeText.length, end) !== closeText) break;
		const closeStart = end - closeText.length;
		const open = findPreviousOpeningTag(content, closeStart, tagName);
		if (!open) break;

		if (role === "assistant") {
			const toolCall: ToolCall = {
				type: "toolCall",
				id: open.attributes.id ?? "",
				name: open.attributes.name ?? "",
				arguments: parseStreamingJson<JsonObject>(content.slice(open.end, closeStart)),
			};
			if (open.attributes.thoughtSignature) toolCall.thoughtSignature = open.attributes.thoughtSignature;
			specialBlocks.unshift(toolCall);
		} else {
			const data = content.slice(open.end, closeStart);
			const mimeType = open.attributes.mimeType || open.attributes.mime_type || "image/png";
			specialBlocks.unshift({ type: "image", data, mimeType });
		}

		end = open.start;
	}

	return { specialBlocks, textEnd: end };
}

function findPreviousOpeningTag(
	text: string,
	beforePos: number,
	tagName: string,
): { start: number; end: number; attributes: Record<string, string> } | undefined {
	let lastOpening: { start: number; end: number; attributes: Record<string, string> } | undefined;
	let pos = 0;
	while (pos < beforePos) {
		const tag = findNextTag(text, pos);
		if (!tag || tag.start >= beforePos) break;
		if (tag.name === tagName && !tag.isClosing) {
			lastOpening = { start: tag.start, end: tag.end, attributes: tag.attributes };
		}
		pos = tag.end;
	}
	return lastOpening;
}

/**
 * Format the inner content of a message as XML (without the `<pi_edit>`
 * wrapper). For assistant messages, the tool results from `toolResults`
 * (keyed by tool call id) are emitted after their tool call. Returns `null`
 * for roles that are not directly editable (e.g. toolResult).
 */
export function formatMessageContent(
	message: AgentMessage,
	toolResults?: ReadonlyMap<string, ToolResultMessage>,
): string | null {
	switch (message.role) {
		case "user":
			return formatUserMessageContent(message as UserMessage);
		case "assistant":
			return formatAssistantMessageContent(message as AssistantMessage, toolResults);
		default:
			return null;
	}
}

/**
 * Format an existing message as an edit XML block with the given id. Tool
 * results from `toolResults` are included so the message and its results are
 * edited as one unit. Returns `null` for roles that are not directly
 * editable (e.g. toolResult).
 */
export function formatMessageForEdit(
	id: number,
	message: AgentMessage,
	toolResults?: ReadonlyMap<string, ToolResultMessage>,
): string | null {
	const content = formatMessageContent(message, toolResults);
	if (content === null) return null;
	const role = message.role === "user" ? "user" : "assistant";
	let attrs = ` id="${id}" role="${role}"`;
	if (message.role === "assistant") {
		const aborted = (message as AssistantMessage).stopReason === "aborted";
		attrs += ` aborted="${aborted ? "true" : "false"}"`;
	}
	return `<pi_edit${attrs}>${content}</pi_edit>`;
}

/**
 * Format an existing message as a `<pi_swipe>` block for in-place editing of
 * one swipe version. The timestamp identifies the version on apply and keeps
 * its position stable. Tool results from `toolResults` are included. Returns
 * `null` for roles that are not editable.
 */
export function formatMessageForSwipe(
	timestamp: string,
	message: AgentMessage,
	toolResults?: ReadonlyMap<string, ToolResultMessage>,
): string | null {
	const content = formatMessageContent(message, toolResults);
	if (content === null) return null;
	const role = message.role === "user" ? "user" : "assistant";
	let attrs = ` timestamp="${escapeXmlAttr(timestamp)}" role="${role}"`;
	if (message.role === "assistant") {
		const aborted = (message as AssistantMessage).stopReason === "aborted";
		attrs += ` aborted="${aborted ? "true" : "false"}"`;
	}
	return `<pi_swipe${attrs}>${content}</pi_swipe>`;
}

function formatUserMessageContent(message: UserMessage): string {
	const content =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	let inner = "";
	for (const block of content) {
		if (block.type === "text") {
			inner += block.text;
		} else if (block.type === "image") {
			inner += `<pi_image mimeType="${escapeXmlAttr(block.mimeType)}">${block.data}</pi_image>`;
		}
	}
	return inner;
}

function structuredTagNamesSafe(value: JsonValue): boolean {
	if (Array.isArray(value)) return value.every(structuredTagNamesSafe);
	if (value !== null && typeof value === "object") {
		return Object.entries(value).every(([name, entry]) => /^[\w:-]+$/.test(name) && structuredTagNamesSafe(entry));
	}
	return true;
}

/** Format a structured argument with literal nested fields instead of an escaped JSON blob. */
function formatStructuredToolCallValue(tag: string, value: JsonValue): string {
	if (typeof value === "string") return `<${tag}>${value}</${tag}>`;
	if (value === null) return `<${tag} type="null"></${tag}>`;
	if (typeof value === "number" || typeof value === "boolean") {
		const type = typeof value === "number" ? "number" : "boolean";
		return `<${tag} type="${type}">${JSON.stringify(value)}</${tag}>`;
	}
	if (Array.isArray(value)) {
		return `<${tag} type="array">${value.map((entry) => formatStructuredToolCallValue("pi_tool_call_item", entry)).join("")}</${tag}>`;
	}
	return `<${tag} type="object">${Object.entries(value)
		.map(([name, entry]) => formatStructuredToolCallValue(`pi_tool_call_${name}`, entry))
		.join("")}</${tag}>`;
}

/** Format a tool call body as literal argument fields; only unsafe field names use legacy JSON. */
function formatToolCallBody(block: ToolCall): string {
	const entries = Object.entries(block.arguments);
	if (!entries.every(([name]) => /^[\w:-]+$/.test(name))) {
		return JSON.stringify(block.arguments);
	}
	let inner = "";
	for (const [name, value] of entries) {
		const tag = `pi_tool_call_${name}`;
		if (structuredTagNamesSafe(value)) {
			inner += formatStructuredToolCallValue(tag, value);
		} else {
			inner += `<${tag} type="json">${JSON.stringify(value)}</${tag}>`;
		}
	}
	return inner;
}

function formatToolCallState(message: AssistantMessage, call: ToolCall, result?: ToolResultMessage): ToolCallEditState {
	if (message.stopReason === "aborted" && (call.raw !== undefined || !result)) return "partial";
	if (result?.isError) return "aborted";
	return "done";
}

/**
 * The prefilled incoming prefix the provider echoed at the head of the first thinking block, or
 * undefined when the prefill was not echoed and the reasoning stays unfused. The one rule behind
 * both the `<pi_incoming_prefix>` serialization below and the copyability test.
 */
function echoedIncomingPrefix(message: AssistantMessage): string | undefined {
	const prefix = message.incomingPrefix;
	const firstThinking = message.content.find((block): block is ThinkingContent => block.type === "thinking");
	if (typeof prefix !== "string" || prefix.length === 0 || firstThinking === undefined) return undefined;
	return firstThinking.thinking.startsWith(prefix) ? prefix : undefined;
}

/**
 * Whether a message holds content beyond its prefilled assistant prefix. The prefix rides the
 * thinking text and renders hidden; an assistant message whose reasoning is only the echoed
 * prefill has shown nothing, and copying it would put on the clipboard text no part of the
 * transcript ever displayed. Selection paths skip such a message; a message without an echoed
 * prefix keeps whatever content it has.
 */
export function hasCopyableContent(message: AgentMessage): boolean {
	if (message.role !== "assistant") return true;
	const assistant = message as AssistantMessage;
	const echoed = echoedIncomingPrefix(assistant);
	const firstThinking = assistant.content.find((block) => block.type === "thinking");
	for (const block of assistant.content) {
		if (block.type === "thinking") {
			const rest =
				block === firstThinking && echoed !== undefined ? block.thinking.slice(echoed.length) : block.thinking;
			if (rest.trim().length > 0) return true;
		} else if (block.type === "text") {
			if (block.text.trim().length > 0) return true;
		} else {
			// Any other block (a tool call, an image) is content even with empty fields.
			return true;
		}
	}
	return false;
}

function formatAssistantMessageContent(
	message: AssistantMessage,
	toolResults?: ReadonlyMap<string, ToolResultMessage>,
): string {
	let inner = "";
	let textBuffer = "";
	// The prefilled prefix rides as its own tag at the body start, with the
	// reasoning emitted without it - the split the UI shows. Emitted only when
	// the thinking actually starts with the prefix (the provider echoed the
	// prefill); an ignored prefill leaves the reasoning unfused and the tag off.
	const incomingPrefix = echoedIncomingPrefix(message);
	let prefixPending = incomingPrefix !== undefined;
	if (incomingPrefix !== undefined) {
		inner += `<pi_incoming_prefix>${incomingPrefix}</pi_incoming_prefix>`;
	}
	for (const block of message.content) {
		if (block.type === "thinking") {
			let thinking = block.thinking;
			if (prefixPending) {
				prefixPending = false;
				if (thinking.startsWith(incomingPrefix!)) {
					thinking = thinking.slice(incomingPrefix!.length);
				}
			}
			let attrs = "";
			if (block.thinkingSignature) attrs += ` signature="${escapeXmlAttr(block.thinkingSignature)}"`;
			if (block.redacted) attrs += ` redacted="true"`;
			inner += `<pi_reasoning_content${attrs}>${thinking}</pi_reasoning_content>`;
		} else if (block.type === "text") {
			textBuffer += block.text;
		} else if (block.type === "toolCall") {
			if (textBuffer.length > 0) {
				inner += `<pi_content>${textBuffer}</pi_content>`;
				textBuffer = "";
			}
			const result = toolResults?.get(block.id);
			let attrs = ` id="${escapeXmlAttr(block.id)}" name="${escapeXmlAttr(block.name)}"`;
			attrs += ` state="${formatToolCallState(message, block, result)}"`;
			if (block.thoughtSignature) attrs += ` thoughtSignature="${escapeXmlAttr(block.thoughtSignature)}"`;
			inner += `<pi_tool_call${attrs}>${formatToolCallBody(block)}</pi_tool_call>`;
			if (result) inner += formatToolResultBlock(result);
		}
	}
	if (textBuffer.length > 0) {
		inner += `<pi_content>${textBuffer}</pi_content>`;
	}
	return inner;
}

/**
 * Format a tool result as a `<pi_tool_result>` block. The id attributes the
 * result to its tool call; isError is present only for error results.
 */
function formatToolResultBlock(result: ToolResultMessage): string {
	let inner = "";
	for (const block of result.content) {
		if (block.type === "text") {
			inner += block.text;
		} else {
			inner += `<pi_image mimeType="${escapeXmlAttr(block.mimeType)}">${block.data}</pi_image>`;
		}
	}
	let attrs = ` id="${escapeXmlAttr(result.toolCallId)}"`;
	if (result.isError) attrs += ` isError="true"`;
	return `<pi_tool_result${attrs}>${inner}</pi_tool_result>`;
}

/**
 * Build a `Message` from a parsed edit block and optional base assistant fields.
 * For new assistant messages (negative ids) baseAssistant must be provided.
 */
function jsonStringContent(value: string): string {
	return JSON.stringify(value).slice(1, -1);
}

/** Substitute changed string leaves in a JSON argument, rejecting edits that cannot be represented in raw. */
function replaceEditedJsonStrings(
	raw: string,
	before: JsonValue | undefined,
	value: JsonValue | undefined,
): string | undefined {
	let current = raw;
	let cursor = 0;
	let changed = false;
	const visit = (previous: JsonValue | undefined, next: JsonValue | undefined): boolean => {
		if (previous === next) return true;
		if (typeof previous === "string" && typeof next === "string") {
			const encodedBefore = jsonStringContent(previous);
			const encodedNext = jsonStringContent(next);
			if (encodedBefore.length === 0) return false;
			const index = current.indexOf(encodedBefore, cursor);
			if (index < 0) return false;
			current = current.slice(0, index) + encodedNext + current.slice(index + encodedBefore.length);
			cursor = index + encodedNext.length;
			changed = true;
			return true;
		}
		if (Array.isArray(previous) && Array.isArray(next)) {
			if (previous.length !== next.length) return false;
			return previous.every((entry, index) => visit(entry, next[index]));
		}
		if (
			previous &&
			next &&
			typeof previous === "object" &&
			typeof next === "object" &&
			!Array.isArray(previous) &&
			!Array.isArray(next)
		) {
			const previousKeys = Object.keys(previous);
			const nextKeys = Object.keys(next);
			if (previousKeys.length !== nextKeys.length || previousKeys.some((key) => !Object.hasOwn(next, key)))
				return false;
			const previousValues = Object.values(previous);
			const nextValues = Object.values(next);
			return previousKeys.every((key, index) => visit(previousValues[index], nextValues[nextKeys.indexOf(key)]));
		}
		return false;
	};
	if (!visit(before, value)) return undefined;
	return changed ? current : raw;
}

/** The last string leaf of an argument, used as the continuation cut point. */
function lastJsonString(value: JsonValue | undefined): string | undefined {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return lastJsonString(value.at(-1));
	if (value && typeof value === "object") return lastJsonString(Object.values(value).at(-1));
	return undefined;
}

export function editedPartialRaw(original: ToolCall | undefined, edited: EditableToolCall): string | undefined {
	if (!original?.raw) return undefined;
	let raw = original.raw;
	for (const [name, value] of Object.entries(edited.arguments)) {
		const before = original.arguments[name];
		if (before === value) continue;
		if (typeof before === "string" && typeof value === "string") {
			if (before.length === 0) return undefined;
			const index = raw.indexOf(before);
			if (index < 0) return undefined;
			raw = raw.slice(0, index) + value + raw.slice(index + before.length);
		} else {
			const replaced = replaceEditedJsonStrings(raw, before, value);
			if (replaced === undefined) return undefined;
			raw = replaced;
		}
	}
	// Partial continuation stops after the last edited string. JSON, XML, and GLM closers all
	// belong after that point in a completed call and must not make it look complete again.
	const lastArgument = Object.values(edited.arguments).at(-1);
	const last = lastJsonString(lastArgument);
	if (last) {
		const needle = typeof lastArgument === "string" ? last : jsonStringContent(last);
		const end = raw.lastIndexOf(needle);
		if (end >= 0) {
			const suffix = raw.slice(end + needle.length);
			const tail = suffix.replace(/<\/[^>]+>|<\|[^>]*\|>(?:argument|call|tools)<\|[^>]*\|>|<\|[^>]*\|>/g, "").trim();
			if ([...tail].every((char) => char === '"' || char === "]" || char === "}")) {
				raw = raw.slice(0, end + needle.length);
			}
		}
	}
	return raw;
}

export function editBlockToMessage(
	block: ParsedEditBlock | ParsedSwipeBlock,
	baseAssistant?: Pick<AssistantMessage, "api" | "provider" | "model" | "usage" | "timestamp"> & {
		content?: AssistantMessage["content"];
	},
): Message {
	const timestamp = baseAssistant?.timestamp ?? Date.now();

	if (block.role === "user") {
		return {
			role: "user",
			content: block.content.filter((c): c is TextContent | ImageContent => c.type === "text" || c.type === "image"),
			timestamp,
		};
	}

	const assistantContent = block.content
		.filter(
			(c): c is TextContent | ThinkingContent | EditableToolCall =>
				c.type === "text" || c.type === "thinking" || c.type === "toolCall",
		)
		.map((content) => {
			if (content.type !== "toolCall") return content;
			const original = baseAssistant?.content?.find(
				(candidate): candidate is ToolCall => candidate.type === "toolCall" && candidate.id === content.id,
			);
			const mapped: ToolCall = { ...content };
			delete (mapped as EditableToolCall).editState;
			if (content.editState === "partial") {
				const raw = editedPartialRaw(original, content);
				if (raw !== undefined) mapped.raw = raw;
			}
			return mapped;
		});
	const hasToolCall = assistantContent.some((c) => c.type === "toolCall");
	const stopReason: AssistantMessage["stopReason"] = hasToolCall ? "toolUse" : "stop";

	if (baseAssistant) {
		return {
			role: "assistant",
			content: assistantContent,
			api: baseAssistant.api,
			provider: baseAssistant.provider,
			model: baseAssistant.model,
			usage: baseAssistant.usage,
			stopReason,
			timestamp: baseAssistant.timestamp,
			...(block.incomingPrefix !== undefined ? { incomingPrefix: block.incomingPrefix } : {}),
		};
	}

	throw new Error("Cannot create assistant message without base assistant fields");
}

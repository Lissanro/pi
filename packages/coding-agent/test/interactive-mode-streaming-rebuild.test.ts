import type { AssistantMessage, TextContent, ThinkingContent, ToolCall, Usage } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const usage: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const streamingMessage = (thinking: string, extra: (TextContent | ToolCall)[] = []): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "thinking", thinking } satisfies ThinkingContent, ...extra],
	api: "openai-completions",
	provider: "llama-server",
	model: "test-model",
	usage,
	stopReason: "stop",
	timestamp: 1,
});

type RebuildContext = {
	chatContainer: Container;
	pendingTools: Map<string, unknown>;
	streamingComponent?: AssistantMessageComponent;
	streamingMessage?: AssistantMessage;
	toolOutputExpanded: boolean;
	hideThinkingBlock: boolean;
	hiddenThinkingLabel: string;
	outputPad: number;
	renderer: object;
	settingsManager: { getShowImages(): boolean; getImageWidthCells(): number; getNotices(): Record<string, boolean> };
	sessionManager: { buildContextEntries(): never[]; getEntries(): never[]; getCwd(): string };
	ui: { requestRender(): void };
	getMarkdownThemeWithSettings(): ReturnType<typeof getMarkdownTheme>;
	getMarkdownTransformers(): never[];
	getRegisteredToolDefinition(name: string): undefined;
	restoreStreamingComponentAfterRender(): void;
	syncStreamingToolPlaceholders(): void;
	renderSessionEntries(entries: never[], options?: { updateFooter?: boolean; populateHistory?: boolean }): void;
	renderSessionItems(
		items: never[],
		messageMeta?: Map<never, never>,
		options?: { updateFooter?: boolean; populateHistory?: boolean },
	): void;
};

const restoreStreamingComponentAfterRender = Reflect.get(
	InteractiveMode.prototype,
	"restoreStreamingComponentAfterRender",
) as (this: RebuildContext) => void;

const syncStreamingToolPlaceholders = Reflect.get(InteractiveMode.prototype, "syncStreamingToolPlaceholders") as (
	this: RebuildContext,
) => void;

const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
	this: RebuildContext,
	entries: never[],
	options?: { updateFooter?: boolean; populateHistory?: boolean },
) => void;

const renderSessionItems = Reflect.get(InteractiveMode.prototype, "renderSessionItems") as (
	this: RebuildContext,
	items: never[],
	messageMeta?: Map<never, never>,
	options?: { updateFooter?: boolean; populateHistory?: boolean },
) => void;

const createRebuildContext = (): RebuildContext => ({
	chatContainer: new Container(),
	pendingTools: new Map(),
	toolOutputExpanded: false,
	hideThinkingBlock: false,
	hiddenThinkingLabel: "Thinking...",
	outputPad: 1,
	renderer: {},
	settingsManager: { getShowImages: () => false, getImageWidthCells: () => 60, getNotices: () => ({}) },
	sessionManager: { buildContextEntries: () => [], getEntries: () => [], getCwd: () => "/tmp" },
	ui: { requestRender: () => {} },
	getMarkdownThemeWithSettings: () => getMarkdownTheme(),
	getMarkdownTransformers: () => [],
	getRegisteredToolDefinition: () => undefined,
	restoreStreamingComponentAfterRender,
	syncStreamingToolPlaceholders,
	renderSessionEntries,
	renderSessionItems,
});

const rebuildChatFromMessages = Reflect.get(InteractiveMode.prototype, "rebuildChatFromMessages") as (
	this: RebuildContext,
) => void;

/** Message_start's component creation: the state a rebuild must recover from. */
const startStreaming = (context: RebuildContext, message: AssistantMessage): void => {
	context.streamingComponent = new AssistantMessageComponent(
		undefined,
		context.hideThinkingBlock,
		context.getMarkdownThemeWithSettings(),
		context.hiddenThinkingLabel,
		context.outputPad,
		context.getMarkdownTransformers(),
	);
	context.streamingMessage = message;
	context.chatContainer.addChild(context.streamingComponent);
	context.streamingComponent.updateContent(message, true);
};

describe("InteractiveMode streaming state across transcript rebuilds", () => {
	test("a rebuild mid-stream keeps the streaming thought visible", () => {
		initTheme("dark");
		const context = createRebuildContext();
		startStreaming(context, streamingMessage("half formed thought"));

		rebuildChatFromMessages.call(context);

		const output = stripAnsi(context.chatContainer.render(120).join("\n"));
		expect(output).toContain("half formed thought");
	});

	test("updates after a rebuild land in the container, so the finished message is not lost", () => {
		initTheme("dark");
		const context = createRebuildContext();
		startStreaming(context, streamingMessage("half formed thought"));

		rebuildChatFromMessages.call(context);

		// The rebuild re-created the component; the message_update handler keeps
		// writing to context.streamingComponent, so that must be the live one.
		context.streamingMessage = streamingMessage("half formed thought and more");
		context.streamingComponent?.updateContent(context.streamingMessage, true);

		const output = stripAnsi(context.chatContainer.render(120).join("\n"));
		expect(output).toContain("half formed thought and more");
	});

	test("a rebuild mid-stream re-registers the in-stream tool call placeholder", () => {
		initTheme("dark");
		const context = createRebuildContext();
		const toolCall: ToolCall = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } };
		startStreaming(context, streamingMessage("running a tool", [toolCall]));

		expect(context.pendingTools.size).toBe(0);
		rebuildChatFromMessages.call(context);

		expect(context.pendingTools.size).toBe(1);
		expect(context.pendingTools.has("call-1")).toBe(true);
		const output = stripAnsi(context.chatContainer.render(120).join("\n"));
		expect(output).toContain("bash");
	});

	test("streaming tool call arguments keep growing through a rebuild", () => {
		initTheme("dark");
		const context = createRebuildContext();
		const toolCall: ToolCall = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } };
		startStreaming(context, streamingMessage("running a tool", [toolCall]));

		rebuildChatFromMessages.call(context);

		const grown: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "bash",
			arguments: { command: "ls -la /tmp" },
		};
		context.streamingMessage = streamingMessage("running a tool", [grown]);
		context.streamingComponent?.updateContent(context.streamingMessage, true);
		// The message_update path syncs placeholders through the same helper.
		syncStreamingToolPlaceholders.call(context);

		const placeholder = context.pendingTools.get("call-1") as { args: unknown };
		expect(placeholder.args).toEqual({ command: "ls -la /tmp" });
	});

	test("an append-style render leaves the attached streaming component alone", () => {
		initTheme("dark");
		const context = createRebuildContext();
		startStreaming(context, streamingMessage("half formed thought"));

		// Compaction kept-entry renders append to the live container: the recovery
		// must not add a second component for the same message.
		renderSessionItems.call(context, []);

		expect(context.chatContainer.children).toHaveLength(1);
		const output = stripAnsi(context.chatContainer.render(120).join("\n"));
		expect(output).toContain("half formed thought");
	});
});

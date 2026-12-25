import {
	type AssistantMessage,
	type ClientIdentity,
	createInitialSystemMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	separateConsecutiveAssistantMessages,
	type TextContent,
	type ThinkingBudgets,
	type Transport,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { runAgentLoop, runAgentLoopContinue, stripTrailingHarnessMessages } from "./agent-loop.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentTool,
	AgentToolCall,
	BeforeToolCallContext,
	BeforeToolCallResult,
	FinishTurn,
	PrepareNextTurnContext,
	PrepareRequest,
	QueueMode,
	StreamFn,
	ToolExecutionMode,
} from "./types.ts";

export type { QueueMode } from "./types.ts";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	const converted = messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
	return separateConsecutiveAssistantMessages(converted);
}

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

type MutableAgentState = Omit<AgentState, "isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
};

/** Initial state for {@link Agent}. `systemPrompt` and `tools` become the leading system message unless `messages` already starts with one. */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
>;

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];
	const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && initialMessage) messages.unshift(initialMessage);

	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}

/** Options for constructing an {@link Agent}. */
export interface AgentOptions {
	initialState?: AgentInitialState;
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	missingToolError?: AgentLoopConfig["missingToolError"];
	finishTurn?: FinishTurn;
	prepareRequest?: PrepareRequest;
	prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	/**
	 * Prefix prepended to the text of user messages created from string input.
	 * Applied only when prompt() is called with a string (not pre-built messages).
	 * Can be updated at runtime via the incomingMessagePrefix getter/setter.
	 */
	incomingMessagePrefix?: string;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	maxRetryDelayMs?: number;
	toolExecution?: ToolExecutionMode;
	/**
	 * How requests identify the app to providers, merged field by field over `DEFAULT_AGENT_IDENTITY`
	 * (`{ attribution: PI_ATTRIBUTION, client: "pi-agent-core" }`). Pass `{ attribution: null }` to send no attribution
	 * headers.
	 */
	identity?: ClientIdentity;
}

class PendingMessageQueue {
	private messages: AgentMessage[] = [];
	public mode: QueueMode;

	constructor(mode: QueueMode) {
		this.mode = mode;
	}

	enqueue(message: AgentMessage): void {
		this.messages.push(message);
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	peek(): AgentMessage[] {
		if (this.mode === "all") return this.messages.slice();
		const first = this.messages[0];
		return first ? [first] : [];
	}

	drain(): AgentMessage[] {
		const drained = this.peek();
		this.messages = this.messages.slice(drained.length);
		return drained;
	}

	clear(): void {
		this.messages = [];
	}
}

type ActiveRun = {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
};

function extractThinkingText(message: Extract<AgentMessage, { role: "assistant" }>): string {
	return message.content
		.filter((block) => block.type === "thinking")
		.map((block) => block.thinking)
		.join("");
}

function extractText(message: Extract<AgentMessage, { role: "assistant" }>): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

/**
 * Whether a streamed assistant message fully contains a prefill: its
 * reasoning and text start with the prefill's (at least as long), and its
 * first tool calls reproduce the prefill's raw-token prefixes. Used to decide
 * whether a failed or aborted continuation may keep the streamed replacement,
 * or must restore the original prefill message so no content is lost.
 */
export function prefillEchoComplete(
	partial: Extract<AgentMessage, { role: "assistant" }>,
	prefill: Extract<AgentMessage, { role: "assistant" }>,
): boolean {
	const partialThinking = extractThinkingText(partial);
	const prefillThinking = extractThinkingText(prefill);
	if (partialThinking.length < prefillThinking.length || !partialThinking.startsWith(prefillThinking)) {
		return false;
	}
	const partialText = extractText(partial);
	const prefillText = extractText(prefill);
	if (partialText.length < prefillText.length || !partialText.startsWith(prefillText)) {
		return false;
	}
	const prefillToolCalls = prefill.content.filter((b): b is AgentToolCall => b.type === "toolCall");
	const partialToolCalls = partial.content.filter((b): b is AgentToolCall => b.type === "toolCall");
	if (partialToolCalls.length < prefillToolCalls.length) return false;
	for (let i = 0; i < prefillToolCalls.length; i++) {
		const prefillTc = prefillToolCalls[i]!;
		const partialTc = partialToolCalls[i]!;
		if (prefillTc.name.length > 0 && prefillTc.name !== partialTc.name) return false;
		if (prefillTc.raw !== undefined && prefillTc.raw.length > 0) {
			if (partialTc.raw === undefined || partialTc.raw.length < prefillTc.raw.length) return false;
			if (!partialTc.raw.startsWith(prefillTc.raw)) return false;
			if (partialTc.raw.length === prefillTc.raw.length && prefill.stopReason !== "toolUse") return false;
		}
	}
	return true;
}

/**
 * Stateful wrapper around the low-level agent loop.
 *
 * `Agent` owns the current transcript, emits lifecycle events, executes tools,
 * and exposes queueing APIs for steering and follow-up messages.
 */
export class Agent {
	private _state: MutableAgentState;
	private readonly listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;

	public convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	public transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	public streamFunction: StreamFn;
	public getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	public onPayload?: SimpleStreamOptions["onPayload"];
	public onResponse?: SimpleStreamOptions["onResponse"];
	public onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	public beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined>;
	public afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined>;
	/** The error text of a call naming a tool the agent does not have (`AgentLoopConfig.missingToolError`). */
	public missingToolError?: AgentLoopConfig["missingToolError"];
	public finishTurn?: FinishTurn;
	public prepareRequest?: PrepareRequest;
	public prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	public prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	private activeRun?: ActiveRun;
	private _pendingPrefill?: AgentMessage;
	private _prefillVerified = false;
	/** Prefix prepended to user message text created from string input. */
	private _incomingMessagePrefix: string | undefined;
	/** Session identifier forwarded to providers for cache-aware backends. */
	public sessionId?: string;
	/** Optional per-level thinking token budgets forwarded to the stream function. */
	public thinkingBudgets?: ThinkingBudgets;
	/** Preferred transport forwarded to the stream function. */
	public transport: Transport;
	/** Optional cap for provider-requested retry delays. */
	public maxRetryDelayMs?: number;
	/** Tool execution strategy for assistant messages that contain multiple tool calls. */
	public toolExecution: ToolExecutionMode;
	/** Request identity forwarded to the stream function, over `DEFAULT_AGENT_IDENTITY`. */
	public identity?: ClientIdentity;

	constructor(options: AgentOptions) {
		// Older compiled consumers may omit options or streamFn even though the current API requires them.
		const runtimeOptions: Partial<AgentOptions> = options ?? {};
		this._state = createMutableAgentState(runtimeOptions.initialState);
		this.convertToLlm = runtimeOptions.convertToLlm ?? defaultConvertToLlm;
		this.transformContext = runtimeOptions.transformContext;
		this.streamFunction = runtimeOptions.streamFn ?? getDefaultStreamFn();
		this.getApiKey = runtimeOptions.getApiKey;
		this.onPayload = runtimeOptions.onPayload;
		this.onResponse = runtimeOptions.onResponse;
		this.onProviderStreamEvent = runtimeOptions.onProviderStreamEvent;
		this.beforeToolCall = runtimeOptions.beforeToolCall;
		this.afterToolCall = runtimeOptions.afterToolCall;
		this.missingToolError = runtimeOptions.missingToolError;
		this.finishTurn = runtimeOptions.finishTurn;
		this.prepareRequest = runtimeOptions.prepareRequest;
		this.prepareNextTurn = runtimeOptions.prepareNextTurn;
		this.prepareNextTurnWithContext = runtimeOptions.prepareNextTurnWithContext;
		this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time");
		this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time");
		this._incomingMessagePrefix = runtimeOptions.incomingMessagePrefix;
		this.sessionId = runtimeOptions.sessionId;
		this.thinkingBudgets = runtimeOptions.thinkingBudgets;
		this.transport = runtimeOptions.transport ?? "auto";
		this.maxRetryDelayMs = runtimeOptions.maxRetryDelayMs;
		this.toolExecution = runtimeOptions.toolExecution ?? "parallel";
		this.identity = runtimeOptions.identity;
	}

	/**
	 * Subscribe to agent lifecycle events.
	 *
	 * Listener promises are awaited in subscription order and are included in
	 * the current run's settlement. Listeners also receive the active abort
	 * signal for the current run.
	 *
	 * `agent_end` is the final emitted event for a run, but the agent does not
	 * become idle until all awaited listeners for that event have settled.
	 */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Current agent state.
	 *
	 * Assigning `state.tools` or `state.messages` copies the provided top-level array.
	 */
	get state(): AgentState {
		return this._state;
	}

	/** Controls how queued steering messages are drained. */
	set steeringMode(mode: QueueMode) {
		this.steeringQueue.mode = mode;
	}

	get steeringMode(): QueueMode {
		return this.steeringQueue.mode;
	}

	/** Controls how queued follow-up messages are drained. */
	set followUpMode(mode: QueueMode) {
		this.followUpQueue.mode = mode;
	}

	get followUpMode(): QueueMode {
		return this.followUpQueue.mode;
	}

	/** Prefix prepended to user message text created from string input. */
	set incomingMessagePrefix(prefix: string | undefined) {
		this._incomingMessagePrefix = prefix;
	}

	get incomingMessagePrefix(): string | undefined {
		return this._incomingMessagePrefix;
	}

	/** Queue a message to be injected after the current assistant turn finishes. */
	steer(message: AgentMessage): void {
		this.steeringQueue.enqueue(message);
	}

	/** Queue a message to run only after the agent would otherwise stop. */
	followUp(message: AgentMessage): void {
		this.followUpQueue.enqueue(message);
	}

	/** Remove all queued steering messages. */
	clearSteeringQueue(): void {
		this.steeringQueue.clear();
	}

	/** Remove all queued follow-up messages. */
	clearFollowUpQueue(): void {
		this.followUpQueue.clear();
	}

	/** Remove all queued steering and follow-up messages. */
	clearAllQueues(): void {
		this.clearSteeringQueue();
		this.clearFollowUpQueue();
	}

	/** Returns true when either queue still contains pending messages. */
	hasQueuedMessages(): boolean {
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/** Preview the messages selected for the next turn without consuming them. */
	peekQueuedMessages(): AgentMessage[] {
		const steering = this.steeringQueue.peek();
		return steering.length > 0 ? steering : this.followUpQueue.peek();
	}

	/** Active abort signal for the current run, if any. */
	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	/** Abort the current run, if one is active. */
	abort(): void {
		this.activeRun?.abortController.abort();
	}

	/**
	 * Resolve when the current run and all awaited event listeners have finished.
	 *
	 * This resolves after `agent_end` listeners settle.
	 */
	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	/** Clear conversation state and queues while retaining the replayed prompt/tool baseline. */
	reset(): void {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before resetting.");
		}

		const baseline = getCurrentSystemMessage(this._state.messages);
		this._state.messages = baseline ? [baseline] : [];
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this._state.errorMessage = undefined;
		this.clearFollowUpQueue();
		this.clearSteeringQueue();
	}

	/** Start a new prompt from text, a single message, or a batch of messages. */
	/**
	 * Start a run from messages. With `prefill`, an assistant message rides as
	 * the trailing context message of the first request with `returnPrefill`,
	 * so openai-completions providers continue from it (open reasoning block).
	 * The prefill is context-only: it is never appended to the transcript.
	 */
	async prompt(message: AgentMessage | AgentMessage[], options?: { prefill?: AgentMessage }): Promise<void>;
	async prompt(input: string, images?: ImageContent[]): Promise<void>;
	async prompt(
		input: string | AgentMessage | AgentMessage[],
		imagesOrOptions?: ImageContent[] | { prefill?: AgentMessage },
		options?: { prefill?: AgentMessage },
	): Promise<void> {
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		// The message form passes its options bag in the second parameter; the string form passes images.
		const images = Array.isArray(imagesOrOptions) ? imagesOrOptions : undefined;
		const promptOptions = Array.isArray(imagesOrOptions) || imagesOrOptions === undefined ? options : imagesOrOptions;
		const messages = this.normalizePromptInput(input, images);
		await this.runPromptMessages(
			messages,
			promptOptions?.prefill !== undefined ? { prefill: promptOptions.prefill } : undefined,
		);
	}

	/**
	 * Continue from the current transcript. The last message must be a user or
	 * tool-result message.
	 *
	 * When `prefill` is provided, it is appended to the context as the last
	 * assistant message and the request is sent with `returnPrefill` so the
	 * provider echoes it back with newly generated tokens. The caller is
	 * responsible for removing the prefill from the transcript beforehand
	 * (e.g. via session deletion) since the continued response replaces it.
	 */
	async continue(prefill?: AgentMessage): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		// Strip trailing harness notifications (aborts/errors with no real content).
		// Continuing dismisses these notifications; they must not block continuation
		// or be re-sent to the model.
		const stripped = stripTrailingHarnessMessages(this._state.messages);
		if (stripped.length !== this._state.messages.length) {
			this._state.messages = stripped;
		}

		if (prefill) {
			// Prefill continuation: re-send an assistant message so the provider
			// continues it. The caller has already removed the prefill from the
			// transcript; it is passed here so the LLM receives it as the last
			// assistant message with return_prefill enabled.
			if (prefill.role !== "assistant") {
				throw new Error("Prefill must be an assistant message");
			}
			const assistantPrefill = prefill;
			if (this._state.model.api !== "openai-completions") {
				throw new Error("Continuation is only supported for openai-completions providers (e.g., llama-server)");
			}

			// Verify the prefill echo during streaming: the model must return at
			// least the prefill reasoning_content, content, and tool calls before
			// generating new tokens. The check runs once as soon as all prefilled
			// fields are long enough, then normal generation continues.
			this._pendingPrefill = assistantPrefill;
			this._prefillVerified = false;
			try {
				await this.runContinuation(assistantPrefill);
				const lastMessage = this._state.messages[this._state.messages.length - 1] as AssistantMessage | undefined;
				if (
					this._pendingPrefill &&
					!this._prefillVerified &&
					lastMessage?.role === "assistant" &&
					lastMessage.stopReason !== "error" &&
					lastMessage.stopReason !== "aborted"
				) {
					throw new Error("Prefill echo mismatch: the model response did not contain the full prefill.");
				}
			} finally {
				this._pendingPrefill = undefined;
				this._prefillVerified = false;
			}
			return;
		}

		const lastMessage = this._state.messages[this._state.messages.length - 1];
		if (!lastMessage || this._state.messages.every((message) => message.role === "system")) {
			throw new Error("No messages to continue from");
		}

		if (lastMessage.role === "assistant") {
			const queuedSteering = this.steeringQueue.drain();
			if (queuedSteering.length > 0) {
				await this.runPromptMessages(queuedSteering, { skipInitialSteeringPoll: true });
				return;
			}

			const queuedFollowUps = this.followUpQueue.drain();
			if (queuedFollowUps.length > 0) {
				await this.runPromptMessages(queuedFollowUps);
				return;
			}

			throw new Error("Cannot continue from message role: assistant");
		}

		await this.runContinuation();
	}

	/**
	 * Gatekept prefill echo verification.
	 *
	 * Runs on every streamed partial message. Once the reasoning_content,
	 * content, and raw tool-call tokens cover the prefill, it performs a
	 * one-time comparison. Matching marks verification complete and generation
	 * continues normally. A mismatch throws so the caller can restore the
	 * original message.
	 */
	private checkPrefillEcho(partialMessage: AgentMessage): void {
		if (!this._pendingPrefill || this._prefillVerified) {
			return;
		}
		if (partialMessage.role !== "assistant" || this._pendingPrefill.role !== "assistant") {
			return;
		}
		const prefill = this._pendingPrefill as Extract<AgentMessage, { role: "assistant" }>;
		const partial = partialMessage as Extract<AgentMessage, { role: "assistant" }>;
		if (partial.errorMessage || partial.stopReason === "error" || partial.stopReason === "aborted") {
			return;
		}

		const prefillThinking = extractThinkingText(prefill);
		const partialThinking = extractThinkingText(partial);
		const prefillText = extractText(prefill);
		const partialText = extractText(partial);

		// Wait until the streamed response is at least as long as the prefill
		// in both fields before comparing.
		if (partialThinking.length < prefillThinking.length || partialText.length < prefillText.length) {
			return;
		}

		if (!partialThinking.startsWith(prefillThinking)) {
			throw new Error("Prefill echo mismatch: reasoning_content does not match the prefill.");
		}
		if (!partialText.startsWith(prefillText)) {
			throw new Error("Prefill echo mismatch: content does not match the prefill.");
		}

		const prefillToolCalls = prefill.content.filter((b): b is AgentToolCall => b.type === "toolCall");
		const partialToolCalls = partial.content.filter((b): b is AgentToolCall => b.type === "toolCall");
		if (partialToolCalls.length < prefillToolCalls.length) {
			return;
		}
		for (let i = 0; i < prefillToolCalls.length; i++) {
			const prefillTc = prefillToolCalls[i]!;
			const partialTc = partialToolCalls[i]!;
			if (prefillTc.name.length > 0 && prefillTc.name !== partialTc.name) {
				throw new Error(`Prefill echo mismatch: tool call ${i} name does not match the prefill.`);
			}
			if (prefillTc.raw !== undefined && prefillTc.raw.length > 0) {
				if (partialTc.raw === undefined || partialTc.raw.length < prefillTc.raw.length) {
					return;
				}
				if (!partialTc.raw.startsWith(prefillTc.raw)) {
					throw new Error(`Prefill echo mismatch: tool call ${i} raw tokens do not match the prefill.`);
				}
				// An exact partial-call echo contains no new tokens; a completed no-op call is a mismatch.
				if (partialTc.raw.length === prefillTc.raw.length && prefill.stopReason !== "toolUse") {
					if (partial.stopReason === "toolUse") {
						throw new Error(`Prefill echo mismatch: tool call ${i} raw tokens have no continuation.`);
					}
					return;
				}
			}
		}

		this._prefillVerified = true;
	}

	private normalizePromptInput(
		input: string | AgentMessage | AgentMessage[],
		images?: ImageContent[],
	): AgentMessage[] {
		if (Array.isArray(input)) {
			return input;
		}

		if (typeof input !== "string") {
			return [input];
		}

		const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
		if (images && images.length > 0) {
			content.push(...images);
		}
		return [{ role: "user", content, timestamp: Date.now() }];
	}

	private async runPromptMessages(
		messages: AgentMessage[],
		options: { skipInitialSteeringPoll?: boolean; prefill?: AgentMessage } = {},
	): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoop(
				messages,
				this.createContextSnapshot(),
				this.createLoopConfig(options),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
				options.prefill,
			);
		});
	}

	private async runContinuation(prefill?: AgentMessage): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			const context = this.createContextSnapshot();
			const config = prefill ? { ...this.createLoopConfig(), returnPrefill: true } : this.createLoopConfig();
			if (prefill) {
				context.messages.push(prefill);
			}
			await runAgentLoopContinue(context, config, (event) => this.processEvents(event), signal, this.streamFunction);
		});
	}

	private createContextSnapshot(): AgentContext {
		return {
			messages: this._state.messages.slice(),
			tools: this._state.tools.slice(),
		};
	}

	private createLoopConfig(options: { skipInitialSteeringPoll?: boolean } = {}): AgentLoopConfig {
		let skipInitialSteeringPoll = options.skipInitialSteeringPoll === true;
		return {
			model: this._state.model,
			reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
			sessionId: this.sessionId,
			onPayload: this.onPayload,
			onResponse: this.onResponse,
			onProviderStreamEvent: this.onProviderStreamEvent,
			transport: this.transport,
			thinkingBudgets: this.thinkingBudgets,
			maxRetryDelayMs: this.maxRetryDelayMs,
			identity: this.identity,
			toolExecution: this.toolExecution,
			beforeToolCall: this.beforeToolCall,
			afterToolCall: this.afterToolCall,
			missingToolError: this.missingToolError,
			finishTurn: this.finishTurn,
			prepareRequest: this.prepareRequest,
			prepareNextTurn:
				this.prepareNextTurnWithContext || this.prepareNextTurn
					? async (context) => {
							if (this.prepareNextTurnWithContext) {
								return await this.prepareNextTurnWithContext(context, this.signal);
							}
							return await this.prepareNextTurn?.(this.signal);
						}
					: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			getSteeringMessages: async () => {
				if (skipInitialSteeringPoll) {
					skipInitialSteeringPoll = false;
					return [];
				}
				return this.steeringQueue.drain();
			},
			getFollowUpMessages: async () => this.followUpQueue.drain(),
		};
	}

	private async runWithLifecycle(executor: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing.");
		}

		const abortController = new AbortController();
		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		this.activeRun = { promise, resolve: resolvePromise, abortController };

		this._state.isStreaming = true;
		this._state.streamingMessage = undefined;
		this._state.errorMessage = undefined;

		try {
			await executor(abortController.signal);
		} catch (error) {
			await this.handleRunFailure(error, abortController.signal.aborted);
		} finally {
			this.finishRun();
		}
	}

	private async handleRunFailure(error: unknown, aborted: boolean): Promise<void> {
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: this._state.model.api,
			provider: this._state.model.provider,
			model: this._state.model.id,
			usage: EMPTY_USAGE,
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this.processEvents({ type: "message_start", message: failureMessage });
		await this.processEvents({ type: "message_end", message: failureMessage });
		await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
		await this.processEvents({ type: "agent_end", messages: [failureMessage] });
	}

	private finishRun(): void {
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this.activeRun?.resolve();
		this.activeRun = undefined;
	}

	/**
	 * Reduce internal state for a loop event, then await listeners.
	 *
	 * `agent_end` only means no further loop events will be emitted. The run is
	 * considered idle later, after all awaited listeners for `agent_end` finish
	 * and `finishRun()` clears runtime-owned state.
	 */
	private async processEvents(event: AgentEvent): Promise<void> {
		switch (event.type) {
			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				this.checkPrefillEcho(event.message);
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this.checkPrefillEcho(event.message);
				this._state.messages.push(event.message);
				break;

			case "tool_execution_start": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.add(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "tool_execution_end": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.delete(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage) {
					this._state.errorMessage = event.message.errorMessage;
				}
				break;

			case "agent_end":
				this._state.streamingMessage = undefined;
				break;
		}

		const signal = this.activeRun?.abortController.signal;
		if (!signal) {
			throw new Error("Agent listener invoked outside active run");
		}
		for (const listener of this.listeners) {
			await listener(event, signal);
		}
	}
}

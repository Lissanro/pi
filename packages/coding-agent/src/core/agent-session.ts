/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	isHarnessMessage,
	type PrepareNextTurnContext,
	prefillEchoComplete,
	runToolCall,
	type StreamFn,
	stripTrailingHarnessMessages,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	contentToTokenizeText,
	countChatTokens,
	countTokens,
	getCurrentSystemMessage,
	getCurrentTools,
	retryDelayMs,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Message,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	type CompactionWindow,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
	type TokenCounter,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import { INCOMING_PREFIX_CUSTOM_TYPE, incomingPrefixText, sampleIncomingPrefixItem } from "./incoming-prefix.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import {
	editBlockToMessage,
	editedPartialRaw,
	formatMessageContent,
	formatMessageForEdit,
	formatMessageForSwipe,
	hasCopyableContent,
	MessageEditApplyError,
	type ParsedEditBlock,
	type ParsedSwipeBlock,
	parseMessageEditsAndSwipesWithSources,
} from "./message-edit.ts";
import { type BashExecutionMessage, bashExecutionToText, type CustomMessage, convertToLlm } from "./messages.ts";
import {
	catalogIdMatches,
	isSelfHostedBaseUrl,
	type ModelCatalogAuth,
	type ModelCatalogProbe,
	probeModelCatalog,
	residentDisplayName,
} from "./model-catalog.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
	type SessionProjection,
} from "./session-manager.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { Skill } from "./skills.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	renderModelSection,
	type SystemPromptModel,
	type SystemPromptSections,
} from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/**
 * Upper bound on the token cost of a single image for compaction token counting.
 * Images cannot be counted by /tokenize, and under-counting them makes the cut
 * under-reserve window space, so the count uses a safe ceiling.
 */
const COMPACTION_IMAGE_TOKENS = 4096;

/**
 * Upper bound on one catalog probe attempt. The catalog is local and answers in milliseconds; a
 * hung server must not add its stall to every prompt. An unreachable server is probed again after
 * RESIDENT_MODEL_RETRY_DELAY_MS, until it answers or the request is aborted.
 */
const RESIDENT_MODEL_PROBE_TIMEOUT_MS = 2000;
const RESIDENT_MODEL_RETRY_DELAY_MS = 500;

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "bash_execution_update"; id?: string; delta: string }
	| { type: "transcript_changed" };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

/**
 * Extract the raw text content of an editable message (user or assistant).
 * Non-text blocks (images, tool calls, reasoning) are ignored. Returns
 * undefined if there is no non-empty text.
 */
function getMessageTextContent(message: AgentMessage): string | undefined {
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	const content = message.content;
	let text = "";
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (block.type === "text") {
				text += block.text;
			}
		}
	}
	return text.trim() || undefined;
}

/** Compare editable content. Raw tool tokens count when the edit exposes them; derived parse errors do not. */
function editableContentUnchanged(
	original: UserMessage["content"] | AssistantMessage["content"],
	replacement: UserMessage["content"] | AssistantMessage["content"],
): boolean {
	const originalBlocks = typeof original === "string" ? [{ type: "text", text: original } as TextContent] : original;
	const replacementBlocks =
		typeof replacement === "string" ? [{ type: "text", text: replacement } as TextContent] : replacement;
	if (originalBlocks.length !== replacementBlocks.length) return false;
	for (let i = 0; i < originalBlocks.length; i++) {
		const originalBlock = originalBlocks[i];
		const replacementBlock = replacementBlocks[i];
		if (originalBlock.type !== replacementBlock.type) return false;
		if (originalBlock.type === "toolCall" && replacementBlock.type === "toolCall") {
			const { raw: originalRaw, argumentsError: _originalError, ...originalEditable } = originalBlock;
			const { raw: replacementRaw, argumentsError: _replacementError, ...replacementEditable } = replacementBlock;
			if (!isDeepStrictEqual(originalEditable, replacementEditable)) return false;
			if (replacementRaw !== undefined && originalRaw !== replacementRaw) return false;
		} else if (!isDeepStrictEqual(originalBlock, replacementBlock)) {
			return false;
		}
	}
	return true;
}

/** Whether an edit reconstructs the same editable message, ignoring non-editable metadata. */
function editableMessageUnchanged(original: AgentMessage, replacement: Message): boolean {
	if (original.role === "user" && replacement.role === "user") {
		return editableContentUnchanged(original.content, replacement.content);
	}
	if (original.role === "assistant" && replacement.role === "assistant") {
		return (
			original.stopReason === replacement.stopReason &&
			editableContentUnchanged(original.content, replacement.content)
		);
	}
	return false;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/**
	 * Restore the system prompt (and skills) saved in the session on resume
	 * instead of rebuilding them from current files. Default: true. Set false
	 * to force a rebuild and resave (e.g. via /update or --update-system-prompt).
	 */
	restoreSystemPrompt?: boolean;
	/**
	 * `--no-model-section`: render no model section in the system prompt, overriding the
	 * models.json `modelSection` field and the template a restored session froze.
	 */
	noModelSection?: boolean;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
/**
 * One deletable unit of the active visible context: a whole session entry
 * (user message, non-harness assistant message, tool result, bash execution,
 * or compaction boundary), or one tool call block inside an assistant message
 * entry (its message stays, minus that block).
 */
export interface DeletableUnit {
	entry: SessionEntry;
	/** Restricts the deletion to one tool call block within the entry. */
	toolCallId?: string;
}

/**
 * The alternative versions of the latest response for /swipe.
 */
export interface SwipeGroup {
	/** Entry right before the latest response; each version is a direct child of it. */
	anchorEntryId: string;
	/** First assistant message entry of each version, oldest first. */
	versions: SessionMessageEntry[];
	/** 0-based index of the current version. */
	currentIndex: number;
	/** Role of the swipe unit: assistant versions can be regenerated, user versions are navigable only. */
	role: "user" | "assistant";
}

export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

/** Options for compact() */
export interface CompactOptions {
	/** Custom focus for the generated summary. */
	customInstructions?: string;
	/** Override the default token budget for messages to preserve. */
	keepRecentTokens?: number;
	/** Preserve the last N messages instead of using a token budget. */
	keepRecentMessages?: number;
}

interface RequestAuth {
	model: Model<any>;
	apiKey?: string;
	headers?: Record<string, string>;
	env?: Record<string, string>;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _promptPreflightCount = 0;
	private _agentRunAbortRequested = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Queued user messages whose images are normalized when they are delivered. */
	private _queuedMessagesWithImages = new WeakSet<AgentMessage>();
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;
	/** A manual /compact queued while the agent was streaming, to run at the next turn boundary. */
	private _queuedCompact?: { options?: CompactOptions | string };
	/** Whether the run stopped at a turn boundary for a queued /compact while tool results were pending a response. */
	private _queuedCompactResume = false;
	/**
	 * Exact-ish token count of the post-compaction context (system prompt +
	 * summaries + kept messages) from the model's /tokenize endpoint, when
	 * available. Shown in the footer until the next assistant response reports
	 * real usage. Undefined when the server has no /tokenize (footer shows "?").
	 */
	private _postCompactionContextTokens: number | undefined = undefined;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/**
	 * Assistant message captured as a prefill for continuing an interrupted
	 * assistant response. Kept until the continuation succeeds so it can be
	 * restored if the retry fails.
	 */
	private _pendingPrefill: AgentMessage | undefined = undefined;
	/**
	 * Sampled assistant-class prefix text of the active run, persisted as an
	 * `incoming-prefix` custom entry right after the run's first user message
	 * entry (the prefill applies after that message in the request context).
	 * Cleared once recorded, when the run ends, or when no prefill was applied.
	 */
	private _pendingPrefixRecord: string | undefined = undefined;
	/**
	 * Sampled assistant-class prefix text awaiting the run's first assistant
	 * message, which it attaches to (the `incomingPrefix` field) before the event
	 * renders or persists. The custom entry record is flushed earlier, at the
	 * first user message end; this field outlives it so the response itself
	 * carries the seam between the prefilled prefix and the model's own reasoning.
	 */
	private _runAssistantPrefix: string | undefined = undefined;
	/**
	 * Set once the prefill echo is confirmed byte-identical during a continuation.
	 * After this point the continuation is complete; an abort is a normal abort and
	 * must never restore (which would lose the continued message and everything after
	 * it). Restoration is only valid when the continuation failed before the echo
	 * completed.
	 */
	private _prefillEchoConfirmed = false;
	/**
	 * Parent entry ID to branch back to when restoring a pending prefill after
	 * a failed continuation. `null` means the session had no entries yet.
	 */
	private _prefillRestorePoint: string | null | undefined = undefined;
	/**
	 * Trailing session entries (e.g. a compaction entry appended after the
	 * partial assistant message) removed together with a captured prefill. They
	 * are re-appended when the continuation is restored so the compaction is not
	 * lost across a failed continue.
	 */
	private _prefillTrailingEntries: SessionEntry[] = [];
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _isEmittingAgentSettled = false;
	private readonly _deferredSettledActions: Array<() => Promise<void>> = [];

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	/**
	 * Inputs the current base prompt was built from, captured at persist time
	 * and on resume. Rebuilds take these over live state so sections stay
	 * byte-identical across turns: APPEND_SYSTEM.md edits, harness updates, and
	 * skill-file changes never rewrite the prompt the model already has. Only
	 * tools absent from the captured inputs take live definitions. Cleared by
	 * reloadFromFiles, which deliberately refreshes from disk.
	 */
	private _restoredPromptInputs?: NormalizedBuildSystemPromptOptions;
	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	private _systemPromptOverride?: string;
	/** Custom base prompt text replacing the file-based SYSTEM.md prompt (via /system-prompt set). */
	private _customSystemPromptOverride?: string;
	/** Whether the saved system prompt should be restored on the next base-prompt commit. */
	private _restoreSystemPrompt = true;
	/** `--no-model-section`: render no model section, overriding models.json and the restored template. */
	private _noModelSection: boolean;
	/** The server-reported identity read by the last request probe, rendered into the section's values. */
	private _residentModelIdentity?: string;
	/** The live view handed to extensions, regenerated when the base options are replaced. */
	private _livePromptOptions?: {
		source: NormalizedBuildSystemPromptOptions;
		view: NormalizedBuildSystemPromptOptions;
	};
	/** Last persisted system prompt, to avoid duplicate session entries. */
	private _lastPersistedSystemPrompt?: string;
	/** Effective skill set used for the prompt and runtime, restored on resume. */
	private _effectiveSkills?: Skill[];
	/** Prompt state before the most recent /update, for undoLastUpdate(). */
	private _lastPromptUpdateUndo?: {
		options: NormalizedBuildSystemPromptOptions;
		skills: Skill[];
		customPrompt?: string;
		sections: Record<string, string>;
	};
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		// Read the summaries-block limit live so the LLM context, TUI views and compaction
		// agree on which summaries are visible, even when the setting or model changes.
		this.sessionManager.setSummaryBlockMaxTokens(() => this._getSummaryBlockMaxTokens());
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		// The base prompt options exist from construction on, without a model section until the
		// first build fills it in: rebuilds reuse the frozen model section template they hold.
		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({ cwd: this._cwd });
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._restoreSystemPrompt = config.restoreSystemPrompt ?? true;
		this._noModelSection = config.noModelSection ?? false;

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();
		this._installModelSectionProjection();
		this._installAgentQueuedCompactStop();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}
		if (runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime) {
			return { model, thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
		this.agent.missingToolError = (toolCall) => this._directCallError(toolCall.name);
	}

	/**
	 * The error text of the model's call of `name`, a tool the turn does not have: the first answer of the active tools'
	 * `directCallError`, with the loadout as it is now. Undefined: the loop's `Tool <name> not found`.
	 */
	private _directCallError(name: string): string | undefined {
		// The registered tools: the agent's carry the descriptions `prepareLoadout` replaced.
		const tools = this.getActiveToolNames().flatMap((active) => this._toolRegistry.get(active) ?? []);
		let loadout: ToolLoadout | undefined;
		for (const tool of tools) {
			const entry = this._toolDefinitions.get(tool.name);
			if (!entry?.definition.directCallError) continue;
			loadout ??= this._toolLoadout(tools);
			try {
				const error = entry.definition.directCallError(name, loadout);
				if (error !== undefined) return error;
			} catch (error) {
				this._extensionRunner.emitError({
					extensionPath: entry.sourceInfo.path,
					event: "direct_call_error",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		return undefined;
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens,
			model.contextWindow,
			this._getCompactionSettings(this.model),
		);
	}

	/**
	 * The summaries-block limit actually applied: the configured value, capped at half
	 * of what the current model's window leaves after the compaction reserve. Compaction
	 * never shrinks the summaries block, so a block that fills the window could not be
	 * recovered by compacting; the cap keeps room for the kept tail and the next request.
	 */
	private _getSummaryBlockMaxTokens(): number {
		const configured = this.settingsManager.getSummaryBlockMaxTokens();
		const model = this.model;
		if (!model || model.contextWindow <= 0) return configured;
		const available = model.contextWindow - this.settingsManager.getCompactionReserveTokens(model);
		return Math.min(configured, Math.max(0, Math.floor(available / 2)));
	}

	/** Compaction settings with the summaries-block limit the projection applies. */
	private _getCompactionSettings(model: Model<any> | undefined): CompactionSettings {
		return {
			...this.settingsManager.getCompactionSettings(model),
			summaryBlockMaxTokens: this._getSummaryBlockMaxTokens(),
		};
	}

	/**
	 * Projected messages, with the prefill appended back when a prefill continuation
	 * is in flight. The prefill is removed from the transcript on capture, so a
	 * projection rebuild would drop it from the request; the continuation needs it
	 * as the trailing assistant message (sent with return_prefill).
	 */
	private _projectedMessages(originalMessages?: AgentMessage[], projection?: SessionProjection): AgentMessage[] {
		const projectedMessages = projection?.messages ?? this.sessionManager.buildSessionProjection().messages;
		const messages = projectedMessages;
		// Preserve a trailing assistant prefill that only lives in the request
		// context (pushed by runContinuation) and not in the projection (it was
		// removed from the transcript on capture or deleted by the caller). A
		// prefill's content is absent from state.messages (deleted on capture); a
		// discarded message is still a real transcript message and must not leak
		// back as a prefill.
		const lastOriginal = originalMessages?.[originalMessages.length - 1];
		// Once the echo is confirmed, the continued message fully represents the
		// prefill and is persisted in the transcript. Appending the pending prefill
		// again would re-send the old partial on every later turn of the same run
		// (the projection does not contain it, it was removed on capture).
		const prefill =
			(this._pendingPrefill !== undefined && !this._prefillEchoConfirmed ? this._pendingPrefill : undefined) ??
			(lastOriginal?.role === "assistant" &&
			messages[messages.length - 1] !== lastOriginal &&
			!this._isRealTranscriptMessage(lastOriginal)
				? lastOriginal
				: undefined);
		if (prefill && messages[messages.length - 1] !== prefill) {
			return [...messages, prefill];
		}
		return messages;
	}

	private _isRealTranscriptMessage(message: AgentMessage): boolean {
		// Check the raw session branch (not state.messages, which is the projection
		// after a compaction). A message still in the branch is a real transcript
		// message; a deleted prefill is not. Only assistant messages carry prefill content.
		if (message.role !== "assistant") return false;
		return this.sessionManager
			.getBranch()
			.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					contentText(entry.message.content) === contentText(message.content),
			);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: this._projectedMessages(context.messages, projection) };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...context, messages: this._projectedMessages(context.messages, projection) };
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: this._projectedMessages(request.context.messages, projection),
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			if (!isVirtualModel(model)) return { ...previous, context, model, thinkingLevel };

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel };
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	/**
	 * Stop the agent loop at the next turn boundary when a /compact was queued
	 * while streaming. The boundary is the same point where steering messages
	 * are injected: the current assistant message and its related tool calls
	 * have fully completed, but no further provider request has started.
	 */
	private _installAgentQueuedCompactStop(): void {
		const previousFinishTurn = this.agent.finishTurn;
		// Must be async: the wrapped finishTurn (boundary hooks) returns a Promise,
		// and a sync wrapper would treat that Promise as a defined decision and
		// never reach the queued-compact stop below.
		this.agent.finishTurn = async (turn, signal) => {
			const previousResult = await previousFinishTurn?.(turn, signal);
			if (previousResult !== undefined) return previousResult;
			if (this._queuedCompact) {
				// Resume after compacting when tool results are pending a response;
				// a turn without tool results ended the run, so no continuation
				// follows. Turns that errored or were aborted exit the loop before
				// this callback and compact without resuming.
				this._queuedCompactResume = turn.toolResults.length > 0;
				return { action: "end" };
			}
			return undefined;
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		// Preview the same summaries block the real request will send.
		manager.setSummaryBlockMaxTokens(() => this._getSummaryBlockMaxTokens());
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection = this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(): Promise<void> {
		this._cacheWarmer?.onAgentSettled();
		this._isAgentRunActive = false;
		this._isEmittingAgentSettled = true;
		try {
			const aborted = this._agentRunAbortRequested;
			await this._extensionRunner.emit({ type: "agent_settled", aborted });
			this._emit({ type: "agent_settled", aborted });
		} finally {
			this._isEmittingAgentSettled = false;
		}

		const deferred = this._deferredSettledActions.splice(0);
		if (deferred.length > 0) {
			try {
				for (const action of deferred) await action();
			} finally {
				this._resolveIdleWaitIfIdle();
			}
			return;
		}
		this._resolveIdleWaitIfIdle();
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// Sample and record the user-class prefix on every new user message before
		// anything renders or persists it: the field rides on the message object,
		// which is shared by agent state, the session entry, and this event, so the
		// recorded value is what conversion applies on every replay.
		if (
			event.type === "message_start" &&
			event.message.role === "user" &&
			event.message.incomingPrefix === undefined
		) {
			const sampled = incomingPrefixText(
				sampleIncomingPrefixItem(this.settingsManager.getIncomingMessagePrefixes(), "user"),
			);
			if (sampled) event.message.incomingPrefix = sampled;
		}
		// The UI renders each streamed delta as it arrives, and start/update events
		// carry throwaway copies, so the pending prefix is marked onto those copies
		// here: the streaming component strips the echoed prefill from the first
		// delta onward instead of scrolling it in fused and self-healing only at
		// message_end. The shared-object attach below covers state and persistence.
		if (
			(event.type === "message_start" || event.type === "message_update") &&
			event.message.role === "assistant" &&
			this._runAssistantPrefix !== undefined &&
			event.message.incomingPrefix === undefined
		) {
			event.message.incomingPrefix = this._runAssistantPrefix;
		}
		// The assistant-class prefix prefilled the run's first response: attach it to
		// that message before anything renders or persists it, so the UI and /edit can
		// keep the prefix on its own block instead of fusing it into the reasoning.
		// message_end carries the response object that agent state and the session
		// entry share (message_start and message_update carry throwaway copies), so
		// the attach happens there. An error response does not consume the prefix:
		// the retry re-sends the same prefill and its response carries the seam.
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			this._runAssistantPrefix !== undefined &&
			event.message.incomingPrefix === undefined
		) {
			event.message.incomingPrefix = this._runAssistantPrefix;
			if (event.message.stopReason !== "error") {
				this._runAssistantPrefix = undefined;
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const messageText = contentText(event.message.content, "");
			// Check steering queue first
			const steeringIndex = this._steeringMessages.indexOf(messageText);
			if (steeringIndex !== -1) {
				this._steeringMessages.splice(steeringIndex, 1);
				this._emitQueueUpdate();
			} else {
				// Check follow-up queue
				const followUpIndex = this._followUpMessages.indexOf(messageText);
				if (followUpIndex !== -1) {
					this._followUpMessages.splice(followUpIndex, 1);
					this._emitQueueUpdate();
				}
			}
			// Normalize queued images at delivery, before events and persistence see the message,
			// so they get the same resize as idle prompts with the current model's limits (#11738).
			if (this._queuedMessagesWithImages.has(event.message)) {
				this._queuedMessagesWithImages.delete(event.message);
				await this._normalizeQueuedMessageImages(event.message);
			}
		}

		// Emit to extensions first, then notify public listeners.
		await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(event.message);
			}
			if (entryId) this._entryIdsByMessage.set(event.message, entryId);
			// The run's assistant-class prefix record lands right after the first
			// user message entry: in the request context the prefill applies after
			// that message, so the record reads in the same order it was sent.
			if (event.message.role === "user" && this._pendingPrefixRecord !== undefined) {
				const text = this._pendingPrefixRecord;
				this._pendingPrefixRecord = undefined;
				const recordId = this.sessionManager.appendCustomEntry(INCOMING_PREFIX_CUSTOM_TYPE, {
					class: "assistant",
					text,
				});
				const recordEntry = this.sessionManager.getEntry(recordId);
				if (recordEntry) this._emit({ type: "entry_appended", entry: recordEntry });
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				if (this._pendingPrefill && prefillEchoComplete(assistantMsg, this._pendingPrefill as AssistantMessage)) {
					// The continuation echoed the prefill byte-identically: the partial
					// message is now fully represented. Disable all prefill restoration;
					// a later abort must be a normal abort and never revert to the
					// original partial (which would destroy the continued messages).
					this._prefillEchoConfirmed = true;
				}
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const branch = this.sessionManager.getBranch();
		const mapped = this._entryIdsByMessage.get(message);
		// Swipe branching can leave a message mapped to a superseded off-branch entry.
		if (mapped && branch.some((entry) => entry.id === mapped)) return mapped;
		for (const entry of [...branch].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			// A failed prefill-continuation message lives on a branch that was
			// reverted by the restore; it is not in the projected transcript, so
			// there is nothing to omit. Skip it instead of throwing.
			if (!this.sessionManager.getBranch().some((entry) => entry.id === targetId)) {
				continue;
			}
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this.isCompacting;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt(this._runSystemPromptOptions ?? this._baseSystemPromptOptions);
	}

	/**
	 * The model section's live values (the model the next request goes to) with the models.json
	 * template. Callers adopt the template only where a re-render is free: an explicit switch or a
	 * forced update. Everywhere else the template stays frozen in the base prompt options.
	 */
	private _promptModel(): SystemPromptModel {
		const { id, name, provider } = this.agent.state.model;
		const entry = this._modelRuntime.modelsJsonPromptFields(provider, id);
		return {
			id,
			name,
			provider,
			resident: this._residentModelIdentity,
			template: this._noModelSection ? false : entry?.modelSection,
		};
	}

	/**
	 * The live base prompt options for extension views, with the model section naming the model the next request
	 * goes to. A stable per-generation view: the same object every call while the base options live, so extension
	 * mutations persist as before, but the base options themselves stay frozen - the model section sits at the
	 * prompt's end, so re-rendering it into the base would invalidate every cached token after it on later rebuilds.
	 */
	private _currentBaseSystemPromptOptions(): NormalizedBuildSystemPromptOptions {
		let live = this._livePromptOptions;
		if (!live || live.source !== this._baseSystemPromptOptions) {
			live = { source: this._baseSystemPromptOptions, view: { ...this._baseSystemPromptOptions } };
			this._livePromptOptions = live;
		}
		// The section's values are live; its template is whatever the base options froze.
		live.view.model = { ...this._promptModel(), template: this._baseSystemPromptOptions.model?.template };
		return live.view;
	}

	/** The resident model name read from the last catalog probe, when the endpoint determines one. */
	get residentModelName(): string | undefined {
		return this._residentModelIdentity;
	}

	/**
	 * Render the model section for the request about to be sent. A self-hosted server answers with
	 * whatever core it was started with, so its catalog is read before every request. An unreachable
	 * catalog means the server is not loaded: assuming an identity would race the moment it comes
	 * up, so the probe retries until it answers or the request is aborted. A reachable catalog that
	 * determines nothing (a hosted provider, a multi-model listing) carries no served identity, and
	 * the declared model names the request instead.
	 */
	private async _renderRequestModelSection(signal?: AbortSignal): Promise<string | undefined> {
		const section = this._baseSystemPromptOptions.model;
		const model = this.agent.state.model;
		if (!section || section.template === false) return undefined;
		if (!model || isVirtualModel(model) || !isSelfHostedBaseUrl(model.baseUrl)) return undefined;
		const auth = await this._catalogProbeAuth(model, signal);
		let probe = await probeModelCatalog(model.baseUrl, this._catalogSignal(signal), auth);
		while (probe.kind === "unreachable" && probe.retryable) {
			// Without an abort signal there is no safe retry loop, and the prompt must not go out
			// with an assumed identity. With an aborted one, dispatch reports the abort itself.
			if (!signal) {
				throw new Error(
					`the model catalog at ${model.baseUrl} is unreachable (${probe.reason}); the served model cannot be named before the request`,
				);
			}
			if (signal.aborted) return undefined;
			await new Promise<void>((resolve) => setTimeout(resolve, RESIDENT_MODEL_RETRY_DELAY_MS));
			probe = await probeModelCatalog(model.baseUrl, this._catalogSignal(signal), auth);
		}
		this._applyResidentModelProbe(probe);
		return renderModelSection(section);
	}

	/** The auth the request that follows carries, for the catalog probe that names its model. */
	private async _catalogProbeAuth(model: Model<any>, signal?: AbortSignal): Promise<ModelCatalogAuth | undefined> {
		try {
			const resolution = await this._modelRuntime.getAuth(model, signal ? { signal } : {});
			if (!resolution) return undefined;
			return { apiKey: resolution.auth.apiKey, headers: resolution.auth.headers };
		} catch {
			// An unresolved credential surfaces on the request itself; the probe just names no model.
			return undefined;
		}
	}

	/** Apply one catalog observation to the footer and the model section's live resident value. */
	private _applyResidentModelProbe(probe: ModelCatalogProbe): void {
		const section = this._baseSystemPromptOptions.model;
		if (probe.kind !== "resident") {
			this._residentModelIdentity = undefined;
			if (section) section.resident = undefined;
			return;
		}
		const id = probe.ids.find((candidate) => catalogIdMatches(candidate, this.agent.state.model.id)) ?? probe.ids[0]!;
		this._residentModelIdentity = residentDisplayName(id);
		if (section) section.resident = this._residentModelIdentity;
	}

	/** Observe an explicit model switch immediately; request probes handle retryable loading separately. */
	private async _refreshResidentModel(): Promise<void> {
		const model = this.model;
		if (!model || isVirtualModel(model) || !isSelfHostedBaseUrl(model.baseUrl)) {
			this._applyResidentModelProbe({ kind: "undetermined" });
			return;
		}
		const auth = await this._catalogProbeAuth(model);
		this._applyResidentModelProbe(await probeModelCatalog(model.baseUrl, this._catalogSignal(undefined), auth));
	}

	private _catalogSignal(signal: AbortSignal | undefined): AbortSignal {
		return signal
			? AbortSignal.any([signal, AbortSignal.timeout(RESIDENT_MODEL_PROBE_TIMEOUT_MS)])
			: AbortSignal.timeout(RESIDENT_MODEL_PROBE_TIMEOUT_MS);
	}

	/**
	 * Adopt the current model and its models.json template for the next request: an explicit switch or
	 * `/update`. Both are cache-cold moments (the switched-to model has no warm cache on its server, and an
	 * update is deliberately forced), so this is where a models.json `modelSection` edit takes effect; a
	 * resumed session keeps the template its saved prompt froze.
	 */
	private _refreshPromptModelOptions(): void {
		this._baseSystemPromptOptions.model = this._promptModel();
		if (this._runSystemPromptOptions) this._runSystemPromptOptions.model = this._baseSystemPromptOptions.model;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter and output schemas, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		// A loadout that deactivates a tool of the restored one replaces it, and its pending tools are
		// dropped. One that only adds tools, like activating tool_search, keeps them, and so does one
		// that only deactivates tools outside the restored loadout, such as an extension's own tool that
		// the restore or reload activated as newly registered.
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._commitBaseSystemPrompt(this._rebuildSystemPrompt(tools.map((tool) => tool.name)));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/** The session's tools as `prepareLoadout` and `directCallError` see them, with `declared` the active tools. */
	private _toolLoadout(declared: AgentTool[]): ToolLoadout {
		return {
			declared,
			callable: this._getCallableTools(new Set(declared.map((tool) => tool.name))),
			registered: [...this._toolRegistry.values()],
			getExposure: (name) => this._getToolExposure(name),
			getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
		};
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout = this._toolLoadout(tools);
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/**
	 * Delete the last `count` non-harness messages from the session. Harness
	 * messages (aborts/errors with no real content) are skipped when counting
	 * and removed if they trail the deletion point. Rebuilds the agent's message
	 * state from the session log. Returns the number of non-harness messages
	 * removed.
	 */
	deleteLastMessages(count: number): number {
		const removed = this.sessionManager.removeLastMessages(count);
		if (removed > 0) {
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
		}
		return removed;
	}

	/**
	 * Deletable units of the active visible context in chronological order. A
	 * unit is a whole entry (user message, non-harness assistant message, tool
	 * result, bash execution, or compaction boundary), or one tool call block
	 * inside an assistant message entry (its message stays, minus that block).
	 * For an assistant message, the message unit comes first, followed by one
	 * unit per (remaining) tool call block, so consuming from the end deletes
	 * the latest tool call before the message itself; the message unit is only
	 * reached once no tool calls remain. Soft-deleted units are already
	 * excluded from the context, so every listed unit is currently visible.
	 */
	getDeletableUnits(): DeletableUnit[] {
		const units: DeletableUnit[] = [];
		for (const entry of this.sessionManager.buildContextEntries()) {
			if (entry.type === "compaction") {
				units.push({ entry });
				continue;
			}
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "assistant") {
				if (isHarnessMessage(message)) continue;
				units.push({ entry });
				for (const block of message.content) {
					if (block.type === "toolCall") {
						units.push({ entry, toolCallId: block.id });
					}
				}
				continue;
			}
			if (message.role === "user" || message.role === "toolResult" || message.role === "bashExecution") {
				units.push({ entry });
			}
		}
		return units;
	}

	/**
	 * The incoming-prefix record owning a message's prefill: its parent, when the parent is such a
	 * record, still visible, and no other live assistant child of the record stays outside
	 * `targetEntryIds`. Alternative swipe versions still hang off the record, so it follows the
	 * response only once the whole version group is consumed with it.
	 */
	private _prefixRecordOf(entry: SessionEntry, targetEntryIds: ReadonlySet<string>): SessionEntry | undefined {
		if (entry.type !== "message" || entry.parentId === null) return undefined;
		const parent = this.sessionManager.getEntry(entry.parentId);
		if (
			parent?.type !== "custom" ||
			parent.customType !== INCOMING_PREFIX_CUSTOM_TYPE ||
			parent.deletedAt !== undefined
		) {
			return undefined;
		}
		for (const child of this.sessionManager.getEntries()) {
			if (child.parentId !== parent.id || child.type !== "message") continue;
			if (child.message.role !== "assistant" || child.supersededBy !== undefined) continue;
			if (child.deletedAt === undefined && !targetEntryIds.has(child.id)) return undefined;
		}
		return parent;
	}

	/**
	 * Expand deletion targets so an assistant response carries its incoming-prefix record: the
	 * record is the seam of this very response, and a delete or shred that leaves it behind
	 * strands a `prefix ›` line over nothing. A companion unit follows its message, which is how
	 * `softDeleteUnits` recognizes it for a shared deletion stamp.
	 */
	private _withPrefixRecords(targets: DeletableUnit[]): DeletableUnit[] {
		const messageIds = new Set(targets.map((unit) => unit.entry.id));
		const expanded: DeletableUnit[] = [];
		for (const unit of targets) {
			expanded.push(unit);
			if (unit.toolCallId !== undefined) continue;
			if (unit.entry.type !== "message" || unit.entry.message.role !== "assistant") continue;
			const record = this._prefixRecordOf(unit.entry, messageIds);
			if (record !== undefined) expanded.push({ entry: record });
		}
		return expanded;
	}

	private _consumeDeletableUnits(count: number): DeletableUnit[] {
		if (count < 1) return [];
		const units = this.getDeletableUnits();
		// Consumption order is latest-in-context first. Stamping deletions in
		// this order makes a later restore bring back context-earlier units
		// first, so every intermediate context state stays coherent.
		return units.slice(Math.max(0, units.length - count)).reverse();
	}

	/**
	 * All non-superseded assistant message entries that share the given
	 * entry's parent: the swipe versions of one response (the entry itself
	 * plus its sibling versions), or just the entry when there is no group.
	 */
	private _swipeSiblingsOf(entry: SessionEntry): SessionMessageEntry[] {
		if (entry.type !== "message" || entry.message.role !== "assistant" || entry.parentId === null) {
			return entry.type === "message" ? [entry as SessionMessageEntry] : [];
		}
		const siblings: SessionMessageEntry[] = [];
		for (const candidate of this.sessionManager.getEntries()) {
			if (candidate.type !== "message" || candidate.parentId !== entry.parentId) continue;
			if (candidate.message.role !== "assistant") continue;
			if (candidate.supersededBy !== undefined) continue;
			siblings.push(candidate);
		}
		return siblings.length > 1 ? siblings : [entry as SessionMessageEntry];
	}

	/**
	 * Expand consumed entry-level units so that deleting the message unit of a
	 * swipe version deletes all versions of the response: the version root is
	 * replaced by every sibling version root. Tool-call-level units pass
	 * through unchanged (they operate on the current version only).
	 */
	private _expandToSwipeSiblings(targets: DeletableUnit[]): DeletableUnit[] {
		const expanded: DeletableUnit[] = [];
		for (const unit of targets) {
			if (unit.toolCallId !== undefined || unit.entry.type !== "message") {
				expanded.push(unit);
				continue;
			}
			const siblings = this._swipeSiblingsOf(unit.entry);
			for (const sibling of siblings) {
				expanded.push(sibling.id === unit.entry.id ? unit : { entry: sibling });
			}
		}
		return expanded;
	}

	private _rebuildMessagesFromSession(): void {
		const sessionContext = this.sessionManager.buildSessionContext();
		this.agent.state.messages = sessionContext.messages;
	}

	/**
	 * Soft-delete the last `count` deletable units of the visible context.
	 * Deleted units stay in the session file but are hidden from the chat,
	 * from model context, and from edit indices; /restore brings them back.
	 * When a consumed unit is the message of a swipe version, every version
	 * of the response is marked. Returns the consumed units (empty when
	 * nothing was deletable).
	 */
	softDeleteLastMessages(count: number): DeletableUnit[] {
		const targets = this._withPrefixRecords(this._expandToSwipeSiblings(this._consumeDeletableUnits(count)));
		const marked = this.sessionManager.softDeleteUnits(
			targets.map((unit) => ({
				entryId: unit.entry.id,
				toolCallId: unit.toolCallId,
				sameStampAsPrevious: unit.entry.type === "custom",
			})),
		);
		if (marked > 0) {
			this._rebuildMessagesFromSession();
		}
		return targets.slice(0, marked);
	}

	/**
	 * Soft-delete a single message entry by its session entry id. Returns false
	 * if the entry is not on the active leaf path.
	 */
	softDeleteMessage(entryId: string): boolean {
		const entry = this.sessionManager.getEntry(entryId);
		if (!entry || entry.deletedAt !== undefined) return false;
		if (!this.sessionManager.getBranch().some((branchEntry) => branchEntry.id === entryId)) return false;
		const units = this._withPrefixRecords([{ entry }]);
		const marked = this.sessionManager.softDeleteUnits(
			units.map((unit) => ({ entryId: unit.entry.id, sameStampAsPrevious: unit.entry.type === "custom" })),
		);
		if (marked > 0) {
			this._rebuildMessagesFromSession();
		}
		return marked > 0;
	}

	/**
	 * Permanently remove the last `count` deletable units of the visible
	 * context (no undo; /delete keeps units recoverable instead). Whole-entry
	 * units are removed from the session file; tool-call units are removed
	 * from their message content; when a consumed unit is the message of a
	 * swipe version, every version subtree of the response is removed.
	 * Returns the consumed units (empty when nothing was deletable).
	 */
	shredLastMessages(count: number): DeletableUnit[] {
		const targets = this._withPrefixRecords(this._expandToSwipeSiblings(this._consumeDeletableUnits(count)));
		if (targets.length === 0) return [];
		// Version subtrees are removed with descendants; other entries
		// surgically (preserving their surroundings); tool calls from content.
		const versionRootIds: string[] = [];
		const otherEntryIds: string[] = [];
		for (const unit of targets) {
			if (unit.toolCallId !== undefined) continue;
			if (this._swipeSiblingsOf(unit.entry).length > 1) {
				versionRootIds.push(unit.entry.id);
			} else {
				otherEntryIds.push(unit.entry.id);
			}
		}
		const toolCallRemovals = new Map<string, Set<string>>();
		for (const unit of targets) {
			if (unit.toolCallId === undefined) continue;
			let set = toolCallRemovals.get(unit.entry.id);
			if (!set) {
				set = new Set();
				toolCallRemovals.set(unit.entry.id, set);
			}
			set.add(unit.toolCallId);
		}
		let removed = 0;
		if (versionRootIds.length > 0) {
			removed += this.sessionManager.removeEntriesWithDescendants(versionRootIds);
		}
		removed += this.sessionManager.removeEntries(otherEntryIds, toolCallRemovals);
		if (removed > 0) {
			this._rebuildMessagesFromSession();
		}
		return targets;
	}

	/**
	 * Alternative versions of the latest response. Each version roots at an
	 * assistant message entry that is a direct child of the anchor entry (the
	 * entry right before the latest response); a version's subtree holds the
	 * rest of that branch (tool results, later turns, any later conversation).
	 */
	/**
	 * Comparator over swipe version roots: timestamp order, with in-place replacement
	 * clones ranked at the file position of the entry they replaced. A clone keeps the
	 * original's timestamp, so when a sibling was created in the same millisecond the
	 * clone's own file position (after that sibling) would otherwise reorder it behind
	 * versions that descend from earlier ones, and editing a version in place would
	 * appear to move it in the group.
	 */
	private _versionOrder(): (a: SessionMessageEntry, b: SessionMessageEntry) => number {
		const entries = this.sessionManager.getEntries();
		const sourceOf = new Map<string, number>();
		const indexById = new Map<string, number>();
		entries.forEach((entry, index) => {
			if (entry.type !== "message") return;
			indexById.set(entry.id, index);
			if (entry.supersededBy !== undefined && !sourceOf.has(entry.supersededBy)) {
				sourceOf.set(entry.supersededBy, index);
			}
		});
		const rank = (entry: SessionMessageEntry): number => {
			let currentIndex = indexById.get(entry.id);
			if (currentIndex === undefined) return entries.length;
			let current = entry;
			// Replacement chains strictly precede their successors in the file, so this terminates.
			for (;;) {
				const sourceIndex = sourceOf.get(current.id);
				if (sourceIndex === undefined || sourceIndex >= currentIndex) break;
				const source = entries[sourceIndex];
				if (source === undefined || source.type !== "message") break;
				current = source;
				currentIndex = sourceIndex;
			}
			return currentIndex;
		};
		return (a, b) => {
			const byTimestamp = a.timestamp.localeCompare(b.timestamp);
			return byTimestamp !== 0 ? byTimestamp : rank(a) - rank(b);
		};
	}

	getSwipeGroup(): SwipeGroup | undefined {
		const entries = this.sessionManager.buildContextEntries();
		// Find the swipe unit at the visible tail: skip trailing harness
		// messages that follow another assistant message (abort notices), tool
		// results (part of the turn), and state entries. The first assistant or
		// user message met is the unit. A harness assistant message directly
		// after a non-assistant entry is a degenerate (aborted empty) version
		// and stays swipeable, so the group is never lost after an abort.
		type Candidate = { unit: SessionMessageEntry; versions: SessionMessageEntry[]; currentIndex: number };
		const candidates: Candidate[] = [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "message" || entry.parentId === null) continue;
			const message = entry.message;
			if (message.role === "toolResult" || message.role === "system") continue;
			const role = message.role === "user" ? "user" : "assistant";
			const versions: SessionMessageEntry[] = [];
			for (const child of this.sessionManager.getEntries()) {
				if (child.type !== "message") continue;
				if (child.parentId !== entry.parentId) continue;
				if (child.deletedAt !== undefined || child.supersededBy !== undefined) continue;
				if (child.message.role !== role) continue;
				versions.push(child);
			}
			versions.sort(this._versionOrder());
			const currentIndex = versions.findIndex((child) => child.id === entry.id);
			if (currentIndex >= 0) candidates.push({ unit: entry, versions, currentIndex });
		}
		// A degenerate abort version belongs to the response it aborted, but a one-off empty
		// continuation must not hide an earlier response's real versions. Prefer the first tail
		// candidate with multiple versions; a meaningful response wins when every candidate is
		// single-version, and a lone degenerate response stays reachable as the last fallback.
		const preferred =
			candidates.find((candidate) => candidate.versions.length > 1) ??
			candidates.find((candidate) => !isHarnessMessage(candidate.unit.message)) ??
			candidates[0];
		if (!preferred) return undefined;
		const unit = preferred.unit;
		const anchorEntryId = unit.parentId!;
		const role = unit.message.role === "user" ? "user" : "assistant";
		const versions = preferred.versions;
		const currentIndex = preferred.currentIndex;
		return { anchorEntryId, versions, currentIndex, role };
	}

	/**
	 * Switch the session to another version of the latest response. The leaf
	 * moves to the latest (most recent) leaf of the version's subtree, so the
	 * branch resumes with everything that followed the version.
	 */
	goToSwipeVersion(group: SwipeGroup, index: number): boolean {
		if (index < 0 || index >= group.versions.length || index === group.currentIndex) return false;
		const versionRoot = group.versions[index];

		const childrenByParent = new Map<string, SessionEntry[]>();
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.parentId === null) continue;
			const siblings = childrenByParent.get(entry.parentId);
			if (siblings) {
				siblings.push(entry);
			} else {
				childrenByParent.set(entry.parentId, [entry]);
			}
		}
		let leaf: SessionEntry = versionRoot;
		const stack: SessionEntry[] = [versionRoot];
		while (stack.length > 0) {
			const node = stack.pop()!;
			const children = childrenByParent.get(node.id);
			if (!children || children.length === 0) {
				if (node.timestamp >= leaf.timestamp) {
					leaf = node;
				}
				continue;
			}
			stack.push(...children);
		}

		this.sessionManager.branch(leaf.id);
		this._refreshFinalizedContext();
		this._restoreToolsFromTranscript();
		return true;
	}

	/**
	 * Branch the session at the swipe-group anchor in preparation for
	 * regeneration: the current version's subtree stays in the file as a
	 * branch, and the agent state is rebuilt up to the anchor. Split from
	 * regenerateSwipe so callers (the TUI) can re-render the reduced
	 * transcript before the new version streams; otherwise the old version
	 * stays on screen with the new one appended below it.
	 */
	prepareSwipeRegeneration(group: SwipeGroup): void {
		if (group.role === "user") {
			throw new Error("User messages cannot be regenerated.");
		}
		// Compaction entries inside the abandoned version subtree carry the
		// compaction boundary onto the new branch: without them the new path
		// holds no compaction entry, buildContextEntries returns the full
		// history, and the session re-expands. The copies go before the
		// regenerated response so it continues the compacted context; a
		// kept-range start on the shared prefix stays verbatim, one inside the
		// abandoned subtree restarts at the copy (appendCompactionCopy).
		const branch = this.sessionManager.getBranch();
		const anchorIndex = branch.findIndex((entry) => entry.id === group.anchorEntryId);
		const carriedCompactions = branch
			.slice(anchorIndex + 1)
			.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		this.sessionManager.branch(group.anchorEntryId);
		for (const compaction of carriedCompactions) {
			this.sessionManager.appendCompactionCopy(compaction);
		}
		this._refreshFinalizedContext();
		this._restoreToolsFromTranscript();
	}

	/**
	 * Regenerate the latest response: branch the session at the swipe-group
	 * anchor (the current version's subtree stays in the file as a branch) and
	 * continue from there, producing a new version. User messages cannot be
	 * regenerated (they are versioned by /edit instead).
	 */
	async regenerateSwipe(group: SwipeGroup): Promise<void> {
		this.prepareSwipeRegeneration(group);
		await this.continue(undefined, { regenerate: true });
	}

	/**
	 * Soft-delete specific swipe versions of the current group (1-based
	 * indices against the visible versions). Marking the current version also
	 * marks its visible trailing tool results so no orphaned outputs remain;
	 * the results are stamped before the roots so a later restore brings the
	 * message back before its results. Returns the selected version entries.
	 */
	deleteSwipeVersions(indices: number[]): DeletableUnit[] {
		const group = this.getSwipeGroup();
		if (!group) return [];
		const selected: SessionMessageEntry[] = [];
		for (const index of indices) {
			const version = group.versions[index - 1];
			if (version && !selected.includes(version)) selected.push(version);
		}
		if (selected.length === 0) return [];

		// Visible tool results trailing the current version, stamped first.
		const targets: Array<{ entryId: string }> = [];
		const currentVersion = group.versions[group.currentIndex];
		if (selected.includes(currentVersion)) {
			const contextEntries = this.sessionManager.buildContextEntries();
			let afterRoot = false;
			for (const entry of contextEntries) {
				if (entry.id === currentVersion.id) {
					afterRoot = true;
					continue;
				}
				if (afterRoot && entry.type === "message" && entry.message.role === "toolResult") {
					targets.push({ entryId: entry.id });
				}
			}
		}
		for (const version of selected) {
			targets.push({ entryId: version.id });
		}

		const marked = this.sessionManager.softDeleteUnits(targets);
		if (marked > 0) {
			this._navigateAfterVersionRemoval(group, selected.includes(currentVersion));
		}
		return selected.map((entry) => ({ entry }));
	}

	/**
	 * Permanently remove specific swipe versions of the current group (1-based
	 * indices against the visible versions): each version subtree is removed
	 * with all its descendants. Returns the selected version entries.
	 */
	shredSwipeVersions(indices: number[]): DeletableUnit[] {
		const group = this.getSwipeGroup();
		if (!group) return [];
		const selected: SessionMessageEntry[] = [];
		for (const index of indices) {
			const version = group.versions[index - 1];
			if (version && !selected.includes(version)) selected.push(version);
		}
		if (selected.length === 0) return [];
		const removedCurrent = selected.includes(group.versions[group.currentIndex]);
		const removed = this.sessionManager.removeEntriesWithDescendants(selected.map((entry) => entry.id));
		if (removed > 0) {
			this._navigateAfterVersionRemoval(group, removedCurrent);
		}
		return selected.map((entry) => ({ entry }));
	}

	/**
	 * After versions are deleted or shredded, the leaf can be left inside a
	 * removed subtree with the surviving versions orphaned off the active
	 * path. When the current version was removed, navigate to the surviving
	 * version at the clamped index (standard list-removal cursor behavior);
	 * otherwise just rebuild the agent state from the session.
	 */
	private _navigateAfterVersionRemoval(group: SwipeGroup, removedCurrent: boolean): void {
		if (!removedCurrent) {
			this._rebuildMessagesFromSession();
			return;
		}
		const remaining = this._visibleVersionsOf(group);
		if (remaining.length === 0) {
			this._rebuildMessagesFromSession();
			return;
		}
		const index = Math.min(group.currentIndex, remaining.length - 1);
		// currentIndex -1 forces navigation even when the target keeps the
		// numeric index of the removed version.
		this.goToSwipeVersion(
			{ anchorEntryId: group.anchorEntryId, versions: remaining, currentIndex: -1, role: group.role },
			index,
		);
	}

	/** Visible (non-deleted, non-superseded) versions of a group's anchor. */
	private _visibleVersionsOf(group: SwipeGroup): SessionMessageEntry[] {
		const remaining: SessionMessageEntry[] = [];
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type !== "message" || entry.parentId !== group.anchorEntryId) continue;
			if (entry.message.role !== group.role) continue;
			if (entry.deletedAt !== undefined || entry.supersededBy !== undefined) continue;
			remaining.push(entry);
		}
		remaining.sort(this._versionOrder());
		return remaining;
	}

	/**
	 * Deleted swipe versions of the current group's anchor, oldest deletion
	 * first ("first as in deleted first"). When the tail is a user message
	 * whose response versions are all deleted, the deleted assistant children
	 * of that user message are listed instead, so they stay restorable. Empty
	 * when there is nothing deleted to restore.
	 */
	getDeletedSwipeVersions(): SessionMessageEntry[] {
		const group = this.getSwipeGroup();
		if (!group) return [];
		const unit = group.versions[group.currentIndex];
		const deleted: SessionMessageEntry[] = [];
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type !== "message" || entry.deletedAt === undefined || entry.supersededBy !== undefined) continue;
			if (entry.parentId === group.anchorEntryId && entry.message.role === group.role) {
				deleted.push(entry);
			} else if (group.role === "user" && entry.parentId === unit.id && entry.message.role === "assistant") {
				// All response versions deleted: the tail user message keeps its
				// deleted assistant children restorable.
				deleted.push(entry);
			}
		}
		deleted.sort((a, b) => a.deletedAt!.localeCompare(b.deletedAt!));
		return deleted;
	}

	/**
	 * Restore specific deleted swipe versions (1-based indices against
	 * getDeletedSwipeVersions()). Versions reappear at their timestamp-sorted
	 * positions. Returns the restored entries.
	 */
	restoreSwipeVersions(indices: number[]): SessionMessageEntry[] {
		const deleted = this.getDeletedSwipeVersions();
		const selected: SessionMessageEntry[] = [];
		for (const index of indices) {
			const version = deleted[index - 1];
			if (version && !selected.includes(version)) selected.push(version);
		}
		if (selected.length === 0) return [];
		const restored = this.sessionManager.restoreDeletedEntryIds(selected.map((entry) => entry.id));
		if (restored > 0) {
			// When the leaf sits outside every visible version subtree of the
			// restored set (for example all versions were deleted), navigate to
			// the latest restored version so it does not stay orphaned.
			const anchorEntryId = selected[0].parentId;
			const role = selected[0].message.role;
			if (anchorEntryId && (role === "assistant" || role === "user")) {
				const versions: SessionMessageEntry[] = [];
				for (const entry of this.sessionManager.getEntries()) {
					if (entry.type !== "message" || entry.parentId !== anchorEntryId) continue;
					if (entry.message.role !== role) continue;
					if (entry.deletedAt !== undefined || entry.supersededBy !== undefined) continue;
					versions.push(entry);
				}
				versions.sort(this._versionOrder());
				const leafInside = this._leafWithinIds(new Set(versions.map((entry) => entry.id)));
				const candidates = selected.filter(
					(entry) => entry.parentId === anchorEntryId && entry.message.role === role,
				);
				if (!leafInside && versions.length > 0 && candidates.length > 0) {
					const latest = candidates.reduce((a, b) => (a.timestamp >= b.timestamp ? a : b));
					const index = versions.findIndex((entry) => entry.id === latest.id);
					if (index >= 0) {
						this.goToSwipeVersion({ anchorEntryId, versions, currentIndex: -1, role }, index);
						return selected;
					}
				}
			}
			this._rebuildMessagesFromSession();
		}
		return selected;
	}

	/** Whether the active leaf is inside the subtree of any of the given entries. */
	private _leafWithinIds(entryIds: Set<string>): boolean {
		let current = this.sessionManager.getLeafId();
		while (current) {
			if (entryIds.has(current)) return true;
			current = this.sessionManager.getEntry(current)?.parentId ?? null;
		}
		return false;
	}

	/**
	 * Restore the latest `count` soft-deleted units (latest deletion first).
	 * Returns the restored units.
	 */
	restoreDeletedMessages(count: number): DeletableUnit[] {
		const restored = this.sessionManager.restoreDeletedUnits(count);
		if (restored.length > 0) {
			this._rebuildMessagesFromSession();
		}
		const units: DeletableUnit[] = [];
		for (const unit of restored) {
			const entry = this.sessionManager.getEntry(unit.entryId);
			// The entry can be gone if it was shredded after the deletion.
			if (entry) {
				units.push({ entry, toolCallId: unit.toolCallId });
			}
		}
		return units;
	}

	/**
	 * Delete a single message entry by its session entry id, preserving later
	 * messages. Rebuilds the agent's message state from the session log.
	 * Returns false if the entry is not a message on the active leaf path.
	 */
	deleteMessage(entryId: string): boolean {
		const entry = this.sessionManager.getEntry(entryId);
		if (entry === undefined || entry.type !== "message") return false;
		const ids = this._withPrefixRecords([{ entry }]).map((unit) => unit.entry.id);
		const removed = this.sessionManager.removeEntries(ids) > 0;
		if (removed) {
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
		}
		return removed;
	}

	/**
	 * Get editable message entries from the active context, counting backwards
	 * from the latest message. Harness messages, non-message entries, and
	 * assistant messages holding nothing beyond the invisible prefilled prefix
	 * are skipped. Returns the entry and message at the given 0-based index.
	 */
	getEditableMessage(index: number): { entryId: string; message: AgentMessage } | undefined {
		const editable = this.getEditableMessageEntries();
		const target = editable[editable.length - 1 - index];
		return target;
	}

	/**
	 * Get the raw text content of the editable message at the given 0-based
	 * index (0 = latest, counting backwards, skipping harness messages).
	 * Returns undefined if no message exists at that index or the message has
	 * no text. Tool calls and reasoning blocks are not included.
	 */
	getEditableMessageText(index: number): string | undefined {
		const target = this.getEditableMessage(index);
		if (!target) return undefined;
		return getMessageTextContent(target.message);
	}

	/**
	 * Format the editable message at the given 0-based index (0 = latest) as
	 * an /edit XML block, including the tool results of its tool calls as
	 * `<pi_tool_result>` blocks so the message and its results are offered as
	 * one unit. Returns null when there is no editable message at that index.
	 */
	formatEditableMessageForEdit(index: number): string | null {
		const target = this.getEditableMessage(index);
		if (!target) return null;
		const toolResults = target.message.role === "assistant" ? this._toolResultsForEntry(target.entryId) : undefined;
		return formatMessageForEdit(index, target.message, toolResults);
	}

	/**
	 * Format a swipe version as a `<pi_swipe>` XML block, including the tool
	 * results of its tool calls. Returns null when no version of the current
	 * swipe group has the given entry id.
	 */
	formatSwipeMessageForEdit(versionId: string): string | null {
		const version = this.getSwipeGroup()?.versions.find((entry) => entry.id === versionId);
		if (!version) return null;
		const toolResults = version.message.role === "assistant" ? this._toolResultsForEntry(version.id) : undefined;
		return formatMessageForSwipe(version.timestamp, version.message, toolResults);
	}

	/**
	 * Find editable messages (user/assistant, skipping harness messages) whose
	 * search haystack contains the given substring (case-sensitive plain
	 * match). The haystack covers the plain text, thinking blocks, tool call
	 * arguments, the tool results of the message's tool calls, and the /edit
	 * XML form, so pasted /copy or /edit output matches as well as plain text
	 * or text that only appears in a tool result. Each match carries its
	 * index counting backwards from the latest editable message (0 = latest),
	 * matching the numbering used by getEditableMessage(). Matches are
	 * chronological.
	 */
	getEditableMessagesContaining(substring: string): Array<{ index: number; entryId: string; message: AgentMessage }> {
		const editable = this.getEditableMessageEntries();
		const matches: Array<{ index: number; entryId: string; message: AgentMessage }> = [];
		for (let i = 0; i < editable.length; i++) {
			const { entryId, message } = editable[i];
			const index = editable.length - 1 - i;
			const toolResults = message.role === "assistant" ? this._toolResultsForEntry(entryId) : undefined;
			const haystack = this._messageSearchHaystack(message, index, toolResults);
			if (haystack?.includes(substring)) {
				matches.push({ index, entryId, message });
			}
		}
		return matches;
	}

	/**
	 * Apply message edits encoded in `<pi_edit>` and `<pi_swipe>` XML blocks.
	 *
	 * `<pi_edit>` positive ids replace existing messages counting from the
	 * latest message (0 = latest), except a changed id 0 on the latest editable
	 * message: that edit is appended as a NEW swipe version (a fresh child of
	 * the message's parent), keeping the original version intact as the previous
	 * swipe. Identical blocks are accepted without replacements or new versions.
	 * Negative ids append new messages in descending id order.
	 *
	 * `<pi_swipe>` blocks edit existing swipe versions in place (matched by
	 * their entry timestamp); they never create a version and never change a
	 * version's position.
	 *
	 * Does not run the agent. Returns the number of messages edited in place,
	 * added, versioned (new swipes), and swipe-edited in place. The optional
	 * unchanged count reports accepted blocks that required no mutation.
	 *
	 * @throws Error if the session is streaming/compacting. An invalid target
	 * or another block application failure throws MessageEditApplyError with
	 * the original source blocks that did not apply.
	 */
	applyMessageEdits(text: string): {
		edited: number;
		added: number;
		versioned: number;
		swiped: number;
		unchanged?: number;
	} {
		if (this.isStreaming) {
			throw new Error("Cannot edit messages while the agent is running.");
		}
		if (this.isCompacting) {
			throw new Error("Cannot edit messages while compaction is in progress.");
		}

		const { edits, swipes } = parseMessageEditsAndSwipesWithSources(text);
		if (edits.length === 0 && swipes.length === 0) {
			return { edited: 0, added: 0, versioned: 0, swiped: 0 };
		}

		// Sort by id descending so higher ids are applied first.
		edits.sort((a, b) => b.block.id - a.block.id);
		const appliedOrders = new Set<number>();
		const sourceBlocks = [...edits, ...swipes].sort((a, b) => a.order - b.order);
		let unchanged = 0;
		try {
			const editableEntries = this.getEditableMessageEntries();
			const replacements: Array<{ entryId: string; message: Message }> = [];
			const resultReplacements: Array<{ entryId: string; message: Message }> = [];
			const newMessages: Array<{ message: Message; block: ParsedEditBlock; order: number }> = [];
			const replacementOrders: number[] = [];
			const versionTargets: Array<{
				order: number;
				block: ParsedEditBlock;
				target: { entryId: string; message: AgentMessage };
			}> = [];

			for (const { block, order } of edits) {
				if (block.parseError) continue;
				if (block.id === 0) {
					// The id=0 edit becomes a new swipe version of the latest message
					// instead of replacing it. Targets resolve from the snapshot so
					// appends applied later cannot shift them.
					const target = this._editZeroTarget(block, editableEntries);
					if (!target) {
						throw new Error("No message to edit at id=0");
					}
					versionTargets.push({ block, order, target });
					continue;
				}
				if (block.id > 0) {
					const target = editableEntries[editableEntries.length - 1 - block.id];
					if (!target) {
						throw new Error(`No message to edit at id=${block.id}`);
					}
					const baseAssistant =
						target.message.role === "assistant" ? (target.message as AssistantMessage) : undefined;
					const replacement = editBlockToMessage(block, baseAssistant);
					if (replacement.role === "assistant") {
						replacement.stopReason = this._editedAssistantStopReason(
							block,
							this._messagesAfterEntry(target.entryId),
							(baseAssistant as AssistantMessage | undefined)?.stopReason,
						);
					}
					if (
						editableMessageUnchanged(target.message, replacement) &&
						this._toolResultEditsUnchanged(block, target.entryId)
					) {
						appliedOrders.add(order);
						unchanged++;
						continue;
					}
					replacements.push({ entryId: target.entryId, message: replacement });
					// Tool results edited with the message are replaced in place too.
					this._collectResultEdits(block, target.entryId, resultReplacements);
					replacementOrders.push(order);
				} else {
					const baseAssistant = this._createBaseAssistantMessage();
					const message = editBlockToMessage(block, baseAssistant);
					// New messages append at the end of the transcript: nothing follows
					// them, so an assistant message is always continuable.
					if (message.role === "assistant") {
						message.stopReason = this._editedAssistantStopReason(block, []);
					}
					newMessages.push({ message, block, order });
				}
			}

			// Version creations go first: they only append a child of the anchor,
			// so snapshot entry ids of replacement targets stay valid.
			let versioned = 0;
			for (const { block, order, target } of versionTargets) {
				if (block.parseError) continue;
				const changed = this._appendEditAsNewSwipeVersion(block, target);
				appliedOrders.add(order);
				if (changed) {
					versioned++;
				} else {
					unchanged++;
				}
			}

			if (replacements.length > 0 || resultReplacements.length > 0) {
				this.sessionManager.replaceMessages([...replacements, ...resultReplacements]);
				for (const order of replacementOrders) appliedOrders.add(order);
			}

			for (const { message, block, order } of newMessages) {
				this.sessionManager.appendMessage(message);
				// Tool results offered with a new message are appended right after it.
				for (const result of this._toolResultMessagesForBlock(block)) {
					this.sessionManager.appendMessage(result);
				}
				appliedOrders.add(order);
			}

			let swiped = 0;
			for (const { block, order } of swipes) {
				if (block.parseError) continue;
				const changed = this._applySwipeEdit(block);
				appliedOrders.add(order);
				if (changed) {
					swiped++;
				} else {
					unchanged++;
				}
			}

			const parseErrors = [...edits, ...swipes].filter((entry) => entry.block.parseError !== undefined);
			if (parseErrors.length > 0) throw new Error(parseErrors[0]!.block.parseError!);

			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;

			return {
				edited: replacements.length,
				added: newMessages.length,
				versioned,
				swiped,
				...(unchanged > 0 ? { unchanged } : {}),
			};
		} catch (error: unknown) {
			this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
			const unappliedText = sourceBlocks
				.filter((entry) => !appliedOrders.has(entry.order))
				.map((entry) => entry.source)
				.join("\n");
			throw new MessageEditApplyError(error, unappliedText, appliedOrders.size > 0);
		}
	}

	/**
	 * Visible-context messages after a given entry, used to tell whether an
	 * edited assistant message is complete (its last tool call has a result,
	 * or more messages follow it) or interrupted (nothing follows - it can be
	 * continued via /continue prefill).
	 */
	private _messagesAfterEntry(entryId: string): AgentMessage[] {
		const projection = this.sessionManager.buildSessionProjection();
		let flatIndex = 0;
		for (const projectedEntry of projection.entries) {
			for (let i = 0; i < projectedEntry.messages.length; i++) {
				if (projectedEntry.sourceEntry.id === entryId) {
					return projection.messages.slice(flatIndex + 1);
				}
				flatIndex++;
			}
		}
		return [];
	}

	/**
	 * Message entries that follow the given entry on its own child chain (its
	 * tool results, possibly interleaved with harness messages), up to but
	 * excluding the next user or assistant message. A child-chain walk (rather
	 * than the current branch) so it also works for entries off the current
	 * path, such as non-current swipe versions.
	 */
	private _messagesFollowingEntry(entryId: string): Array<{ entryId: string; message: AgentMessage }> {
		const following: Array<{ entryId: string; message: AgentMessage }> = [];
		let currentId: string | null = entryId;
		while (currentId) {
			const child: SessionEntry | undefined = this.sessionManager
				.getChildren(currentId)
				.find((entry) => entry.type === "message");
			if (!child) break;
			if (child.message.role === "user" || child.message.role === "assistant") break;
			following.push({ entryId: child.id, message: child.message as AgentMessage });
			currentId = child.id;
		}
		return following;
	}

	/**
	 * Supply an earlier raw-bearing version of each edited tool call when the current version lost
	 * its raw tokens. A previous failed edit can leave the latest version with no raw state; the
	 * original stream is still in the session history and is the continuation source to reconstruct.
	 */
	private _rawToolCallSource(call: ToolCall): ToolCall | undefined {
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const source = entry.message.content.find(
				(candidate): candidate is ToolCall =>
					candidate.type === "toolCall" && candidate.id === call.id && candidate.raw !== undefined,
			);
			if (source) return source;
		}
		return undefined;
	}

	private _withRawToolCallSources(
		baseAssistant?: Pick<AssistantMessage, "api" | "provider" | "model" | "usage" | "timestamp"> & {
			content?: AssistantMessage["content"];
		},
	): typeof baseAssistant {
		if (!baseAssistant?.content) return baseAssistant;
		const content = baseAssistant.content.map((messageContent) => {
			if (messageContent.type !== "toolCall" || messageContent.raw !== undefined) return messageContent;
			return this._rawToolCallSource(messageContent) ?? messageContent;
		});
		return { ...baseAssistant, content };
	}

	/** Recover a pre-existing raw-less partial without changing its edited arguments or entry identity. */
	private _recoverRawToolCalls(message: AssistantMessage): AssistantMessage {
		let recovered = false;
		const content = message.content.map((block) => {
			if (block.type !== "toolCall" || block.raw !== undefined) return block;
			const source = this._rawToolCallSource(block);
			if (!source) return block;
			const raw = editedPartialRaw(source, block);
			if (raw === undefined) return block;
			recovered = true;
			return { ...block, raw };
		});
		return recovered ? { ...message, content } : message;
	}

	/**
	 * Tool results following the given entry, keyed by tool call id. Expected
	 * to be the results answering the entry's own tool calls.
	 */
	private _toolResultsForEntry(entryId: string): Map<string, ToolResultMessage> {
		const results = new Map<string, ToolResultMessage>();
		for (const { message } of this._messagesFollowingEntry(entryId)) {
			if (message.role === "toolResult") {
				results.set((message as ToolResultMessage).toolCallId, message as ToolResultMessage);
			}
		}
		return results;
	}

	/** Whether every tool result carried by an edit block is already identical. */
	private _toolResultEditsUnchanged(block: ParsedEditBlock | ParsedSwipeBlock, entryId: string): boolean {
		const overrides = block.toolResults;
		if (!overrides || overrides.length === 0) return true;
		const existing = this._toolResultsForEntry(entryId);
		for (const override of overrides) {
			const original = existing.get(override.id);
			if (!original || original.isError !== override.isError) return false;
			if (!isDeepStrictEqual(original.content, override.content)) return false;
		}
		return true;
	}

	/**
	 * Append a `<pi_edit id="0">` block as a new swipe version of the latest
	 * editable message: the session branches at the message's parent (the
	 * swipe-group anchor) and the edited message is appended as a fresh child,
	 * so it becomes the latest version and the original stays as the previous
	 * one. When the latest message is the session root (no parent to anchor
	 * a group at), the edit replaces it in place instead. Returns false when
	 * the editable message and its tool results were already identical.
	 */
	private _appendEditAsNewSwipeVersion(
		block: ParsedEditBlock,
		target: { entryId: string; message: AgentMessage },
	): boolean {
		const targetEntry = this.sessionManager.getEntry(target.entryId);
		const baseAssistant = target.message.role === "assistant" ? (target.message as AssistantMessage) : undefined;
		const message = editBlockToMessage(block, this._withRawToolCallSources(baseAssistant));
		if (message.role === "assistant") {
			message.stopReason = this._editedAssistantStopReason(block, [], baseAssistant?.stopReason);
		}
		if (editableMessageUnchanged(target.message, message) && this._toolResultEditsUnchanged(block, target.entryId)) {
			return false;
		}
		if (!targetEntry || targetEntry.parentId === null) {
			// No anchor for a swipe group: replace in place.
			this.sessionManager.replaceMessages([{ entryId: target.entryId, message }]);
			return true;
		}
		// Entries that followed the target on the current branch are attached to
		// the original version. A new swipe version gets its own copies so the
		// trailing context matches without sharing entries; editing one version
		// never affects the other's content. Tool results carried by the edit
		// block override the copies, and results whose tool call the edited
		// message no longer makes stay on the original version. Deleted status
		// lives on the entry, not the message, so each copy is re-marked from
		// its source entry: without that, soft-deleted followers reappear on
		// the new version.
		const branch = this.sessionManager.getBranch();
		const targetIndex = branch.findIndex((entry) => entry.id === target.entryId);
		const followerEntries = branch.slice(targetIndex + 1);
		const overrideById = new Map((block.toolResults ?? []).map((result) => [result.id, result]));
		const blockCallIds = new Set(block.content.filter((c) => c.type === "toolCall").map((c) => c.id));
		const partialCallIds = new Set(
			block.content
				.filter((c): c is ToolCall & { editState?: "partial" | "aborted" | "done" } => c.type === "toolCall")
				.filter((c) => c.editState === "partial")
				.map((c) => c.id),
		);

		// Translations from old follower entry ids to the copies appended on the
		// new branch, used to repoint a carried compaction's firstKeptEntryId at
		// the copy of the entry it referenced.
		const followerIdMap = new Map<string, string>();
		const appendFollower = (message: Message | CustomMessage | BashExecutionMessage, source: SessionMessageEntry) => {
			const appendedId = this.sessionManager.appendMessage(message);
			this.sessionManager.copyDeletedStatus(source.id, appendedId);
			followerIdMap.set(source.id, appendedId);
		};

		this.sessionManager.branch(targetEntry.parentId);
		const appendedMessageId = this.sessionManager.appendMessage(message);
		for (const followerEntry of followerEntries) {
			// Compaction entries between the target and the branch end carry the
			// compaction boundary over; dropping them leaves the new path without
			// a compaction entry, buildContextEntries returns the full history,
			// and the session re-expands. References re-created on this branch
			// (copied followers, the edited message replacing the target) are
			// repointed via followerIdMap/appendedMessageId; references into the
			// shared prefix and self-references resolve inside
			// appendCompactionCopy.
			if (followerEntry.type === "compaction") {
				const firstKeptEntryId =
					followerIdMap.get(followerEntry.firstKeptEntryId) ??
					(followerEntry.firstKeptEntryId === target.entryId ? appendedMessageId : undefined);
				const copyId = this.sessionManager.appendCompactionCopy(followerEntry, firstKeptEntryId);
				followerIdMap.set(followerEntry.id, copyId);
				continue;
			}
			if (followerEntry.type !== "message") continue;
			const followerMessage = followerEntry.message as Message | CustomMessage | BashExecutionMessage;
			// A partial edit resumes from its own point in the transcript: later conversation stays
			// on the original version instead of becoming a completed continuation target.
			if (partialCallIds.size > 0 && followerMessage.role !== "toolResult") continue;
			if (followerMessage.role === "toolResult") {
				const toolCallId = (followerMessage as ToolResultMessage).toolCallId;
				// A partial call has not run, so its original result never follows the edited version.
				if (partialCallIds.has(toolCallId) && !overrideById.has(toolCallId)) continue;
				if (!blockCallIds.has(toolCallId) && !overrideById.has(toolCallId)) continue;
				const override = overrideById.get(toolCallId);
				if (override) {
					const base = followerMessage as ToolResultMessage;
					appendFollower(
						{
							...base,
							content: override.content,
							isError: override.isError,
						},
						followerEntry,
					);
					overrideById.delete(toolCallId);
				} else {
					appendFollower(followerMessage, followerEntry);
				}
				continue;
			}
			appendFollower(followerMessage, followerEntry);
		}
		// Results for tool calls the edited message has but the original version
		// did not are appended after the copied followers.
		for (const result of overrideById.values()) {
			const call = block.content.find((c): c is ToolCall => c.type === "toolCall" && c.id === result.id);
			this.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: result.id,
				toolName: call?.name ?? "unknown",
				content: result.content,
				isError: result.isError,
				timestamp: Date.now(),
			});
		}
		return true;
	}

	/**
	 * Collect in-place replacements for the tool results a block edits, given
	 * the message entry they follow. Results for tool calls without an
	 * existing entry are ignored: there is no mid-transcript insertion.
	 */
	private _collectResultEdits(
		block: ParsedEditBlock | ParsedSwipeBlock,
		entryId: string,
		replacements: Array<{ entryId: string; message: Message }>,
	): void {
		const overrides = block.toolResults;
		if (!overrides || overrides.length === 0) return;
		const existing = new Map<string, { entryId: string; message: ToolResultMessage }>();
		for (const following of this._messagesFollowingEntry(entryId)) {
			if (following.message.role === "toolResult") {
				existing.set((following.message as ToolResultMessage).toolCallId, {
					entryId: following.entryId,
					message: following.message as ToolResultMessage,
				});
			}
		}
		for (const override of overrides) {
			const match = existing.get(override.id);
			if (match) {
				replacements.push({
					entryId: match.entryId,
					message: { ...match.message, content: override.content, isError: override.isError },
				});
			}
		}
	}

	/**
	 * New tool result messages to append right after a newly added message,
	 * built from the block's tool result edits.
	 */
	private _toolResultMessagesForBlock(block: ParsedEditBlock | ParsedSwipeBlock): ToolResultMessage[] {
		const overrides = block.toolResults;
		if (!overrides || overrides.length === 0) return [];
		const results: ToolResultMessage[] = [];
		for (const override of overrides) {
			const call = block.content.find((c): c is ToolCall => c.type === "toolCall" && c.id === override.id);
			results.push({
				role: "toolResult",
				toolCallId: override.id,
				toolName: call?.name ?? "unknown",
				content: override.content,
				isError: override.isError,
				timestamp: Date.now(),
			});
		}
		return results;
	}

	/**
	 * Apply a `<pi_swipe>` block as an in-place edit of an existing swipe
	 * version. The version is matched by its entry timestamp within the
	 * current swipe group (any version, not only the current one). When the
	 * target is not the current version, the session first navigates to it.
	 * Returns false when the editable version was already identical.
	 */
	private _applySwipeEdit(block: ParsedSwipeBlock): boolean {
		const group = this.getSwipeGroup();
		const index = group?.versions.findIndex((entry) => entry.timestamp === block.timestamp) ?? -1;
		if (!group || index < 0) {
			throw new Error(`No swipe version with timestamp ${block.timestamp} (stale swipe edit)`);
		}
		if (index !== group.currentIndex) {
			this.goToSwipeVersion(group, index);
		}
		const versionEntry = group.versions[index];
		const baseAssistant = block.role === "assistant" ? (versionEntry.message as AssistantMessage) : undefined;
		const message = editBlockToMessage(block, baseAssistant);
		if (message.role === "assistant") {
			message.stopReason = this._editedAssistantStopReason(
				block,
				this._messagesAfterEntry(versionEntry.id),
				baseAssistant?.stopReason,
			);
		}
		if (
			editableMessageUnchanged(versionEntry.message, message) &&
			this._toolResultEditsUnchanged(block, versionEntry.id)
		) {
			return false;
		}
		const replacements: Array<{ entryId: string; message: Message }> = [{ entryId: versionEntry.id, message }];
		// Tool results edited with the version are replaced in place too.
		this._collectResultEdits(block, versionEntry.id, replacements);
		this.sessionManager.replaceMessages(replacements);
		return true;
	}

	/**
	 * Stop reason for an assistant message produced by /edit. The aborted state
	 * is carried explicitly on the edit tag (`aborted="true"`/`"false"`), so the
	 * original status is preserved by default and only overridden when the edit
	 * block explicitly changes it. An explicit `aborted="false"` on a message
	 * whose original was aborted falls back to the completed reason (toolUse for
	 * a tool-call message, stop otherwise). A new message with no original uses
	 * the previous derivation: a trailing message is aborted so /continue resumes
	 * it as a prefill continuation candidate.
	 */
	private _editedAssistantStopReason(
		block: ParsedEditBlock | ParsedSwipeBlock,
		after: AgentMessage[],
		originalStopReason?: AssistantMessage["stopReason"],
	): AssistantMessage["stopReason"] {
		const states = block.content
			.filter(
				(content): content is ToolCall & { editState?: "partial" | "aborted" | "done" } =>
					content.type === "toolCall",
			)
			.map((content) => content.editState)
			.filter((state) => state !== undefined);
		if (states.includes("partial")) return "aborted";
		if (states.length > 0) {
			if (originalStopReason && originalStopReason !== "aborted" && originalStopReason !== "error") {
				return originalStopReason;
			}
			return this._completedAssistantStopReason(block);
		}
		const aborted = block.aborted;
		if (aborted === "true") return "aborted";
		if (aborted === "false") {
			// Explicitly non-aborted: keep the original completed reason, or derive
			// the completed reason when the original was aborted or absent.
			if (originalStopReason && originalStopReason !== "aborted" && originalStopReason !== "error") {
				return originalStopReason;
			}
			return this._completedAssistantStopReason(block);
		}
		// No explicit aborted attribute: preserve the original status directly.
		if (originalStopReason) return originalStopReason;
		// New message without an original: derive the previous behavior.
		const toolCalls = block.content.filter((c): c is ToolCall => c.type === "toolCall");
		if (toolCalls.length > 0) {
			const lastToolCallId = toolCalls[toolCalls.length - 1].id;
			const hasResult = after.some(
				(message) => message.role === "toolResult" && (message as ToolResultMessage).toolCallId === lastToolCallId,
			);
			return hasResult ? "toolUse" : "aborted";
		}
		return after.length === 0 ? "aborted" : "stop";
	}

	/** Completed stop reason for an edited assistant message: toolUse if it has tool calls, stop otherwise. */
	private _completedAssistantStopReason(block: ParsedEditBlock | ParsedSwipeBlock): AssistantMessage["stopReason"] {
		return block.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
	}

	/**
	 * Target for an id=0 edit. A block that edits an existing tool call belongs to that call's
	 * message even when later assistant responses followed it; targeting by id preserves the raw
	 * continuation state and attaches the new swipe to the correct message.
	 */
	private _editZeroTarget(
		block: ParsedEditBlock,
		editableEntries: Array<{ entryId: string; message: AgentMessage }>,
	): { entryId: string; message: AgentMessage } {
		const callIds = new Set(
			block.content.filter((content) => content.type === "toolCall").map((content) => content.id),
		);
		if (callIds.size > 0) {
			for (let index = editableEntries.length - 1; index >= 0; index--) {
				const candidate = editableEntries[index]!;
				if (candidate.message.role !== "assistant") continue;
				const content = (candidate.message as AssistantMessage).content;
				if ([...callIds].every((id) => content.some((block) => block.type === "toolCall" && block.id === id))) {
					return candidate;
				}
			}
		}
		const latest = editableEntries[editableEntries.length - 1];
		if (!latest) throw new Error("No message to edit at id=0");
		return latest;
	}

	/** The editable-message enumeration of the active context: the numbering /edit, /copy and
	 * substring selection share, defined once here. See getEditableMessage for what it skips. */
	private getEditableMessageEntries(): Array<{ entryId: string; message: AgentMessage }> {
		const entries = this.sessionManager.buildContextEntries();
		const editable: Array<{ entryId: string; message: AgentMessage }> = [];
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "user" && message.role !== "assistant") continue;
			if (message.role === "assistant" && (isHarnessMessage(message) || !hasCopyableContent(message))) continue;
			editable.push({ entryId: entry.id, message });
		}
		return editable;
	}

	private _createBaseAssistantMessage(): Pick<AssistantMessage, "api" | "provider" | "model" | "usage" | "timestamp"> {
		const model = this.model;
		const timestamp = Date.now();
		if (!model) {
			return {
				api: "openai-responses",
				provider: "openai",
				model: "unknown",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp,
			};
		}
		return {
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
			timestamp,
		};
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const captured = this._restoredPromptInputs;
		const liveSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) liveSnippets[name] = snippet;
		}
		const liveGuidelines = Object.fromEntries(this._toolPromptGuidelines);

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const customPrompt = this._customSystemPromptOverride ?? (captured ? captured.customPrompt : loaderSystemPrompt);
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = captured
			? captured.appendSystemPrompt
			: loaderAppendSystemPrompt.length > 0
				? loaderAppendSystemPrompt.join("\n\n")
				: undefined;
		const loadedSkills = this._resolveEffectiveSkills();
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: captured?.cwd ?? this._cwd,
			skills: loadedSkills,
			contextFiles: captured ? captured.contextFiles : loadedContextFiles,
			customPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			// A restored session rebuilds with its saved section template (captured.model carries
			// it, or its absence); only a fresh session reads models.json.
			model: captured
				? (captured.model ?? this._promptModel())
				: (this._baseSystemPromptOptions.model ?? this._promptModel()),
			toolSnippets: captured ? this._mergeCapturedInputs(captured.toolSnippets, liveSnippets) : liveSnippets,
			toolGuidelines: captured ? this._mergeCapturedInputs(captured.toolGuidelines, liveGuidelines) : liveGuidelines,
		});
		return buildSystemPrompt(this._baseSystemPromptOptions);
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		// The model option is deliberately NOT refreshed here: it carries the model the prompt was
		// built with, and the model section sits at the prompt's end, so re-rendering it per turn
		// invalidates every cached token after it. Explicit switches re-render via setModel.
		// Callers may pass live views (extension events name the model the request goes to); the
		// provider-facing rendering always takes the frozen base option, pin included.
		options.model = this._baseSystemPromptOptions.model;
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
		this._runSystemPromptOptions = options;
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * The model section's template is frozen in the transcript, but its values are read before every
	 * request: the outgoing messages are projected with the freshly rendered section while the
	 * transcript stays untouched. Initial prompts, later turns, and continuations all pass through
	 * this transform, so a substrate swapped between requests is named by the very next request,
	 * and an unchanged server leaves the prompt byte-identical. A session whose section is absent
	 * keeps it absent and is never probed.
	 */
	private _installModelSectionProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const current = getCurrentSystemMessage(transformed);
			if (!current?.sections || !current.sections.model) return transformed;
			const rendered = await this._renderRequestModelSection(signal);
			if (rendered === undefined || rendered === current.sections.model) return transformed;
			const head: SystemMessage = {
				role: "system",
				content: "",
				sections: { ...current.sections, model: rendered },
				...(current.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				...(current.toolsRemoved ? { toolsRemoved: current.toolsRemoved } : {}),
				timestamp: current.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		// All system messages on the branch, including those before a compaction. Compaction snapshots
		// are derived from these, so replaying them gives the current loadout.
		const systemMessages = this.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
		// No recorded loadout: keep the current tools.
		if (systemMessages.length === 0) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(systemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	/**
	 * Resolve the effective skill set, defaulting to the resource loader's
	 * freshly-loaded skills on first use. On resume the saved skills are
	 * restored in _commitBaseSystemPrompt before this is consulted.
	 */
	private _resolveEffectiveSkills(): Skill[] {
		if (this._effectiveSkills === undefined) {
			this._effectiveSkills = this._resourceLoader.getSkills().skills;
		}
		return this._effectiveSkills;
	}

	/**
	 * Commit a newly-built base system prompt. On startup (restoreSystemPrompt
	 * still enabled), the first commit restores the prompt saved in the session
	 * verbatim so the model's prefill cache survives APPEND_SYSTEM.md or Pi's
	 * internal prompt changes; the freshly-rebuilt value is discarded. The saved
	 * skill set is restored the same way so the runtime skill list stays
	 * consistent with the restored prompt. After startup, commits persist the
	 * prompt (and effective skills) to the session so the next resume can
	 * restore them. Persistence is skipped when the value is unchanged to avoid
	 * accumulating redundant entries.
	 */
	/**
	 * Overlay live entries for names the captured inputs do not know. Captured
	 * text stays verbatim for every tool the capture knows; tools registered
	 * after it take their live definitions.
	 */
	private _mergeCapturedInputs<T>(captured: Record<string, T>, live: Record<string, T>): Record<string, T> {
		const merged = { ...captured };
		for (const [name, value] of Object.entries(live)) {
			if (!(name in merged)) merged[name] = value;
		}
		return merged;
	}

	private _commitBaseSystemPrompt(prompt: string, forcePersist = false): void {
		if (this._restoreSystemPrompt) {
			this._restoreSystemPrompt = false;
			const saved = this.sessionManager.getSavedSystemPrompt();
			if (saved) {
				if (saved.customPrompt !== undefined) {
					this._customSystemPromptOverride = saved.customPrompt;
				}
				this._baseSystemPromptOptions = {
					...this._baseSystemPromptOptions,
					customPrompt: saved.customPrompt,
				};
				this._lastPersistedSystemPrompt = saved.systemPrompt;
				this._baseSystemPrompt = saved.systemPrompt;
				this._setAgentSystemPrompt(this._systemPromptOverride ?? this._baseSystemPrompt, saved.sections);
				this._effectiveSkills = saved.skills !== undefined ? saved.skills : this._resourceLoader.getSkills().skills;
				// The model section is a template with live values: the template is frozen
				// with the saved prompt, because the section sits at the prompt's end and a
				// rewrite invalidates the whole cache after it, and because a models.json
				// `modelSection` edit belongs to new sessions and to /update. The values
				// substituted into the template are not frozen - they follow the model the
				// next request goes to, so the section keeps naming the model that answers.
				// A saved prompt without the section never gains one.
				const savedSection = saved.sections?.model;
				const currentModel = this._promptModel();
				const savedModel = saved.options?.model;
				// Sessions saved before the template field existed carry the rendered section
				// text in `modelSection` (a stored format this cast reads); it holds no values,
				// so it re-renders byte-identically.
				const legacyModelSection = (savedModel as { modelSection?: string | false } | undefined)?.modelSection;
				const savedTemplate = savedModel?.template ?? legacyModelSection;
				const pinnedModel: SystemPromptModel = {
					...currentModel,
					// A snapshot that has options.model but no template yet froze values, not a template.
					// Only the legacy modelSection field is literal; otherwise the live default/models.json
					// template renders the resident identity read before each request.
					template:
						savedSection === undefined
							? false
							: savedModel !== undefined
								? (savedTemplate ?? currentModel.template)
								: (savedTemplate ?? savedSection.replace(/^<model>\n/, "").replace(/\n<\/model>$/, "")),
				};
				if (this._noModelSection) pinnedModel.template = false;
				if (saved.options) {
					// The snapshot's sections were built from exactly these inputs, so
					// later rebuilds reproduce them and nothing drifts until an explicit
					// reload. Sessions without captured inputs rebuild from live state
					// and may still patch on-disk drift as before - but never the model
					// section, which stays pinned.
					const restoredInputs = { ...saved.options, model: pinnedModel };
					this._restoredPromptInputs = restoredInputs;
					this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions(restoredInputs);
					this._hiddenDeclarations = new Set(this._baseSystemPromptOptions.hiddenTools);
				} else {
					this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
						...this._baseSystemPromptOptions,
						model: pinnedModel,
					});
				}
				return;
			}
		}

		this._effectiveSkills = this._resolveEffectiveSkills();
		this._baseSystemPrompt = prompt;
		// The transcript system message (with its sections) is owned and applied by the
		// per-request prompt-and-tool loadout, so the normal commit path only persists the
		// prompt and does not write a separate system message here. Only the restore path
		// above writes the saved system message verbatim.
		if (this.sessionManager.isPersisted() && (forcePersist || prompt !== this._lastPersistedSystemPrompt)) {
			this.sessionManager.appendSystemPrompt(
				prompt,
				this._customSystemPromptOverride,
				this._effectiveSkills,
				buildSystemPromptSections(this._baseSystemPromptOptions),
				this._baseSystemPromptOptions,
			);
			this._lastPersistedSystemPrompt = prompt;
			this._restoredPromptInputs = this._baseSystemPromptOptions;
		}
	}

	/**
	 * Apply the current base prompt to the live transcript as a section patch, so the
	 * next request of any kind sends it. Continuations (agent.continue(), including
	 * prefill continuation) replay the transcript verbatim and never run the per-request
	 * prompt-and-tool loadout, so a prompt left only in the base options would reach the
	 * provider one turn late: the continuation rebuilds the provider cache with the old
	 * prompt and the following turn invalidates it again. A run in flight keeps its
	 * request: the patch defers to that run's loadout, which diffs against the
	 * transcript and applies the base prompt then.
	 */
	private _applyPromptToTranscript(): void {
		if (this.isStreaming || this.isCompacting) return;
		const patch = this._preparePromptAndToolLoadout(
			normalizeBuildSystemPromptOptions(this._currentBaseSystemPromptOptions()),
		);
		if (!patch) return;
		const entryId = this.sessionManager.appendMessage(patch);
		this._entryIdsByMessage.set(patch, entryId);
		this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
		this._emit({ type: "transcript_changed" });
	}

	/**
	 * Restore the prompt state captured by the most recent /update: base options,
	 * effective skills, custom prompt override, and the transcript's prompt sections
	 * (via a reverse section patch). Persists the restored state so a resume keeps it.
	 * Single level: a second call throws until the next /update re-captures state.
	 */
	undoLastUpdate(): void {
		const undo = this._lastPromptUpdateUndo;
		if (!undo) throw new Error("No /update to undo in this session.");
		if (this.isStreaming || this.isCompacting) {
			throw new Error("Cannot undo while a run or compaction is in progress.");
		}
		this._lastPromptUpdateUndo = undefined;
		// Drop the last run's options so the prompt getter renders the restored base.
		this._runSystemPromptOptions = undefined;
		this._customSystemPromptOverride = undo.customPrompt;
		this._effectiveSkills = undo.skills;
		this._baseSystemPromptOptions = undo.options;
		this._hiddenDeclarations = new Set(undo.options.hiddenTools);
		this._restoredPromptInputs = undo.options;
		this._commitBaseSystemPrompt(buildSystemPrompt(undo.options), true);
		// When the update was applied while a run was in flight, the transcript still
		// holds the pre-update sections and this diff is empty.
		const patch = diffSystemPromptSections(
			getCurrentSystemMessage(this.agent.state.messages)?.sections ?? {},
			undo.sections,
		);
		if (patch) {
			const message: SystemMessage = { role: "system", content: "", sections: patch, timestamp: Date.now() };
			const entryId = this.sessionManager.appendMessage(message);
			this._entryIdsByMessage.set(message, entryId);
			this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
			this._emit({ type: "transcript_changed" });
		}
	}

	/**
	 * Apply the effective system prompt to the agent. Agent.state exposes
	 * systemPrompt as a getter derived from the leading system message in
	 * state.messages (the transcript), so the prompt is applied by replacing
	 * that message's content rather than assigning state.systemPrompt.
	 * When `sections` is provided, the message carries the structured sections
	 * (content stays empty), matching the sections-based system prompt flow.
	 */
	private _setAgentSystemPrompt(prompt: string, sections?: SystemPromptSections): void {
		const messages = this.agent.state.messages.slice();
		if (messages[0]?.role === "system") {
			messages[0] = sections ? { ...messages[0], content: "", sections } : { ...messages[0], content: prompt };
		} else {
			messages.unshift(
				sections
					? { role: "system", content: "", sections, timestamp: 0 }
					: { role: "system", content: prompt, timestamp: 0 },
			);
		}
		this.agent.state.messages = messages;
	}

	/**
	 * Reload the system prompt and/or skills from disk, clear any custom prompt
	 * override when reloading the system prompt, then rebuild and persist the
	 * base system prompt once. Use to update a resumed session with the latest
	 * APPEND_SYSTEM.md / SYSTEM.md / skill contents.
	 */
	private reloadFromFiles(options: { systemPrompt?: boolean; skills?: boolean; modelSection?: boolean }): void {
		// A merged replay never holds null (nulls delete entries), but the
		// SystemMessage type allows them, so narrow to plain sections here.
		const currentSections: Record<string, string> = {};
		for (const [name, text] of Object.entries(getCurrentSystemMessage(this.agent.state.messages)?.sections ?? {})) {
			if (text !== null) currentSections[name] = text;
		}
		this._lastPromptUpdateUndo = {
			options: normalizeBuildSystemPromptOptions(this._baseSystemPromptOptions),
			skills: [...this._resolveEffectiveSkills()],
			customPrompt: this._customSystemPromptOverride,
			sections: currentSections,
		};
		if (options.systemPrompt) {
			this._resourceLoader.reloadSystemPrompt();
			this._customSystemPromptOverride = undefined;
		}
		if (options.skills) {
			this._resourceLoader.reloadSkills();
			this._effectiveSkills = undefined;
		}
		if (options.modelSection) {
			// Model-only reloads keep every other captured input; clearing just the captured template
			// lets the rebuild adopt models.json without rereading context files or skills.
			if (this._restoredPromptInputs) this._restoredPromptInputs.model = undefined;
			this._baseSystemPromptOptions.model = undefined;
		} else {
			// An explicit full reload deliberately refreshes from disk and adopts models.json too.
			this._restoredPromptInputs = undefined;
			this._baseSystemPromptOptions.model = undefined;
		}
		this._commitBaseSystemPrompt(this._rebuildSystemPrompt(this.getActiveToolNames()), true);
		this._applyPromptToTranscript();
	}

	/**
	 * Reload the system prompt (SYSTEM.md / APPEND_SYSTEM.md) from disk, clear
	 * any custom prompt override, and persist. Keeps the current effective
	 * skill set.
	 */
	reloadSystemPromptFromFiles(): void {
		this.reloadFromFiles({ systemPrompt: true });
	}

	/**
	 * Reload skills from disk and persist. Keeps the current file-based system
	 * prompt.
	 */
	reloadSkillsFromFiles(): void {
		this.reloadFromFiles({ skills: true });
	}

	/** Reload only the models.json model-section template, keeping every other saved prompt input. */
	reloadModelSectionFromFiles(): void {
		this.reloadFromFiles({ modelSection: true });
	}

	/** Reload both the system prompt and skills from disk, then persist. */
	reloadAllFromFiles(): void {
		this.reloadFromFiles({ systemPrompt: true, skills: true });
	}

	/**
	 * Set a custom base system prompt (replacing the file-based SYSTEM.md
	 * prompt) and persist it. Pass empty text to revert to the file-based prompt.
	 */
	setCustomSystemPrompt(text: string): void {
		this._customSystemPromptOverride = text.length > 0 ? text : undefined;
		this._commitBaseSystemPrompt(this._rebuildSystemPrompt(this.getActiveToolNames()), true);
		this._applyPromptToTranscript();
	}

	/** Whether a custom base system prompt is currently in effect. */
	get hasCustomSystemPrompt(): boolean {
		return this._customSystemPromptOverride !== undefined;
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Start a run from a user or custom message. The session counts as busy from here on, so
	 * messages sent while before_agent_start handlers run are queued into this run instead of
	 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
	 * @param onStarted Called once the run's messages are prepared, before the first request.
	 */
	private async _startRun(trigger: BeforeAgentStartTrigger, onStarted?: () => void): Promise<void> {
		this._isAgentRunActive = true;
		this._agentRunAbortRequested = false;
		let messages: AgentMessage[];
		try {
			messages = await this._prepareRun(trigger);
		} catch (error) {
			this._isAgentRunActive = false;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			this._resolveIdleWaitIfIdle();
			throw error;
		}
		// Messages held while the run was starting go before its starting messages, as they would
		// have while idle. No run exists yet, so they cannot split a tool call from its result.
		this._flushPendingBashMessages();
		this._flushPendingCustomMessages();
		onStarted?.();

		// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
		this._failedResponse = undefined;
		this._recordSelection();
		// The run records the loadout in the transcript; restored tools that did not register by now
		// are dropped, so a tool that never registers does not stay pending.
		this._pendingToolNames.clear();
		try {
			await this.agent.prompt(messages, { prefill: this._sampleIdentityPrefill(messages) });
			while (!this._agentRunAbortRequested) {
				if (await this._handlePostAgentRun()) {
					if (this._agentRunAbortRequested) break;
					// Retry via _continueOnce so a restored prefill continuation is
					// re-attempted through the prefill path (agent.continue() without a
					// prefill would lose it and start the partial over).
					await this._continueOnce();
					continue;
				}
				if (this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary())) break;
				if (this._agentRunAbortRequested) break;
				await this._continueOnce();
			}
		} finally {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = undefined;
			this._runSystemPromptOptions = undefined;
			this._flushPendingBashMessages();
			this._pendingPrefill = undefined;
			this._pendingPrefixRecord = undefined;
			this._runAssistantPrefix = undefined;
			this._prefillRestorePoint = undefined;
			this._flushPendingCustomMessages();
			await this._emitAgentSettled();
		}
	}

	/**
	 * Continue the agent from the current transcript with full lifecycle management.
	 *
	 * Unlike calling {@link Agent.continue} directly, this sets the streaming
	 * flag so the UI correctly reports activity, enables steering/abort during
	 * continuation, and runs post-run handling (retry, compaction, queued
	 * messages) just like a regular prompt.
	 *
	 * An explicit continuation never regenerates a message: regeneration is
	 * /swipe's job, so a response that cannot be continued (complete, or
	 * interrupted on an endpoint without prefill support) makes continue() throw
	 * with the reason and the ways forward, leaving the transcript untouched.
	 * Internally driven attempts (retries, queued-message delivery) still fall
	 * back to regeneration.
	 *
	 * When the last effective message is a continuable assistant message on an
	 * openai-completions provider, it is captured as a prefill and removed from
	 * the transcript (agent state + session log) before continuing. If the
	 * continuation fails, the original partial message is restored.
	 *
	 * @param prefill Optional assistant message to continue via prefill
	 * (openai-completions providers only). When provided, the caller is
	 * responsible for having already removed the prefill from the transcript.
	 * @param options.regenerate Allow regenerating the trailing response when it
	 * cannot be continued. Only a caller whose request IS regeneration (swipe)
	 * passes true; everything else gets the refusal.
	 */
	async continue(prefill?: AgentMessage, options?: { regenerate?: boolean }): Promise<void> {
		if (this._isAgentRunActive) {
			throw new Error(
				"Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		// A continuation must never run while compaction is in flight: it would
		// race the truncation and corrupt the session. Callers that queue a
		// continue (e.g. the TUI during /compact) must run it after compaction
		// completes; anything that bypasses that is a bug and should fail loudly.
		if (this.isCompacting) {
			throw new Error("Cannot continue while compaction is in progress.");
		}
		this._isAgentRunActive = true;
		// A previous run's abort request is consumed by that run's settle. Unlike
		// _startRun (the only other run entry point, which clears this flag),
		// continue() must clear it too: the agent_start handler aborts any run
		// started while the flag is still set, which would kill the continuation
		// at birth after an earlier Esc abort.
		this._agentRunAbortRequested = false;
		try {
			// The explicit attempt refuses to regenerate unless the caller asked for it;
			// the post-run iterations below are internal (retries, queued-message delivery)
			// and keep the regeneration fallback.
			await this._continueOnce(prefill, { regenerate: options?.regenerate === true });
			while (await this._handlePostAgentRun()) {
				await this._continueOnce();
			}
		} finally {
			this._systemPromptOverride = undefined;
			this._flushPendingBashMessages();
			this._pendingPrefill = undefined;
			this._prefillRestorePoint = undefined;
			this._prefillTrailingEntries = [];
			await this._emitAgentSettled();
		}
	}

	/**
	 * Run one continue attempt. This mirrors the /continue slash command:
	 * trailing harness messages are stripped, a continuable assistant message is
	 * captured as a prefill and removed from the transcript, and on failure the
	 * original partial is restored.
	 *
	 * @param options.regenerate Whether a trailing assistant message that cannot
	 * be continued may be set aside and its response regenerated. Internally
	 * driven attempts pass true (default); the explicit continue() passes false
	 * and throws instead.
	 */
	private async _continueOnce(prefill?: AgentMessage, options?: { regenerate?: boolean }): Promise<void> {
		// Strip trailing harness messages so they do not block continuation or
		// get duplicated in the LLM context.
		const stripped = stripTrailingHarnessMessages(this.agent.state.messages);
		if (stripped.length !== this.agent.state.messages.length) {
			this.agent.state.messages = stripped;
		}

		let effectivePrefill = prefill;
		if (effectivePrefill) {
			// Caller provided a prefill they already removed from the transcript.
			// Track it for restoration if the continuation fails.
			this._pendingPrefill = effectivePrefill;
			this._prefillRestorePoint = this._getPrefillRestorePoint();
		} else if (this._pendingPrefill && this._prefillRestorePoint !== undefined) {
			// Retry from _handlePostAgentRun: prefill was already restored to the
			// transcript and _pendingPrefill / _prefillRestorePoint are set.
			// Re-capture it so agent.continue() uses the prefill path (which
			// skips the steering queue and continues the original partial).
			effectivePrefill = this._pendingPrefill;
			this._pendingPrefill = undefined;
			this._prefillRestorePoint = undefined;
			if (!this._capturePrefill(effectivePrefill)) {
				// The capture was refused (the prefill could not be resolved to a
				// leaf-path entry). The prefill stays in the transcript; ending
				// the run is the only safe continuation.
				this._prefillTrailingEntries = [];
				return;
			}
		} else {
			// Auto-detect prefill continuation for openai-completions providers.
			effectivePrefill = this._detectPrefillCandidate();
			if (effectivePrefill && !this._capturePrefill(effectivePrefill)) {
				throw new Error(
					"Cannot capture assistant message for prefill continuation; the transcript was left unchanged",
				);
			}
			if (!effectivePrefill) {
				this._pendingPrefill = undefined;
				this._prefillRestorePoint = undefined;
				this._prefillTrailingEntries = [];
				const last = this._continuationTail();
				if (last?.role === "assistant" && !isHarnessMessage(last)) {
					// An explicit continue refuses: silently replacing the response on
					// screen with a fresh one is regeneration, and /swipe does that.
					// A queued message is different - the trailing assistant has to be
					// set aside so the queued input is delivered without it in context.
					if (options?.regenerate === false && !this.agent.hasQueuedMessages()) {
						throw new Error(this._continuationRefusal(last));
					}
					// A fresh response needs a user/tool-result tail. Set the
					// assistant aside without erasing it: an earlier swipe version
					// of the fresh response, or soft-deleted when entries follow it.
					this._setAsideForRegeneration(last);
				}
			}
		}
		try {
			await this.agent.continue(effectivePrefill);
		} catch (error) {
			// Prefill echo mismatch (or similar) aborts the run. Restore the
			// original partial message so the transcript is not left without it.
			if (this._pendingPrefill) {
				this._restorePrefill(this._prefillRestorePoint ?? null, this._pendingPrefill);
				this._pendingPrefill = undefined;
				this._prefillRestorePoint = undefined;
			}
			throw error;
		}
	}

	/**
	 * Why an explicit continue cannot proceed from a trailing assistant message
	 * that is not continuable by prefill. Names the reason and both ways
	 * forward, so the refusal is actionable instead of a generic agent error.
	 */
	private _continuationRefusal(message: AssistantMessage): string {
		const ways = "Use /swipe to regenerate it, or send a new message.";
		if (message.stopReason === "stop") {
			return `Cannot continue a completed response. ${ways}`;
		}
		const model = this.agent.state.model;
		if (
			model.api !== "openai-completions" ||
			(model as Model<"openai-completions">).compat?.supportsPrefillContinuation !== true
		) {
			return `Cannot continue an interrupted response: this endpoint does not support prefill continuation (compat.supportsPrefillContinuation in models.json). ${ways}`;
		}
		return `Cannot continue an interrupted tool call: the endpoint did not preserve its raw tokens. ${ways}`;
	}

	/**
	 * Take a non-continuable trailing assistant message out of the context so
	 * the response is generated again, without erasing it. Used by internally
	 * driven attempts only (retries and queued-message delivery); an explicit
	 * continue() refuses instead of regenerating. When only harness
	 * messages follow it, branch at its parent like a swipe regeneration: it
	 * stays an earlier version of the response. When other entries follow it
	 * (a compaction, a model change), soft-delete it instead so they stay in
	 * the context; /restore brings it back. When a completed response precedes
	 * it and no message is queued, there is nothing to regenerate from: it
	 * stays, and Agent.continue() reports that the session cannot continue from
	 * an assistant message. (With queued messages, Agent.continue() delivers
	 * them after the completed response, so the message is set aside first.)
	 */
	private _setAsideForRegeneration(message: AgentMessage): void {
		const messages = this.agent.state.messages;
		const previous = stripTrailingHarnessMessages(messages.slice(0, messages.lastIndexOf(message))).at(-1);
		if (previous?.role === "assistant" && !this.agent.hasQueuedMessages()) return;

		const entryId = this._findPersistedMessageEntryId(message);
		const branch = this.sessionManager.getBranch();
		const index = entryId === undefined ? -1 : branch.findIndex((entry) => entry.id === entryId);
		const parentId = index < 0 ? undefined : branch[index].parentId;
		const laterState =
			index >= 0 &&
			branch.slice(index + 1).some((entry) => !(entry.type === "message" && isHarnessMessage(entry.message)));
		if (index < 0) {
			// Even an unresolved projected message stays recoverable; regeneration
			// never justifies permanently removing transcript history.
			this.softDeleteLastMessages(1);
		} else if (parentId && !laterState) {
			this.sessionManager.branch(parentId);
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();
		} else {
			this.softDeleteMessage(branch[index].id);
			// The rebuild brings back trailing harness messages stripped before.
			this.agent.state.messages = stripTrailingHarnessMessages(this.agent.state.messages);
		}
		// The UI re-renders from the session, dropping the set-aside message before the new response streams.
		this._emit({ type: "transcript_changed" });
	}

	/**
	 * Return the parent entry ID of the message about to be captured as a
	 * prefill, so a failed continuation can branch back to it.
	 */
	private _getPrefillRestorePoint(): string | null {
		const branch = this.sessionManager.getBranch();
		return branch.length > 1 ? (branch[branch.length - 2]?.id ?? null) : null;
	}

	/**
	 * Prepare a run and return its starting messages: compact first when needed, emit
	 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
	 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
	 * system patch first when the prompt changed.
	 */
	private async _prepareRun(trigger: BeforeAgentStartTrigger): Promise<AgentMessage[]> {
		// Check if we need to compact before sending (catches aborted responses).
		// The starting message is sent below, so do not call agent.continue() here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
		const result = await this._extensionRunner.emitBeforeAgentStart(trigger, this._currentBaseSystemPromptOptions());
		// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
		// which updates the live loadout instead. An explicit edit wins; otherwise the live
		// loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (!handlerEditedTools) result.systemPromptOptions.selectedTools = this.getActiveToolNames();

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			// Normalize images after before_agent_start so extension-driven model selection
			// determines the resize profile used for the request and history.
			const normalized = await this._normalizePromptImages(trigger.images);
			const text =
				normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
			messages.push({
				role: "user",
				content: [{ type: "text", text }, ...normalized.images],
				timestamp: Date.now(),
			});
		}
		// Inject any pending "nextTurn" messages as context alongside the starting message
		messages.push(...this._pendingNextTurnMessages);
		this._pendingNextTurnMessages = [];
		for (const msg of result.messages) {
			messages.push({
				role: "custom",
				customType: msg.customType,
				// Untyped extensions can pass null/missing content; normalize at ingestion.
				content: msg.content ?? [],
				display: msg.display,
				details: msg.details,
				timestamp: Date.now(),
			});
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		if (updateMessage) messages.unshift(updateMessage);
		return messages;
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const message = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		// Handle a pending prefill BEFORE the abort early-return. The prefill
		// was removed from the transcript when the continuation started, so a
		// continuation that failed or was aborted must not leave the transcript
		// without it: keep the streamed replacement only when it fully contains
		// the prefill (verified echo plus new tokens); otherwise restore the
		// original, or the continued message is lost (the replacement may be a
		// truncated echo or empty at the failure point).
		let retryPrefill: AgentMessage | undefined;
		if (this._pendingPrefill && message && (message.stopReason === "error" || message.stopReason === "aborted")) {
			const pendingPrefill = this._pendingPrefill as Extract<AgentMessage, { role: "assistant" }>;
			if (this._prefillEchoConfirmed) {
				// The prefill was echoed byte-identically earlier in the run, so the
				// partial message is fully represented by the continued response and
				// any messages after it. An abort here is a normal abort: clearing the
				// prefill state without restoring loses nothing and keeps every
				// completed message. Restoration here would destroy the continued
				// messages by reverting to the original partial.
				this._pendingPrefill = undefined;
				this._prefillRestorePoint = undefined;
				this._prefillTrailingEntries = [];
				this._prefillEchoConfirmed = false;
			} else if (message.stopReason === "aborted" && prefillEchoComplete(message, pendingPrefill)) {
				// The abort arrived after the echo completed: keep the streamed
				// replacement with its new tokens. The trailing entries were kept on
				// the leaf path by removeMessage during capture.
				this._pendingPrefill = undefined;
				this._prefillRestorePoint = undefined;
				this._prefillTrailingEntries = [];
			} else {
				// A prefill continuation failed or was aborted mid-echo. Restore the
				// original partial message so the transcript is not left with a
				// truncated or mismatched replacement; keep it as the retry prefill
				// so a retry takes priority over queued steering messages.
				this._restorePrefill(this._prefillRestorePoint ?? null, this._pendingPrefill);
				retryPrefill = this._pendingPrefill;
				this._pendingPrefill = undefined;
				this._prefillRestorePoint = undefined;
			}
		} else if (message && message.stopReason !== "error" && message.stopReason !== "aborted") {
			// Continuation succeeded; the prefill has been replaced by the
			// completed response, so clear the restore state. The trailing entries
			// were kept on the leaf path by removeMessage during capture.
			this._pendingPrefill = undefined;
			this._prefillRestorePoint = undefined;
			this._prefillTrailingEntries = [];
		}

		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}
		if (!message) {
			this._pendingPrefill = undefined;
			this._prefillRestorePoint = undefined;
			// No assistant turn ran, but a /compact queued while streaming still
			// runs now that the run has ended.
			await this._runQueuedCompact();
			return this.agent.hasQueuedMessages();
		}
		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			if (this._agentRunAbortRequested) {
				this._finishCancelledRetry();
				return false;
			}
			this._failedResponse = message;
			if (retryPrefill) {
				this._pendingPrefill = retryPrefill;
				this._prefillRestorePoint = this._getPrefillRestorePoint();
			}
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (message.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
		}

		// A /compact queued while streaming runs here: the current message and
		// its related tool calls have fully completed - the same boundary where
		// steering messages are injected. After compacting, resume the run when
		// it was interrupted mid-task or messages are still queued.
		const queuedCompactResume = await this._runQueuedCompact();
		if (queuedCompactResume !== undefined) {
			return queuedCompactResume || this.agent.hasQueuedMessages();
		}

		if (await this._checkCompaction(message)) {
			return !this._agentRunAbortRequested;
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		if (!this._extensionRunner.hasHandlers("agent_before_settle")) return this.agent.hasQueuedMessages();
		this._isBeforeSettle = true;
		this._abortDuringBeforeSettle = false;
		try {
			const result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
				(entries) => this._buildBoundaryContext(entries, "agent_before_settle"),
			);
			this._commitBoundaryDrafts(result.entries);
			this._flushPendingCustomMessages();
			const finalContext = this._buildBoundaryContext([], "agent_before_settle");
			if (this._abortDuringBeforeSettle) return false;
			const shouldContinue = result.continue || this.agent.hasQueuedMessages();
			if (shouldContinue && !finalContext.canContinue) {
				if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
				return false;
			}
			return shouldContinue;
		} finally {
			this._isBeforeSettle = false;
		}
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._extensionRunner.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option,
	 *   also when another prompt starts a run while this one is being prepared
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this._isEmittingAgentSettled) {
			this._deferredSettledActions.push(async () => await this.prompt(text, options));
			return;
		}
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			const handled = await this._tryExecuteExtensionCommand(text);
			if (handled) {
				// Extension command executed, no prompt to send
				preflightResult?.("handled");
				return;
			}
		}

		if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}

		// Reserve the context through async input hooks and auth checks so tree navigation cannot
		// start meanwhile (#9154).
		this._promptPreflightCount++;
		let prepared: { text: string; images: ImageContent[] | undefined } | undefined;
		try {
			prepared = await this._preparePrompt(text, options);
			if (!prepared) return;
			// A prompt sent while a run streams is queued into it, without requiring a model and auth.
			if (this.isStreaming) {
				await this._queuePrompt(prepared.text, prepared.images, options);
				return;
			}
			await this._validateModelAndAuth();
		} finally {
			this._promptPreflightCount--;
		}
		// Check again: validating auth and returning from the awaits above yield, so a prompt sent in
		// the same tick may have started a run meanwhile (#12186). Starting a second run would fail in
		// agent.prompt() after before_agent_start ran and nextTurn messages were consumed. No await
		// separates this check from _startRun marking the run active, so only one prompt can start.
		if (this.isStreaming) {
			await this._queuePrompt(prepared.text, prepared.images, options);
			return;
		}
		await this._startRun({ messageType: "user", prompt: prepared.text, images: prepared.images }, () =>
			preflightResult?.("started"),
		);
	}

	/**
	 * Run input hooks and expand skills and templates.
	 * Returns the expanded prompt, or undefined when an input handler handled it.
	 */
	private async _preparePrompt(
		text: string,
		options?: PromptOptions,
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;

		// Emit input event for extension interception (before skill/template expansion)
		const processedInput = await this._runInputHandlers(
			text,
			options?.images,
			options?.source ?? "interactive",
			this.isStreaming ? options?.streamingBehavior : undefined,
		);
		if (!processedInput) {
			preflightResult?.("handled");
			return undefined;
		}
		const { text: currentText, images: currentImages } = processedInput;

		// Expand skill commands (/skill:name args) and prompt templates (/template args)
		let expandedText = currentText;
		if (expandPromptTemplates) {
			expandedText = this._expandSkillCommand(expandedText);
			expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		}

		return { text: expandedText, images: currentImages };
	}

	/** Throw when no model is selected or its provider has no usable auth. */
	private async _validateModelAndAuth(): Promise<void> {
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}
	}

	/** Queue an expanded prompt into the active run by its streamingBehavior; throws without one. */
	private async _queuePrompt(
		text: string,
		images: ImageContent[] | undefined,
		options: PromptOptions | undefined,
	): Promise<void> {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await this._queueFollowUp(text, images);
		} else {
			await this._queueSteer(text, images);
		}
		options.preflightResult?.("queued");
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this._resolveEffectiveSkills().find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		if (behavior === "steer") {
			await this._queueSteer(expandedText, processedInput.images);
		} else {
			await this._queueFollowUp(expandedText, processedInput.images);
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive");
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[]): Promise<void> {
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this.agent.steer(message);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this.agent.followUp(message);
	}

	/** Replace a queued user message's images in place with normalized ones, appending hints to its text. */
	private async _normalizeQueuedMessageImages(message: UserMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const [first, ...rest] = message.content;
		if (first?.type !== "text") return;
		const images = rest.filter((block): block is ImageContent => block.type === "image");
		const normalized = await this._normalizePromptImages(images);
		const text = normalized.hints.length > 0 ? `${first.text}\n\n${normalized.hints.join("\n")}` : first.text;
		message.content = [
			{ type: "text", text },
			...rest.filter((block) => block.type !== "image"),
			...normalized.images,
		];
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			if (this._isEmittingAgentSettled) {
				this._deferredSettledActions.push(async () => await this.sendCustomMessage(message, options));
				return;
			}
			await this._startRun({ messageType: "custom", message: appMessage });
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		if (this._isAgentRunActive) {
			this._agentRunAbortRequested = true;
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
		this.agent.abort();
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this._refreshPromptModelOptions();
		await this._refreshResidentModel();
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this._refreshPromptModelOptions();
		await this._refreshResidentModel();
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this._refreshPromptModelOptions();
		await this._refreshResidentModel();
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		// The summarization request is the live chat request with the preserved tail
		// replaced by the instruction: token-identical prefix, provider KV cache reused.
		const headMessages = await this._buildSummarizationHead(preparation.keptMessages, signal);
		return compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
			this.agent.state.systemPrompt,
			this.agent,
			headMessages,
		);
	}

	private _clearManualCompactionState(): void {
		this._compactionAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Record a finished compaction with real token counts.
	 *
	 * Tokenizes the summary (for the summaries-block limit) and the full
	 * post-compaction context (for the footer) via the model's `/tokenize`
	 * endpoint when available, appends the compaction entry, and rebuilds the
	 * context. All tokenization is best-effort: any failure leaves the counts
	 * undefined so the chars/4 estimate and the footer "?" remain the fallback.
	 */
	private async _finalizeCompaction(
		summary: string,
		firstKeptEntryId: string,
		tokensBefore: number,
		details: unknown,
		fromExtension: boolean,
		usage: Usage | undefined,
		signal?: AbortSignal,
	): Promise<{ newEntries: SessionEntry[]; estimatedTokensAfter: number }> {
		let auth: RequestAuth | undefined;
		if (this.model) {
			try {
				auth = await this._getSummarizationRequestAuth(this.model);
			} catch {
				auth = undefined;
			}
		}

		let summaryTokens: number | undefined;
		if (auth) {
			try {
				summaryTokens = await countTokens(auth.model, {
					text: summary,
					apiKey: auth.apiKey,
					headers: auth.headers,
					env: auth.env,
					signal,
				});
			} catch {
				summaryTokens = undefined;
			}
		}

		this.sessionManager.appendCompaction(
			summary,
			firstKeptEntryId,
			tokensBefore,
			details,
			fromExtension,
			usage,
			summaryTokens,
		);
		const newEntries = this.sessionManager.getEntries();
		const sessionContext = this.sessionManager.buildSessionContext();
		this.agent.state.messages = sessionContext.messages;
		const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

		let contextTokens: number | undefined;
		if (auth) {
			try {
				const llmMessages = await this.agent.convertToLlm(sessionContext.messages);
				// The chat tokenize endpoint applies the chat template and counts
				// multimodal content, so send the exact messages a real inference
				// request would use. If the converted messages do not already carry a
				// leading system message (the session projection may omit it), prepend
				// the system prompt so the count matches the chat request.
				let chatMessages: unknown[];
				if (llmMessages.some((m) => m.role === "system")) {
					chatMessages = llmMessages;
				} else {
					const systemPrompt = this.agent.state.systemPrompt;
					chatMessages =
						systemPrompt.length > 0 ? [{ role: "system", content: systemPrompt }, ...llmMessages] : llmMessages;
				}
				const count = await countChatTokens(auth.model, {
					messages: chatMessages,
					apiKey: auth.apiKey,
					headers: auth.headers,
					env: auth.env,
					signal,
				});
				// The endpoint already counts images/audio; no image heuristic needed.
				if (count !== undefined) contextTokens = count;
			} catch {
				contextTokens = undefined;
			}
		}
		// Never leave the footer count undefined (mainline's "?"): fall back to the
		// chars/4 estimate when /tokenize is unsupported, aborted, or retries exhaust.
		this._postCompactionContextTokens = contextTokens ?? estimatedTokensAfter;

		return { newEntries, estimatedTokensAfter };
	}

	/**
	 * Build a {@link TokenCounter} for compaction cut-point finding that counts
	 * entry messages with the model's real `/tokenize` endpoint, retrying transient
	 * failures per the configured retry policy, and falling back to the chars/4
	 * estimate only when the endpoint is unsupported or retries are exhausted.
	 */
	private _createCompactionTokenCounter(auth: RequestAuth, signal: AbortSignal): TokenCounter {
		return async (messages) => {
			const llmMessages = await this.agent.convertToLlm(messages);
			let text = "";
			let imageCount = 0;
			for (const m of llmMessages) {
				const serialized = contentToTokenizeText(m.content);
				text += serialized.text;
				imageCount += serialized.imageCount;
				if (m.role === "system") {
					// Prompt sections and tool declarations ride the request but are not
					// message content, so the raw text above misses them.
					for (const section of Object.values(m.sections ?? {})) {
						if (section) text += section;
					}
					if (m.toolsAdded) text += JSON.stringify(m.toolsAdded);
				}
			}
			try {
				const count = await countTokens(auth.model, {
					text,
					apiKey: auth.apiKey,
					headers: auth.headers,
					env: auth.env,
					signal,
				});
				// Images are not text and cannot be counted by /tokenize; use a safe upper
				// bound per image so the compaction cut never under-reserves window space.
				if (count !== undefined) return count + imageCount * COMPACTION_IMAGE_TOKENS;
				return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
			} catch {
				// A transient /tokenize failure must not break the compaction; fall back
				// to the chars/4 estimate.
				return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
			}
		};
	}

	/**
	 * Build the exact LLM context a normal chat request would send (the same
	 * projection, transform, and conversion as the per-request pipeline), cut at
	 * the tail that compaction preserves. The result is token-identical to a
	 * normal request up to the cut point, so the provider's KV cache is reused
	 * for the summarization call.
	 */
	private async _buildSummarizationHead(keptMessages: AgentMessage[], signal: AbortSignal): Promise<Message[]> {
		const projection = this.sessionManager.buildSessionProjection();
		const messages = this._projectedMessages(this.agent.state.messages, projection);
		const head = messages.slice(0, Math.max(0, messages.length - keptMessages.length));
		const transformed = this.agent.transformContext ? await this.agent.transformContext(head, signal) : head;
		return await this.agent.convertToLlm(transformed);
	}

	/** Window the summarization request must fit, from the model generating it. */
	private _createSummaryWindow(requestModel: Model<any>, settings: CompactionSettings): CompactionWindow {
		const maxSummaryTokens = Math.min(
			Math.floor(0.8 * settings.reserveTokens),
			requestModel.maxTokens > 0 ? requestModel.maxTokens : Number.POSITIVE_INFINITY,
		);
		return { contextWindow: requestModel.contextWindow, maxSummaryTokens };
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact` (when the agent is idle),
	 * RPC, and extensions. It is separate from automatic threshold/overflow
	 * compaction, which enters through `_checkCompaction()` and
	 * `_runAutoCompaction()`. After preparation and the `session_before_compact`
	 * hook, both paths call the lower-level `compact()` function imported from
	 * `./compaction/index.ts`, unless the hook cancels or supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn. While the agent is streaming, call
	 * `queueCompact()` instead so the run settles at the next turn boundary.
	 *
	 * @param options Optional instructions or overrides for the compaction.
	 */
	async compact(options?: CompactOptions | string): Promise<CompactionResult> {
		await this.abort();
		return await this._runManualCompaction(options);
	}

	/**
	 * Queue a manual `/compact` issued while the agent is streaming.
	 *
	 * The agent loop stops at the next turn boundary - the same point where
	 * steering messages are injected, once the current message and its related
	 * tool calls have fully completed - and the compaction runs there. When the
	 * run was interrupted mid-task (tool results pending a response), it resumes
	 * automatically after the compaction; a turn that ended the run compacts
	 * without a continuation. When the agent is idle, call `compact()` directly.
	 */
	queueCompact(options?: CompactOptions | string): void {
		this._queuedCompact = { options };
		this._queuedCompactResume = false;
	}

	/** Whether a /compact is queued to run at the next turn boundary while streaming. */
	get hasQueuedCompact(): boolean {
		return this._queuedCompact !== undefined;
	}

	/**
	 * Cancel a /compact queued while streaming. The stream continues; the next
	 * turn boundary no longer stops for compaction.
	 */
	cancelQueuedCompact(): void {
		this._queuedCompact = undefined;
		this._queuedCompactResume = false;
	}

	/**
	 * Run and consume a /compact queued while the agent was streaming, now that
	 * the current message and its related tool calls have fully completed.
	 * Returns whether the interrupted run should resume, or undefined when no
	 * compact was queued. A cancelled compaction does not resume the run;
	 * a failed one does, so an interrupted task continues.
	 */
	private async _runQueuedCompact(): Promise<boolean | undefined> {
		const queued = this._queuedCompact;
		if (!queued) return undefined;
		this._queuedCompact = undefined;
		const resume = this._queuedCompactResume;
		this._queuedCompactResume = false;
		try {
			await this._runManualCompaction(queued.options);
		} catch (error) {
			// Failure or cancellation is reported through compaction_end and
			// session_compact_failed events.
			const cancelled =
				error instanceof Error && (error.message === "Compaction cancelled" || error.name === "AbortError");
			if (cancelled) return false;
		}
		return resume;
	}

	/**
	 * Manual compaction body shared by `compact()` and queued compaction: emits
	 * compaction events, prepares, runs extension hooks and the summarization
	 * request, and finalizes the result. `compact()` aborts a running agent turn
	 * first; the queued path is invoked with the loop already stopped at a turn
	 * boundary and must not abort.
	 */
	private async _runManualCompaction(options?: CompactOptions | string): Promise<CompactionResult> {
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const opts: CompactOptions = typeof options === "string" ? { customInstructions: options } : (options ?? {});
			const settings = this._getCompactionSettings(model);
			const {
				model: requestModel,
				apiKey,
				headers,
				env,
			} = await this._getSummarizationRequestAuth(model, this._compactionAbortController.signal);

			const pathEntries = this.sessionManager.getBranch();

			const preparation = await prepareCompaction(
				pathEntries,
				settings,
				{
					keepRecentTokens: opts.keepRecentTokens,
					keepRecentMessages: opts.keepRecentMessages,
				},
				this._createCompactionTokenCounter(
					{ model: requestModel, apiKey, headers, env },
					this._compactionAbortController.signal,
				),
				this._createSummaryWindow(requestModel, settings),
			);
			if (!preparation) {
				// Check why we can't compact. A soft-deleted compaction is absent and
				// does not block a new compaction; only a live boundary does.
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction" && lastEntry.deletedAt === undefined) {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: opts.customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				// Retries on transient provider errors via the configured retry policy.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					opts.customInstructions,
					this._compactionAbortController.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			const { newEntries, estimatedTokensAfter } = await this._finalizeCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				this._compactionAbortController.signal,
			);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = this._compactionAbortController.signal.aborted || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._clearManualCompactionState();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto), including any retry backoff.
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this._getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined ||
			(!entriesAfterAssistant.some((entry) => entry.type === "compaction") &&
				latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const model = this.model;
		const settings = this._getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();
			// Cheap no-op guard before emitting compaction_start: an already-compacted
			// tail returns without any event, matching the original flow.
			if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			const {
				model: requestModel,
				apiKey,
				headers,
				env,
			} = await this._getSummarizationRequestAuth(model, abortController.signal);
			abortController.signal.throwIfAborted();

			const preparation = await prepareCompaction(
				pathEntries,
				settings,
				undefined,
				this._createCompactionTokenCounter({ model: requestModel, apiKey, headers, env }, abortController.signal),
				this._createSummaryWindow(requestModel, settings),
			);
			if (!preparation) {
				// Session needs migration: the tail could not be mapped to kept entries.
				this._autoCompactionAbortController = undefined;
				return false;
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				// Retries on transient provider errors via the configured retry policy.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}
			abortController.signal.throwIfAborted();

			const { newEntries, estimatedTokensAfter } = await this._finalizeCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				this._autoCompactionAbortController.signal,
			);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		this._extensionRunner.reportUnhandledMcpServers();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._commitBaseSystemPrompt(this._rebuildSystemPrompt(this.getActiveToolNames()));
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resolveEffectiveSkills().map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				appendUsage: ({ kind, provider, model, usage, note }) => {
					const entry = this.sessionManager.appendUsage(kind, provider, model, usage, note);
					this._emit({ type: "entry_appended", entry });
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._currentBaseSystemPromptOptions(),
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}

		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(this.getActiveToolNames());
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		// A cancelled retry also discards any re-armed retry prefill: the
		// original partial was already restored to the transcript before the
		// retry was prepared, so this only drops the retry marker.
		this._pendingPrefill = undefined;
		this._prefillRestorePoint = undefined;
		this._prefillTrailingEntries = [];
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 *
	 * The caller (_continueOnce) is responsible for stripping harness messages,
	 * capturing a continuable partial as a prefill, and removing non-continuable
	 * assistant errors before continuing. This method only handles the retry
	 * counter, event emission, and backoff sleep.
	 *
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._retryAttempt);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from model
		// projection. A message that can be prefill-continued (an incomplete assistant
		// message: mid-thought, mid-message, or mid-tool-call) must NOT be omitted: the
		// continuation needs the partial present so it can be sent with return_prefill.
		// Only a complete message (a tool call returned, or a user message) is omitted
		// and retried fresh.
		if (!this._canPrefillContinue(message)) {
			this._omitRecoveryAttempt(message);
		}

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Check whether an assistant message can be continued via prefill
	 * continuation on the current provider.
	 */
	private _canPrefillContinue(message: AgentMessage): boolean {
		if (message.role !== "assistant") {
			return false;
		}
		if (isHarnessMessage(message)) {
			return false;
		}
		// Agent.continue() sends the prefill through the selected model, so virtual selections are
		// excluded by the api check: routing picks the physical model per turn, and the flag below
		// belongs to the endpoint that must do the echoing, not to the model that produced the
		// partial. A partial from any model - even another provider - may be continued on a flagged
		// endpoint: the partial's reasoning, text, and raw tool-call tokens are sent back exactly
		// as captured, the server re-tokenizes and echoes them before continuing, and the echo
		// check verifies every continuation, restoring the partial on a mismatch.
		if (this.agent.state.model.api !== "openai-completions") {
			return false;
		}
		if ((this.agent.state.model as Model<"openai-completions">).compat?.supportsPrefillContinuation !== true) {
			return false;
		}
		// A message that completed on its own (stopReason "stop") needs no prefill
		// continuation; the next turn starts with a fresh message. Only an
		// interrupted message - mid-thought, mid-message, or mid-tool-call - is
		// continued via prefill: stopReason error (server/stream drop), aborted, or length
		// (token limit cut-off). A manual /continue that explicitly passes a
		// prefill still works; this only governs auto-detection.
		const stopReason = (message as AssistantMessage).stopReason;
		if (stopReason === "stop") {
			return false;
		}
		// Partial tool calls resume from llama-server's exact `__raw` tokens.
		// A message lacking them starts a fresh response with its original
		// entry preserved; complete toolUse calls can use structured prefill.
		const toolCalls = message.content.filter((block) => block.type === "toolCall");
		if (
			stopReason !== "toolUse" &&
			toolCalls.some((block) => block.type === "toolCall" && (block.raw === undefined || block.raw.length === 0))
		) {
			return false;
		}
		// When there are queued steering/follow-up messages, normally skip
		// prefill continuation so the user's input takes priority. But if the
		// assistant message ended with an error (server crash, connection drop),
		// the queued messages were added during the interrupted turn and the
		// user didn't intentionally abort it. Continue the partial response
		// first; queued messages are preserved and processed after.
		const hasQueuedMessages = this.agent.hasQueuedMessages();
		if (hasQueuedMessages && stopReason !== "error") {
			return false;
		}
		return true;
	}

	/**
	 * Detect the last effective assistant message that can be used as a prefill.
	 * Returns undefined if no suitable message exists.
	 */
	/**
	 * The last message ignoring trailing system messages: a section patch is prompt
	 * state, not conversation, so continuation decisions (prefill detection, the
	 * completed-response refusal, set-aside) look through it. Without this, a prompt
	 * update applied while idle would hide an interrupted response from prefill
	 * detection and turn a refusal into a silent regeneration.
	 */
	private _continuationTail(): AgentMessage | undefined {
		const stripped = stripTrailingHarnessMessages(this.agent.state.messages);
		for (let i = stripped.length - 1; i >= 0; i--) {
			const message = stripped[i]!;
			// Prompt patches and empty abort notices can interleave at the tail. Skip both so a
			// meaningful response before them remains the continuation and swipe unit.
			if (message.role !== "system" && !isHarnessMessage(message)) return message;
		}
		return undefined;
	}

	/**
	 * Sample the assistant-class incoming-message prefix for a run start: a
	 * synthetic partial assistant message whose reasoning content the model
	 * continues (open reasoning block, return_prefill on the first request).
	 * It reinforces identity at the moment an incoming message is most likely
	 * to be misread as external. The prefill is best-effort and context-only:
	 * it never enters the transcript (the echoed reasoning becomes part of the
	 * streamed response), it is skipped for non-openai-completions models and
	 * for runs that do not start from a user message, and a sampled item with
	 * no prefix text contributes nothing.
	 */
	private _sampleIdentityPrefill(messages: AgentMessage[]): AgentMessage | undefined {
		const last = messages[messages.length - 1];
		if (last?.role !== "user") return undefined;
		const model = this.agent.state.model;
		if (model.api !== "openai-completions") return undefined;
		const text = incomingPrefixText(
			sampleIncomingPrefixItem(this.settingsManager.getIncomingMessagePrefixes(), "assistant"),
		);
		if (!text) return undefined;
		this._pendingPrefixRecord = text;
		this._runAssistantPrefix = text;
		return {
			role: "assistant",
			content: [{ type: "thinking", thinking: text, thinkingSignature: "reasoning_content" }],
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
			stopReason: "aborted",
			timestamp: Date.now(),
		};
	}

	/**
	 * Detect the last effective assistant message that can be used as a prefill.
	 * Returns undefined if no suitable message exists.
	 */
	private _detectPrefillCandidate(): AgentMessage | undefined {
		const last = this._continuationTail();
		if (!last) return undefined;
		const recovered = last.role === "assistant" ? this._recoverRawToolCalls(last) : last;
		if (!this._canPrefillContinue(recovered)) return undefined;
		if (recovered !== last) {
			const entryId = this._findPersistedMessageEntryId(last);
			if (entryId) this._entryIdsByMessage.set(recovered, entryId);
		}
		return recovered;
	}

	/**
	 * Capture an assistant message as a prefill and remove it from the transcript
	 * (agent state + session log) so it can be sent with return_prefill. The
	 * original message is kept in `_pendingPrefill` for restoration on failure.
	 *
	 * Returns false and mutates nothing when the message has no persisted entry
	 * on the leaf path. Tool calls carry their raw tokens into the prefill so a
	 * partial call resumes at its exact parser position. Entries after the
	 * captured message (a trailing compaction entry, model changes) stay on the
	 * leaf path: removeMessage clones them onto the new branch so a continuation
	 * never loses them.
	 */
	private _capturePrefill(message: AgentMessage): boolean {
		if (message.role !== "assistant") return false;
		const targetEntryId = this._findPersistedMessageEntryId(message);
		if (!targetEntryId) return false;
		const branch = this.sessionManager.getBranch();
		const targetIdx = branch.findIndex((entry) => entry.id === targetEntryId);
		if (targetIdx < 0) return false;
		this._pendingPrefill = message;
		this._prefillEchoConfirmed = false;
		// The restore point is the target's parent; the entries after it travel
		// with the capture and are restored alongside it on failure.
		this._prefillRestorePoint = branch[targetIdx]!.parentId ?? null;
		this._prefillTrailingEntries = branch.slice(targetIdx + 1);
		// deleteMessage() rebuilds agent state from the updated session log.
		this.deleteMessage(targetEntryId);
		this._emit({ type: "transcript_changed" });
		return true;
	}

	/**
	 * Restore a prefill assistant message after a failed continuation. Branches
	 * the session back to the parent entry and re-appends the original partial
	 * message, then rebuilds the agent state.
	 */
	private _restorePrefill(parentEntryId: string | null, prefill: AgentMessage): void {
		if (parentEntryId) {
			this.sessionManager.branch(parentEntryId);
		} else {
			this.sessionManager.resetLeaf();
		}
		const restoredMessageId = this.sessionManager.appendMessage(prefill as Message);
		// Restoration creates a new entry for the same message object. Update its
		// identity mapping so a later capture resolves the restored leaf entry.
		this._entryIdsByMessage.set(prefill, restoredMessageId);
		// Re-append trailing entries (e.g. a compaction entry) that were removed
		// with the prefill so the restored transcript keeps them on the leaf path.
		// If a trailing compaction's first kept entry was the removed prefill, its
		// reference is remapped to the restored message so it stays in context.
		if (this._prefillTrailingEntries.length > 0) {
			this.sessionManager.appendTrailingEntries(this._prefillTrailingEntries, restoredMessageId);
		}
		this._prefillTrailingEntries = [];
		const sessionContext = this.sessionManager.buildSessionContext();
		this.agent.state.messages = sessionContext.messages;
		this._emit({ type: "transcript_changed" });
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming || this._promptPreflightCount > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);

		// No-op only when the selected entry is the leaf and stays the leaf. A user or custom message at the
		// leaf moves it to the parent; one whose parent is the leaf still returns its text for the editor.
		if (targetId === oldLeafId && newLeafId === targetId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Collect entries to summarize (from old leaf to the common ancestor with the new leaf). A selected
		// user or custom message leaves the context too, so it is summarized with the rest of the branch.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
					systemPrompt: this.agent.state.systemPrompt,
					agent: this.agent,
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all forkable messages from the active context (user/assistant,
	 * skipping harness messages), in chronological order. Each match carries
	 * its editable index counting backwards from the latest editable message
	 * (0 = latest) and a display text (the plain text, or the /edit content
	 * form for messages without plain text, e.g. thinking-only assistant
	 * messages).
	 */
	getForkableMessages(): Array<{ index: number; entryId: string; role: "user" | "assistant"; text: string }> {
		const editable = this.getEditableMessageEntries();
		const result: Array<{ index: number; entryId: string; role: "user" | "assistant"; text: string }> = [];
		for (let i = 0; i < editable.length; i++) {
			const { entryId, message } = editable[i];
			const text = getMessageTextContent(message) ?? formatMessageContent(message) ?? "";
			result.push({
				index: editable.length - 1 - i,
				entryId,
				role: message.role as "user" | "assistant",
				text,
			});
		}
		return result;
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary
			const compactionIndex = branch.lastIndexOf(latestCompaction);
			let hasPostCompactionUsage = false;
			for (let i = branch.length - 1; i > compactionIndex; i--) {
				const entry = branch[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}

			if (!hasPostCompactionUsage) {
				// Right after compaction there is no post-compaction usage yet. If the
				// model server exposed /tokenize we recorded an exact-ish count of the
				// new context; show it until the next assistant response reports usage.
				if (this._postCompactionContextTokens !== undefined && this._postCompactionContextTokens > 0) {
					return {
						tokens: this._postCompactionContextTokens,
						contextWindow,
						percent: (this._postCompactionContextTokens / contextWindow) * 100,
					};
				}
				return { tokens: null, contextWindow, percent: null };
			}
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: this.messages,
			hint: options.hint,
			signal: options.signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		return lastAssistant ? getMessageTextContent(lastAssistant) : undefined;
	}

	/**
	 * Build the search haystack for substring message matching. For user and
	 * assistant messages it combines the plain text, the /edit inner XML form
	 * (thinking blocks, tool calls, and tool results included), and the full
	 * <pi_edit> block carrying the message's current editable index, so
	 * pasted /copy or /edit output matches as well as plain text. Other
	 * message kinds are searched by their copyable text only. Returns
	 * undefined when there is no text.
	 */
	private _messageSearchHaystack(
		message: AgentMessage,
		editableIndex: number,
		toolResults?: Map<string, ToolResultMessage>,
	): string | undefined {
		if (message.role !== "user" && message.role !== "assistant") {
			return this.getMessageCopyText(message);
		}
		const parts: string[] = [];
		const text = getMessageTextContent(message);
		if (text) parts.push(text);
		const content = formatMessageContent(message, toolResults);
		if (content !== null && content !== text) parts.push(content);
		const xml = formatMessageForEdit(editableIndex, message, toolResults);
		if (xml !== null) parts.push(xml);
		return parts.length > 0 ? parts.join("\n") : undefined;
	}

	/**
	 * Find transcript messages matching the given substring (case-sensitive
	 * plain match against the message search haystack). Includes user messages,
	 * assistant messages, tool results, bash executions, and custom messages;
	 * harness messages are ignored. Each match carries the message and, for
	 * user/assistant messages, the editable index counting backwards from the
	 * latest editable message (0 = latest). Matches are chronological.
	 */
	getCopyableMessagesContaining(
		substring: string,
	): Array<{ message: AgentMessage; editableIndex: number | undefined }> {
		const editable = this.getEditableMessageEntries();
		const indexByEntryId = new Map<string, number>();
		for (let i = 0; i < editable.length; i++) {
			indexByEntryId.set(editable[i].entryId, editable.length - 1 - i);
		}
		const matches: Array<{ message: AgentMessage; editableIndex: number | undefined }> = [];
		const entries = this.sessionManager.buildContextEntries();
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const message = entry.message as AgentMessage;
			if (message.role === "assistant" && isHarnessMessage(message)) continue;
			const editableIndex = indexByEntryId.get(entry.id);
			const toolResults = message.role === "assistant" ? this._toolResultsForEntry(entry.id) : undefined;
			const haystack = this._messageSearchHaystack(message, editableIndex ?? 0, toolResults);
			if (haystack?.includes(substring)) {
				matches.push({ message, editableIndex });
			}
		}
		return matches;
	}

	/**
	 * Extract copyable text from any transcript message. Returns undefined for
	 * messages without text (e.g. image-only tool results).
	 */
	getMessageCopyText(message: AgentMessage): string | undefined {
		if (message.role === "user" || message.role === "assistant") {
			return getMessageTextContent(message);
		}
		if (message.role === "toolResult") {
			let text = "";
			for (const block of message.content) {
				if (block.type === "text") text += block.text;
			}
			return text.trim() || undefined;
		}
		if (message.role === "bashExecution") {
			return bashExecutionToText(message);
		}
		if (message.role === "custom") {
			const content = message.content;
			if (typeof content === "string") return content.trim() || undefined;
			let text = "";
			for (const block of content) {
				if (block.type === "text") text += block.text;
			}
			return text.trim() || undefined;
		}
		return undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}

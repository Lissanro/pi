import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{ name: "model", description: "Select model (opens selector UI)", argumentHint: "<provider/model>" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "thinking", description: "Set thinking level", argumentHint: "<level>" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)" },
	{ name: "import", description: "Import a JSONL session, preserving its ID and working directory" },
	{ name: "share", description: "Share session via a Radius artifact or a GitHub gist" },
	{ name: "bug", description: "Report a bug to the Pi developers", argumentHint: "<description>" },
	{
		name: "copy",
		description:
			'Copy last message, message by index (/copy N), matches (/copy "substr"), or given text (/copy text) to clipboard',
		argumentHint: '[index|"substring"|text]',
	},
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "changelog", description: "Show changelog entries" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{
		name: "fork",
		description: "Create a new fork from a previous message (selector, /fork N, or /fork substring)",
		argumentHint: "[index|substring]",
	},
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{ name: "login", description: "Configure provider authentication", argumentHint: "<provider>" },
	{ name: "logout", description: "Remove provider authentication" },
	{ name: "new", description: "Start a new session" },
	{
		name: "compact",
		description: "Manually compact the session context (cancel cancels a queued compact)",
		argumentHint:
			"[N msgs] [K|M tokens] [--keep-tokens N] [--keep-messages N] [text] | cancel  e.g. /compact 10 20K (shortest wins)",
	},
	{ name: "continue", description: "Continue the current session without adding a message" },
	{
		name: "prefixes",
		description: "Show/hide incoming message prefixes (identity prefix debug view)",
		argumentHint: "[on|off]",
	},
	{
		name: "schedule",
		description:
			"Send the message below later, or continue with no message: when the task completes, after N messages, after a duration (e.g. 1h 30m), or at a time ([YYYY-MM-DD ]HH:MM[:SS]). Use list to list, -N to cancel the last N, or cancel <id> to cancel one",
		argumentHint: "[-N|cancel <id>|list|N|duration e.g. 1h 30m|[YYYY-MM-DD ]HH:MM[:SS]]",
	},
	{
		name: "heartbeat",
		description:
			"Send the message below repeatedly, or continue with no message: every duration (e.g. 3h), or daily at a local time (HH:MM[:SS]). Use list or no arguments to list (with time left or paused), cancel <id[,id...]> to cancel, pause [id[,id...]] / continue [id[,id...]] to toggle, save [path] / load [path] to persist to or restore from HEARTBEAT.md (default), or -N to cancel the last N",
		argumentHint:
			"[-N|list|cancel <id[,id...]>|pause [id[,id...]>|continue [id[,id...]>|save [path]|load [path]|duration e.g. 3h|HH:MM[:SS]]",
	},
	{
		name: "delete",
		description:
			"Delete the last deletable unit (kept recoverable; /delete N, /delete substring, /delete swipe selector)",
		argumentHint: "[count|substring|swipe selector]",
	},
	{
		name: "restore",
		description: "Restore the latest deleted units (/restore N) or deleted swipes (/restore swipe selector)",
		argumentHint: "[count|swipe selector]",
	},
	{
		name: "swipe",
		description:
			'Regenerate the latest response (bare) or navigate versions (/swipe N, +N, -N, prev, previous, next); list summaries (/swipe list [section] [selector] [+chars]) or search versions (/swipe search|isearch [selector] "str" [charspec])',
		argumentHint: "[N|+N|-N|prev|next|list|search|isearch]",
	},
	{
		name: "shred",
		description:
			"Permanently remove the last deletable unit, no undo (/shred N, /shred substring, /shred swipe selector)",
		argumentHint: "[count|substring|swipe selector]",
	},
	{
		name: "edit",
		description:
			"Edit the last message (creates a new swipe; or N messages back: /edit N, or all matches: /edit substring; /edit swipe [N] edits a version in place)",
		argumentHint: "[index|substring|swipe [index]]",
	},
	{ name: "resume", description: "Resume a different session" },

	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files" },
	{
		name: "update",
		description:
			"Update the system prompt and/or skills from current files; /update undo restores the prompt state from before the last update",
		argumentHint: "[all|system-prompt|skills|undo]",
	},
	{
		name: "system-prompt",
		description: "Show the system prompt or set a custom prompt",
		argumentHint: "[set <text>|clear]",
	},
	{ name: "quit", description: `Quit ${APP_NAME}` },
];

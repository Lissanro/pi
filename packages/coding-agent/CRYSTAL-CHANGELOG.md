# Pi Crystal changelog

Crystal-specific changes versus upstream mainline, organized by the upstream version whose era each change landed in. Upstream's own changes are documented in each package's CHANGELOG.md, which this branch keeps byte-identical to upstream; crystal entries are recorded here only. This file ships with the coding-agent package and renders after the native changelog in the startup notes and `/changelog`.

Maintenance rules:

- New crystal changes get their entries under the current base version's era (or `[Unreleased]` between upstream releases), never in the package changelogs.
- Package CHANGELOGs are taken verbatim from upstream at every merge; they carry no crystal entries.
- When a merge crosses an upstream release, the `[Unreleased]` block is retitled to that release's version and a fresh `[Unreleased]` block starts empty.
- Entries upstream makes obsolete (upstream implements the same behavior) are dropped from here.

Base: upstream 1.12.0

## [Unreleased]

### packages/coding-agent

#### Added
- The prefilled assistant prefix is recorded on the response message (`incomingPrefix`) and kept on its own block everywhere: the thought block renders the reasoning without the prefix (the dim prefix line above carries it), and `/edit` serializes it as its own `<pi_incoming_prefix>` tag with the reasoning beside it, so editing the reasoning never touches the prefix and deleting the tag removes the prefix from the message. The prefix was always sent correctly - the provider echoes it and the persisted reasoning starts with it - but nothing marked the seam, so the prefix fused into the thought block and /edit had no tag pair for it

#### Fixed
- The streamed response no longer shows the prefilled prefix fused into its reasoning while the response streams: the start/update events the UI renders from carry the pending prefix like the finished message does, so the streamed echo is stripped from the first delta onward and only the continuation streams into the thought block, while the dim `prefix ›` line above carries the prefix; a delta still shorter than the prefix renders nothing until the echo covers it. Previously the echo scrolled in as ordinary reasoning and self-healed into the prefix block only when the message completed
- `/delete` and `/shred` now take the incoming-prefix record of a response with it: the record was no deletable unit and no shred target, so it survived its response and left a stranded `prefix ›` line over nothing. A soft delete marks record and response with one deletion-event stamp and `/restore` counts events, so a line never comes back without its response; a version group consumes the record once every live version of the response goes with it, and it stays while an alternative swipe version still hangs off it. The delete/shred summary no longer counts the record as an item of its own, and deletion stamps now strictly increase per event, so two commands in the same millisecond stay separate events
- `/edit`, `/copy`, and substring selection no longer address a message that is nothing but the invisible prefilled prefix: such a response (interrupted before any visible content) claims no editable id, so bare `/edit` and `/copy` reach the first message with content a reader can see, and `/edit 0` means the same message as bare `/edit`. The skipped assistant messages are the ones whose reasoning is only the echoed prefix - the same check the copy skip applies; the numbering `getEditableMessage` answers and the one the substring selectors count are now computed by a single enumeration
- `/copy` no longer copies an invisible prefilled assistant prefix: a trailing response that is nothing but the prefix the provider echoed skips to the message before it, and `/copy <N>` on such a message reports it instead of filling the clipboard with text no part of the transcript ever showed. The prefix riding on the response thinking text made an interrupted response with no generated content the latest message, and its formatted form is not empty (the prefix tag), so the previous emptiness check passed it
- Fixed the resident model probe sending a request stamped with the declared label while a self-hosted server was still loading its model: servers that list their model with a router status while it loads (`status.value` `loading` or `starting`) answered the catalog probe before the model was resident, and the listing was classified as determining nothing, so the prompt went out naming the declared models.json name and the next request rewrote it to the model actually served, invalidating everything cached after the model section - the whole conversation on a warm session. Such a listing names the future resident already, so it is now retried like the empty catalog that loads, and the request waits and goes out with the real identity; a catalog of stable states (`unloaded`, `failed`) still determines nothing and keeps the declared identity
- Fixed Ctrl+B (`app.prefixes.toggle`) and `/prefixes` losing an in-flight response: rebuilding the transcript while a message streamed detached the live streaming component, so the rest of the stream, and the finished message with its reasoning, never re-entered the view. Every transcript rebuild (theme, wrap, padding, separator, background changes, swipe navigation, delete/restore, compaction placement) now re-creates the streaming component from the last streamed state, including its in-stream tool call placeholders; the same rebuilds previously also orphaned streaming tool call arguments

## [1.12.0]

### packages/coding-agent

#### Breaking Changes
- Prefill continuation of interrupted responses on `/continue` and retries is now opt-in per model: `compat.supportsPrefillContinuation: true` in `models.json` (default `false`). Previously every `openai-completions` model sent the partial message back with `return_prefill`, which failed or errored on gateways that do not echo it. Set the flag for endpoints that echo the prefill byte-identically, such as llama.cpp servers with continuation support
- `/continue` no longer regenerates a response. When the trailing message cannot be continued - it is complete, or it is interrupted and the endpoint cannot echo a prefill - `/continue` reports why and leaves the transcript untouched instead of setting the message aside and generating a fresh response in its place; regenerating is `/swipe`'s job. Internally driven attempts (retrying a dropped stream) still retry from the last complete request boundary, and a queued message is still delivered without the set-aside message in its context

#### Added
- Added weighted incoming-message prefix items (`incomingMessagePrefixes`), replacing the single `incomingMessagePrefix` string (migrated on load): an array of per-class variants. "user" items prefix incoming user message text; "assistant" items prefill a partial assistant message with an open reasoning block after the incoming user message, via prompt-path prefill continuation. One item per class is sampled per event with weights normalized within the class (1.0 and 1.0 become 0.5 and 0.5); null probability disables an item while keeping it around, and a sampled item with null or empty prefix contributes nothing. The applied prefix is recorded deterministically - the user item on the message as `incomingPrefix`, the assistant item as an `incoming-prefix` session entry right after the user message - so resumed sessions replay byte-identically without re-sampling; prefixes apply at LLM conversion and never enter the stored transcript; assistant items are skipped for models without prefill support
- Added `/prefixes [on|off]` and the `app.prefixes.toggle` keybinding (Ctrl+B) to show/hide the recorded incoming prefixes and assistant thought prefills in the session view for debugging; hidden by default (`showIncomingPrefixes` setting, default `false`)
- Added `/update model` (alias `model-template`) to reload only the models.json `<model>` section template, preserving every other saved prompt input instead of forcing a full prompt rebuild
- Added the probed resident model name to the right side of the footer stats line: when the endpoint determines a single resident model, it replaces the declared model id and its ending is truncated to fit; endpoints without a resident identity keep the declared id
- Added `/update undo`: restores the prompt state (base prompt, skills, custom prompt override, and the transcript's prompt sections) captured by the most recent `/update`, by appending the reverse section patch to the transcript and persisting the restored state. Single level; a resumed session starts without captured state, where `/fork` remains the deep rollback
- The `<model>` system prompt section names the model the server actually serves: for a self-hosted provider (loopback, private, and `.local` hosts) the model catalog is read before every request, including continuations, and the outgoing prompt is projected with the freshly rendered section while its frozen template stays in the transcript. The reported core - a single-model server's only entry, or a router's loaded entry - names the section instead of the declared models.json name, which one provider entry can share with anything from a toy model to a flagship. An unchanged server leaves the prompt byte-identical; a swapped core is named by the very next request. Hosted providers, multi-model catalogs, and servers without a catalog endpoint keep the declared identity, while an unreachable self-hosted server is probed again until it answers or the request is aborted, because assuming an identity could race the server coming up
- `/update` now shows what changed as a diff in edit-tool style instead of a bare status line, prints "no changes" when the files matched the session, and reports that an update made while a run is in flight applies when the run finishes
- Added the `modelSection` field to models.json model definitions and `modelOverrides`: a template for the `<model>` system prompt section, with `{model}` (the identity the provider reports as resident, else the declared name), `{name}`, `{id}`, and `{provider}` substituted, or `false` to omit the section. Also added `--no-model-section` to render no model section at all. Only the template is frozen with a session's prompt - a resumed session keeps the spelling its prompt was built with, and a models.json edit applies to new sessions, explicit model switches, and `/update` - while the values substituted into it follow the model the next request goes to, so the section keeps naming the model that answers. A saved prompt without the section never gains one

#### Changed
- pi's `User-Agent`, to providers and in its own requests, ends in `pi-coding-agent`: `pi/<version> (<platform>; <runtime>; <arch>) pi-coding-agent`

#### Fixed
- Fixed llama.cpp restarts ending a session's run instead of retrying: the mid-stream drain error "server is shutting down" (sent with no HTTP status once the stream is open, so the status-only patterns never matched) classified as a final error; it and the `unavailable_error` type string (also carrying transient slot exhaustion) are now retryable, matching the default infinite retry policy
- Fixed `/edit` rendering complex tool arguments as an escaped JSON blob: arrays and objects now render as nested literal `pi_tool_call_` fields and parse back exactly, with legacy `type="json"` accepted for compatibility
- Fixed edited tool calls continuing with stale arguments or completing immediately: nested JSON string edits now update raw prefixes, unsupported structural edits fail closed, and JSON, XML, and GLM closing markers truncate at the edit point
- Fixed prefill echo accepting an exact partial tool-call echo with no new tokens, which could execute a truncated call; a completed no-op echo now fails before tool execution
- Fixed `/continue` failing prefill capture after swipe branching: cached message-entry mappings are now accepted only when the entry is on the active branch, so a valid candidate falls back to its current entry instead of a superseded off-branch id
- Fixed `/continue` refusing a pre-existing edited partial tool call whose current swipe lost raw tokens: candidate detection now reconstructs the partial stream from an earlier raw-bearing version with edited arguments and truncation preserved, and links the recovered prefill to its original session entry for capture
- Fixed `/continue` replaying empty abort/error notices after session projection rebuilds: harness-only assistant notices are now filtered at LLM conversion everywhere, so a completed tool result resumes without replayed empty assistant turns or synthetic `---` user separators
- Fixed `/model` and model cycling leaving the previous resident model name in the footer until a later prompt: explicit switches now probe the selected self-hosted catalog immediately and clear an undetermined identity
- Fixed trailing abort notices and prompt patches hiding a meaningful response: continuation and swipe-unit selection now skip both interleaved empty abort messages and system patches, restoring `/continue` for reasoning-only responses and the full swipe group instead of a single empty version
- Fixed partial edits applied to a current tool-call version that already lost its raw tokens: raw continuation state is now reconstructed from any earlier raw-bearing version of the same call id, so reapplying the edit creates a continuable swipe instead of an unchanged raw-less message
- Fixed `/edit id=0` targeting the latest assistant message instead of the message owning the edited tool call when later responses exist: target lookup now uses the tool-call id, raw continuation state is preserved, and later conversation followers stay on the original version so `/continue` resumes the edited partial call
- Fixed completed tool calls edited back to `state="partial"`: raw continuation tokens now stop at the edited argument's ending instead of retaining closing tags, and tool results omitted from a partial edit are not copied onto the new swipe, so `/continue` resumes the edited partial call
- Fixed resumed sessions freezing a rendered `<model>` section as a literal template when their saved options predated the template field: the live default or models.json template now renders the probed resident model instead of keeping the declared name and invalidating the cache. Only the legacy `modelSection` field remains a literal template
- Fixed `/edit` losing interrupted tool calls: arguments now use literal `<pi_tool_call_<field>>` text with typed non-string fields instead of fragile JSON, while `state="partial|aborted|done"` controls continuation. Partial edits reconstruct raw continuation tokens internally, completed states continue with a fresh response, unchanged edits avoid spurious swipes, and a malformed typed field preserves only its own edit block while other blocks apply
- Fixed the self-hosted model catalog probe treating an empty catalog as an undetermined provider: a server still loading its model is retryable, so the `<model>` section keeps probing instead of sending the declared models.json identity just before the loaded server answers
- Fixed continuation decisions reading a trailing system prompt patch as conversation: after `/update` applied its patch while idle, prefill detection lost an interrupted response, the completed-response refusal turned into a silent regeneration, and swipe grouping found no unit. Continuations now look past trailing prompt patches
- Fixed `/update` and `/system-prompt set` reaching the provider one turn late: the new prompt was persisted but the transcript's system message stayed stale until the next prompt run's loadout, so `/continue` (which replays the transcript verbatim and never runs the loadout) rebuilt the provider cache with the old prompt, and the following turn invalidated it again. The rebuilt prompt is now applied to the transcript as a section patch immediately; a run in flight keeps its request and picks the patch up at its next loadout
- Fixed a resumed session injecting the `<model>` system prompt section that its saving binary never rendered: the section sits at the prompt's end, so injecting it invalidated every cached token after it and the whole prefilled cache was lost on the first turn after a restart. A resumed session now reproduces its saved prompt verbatim - the section's template or its absence comes from the snapshot, so a renderer change never rewrites an existing session's cache. New sessions and explicit model switches read models.json as before
- Fixed identical `/edit` submissions creating duplicate swipes. Byte-equivalent editable messages and tool results are now consumed as successful unchanged blocks without replacements or new versions, including within multi-message edits and partial failures
- Fixed `/edit` returning "No edits to apply" when message text contained `<|` or an unterminated tag-like sequence. Parsing now recognizes only complete known `pi_*` tags and accepts closing tags only at their section end or before a context-valid opening tag, preserving invalid closing sequences and malformed structured blocks as literal text
- Fixed a continue after a failed prefill echo regenerating and permanently deleting the restored partial. Restoration now updates the message's session-entry mapping so a later attempt uses prefill continuation again, capture failure is fatal without changing the transcript, echo mismatches are non-retryable, and every regeneration fallback keeps the original recoverable as a swipe or soft deletion
- Fixed message edit drafts being erased when an edit could not apply: invalid targets, malformed edit blocks, and edits rejected during streaming or compaction stay in the input for correction, and a partially successful multi-block edit keeps only the blocks that did not apply
- Fixed a regeneration fallback permanently deleting a completed or non-continuable assistant message before starting a fresh response, which also erased it from later `/delete` history. The original entry stays in the active transcript and session history while only the fresh request's first turn excludes it, and interrupted tool calls with raw tokens resume through prefill continuation
- Fixed retries of a dropped stream resending a partial assistant message to endpoints without prefill support: a dropped request on such an endpoint is retried from the last complete request boundary instead
- Fixed compaction being undone when its first kept message was soft-deleted, for example with `/delete`: the session sent the compaction summary followed by the full history it had summarized, which could overflow the context window. The kept range now starts at the next visible message. Shredding the first kept message already repointed the compaction's kept range and is covered by a regression test
- Fixed the next request after a compaction overflowing the context window, which could leave auto-compaction stuck. The `compaction.summaryBlockMaxTokens` limit now applies wherever the model context is built: when preparing a compaction, in previews shown to extensions on `turn_end` and `agent_before_settle`, and as soon as the setting changes, without a reload. Requests now include only the latest system prompt checkpoint and keep system prompt or tool updates made after it
- Fixed `session_before_compact` extensions and `compact()` calls without a message head receiving old system prompt checkpoints instead of the previous summaries in `messagesToSummarize`
- Fixed sessions that could not recover from a context overflow when `compaction.summaryBlockMaxTokens` was set close to or above the model's context window: compaction never shrinks the summaries block, so each attempt failed with "Context overflow recovery failed". The limit is now capped at half of what the model's window leaves after `reserveTokens`
- Fixed a regenerated response on models without prefill support leaving a transcript that still showed the interrupted message: the response and the interrupted message now form one swipe group, so later turns and /swipe see them as versions of one response

### packages/agent

#### Added
- Added prompt-path assistant prefill: `Agent.prompt` accepts an options bag with a prefill for the first request of a run, sent as the trailing context message with `returnPrefill` so openai-completions providers echo it back and the model continues from it (open reasoning block, resumed partial tool calls). The prefill exists only in the request context and is never stored; providers without return-prefill support render it as a normal trailing assistant message, and no echo verification runs because nothing stored is replaced

## [1.11.0]

### packages/agent

#### Fixed
- Fixed prefill continuation rejecting assistant messages with tool calls. Echo verification checks raw-token prefixes and accepts a completed call name when the interrupted prefill had not received one

### packages/ai

#### Fixed
- Fixed replaying thinking across a model switch: thinking blocks survive model changes with their replay-field marker, while each API strips what is bound to the producing model. Google's Interactions API replays a cross-model thought as an unsigned summary and covers the function calls with its skip sentinel instead of sending a foreign signature; Anthropic replays a foreign plaintext block as thinking with the foreign signature dropped where the target accepts unsigned thinking (`compat.allowEmptySignature`) and falls back to plain text only when the target requires a signature that cannot match; Bedrock falls a foreign plaintext block back to plain text and both drop a foreign redacted payload; OpenAI Responses replays the stored reasoning item only for the model that produced it

## [1.8.0]

### packages/ai

#### Fixed
- Classified prefill echo mismatches as non-retryable: the endpoint could not reproduce the supplied partial, so retrying would repeat the mismatch and risk replacing the original response
- Fixed llama-server prefill continuation for interrupted tool calls: streaming `__raw` deltas are retained on `ToolCall.raw` and sent back as `tool_calls_raw`, with trailing tool-result synthesis disabled so the partial assistant stays last. Complete calls without raw tokens still use structured `tool_calls`

## [1.7.0]

### packages/coding-agent

#### Fixed
- Fixed prefill continuation capturing the wrong transcript entry: the capture re-scanned the branch for the last non-harness message and could land on a trailing tool result instead of the detected candidate, leaving the candidate in the transcript while the continuation echoed it again and duplicating it on every failed retry. The capture now resolves the detected candidate's own persisted entry, and refuses - leaving the transcript untouched - when the message carries tool calls, which are never continuable: the provider cannot resume a half-emitted tool call, so the model re-issues the call from the recorded error result instead.

## [1.5.0]

### packages/coding-agent

#### Fixed
- Fixed `/edit` substring selection missing text that only appears in a tool call argument or a tool result. Substring search now covers the plain text, thinking blocks, tool call arguments, and the tool results of a message's tool calls, and a match in a tool call or result selects the message that owns the call. Assistant messages are offered for editing together with their tool results as `pi_tool_result` sections after their tool calls, and applying an edit updates the result entries: in place for edited messages and swipe versions, as copies on new swipe versions (results for dropped tool calls stay on the original version), and as appended results for new messages. The same search feeds `/delete`, `/shred`, and `/fork` substring selectors.
- Fixed the compaction summarization request diverging from the normal chat request. The session now passes the projected context with the preserved tail removed, run through the same context pipeline a normal request uses, and the summarization instruction is appended as the final message, so the provider KV cache is reused instead of re-prefilling the whole conversation after every compaction. The compaction token counter now counts the system prompt sections, declared tool schemas, and bounds image blocks, and the cut point reserves room for the summary output plus a safety margin so the summarization request fits the summary model's context window even when the compaction trigger fired late on an undercounted total.

## [1.4.0]

### packages/agent

#### Added
- Added `Agent.continue(prefill)` for prefill continuation of an assistant message. The caller removes the prefill from the transcript and passes it to `continue()`, which sends it as the last assistant message with `returnPrefill` enabled so the provider echoes it back with newly generated tokens. Only thought/text messages qualify: an assistant message with tool calls cannot be resumed (the provider would have to re-emit a half-finished tool call), so continuing from one throws and the model re-issues the call from the recorded error result instead.
- `agentLoopContinue` and `runAgentLoopContinue` now allow an assistant last message when `returnPrefill` is set, with provider validation. Assistant messages with tool calls are rejected.
- `checkPrefillEcho` verifies the echo of the prefill's reasoning and content; a mismatch throws so the original partial message is restored.
- `streamAssistantResponse` now replaces the prefill (trailing assistant) with the streamed partial instead of appending, so a subsequent tool-result turn does not send a duplicate of the prefill's tool calls to the provider.
- Exported `prefillEchoComplete` to check whether a streamed assistant message fully contains a prefill (verified echo plus new tokens), so a failed or aborted continuation can decide whether to keep the replacement or restore the original.

#### Fixed
- Fixed `Agent.continue(prefill)` to not throw a prefill echo mismatch when the model response itself ended in an error or abort (e.g., a connection error during the continuation). The echo check now only runs for successful responses.

## [1.0.0]

### packages/coding-agent

#### Fixed
- Fixed compaction dropping the trailing assistant turn when a provider (e.g. llama.cpp) rejects a request containing an assistant message without tool calls immediately followed by another assistant message; a neutral user divider is now inserted between them.
- Fixed a soft-deleted compaction boundary still blocking a new compaction with `Already compacted`; a deleted boundary is now treated as absent, and its summary no longer leaks into the summarization request.

## [0.87.0]

### packages/coding-agent

#### Fixed
- Fixed an aborted prefill continuation losing the original message: the prefill was removed from the transcript when the continuation started, and an abort mid-echo left a truncated or empty replacement. The original is now restored unless the streamed replacement fully contains the prefill (verified echo plus new tokens), which is then kept.

## [0.84.3]

### packages/coding-agent

#### Fixed
- Fixed auto-retry after connection errors to use the same prefill continuation path as `/continue` for openai-completions providers (e.g., llama-server). Trailing harness messages and the partial assistant message are now cleared before each retry continue, and the partial is restored on failure, keeping the UI and session log in sync.

## [0.80.8]

### packages/ai

#### Added
- Added `returnPrefill` to `StreamOptions`. When set, openai-completions providers send `return_prefill: true` so llama-server echoes the last assistant message (prefill) back as part of the streamed response, enabling prefill continuation. Prefills are thought/text assistant messages; tool calls are always sent as structured `tool_calls`.

### packages/coding-agent

#### Breaking Changes
- Removed `AgentSession.getMessagesTextContaining()`; use the structured `AgentSession.getCopyableMessagesContaining()` instead, which carries each matched message and its editable index.

#### Added
- Extended `/copy` to copy any message by index (`/copy N`, skipping harness messages) or copy arbitrary text to the clipboard (`/copy <text>`). Without arguments, `/copy` still copies the last assistant message.
- Added `/edit` command and `<pi_edit>` XML message editing. `/edit [index]` copies an existing user or assistant message (harness messages skipped) into the editor as `<pi_edit id="index" role="...">...</pi_edit>`. Sending `<pi_edit>` blocks rewrites history without running the agent: positive ids replace existing messages counting from the latest, negative ids append new messages, and multiple blocks are applied in descending id order. Assistant reasoning, tool calls, and user images are preserved in the XML format.
- `/continue` now continues an assistant message via prefill continuation for openai-completions providers (e.g., llama-server). The last assistant message is removed from the transcript and re-sent with `return_prefill` so the model echoes it back with newly generated tokens, replacing the original. Assistant messages with tool calls are now supported: the raw tool-call tokens are sent via `tool_calls_raw` so the provider can resume both complete and partial tool calls, and the echoed tool calls are verified against the prefill (mismatch restores the original partial).
- Added `retry.maxBackoffMs` setting (default 30000 = 30 seconds) to cap the exponential backoff delay between retry attempts. Combined with the new unlimited default, the agent now retries indefinitely with backoff capped at 30 seconds, so transient backend outages recover automatically.

#### Changed
- Changed auto-retry to default to unlimited attempts (`retry.maxRetries` defaults to `Infinity`). Previously the default was 3 attempts, which gave up too quickly on transient backend outages. Set `retry.maxRetries` to a finite number to restore the old behavior.
- Changed `/continue` to run through the full agent session lifecycle (streaming flag, post-run retry/compaction, `agent_settled`) instead of calling `Agent.continue` directly. This fixes steering and abort (Escape) not working during continuation because `isStreaming` was false while the agent was actively generating.
- Added `ModelRuntime` as the canonical async SDK and internal model/auth facade while preserving the synchronous extension-facing `ModelRegistry` API. `ModelRuntime.create()` accepts any pi-ai `CredentialStore` through its `credentials` option.
- Added provider-owned `/login` discovery directly from registered pi-ai providers, including ambient auth status and informational links.
- Added file-backed dynamic catalogs in `models-store.json`, per-provider pi.dev catalog overlays, and Radius gateway support including offline migration from legacy credential-cached catalogs.
- Added extension provider `refreshModels(context)` support for dynamic model discovery with optional provider-controlled persistence.
- Added `pi update --models` to force an immediate model catalog refresh without updating pi or extensions.
- Added inherited xAI device-code OAuth login and Grok 4.5 OpenAI Responses support, with low, medium, and high thinking levels ([#6651](https://github.com/earendil-works/pi-mono/pull/6651) by [@Jaaneek](https://github.com/Jaaneek)).
- Added `/copy "substring"` (same-line quoted) to copy every transcript message whose text contains the substring, including tool results, bash executions, and custom messages while ignoring harness messages. Next-line payloads remain literal copies, and `/copy N` still copies by index skipping harness messages.
- Added substring matching to `/edit`: `/edit <substring>` (quoted or plain) loads every editable message whose text contains the substring into the editor as `<pi_edit>` blocks, so multiple matching messages can be edited at once. `/edit N` still edits by index.
- Added substring matching to `/delete`: `/delete <substring>` (quoted or plain) deletes the single editable message whose text contains the substring while preserving later messages, and fails without changes when more than one message matches. `/delete N` still deletes the last N messages.
- Added direct message selection to `/fork` and extended forking beyond user messages: `/fork N` forks from the message at index N (0 = latest non-harness message, counting backwards over user and assistant messages) and `/fork <substring>` (quoted, plain, or pasted below the command) forks from the single message whose search haystack contains it. Forking from a user message cuts before it and loads its text into the editor; forking from an assistant message keeps it as the branch leaf so the session can continue from that point. The bare `/fork` selector now lists all non-harness messages. Out-of-bounds indices and absent or non-unique substring matches are reported without forking.
- `/edit`, `/delete`, and `/fork` now accept the substring below the command line as well as on the same line, so a pasted message (or a large part of it, including `/copy`/`/edit`-format output with thinking and tool calls) can be used as the search pattern.
- Added `/schedule` to queue a message (written below the command) for later delivery. `/schedule` with no parameters sends it when the agent finishes the current task (unlike steering messages, which are delivered after each assistant message); `/schedule 3` sends after 3 more user/assistant messages (harness messages are not counted); `/schedule 1h`, `/schedule 5.5m`, or summed sleep(1)-style durations (`/schedule 1h 30m`, units s/m/h/d) send after a relative delay; and `/schedule 2026-08-08 00:34` or `/schedule 2026-08-09 10:14:59` send at an absolute local time. Messages that fire while the agent is streaming or compacting are queued as follow-ups; pending scheduled messages are cleared when the session is replaced.

#### Fixed
- Fixed auto-retry after connection errors to use the same prefill continuation path as `/continue` for openai-completions providers (e.g., llama-server). Trailing harness messages and the partial assistant message are now cleared before each retry continue, and the partial is restored on failure. A new `transcript_changed` event re-renders the UI so deleted/restored messages stay in sync with the session log.
- Fixed `/edit` leaving raw `<pi_reasoning_content>` XML in the message when the thinking block carried a signature attribute.
- Fixed `/compact` not removing old messages from the LLM prompt after compaction. The summary is now stored as a `compaction` entry (not a user+assistant message pair), so `buildContextEntries()` correctly strips pre-compaction messages from the context sent to the LLM while keeping them in the session tree for UI history. This also fixes the context usage counter remaining stuck at the pre-compaction percentage instead of resetting to `?` until the next LLM response.
- Fixed the TUI "Retrying" status getting stuck (and Escape unresponsive) after `/compact`. Compaction retries now emit `auto_retry_end` and reset the attempt counter whenever the compaction loop exits (success, failure, or cancellation), `compact()` closes any stale agent retry cycle left by an in-flight retry aborted while agent events were disconnected, and the TUI clears leftover retry state on `compaction_end` and preserves the original Escape handler across repeated retry attempts.
- Fixed context size / token limit errors ("context size has been exceeded", "context window limit", etc.) incorrectly triggering compaction retries. These are now classified as non-retryable errors since retrying won't help when the context window is already full.
- Fixed `/copy` reporting "No agent messages to copy yet" for a thinking-only assistant message and omitting thinking blocks and tool calls. `/copy` (no args) now copies the latest non-harness message (user or assistant) and `/copy N` the indexed one, both in the `/edit` content format (`<pi_reasoning_content>` / `<pi_tool_call>`). `/copy "substring"` formats user/assistant matches the same way; with multiple matches each is wrapped in `<pi_edit id="N" role="...">` as a separator (N = the `/edit` index), while tool results, bash executions, and custom messages keep their plain text form. Substring search also matches thinking content, tool call arguments, and pasted `/copy` or `/edit` output.
- Fixed `/continue` issued while `/compact` is running racing the compaction and corrupting session state (stuck streaming, partial messages dropped). A `/continue` typed during compaction is now queued and runs once the session is idle after compaction completes; direct callers are rejected with a clear error while compaction is in flight.
- Fixed a `/continue` after a completed `/compact` losing the compaction entry: the prefill capture deleted the trailing compaction entry, overflowing context on the next continue, and computed the wrong restore point so a failed continuation threw "Entry not found". The compaction entry now survives both successful and failed prefill continuations.

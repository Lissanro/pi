import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { INCOMING_PREFIX_CUSTOM_TYPE } from "../../src/core/incoming-prefix.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function visibleTexts(harness: Harness): string[] {
	return harness.session.messages.filter((m) => m.role !== "system").map((m) => getMessageText(m));
}

function lastAssistantMessage(harness: Harness): AssistantMessage {
	return harness.session.messages.filter((m) => m.role === "assistant").at(-1) as AssistantMessage;
}

describe("AgentSession soft delete and restore", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("soft delete hides the message from agent state and edit indices", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");

		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["first question", "first answer", "second question"]);

		// Edit indices no longer count the deleted message: index 0 is the user message.
		expect(getMessageText(harness.session.getEditableMessage(0)!.message)).toBe("second question");
		expect(harness.session.getEditableMessagesContaining("second answer")).toHaveLength(0);

		// The unit is still in the session log, marked deleted.
		const deleted = harness.sessionManager.getDeletedUnits();
		expect(deleted).toHaveLength(1);
		const entry = harness.sessionManager.getEntry(deleted[0].entryId);
		expect(entry?.type).toBe("message");
		expect(getMessageText((entry as { message: Parameters<typeof getMessageText>[0] }).message)).toBe(
			"second answer",
		);
		expect(entry?.deletedAt).toBeDefined();
	});

	it("editing a message keeps soft-deleted followers hidden on the new version", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage("answer one"),
			fauxAssistantMessage("answer two"),
			fauxAssistantMessage("answer three"),
		]);
		await harness.session.prompt("question one");
		await harness.session.prompt("question two");
		await harness.session.prompt("question three");

		// Delete two assistant replies; the latest editable message is now the
		// user message "question three".
		const branch = harness.sessionManager.getBranch();
		const assistantEntries = branch.filter(
			(e) => e.type === "message" && (e as { message: { role: string } }).message.role === "assistant",
		);
		expect(harness.session.softDeleteMessage(assistantEntries[1]!.id)).toBe(true);
		expect(harness.session.softDeleteMessage(assistantEntries[2]!.id)).toBe(true);
		expect(visibleTexts(harness)).toEqual(["question one", "answer one", "question two", "question three"]);

		// Edit the user message: the edit becomes a new swipe version whose
		// followers are copies. The copies must carry the deleted status of their
		// source entries, or the deleted replies reappear on the new version.
		const result = harness.session.applyMessageEdits('<pi_edit id="0" role="user">question three edited</pi_edit>');
		expect(result.versioned).toBe(1);
		expect(visibleTexts(harness)).toEqual(["question one", "answer one", "question two", "question three edited"]);

		// The model context does not see the deleted replies either.
		const contextTexts = harness.sessionManager
			.buildContextEntries()
			.filter((e) => e.type === "message")
			.map((e) => getMessageText((e as { message: Parameters<typeof getMessageText>[0] }).message));
		expect(contextTexts).not.toContain("answer two");
		expect(contextTexts).not.toContain("answer three");

		// "answer three" follows the edit target, so the new version carries its
		// own deleted copy; "answer two" precedes the target and stays a single
		// shared entry: three entry-level units in total.
		const deleted = harness.sessionManager.getDeletedUnits().filter((u) => !u.toolCallId);
		expect(deleted).toHaveLength(3);
	});

	it("restores batched deletions context-earlier first", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");

		expect(harness.session.softDeleteLastMessages(2)).toHaveLength(2);
		expect(visibleTexts(harness)).toEqual([]);

		// The user question (context-earlier) comes back first.
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question"]);
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question", "answer"]);
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(0);
	});

	it("restores separate deletes in LIFO order", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");

		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(1); // answer
		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(1); // question
		expect(visibleTexts(harness)).toEqual([]);

		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question"]);
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question", "answer"]);
	});

	it("soft-deletes a single message by entry id", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");

		const target = harness.session.getEditableMessagesContaining("first answer");
		expect(target).toHaveLength(1);
		expect(harness.session.softDeleteMessage(target[0].entryId)).toBe(true);
		expect(visibleTexts(harness)).toEqual(["first question", "second question", "second answer"]);

		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["first question", "first answer", "second question", "second answer"]);
	});

	it("delete count spans only visible entries across a soft-deleted range", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("a1"), fauxAssistantMessage("a2"), fauxAssistantMessage("a3")]);
		await harness.session.prompt("q1");
		await harness.session.prompt("q2");
		await harness.session.prompt("q3");

		expect(harness.session.softDeleteLastMessages(2)).toHaveLength(2); // a3, q3 hidden
		expect(harness.session.softDeleteLastMessages(2)).toHaveLength(2); // a2, q2 hidden
		expect(visibleTexts(harness)).toEqual(["q1", "a1"]);

		expect(harness.session.restoreDeletedMessages(4)).toHaveLength(4);
		expect(visibleTexts(harness)).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
	});
});

describe("AgentSession prefix record pairing", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	// The record a run wrote, then the interrupted prefix-only response that follows it as its
	// child: the record is the seam of that very response.
	async function prefixResponseHarness(): Promise<{ harness: Harness; recordId: string; responseId: string }> {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		const recordId = harness.sessionManager.appendCustomEntry(INCOMING_PREFIX_CUSTOM_TYPE, {
			class: "assistant",
			text: "alpha prefix",
		});
		const responseId = harness.sessionManager.appendMessage({
			...fauxAssistantMessage([fauxThinking("alpha prefix")], { timestamp: 1, stopReason: "aborted" }),
			incomingPrefix: "alpha prefix",
		});
		return { harness, recordId, responseId };
	}

	it("soft-deletes the prefix record together with its response, as one restore unit", async () => {
		const { harness, recordId } = await prefixResponseHarness();

		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(2); // response + record
		const deleted = harness.sessionManager.getDeletedUnits();
		expect(deleted).toHaveLength(2);
		expect(deleted[0]!.deletedAt).toBe(deleted[1]!.deletedAt); // one deletion event

		// One restore brings both back: a prefix line never stands over nothing.
		harness.session.restoreDeletedMessages(1);
		expect(harness.sessionManager.getDeletedUnits()).toHaveLength(0);
		expect(harness.sessionManager.getEntry(recordId)?.deletedAt).toBeUndefined();
	});

	it("shreds the prefix record together with its response", async () => {
		const { harness, recordId, responseId } = await prefixResponseHarness();

		expect(harness.session.shredLastMessages(1)).toHaveLength(2);
		const branchIds = new Set(harness.sessionManager.getBranch().map((entry) => entry.id));
		expect(branchIds.has(recordId)).toBe(false);
		expect(branchIds.has(responseId)).toBe(false);
		expect(visibleTexts(harness)).toEqual(["question", "answer"]);
	});

	it("keeps the record when a single delete leaves an alternative version hanging off it", async () => {
		const { harness, recordId } = await prefixResponseHarness();
		// A second version of the same response hangs off the record as well.
		harness.sessionManager.branch(recordId);
		const alternativeId = harness.sessionManager.appendMessage({
			...fauxAssistantMessage([fauxThinking("alpha prefix")], { timestamp: 2, stopReason: "aborted" }),
			incomingPrefix: "alpha prefix",
		});

		expect(harness.session.softDeleteMessage(alternativeId)).toBe(true);
		expect(harness.sessionManager.getEntry(alternativeId)?.deletedAt).toBeDefined();
		expect(harness.sessionManager.getEntry(recordId)?.deletedAt).toBeUndefined();
	});

	it("consumes the record once every version of the response goes", async () => {
		const { harness, recordId } = await prefixResponseHarness();
		harness.sessionManager.branch(recordId);
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage([fauxThinking("alpha prefix")], { timestamp: 2, stopReason: "aborted" }),
			incomingPrefix: "alpha prefix",
		});

		// The current version consumes its whole swipe group: the record shares its stamp, so no
		// restore ever brings back a prefix line with no response under it.
		const deleted = harness.session.softDeleteLastMessages(1);
		expect(deleted).toHaveLength(3);
		const units = harness.sessionManager.getDeletedUnits();
		expect(units).toHaveLength(3);
		const recordStamp = units.find((unit) => unit.entryId === recordId)!.deletedAt;
		const ownStamp = units.filter((unit) => unit.entryId !== recordId).find((unit) => unit.deletedAt === recordStamp);
		expect(ownStamp).toBeDefined(); // the record travels with one response, not loose

		// Restores come back latest-first; the record returns together with the version it shares
		// its stamp with, never alone.
		harness.session.restoreDeletedMessages(1);
		const remaining = harness.sessionManager.getDeletedUnits();
		expect(remaining.length).toBeGreaterThanOrEqual(1);
		if (!remaining.some((unit) => unit.entryId === recordId)) {
			expect(harness.sessionManager.getEntry(recordId)?.deletedAt).toBeUndefined();
		}
		harness.session.restoreDeletedMessages(2);
		expect(harness.sessionManager.getDeletedUnits()).toHaveLength(0);
	});
});

describe("AgentSession delete granularity", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function toolCallHarness(): Promise<Harness> {
		const harness = await createHarness();
		harnesses.push(harness);
		// Append the transcript directly (no agent loop, so no tool execution).
		harness.sessionManager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
		harness.sessionManager.appendMessage(
			fauxAssistantMessage([fauxText("let me read"), fauxToolCall("read", { path: "/a" }, { id: "tc1" })], {
				stopReason: "toolUse",
			}),
		);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = harness.session.sessionManager.buildSessionContext().messages;
		return harness;
	}

	it("deletes the tool result, then the tool call, then the message", async () => {
		const harness = await toolCallHarness();
		expect(visibleTexts(harness)).toEqual(["question", "let me read", "file contents"]);

		// 1: the tool result goes first.
		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question", "let me read"]);
		// The tool call block is still on the message.
		expect(lastAssistantMessage(harness).content.some((b) => b.type === "toolCall")).toBe(true);

		// 2: now the tool call block goes, but the message (and its text) stays.
		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question", "let me read"]);
		expect(lastAssistantMessage(harness).content.some((b) => b.type === "toolCall")).toBe(false);

		// 3: with no tool calls left, the message itself goes.
		expect(harness.session.softDeleteLastMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question"]);

		// Restore brings them back context-earlier first: message, tool call, result.
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question", "let me read"]);
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(lastAssistantMessage(harness).content.some((b) => b.type === "toolCall")).toBe(true);
		expect(harness.session.restoreDeletedMessages(1)).toHaveLength(1);
		expect(visibleTexts(harness)).toEqual(["question", "let me read", "file contents"]);
	});

	it("deleting a compaction boundary un-compacts the context", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("old answer"), fauxAssistantMessage("new answer")]);
		await harness.session.prompt("old question");
		await harness.session.prompt("new question");

		// Compact: summary replaces everything before the last user message.
		const lastUserEntryId = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "message" && entry.message.role === "user")
			.at(-1)!.id;
		harness.sessionManager.appendCompaction("summary of old", lastUserEntryId, 100);
		harness.session.agent.state.messages = harness.session.sessionManager.buildSessionContext().messages;

		expect(harness.session.messages.filter((m) => m.role !== "system").map((m) => m.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
		]);

		// The compaction boundary is a deletable unit: deleting it un-compacts.
		const units = harness.session.getDeletableUnits();
		expect(units.some((unit) => unit.entry.type === "compaction")).toBe(true);
		const deleted = harness.session.softDeleteLastMessages(3);
		expect(deleted.map((unit) => unit.entry.type)).toEqual(["message", "message", "compaction"]);
		expect(visibleTexts(harness)).toEqual(["old question", "old answer"]);
	});

	it("shred removes the tool result, then the tool call, then the message permanently", async () => {
		const harness = await toolCallHarness();

		expect(harness.session.shredLastMessages(1)).toHaveLength(1); // tool result
		expect(visibleTexts(harness)).toEqual(["question", "let me read"]);
		expect(harness.session.shredLastMessages(1)).toHaveLength(1); // tool call
		expect(lastAssistantMessage(harness).content.some((b) => b.type === "toolCall")).toBe(false);
		expect(harness.session.shredLastMessages(1)).toHaveLength(1); // the message
		expect(visibleTexts(harness)).toEqual(["question"]);

		// Nothing left to restore.
		expect(harness.session.restoreDeletedMessages(3)).toHaveLength(0);
		expect(harness.sessionManager.getDeletedUnits()).toHaveLength(0);
	});
});

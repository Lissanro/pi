import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { MessageEditApplyError } from "../../src/core/message-edit.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("AgentSession message edit application reports", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("reports only the unapplied block after an earlier block created a swipe", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("original")]);
		await harness.session.prompt("question");

		const applied = '<pi_edit id="0" role="assistant">edited</pi_edit>';
		const unapplied = '<pi_swipe timestamp="stale" role="assistant">other</pi_swipe>';
		let failure: MessageEditApplyError | undefined;
		try {
			harness.session.applyMessageEdits(`${applied}\n${unapplied}`);
		} catch (error: unknown) {
			expect(error).toBeInstanceOf(MessageEditApplyError);
			failure = error as MessageEditApplyError;
		}

		expect(failure?.unappliedText).toBe(unapplied);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("edited");
		expect(harness.session.getSwipeGroup()?.versions.map((entry) => getMessageText(entry.message))).toEqual([
			"original",
			"edited",
		]);
	});

	it("reports every block when target validation fails before any mutation", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("original")]);
		await harness.session.prompt("question");
		const before = harness.session.messages.map(getMessageText);
		const first = '<pi_edit id="1" role="user">edited question</pi_edit>';
		const second = '<pi_edit id="5" role="user">invalid target</pi_edit>';
		let failure: MessageEditApplyError | undefined;
		try {
			harness.session.applyMessageEdits(`${first}\n${second}`);
		} catch (error: unknown) {
			expect(error).toBeInstanceOf(MessageEditApplyError);
			failure = error as MessageEditApplyError;
		}

		expect(failure?.unappliedText).toBe(`${first}\n${second}`);
		expect(harness.session.messages.map(getMessageText)).toEqual(before);
	});
});

import { describe, expect, it, vi } from "vitest";
import { MessageEditApplyError } from "../src/core/message-edit.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

interface EditResult {
	edited: number;
	added: number;
	versioned: number;
	swiped: number;
	unchanged?: number;
}

interface MessageEditContext {
	session: {
		applyMessageEdits: (text: string) => EditResult;
		isStreaming: boolean;
		isCompacting: boolean;
	};
	editor: {
		setText: (text: string) => void;
	};
	defaultEditor: {
		onSubmit?: (text: string) => Promise<void>;
	};
	chatContainer: { clear: () => void };
	renderInitialMessages: () => void;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
}

const prototype = InteractiveMode.prototype as unknown as {
	handleApplyMessageEdits(this: MessageEditContext, text: string): Promise<void>;
	setupEditorSubmitHandler(this: MessageEditContext): void;
};

function createContext(applyMessageEdits: (text: string) => EditResult): MessageEditContext {
	return {
		session: { applyMessageEdits: vi.fn(applyMessageEdits), isStreaming: false, isCompacting: false },
		editor: {
			setText: vi.fn(),
		},
		defaultEditor: {},
		chatContainer: { clear: vi.fn() },
		renderInitialMessages: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
	};
}

describe("InteractiveMode message edit drafts", () => {
	it("restores the submitted edit block when its target id is invalid", async () => {
		const text = '<pi_edit id="5" role="user">replacement</pi_edit>';
		const context = createContext(() => {
			throw new Error("No message to edit at id=5");
		});

		await prototype.handleApplyMessageEdits.call(context, text);

		expect(context.editor.setText).toHaveBeenCalledWith(text);
		expect(context.showError).toHaveBeenCalledWith("No message to edit at id=5");
	});

	it("restores the submitted edit block when parsing finds no applicable edits", async () => {
		const text = '<pi_edit id="0" role="user">replacement</pi_edit>';
		const context = createContext(() => ({ edited: 0, added: 0, versioned: 0, swiped: 0 }));

		await prototype.handleApplyMessageEdits.call(context, text);

		expect(context.editor.setText).toHaveBeenCalledWith(text);
		expect(context.showStatus).toHaveBeenCalledWith("No edits to apply");
	});

	it("keeps only the blocks that did not apply after a partial failure", async () => {
		const applied = '<pi_edit id="0" role="assistant">replacement</pi_edit>';
		const unapplied = '<pi_swipe timestamp="stale" role="assistant">replacement</pi_swipe>';
		const context = createContext(() => {
			throw new MessageEditApplyError(new Error("stale swipe"), unapplied, true);
		});

		await prototype.handleApplyMessageEdits.call(context, `${applied}\n${unapplied}`);

		expect(context.editor.setText).toHaveBeenCalledWith(unapplied);
		expect(context.showError).toHaveBeenCalledWith("stale swipe");
		expect(context.chatContainer.clear).toHaveBeenCalled();
		expect(context.renderInitialMessages).toHaveBeenCalled();
	});

	it("clears the draft for a successfully consumed unchanged edit", async () => {
		const text = '<pi_edit id="0" role="assistant">same</pi_edit>';
		const context = createContext(() => ({ edited: 0, added: 0, versioned: 0, swiped: 0, unchanged: 1 }));

		await prototype.handleApplyMessageEdits.call(context, text);

		expect(context.editor.setText).toHaveBeenCalledWith("");
		expect(context.showStatus).toHaveBeenCalledWith("unchanged 1 message");
		expect(context.showError).not.toHaveBeenCalled();
	});

	it("clears the draft after a successful edit", async () => {
		const text = '<pi_edit id="1" role="user">replacement</pi_edit>';
		const context = createContext(() => ({ edited: 1, added: 0, versioned: 0, swiped: 0 }));

		await prototype.handleApplyMessageEdits.call(context, text);

		expect(context.editor.setText).toHaveBeenCalledWith("");
		expect(context.chatContainer.clear).toHaveBeenCalled();
	});

	it("restores an edit rejected while streaming", async () => {
		const text = '<pi_edit id="1" role="user">replacement</pi_edit>';
		const context = createContext(() => ({ edited: 1, added: 0, versioned: 0, swiped: 0 }));
		context.session.isStreaming = true;
		prototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit!(text);

		expect(context.editor.setText).toHaveBeenCalledWith(text);
		expect(context.session.applyMessageEdits).not.toHaveBeenCalledWith(text);
	});

	it("restores an edit rejected while compacting", async () => {
		const text = '<pi_edit id="1" role="user">replacement</pi_edit>';
		const context = createContext(() => ({ edited: 1, added: 0, versioned: 0, swiped: 0 }));
		context.session.isCompacting = true;
		prototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit!(text);

		expect(context.editor.setText).toHaveBeenCalledWith(text);
		expect(context.session.applyMessageEdits).not.toHaveBeenCalledWith(text);
	});
});

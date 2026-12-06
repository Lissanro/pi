import { describe, expect, it } from "vitest";
import { parseMessageEditsAndSwipes } from "../../src/core/message-edit.ts";

function expectSingleUserEdit(text: string, expectedContent: string): void {
	const parsed = parseMessageEditsAndSwipes(text);
	expect(parsed.swipes).toEqual([]);
	expect(parsed.edits).toHaveLength(1);
	expect(parsed.edits[0]).toMatchObject({
		id: 0,
		role: "user",
		content: [{ type: "text", text: expectedContent }],
	});
}

describe("message edit literal tag-like text", () => {
	it("does not let a pipe after a less-than sign consume the real closing tag", () => {
		const content = 'Before "<|" after';
		expectSingleUserEdit(`<pi_edit id="0" role="user">${content}</pi_edit>`, content);
	});

	it("keeps unknown pi-prefixed tags as literal text", () => {
		const content = "Before <pi_fake> after";
		expectSingleUserEdit(`<pi_edit id="0" role="user">${content}</pi_edit>`, content);
	});

	it("does not let an unterminated pseudo-tag consume the real closing tag", () => {
		const content = "Before <not-a-tag after";
		expectSingleUserEdit(`<pi_edit id="0" role="user">${content}</pi_edit>`, content);
	});

	it("keeps a stray closing edit tag followed by ordinary text as content", () => {
		const content = "Before </pi_edit> after";
		expectSingleUserEdit(`<pi_edit id="0" role="user">${content}</pi_edit>`, content);
	});

	it("keeps an invalid pi_content closing tag as literal text", () => {
		const parsed = parseMessageEditsAndSwipes(
			'<pi_edit id="0" role="assistant"><pi_content>answer </pi_content>literal</pi_edit>',
		);
		expect(parsed.edits).toHaveLength(1);
		expect(parsed.edits[0].content).toEqual([{ type: "text", text: "answer </pi_content>literal" }]);
	});

	it("keeps reasoning raw when its only closing is invalid before pi_content", () => {
		const parsed = parseMessageEditsAndSwipes(
			'<pi_edit id="0" role="assistant"><pi_reasoning_content signature="reasoning_content">think </pi_reasoning_content>literal<pi_content>answer</pi_content></pi_edit>',
		);
		expect(parsed.edits).toHaveLength(1);
		expect(parsed.edits[0].content).toEqual([
			{
				type: "text",
				text: '<pi_reasoning_content signature="reasoning_content">think </pi_reasoning_content>literal<pi_content>answer</pi_content>',
			},
		]);
	});

	it("keeps an unterminated structured tool block as literal text", () => {
		const body = '<pi_content>answer</pi_content><pi_tool_call id="c1" name="read">{}</pi_tool_call>literal';
		const parsed = parseMessageEditsAndSwipes(`<pi_edit id="0" role="assistant">${body}</pi_edit>`);
		expect(parsed.edits).toHaveLength(1);
		expect(parsed.edits[0].content).toEqual([{ type: "text", text: body }]);
	});

	it("keeps a stray tool-result closing tag inside result text", () => {
		const parsed = parseMessageEditsAndSwipes(
			'<pi_edit id="0" role="assistant"><pi_tool_call id="c1" name="read">{}</pi_tool_call><pi_tool_result id="c1">before </pi_tool_result> literal</pi_tool_result></pi_edit>',
		);
		expect(parsed.edits[0].toolResults).toEqual([
			{ id: "c1", content: [{ type: "text", text: "before </pi_tool_result> literal" }], isError: false },
		]);
	});

	it("keeps an unterminated structured image block as literal text", () => {
		const body = '<pi_content>look</pi_content><pi_image mimeType="image/png">abc</pi_image>literal';
		const parsed = parseMessageEditsAndSwipes(`<pi_edit id="0" role="user">${body}</pi_edit>`);
		expect(parsed.edits[0].content).toEqual([{ type: "text", text: body }]);
	});

	it("keeps a stray image closing tag inside image data", () => {
		const parsed = parseMessageEditsAndSwipes(
			'<pi_edit id="0" role="user">look<pi_image mimeType="image/png">abc </pi_image> literal</pi_image></pi_edit>',
		);
		expect(parsed.edits[0].content).toEqual([
			{ type: "text", text: "look" },
			{ type: "image", data: "abc </pi_image> literal", mimeType: "image/png" },
		]);
	});

	it("keeps a stray opening edit tag inside the content", () => {
		const content = 'Before <pi_edit id="9" role="user"> after';
		expectSingleUserEdit(`<pi_edit id="0" role="user">${content}</pi_edit>`, content);
	});
});

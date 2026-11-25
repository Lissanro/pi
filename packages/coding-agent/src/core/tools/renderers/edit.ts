/**
 * Presentation for the edit tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `edit.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Box, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { renderDiff } from "../../../modes/interactive/components/diff.ts";
import { keyHint } from "../../../modes/interactive/components/keybinding-hints.ts";
import {
	isMessageBackground,
	isMessageSeparator,
	type Theme,
	type ThemeColor,
} from "../../../modes/interactive/theme/theme.ts";
import type { ToolDefinition } from "../../extensions/types.ts";
import type { EditToolDetails } from "../edit.ts";
import { computeEditsDiff, type Edit, type EditDiffError, type EditDiffResult } from "../edit-diff.ts";
import { normalizeDisplayText, renderToolPath, replaceTabs, str } from "../render-utils.ts";

type EditPreview = EditDiffResult | EditDiffError;
export type EditRenderState = {
	callComponent?: EditCallRenderComponent;
};
type RenderableEditArgs = {
	path?: string;
	file_path?: string;
	edits?: Edit[];
	oldText?: string;
	newText?: string;
};
type EditToolResultLike = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: EditToolDetails;
};
type EditCallRenderComponent = Box & {
	preview?: EditPreview;
	previewArgsKey?: string;
	previewPending?: boolean;
	settledError?: boolean;
};
function createEditCallRenderComponent(): EditCallRenderComponent {
	return Object.assign(new Box(1, 1, (text: string) => text), {
		preview: undefined as EditPreview | undefined,
		previewArgsKey: undefined as string | undefined,
		previewPending: false,
		settledError: false,
	});
}
function getEditCallRenderComponent(state: EditRenderState, lastComponent: unknown): EditCallRenderComponent {
	if (lastComponent instanceof Box) {
		const component = lastComponent as EditCallRenderComponent;
		state.callComponent = component;
		return component;
	}
	if (state.callComponent) {
		return state.callComponent;
	}
	const component = createEditCallRenderComponent();
	state.callComponent = component;
	return component;
}
function getRenderablePreviewInput(args: RenderableEditArgs | undefined): { path: string; edits: Edit[] } | null {
	if (!args) {
		return null;
	}

	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (!path) {
		return null;
	}

	if (
		Array.isArray(args.edits) &&
		args.edits.length > 0 &&
		args.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit?.newText === "string")
	) {
		return { path, edits: args.edits };
	}

	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
	}

	return null;
}
function formatEditCall(args: RenderableEditArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("edit"))} ${pathDisplay}`;
}

/** Lines shown per streamed old/new text while the call is still streaming; expanded shows all. */
const EDIT_STREAMING_PREVIEW_LINES = 10;

/**
 * The edits as far as they have streamed: partial arguments can cut off anywhere, so an edit
 * enters the preview once either of its texts has started streaming, the other shown as empty.
 */
function getStreamingEdits(args: RenderableEditArgs | undefined): Array<{ oldText: string; newText: string }> {
	if (!args) {
		return [];
	}
	const streamable: Array<{ oldText: string; newText: string }> = [];
	if (Array.isArray(args.edits)) {
		for (const edit of args.edits as Array<{ oldText?: unknown; newText?: unknown }>) {
			if (typeof edit?.oldText !== "string" && typeof edit?.newText !== "string") continue;
			streamable.push({
				oldText: typeof edit.oldText === "string" ? edit.oldText : "",
				newText: typeof edit.newText === "string" ? edit.newText : "",
			});
		}
	}
	if (streamable.length === 0 && typeof args.oldText === "string") {
		return [{ oldText: args.oldText, newText: typeof args.newText === "string" ? args.newText : "" }];
	}
	return streamable;
}

/**
 * One streamed side rendered like the final diff's own lines: the old text in
 * the diff-removed color behind "-", the new text in the diff-added color
 * behind "+". Line numbers stay off while streaming: positions are not final
 * until the diff against the file is computed.
 */
function formatStreamedSide(text: string, prefix: string, color: ThemeColor, expanded: boolean, theme: Theme): string {
	const lines = text.length === 0 ? [] : replaceTabs(normalizeDisplayText(text)).split("\n");
	const displayLines = expanded ? lines : lines.slice(0, EDIT_STREAMING_PREVIEW_LINES);
	if (displayLines.length === 0) {
		return "";
	}
	let out = displayLines.map((line) => theme.fg(color, prefix + line)).join("\n");
	const remaining = lines.length - displayLines.length;
	if (remaining > 0) {
		out += theme.fg("muted", `\n... (${remaining} more lines, ${keyHint("app.tools.expand", "to expand")})`);
	}
	return out;
}

/** The streamed old/new texts, shown while the call is streaming so the content being typed stays inspectable. */
function formatStreamingPreview(
	args: RenderableEditArgs | undefined,
	expanded: boolean,
	theme: Theme,
): string | undefined {
	const edits = getStreamingEdits(args);
	if (edits.length === 0) {
		return undefined;
	}
	let body = "";
	for (let index = 0; index < edits.length; index++) {
		const parts = [
			formatStreamedSide(edits[index]!.oldText, "-", "toolDiffRemoved", expanded, theme),
			formatStreamedSide(edits[index]!.newText, "+", "toolDiffAdded", expanded, theme),
		].filter((part) => part !== "");
		if (parts.length === 0) {
			continue;
		}
		if (body !== "") {
			body += `\n${theme.fg("muted", "---")}\n`;
		}
		body += parts.join("\n");
	}
	return body === "" ? undefined : body;
}
function formatEditResult(
	args: RenderableEditArgs | undefined,
	preview: EditPreview | undefined,
	result: EditToolResultLike,
	theme: Theme,
	isError: boolean,
): string | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	const previewDiff = preview && !("error" in preview) ? preview.diff : undefined;
	const previewError = preview && "error" in preview ? preview.error : undefined;
	if (isError) {
		const errorText = result.content
			.filter((c) => c.type === "text")
			.map((c) => c.text || "")
			.join("\n");
		if (!errorText || errorText === previewError) {
			return undefined;
		}
		return theme.fg("error", errorText);
	}

	const resultDiff = result.details?.diff;
	if (resultDiff && resultDiff !== previewDiff) {
		return renderDiff(resultDiff, { filePath: rawPath ?? undefined });
	}

	return undefined;
}
function getEditHeaderBg(
	preview: EditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): ((text: string) => string) | undefined {
	if (!isMessageBackground()) {
		return undefined;
	}
	return getEditHeaderBgColor(preview, settledError, theme);
}

/** The background color for the edit header, regardless of the messageBackground setting. */
function getEditHeaderBgColor(
	preview: EditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): (text: string) => string {
	if (preview) {
		if ("error" in preview) {
			return (text: string) => theme.bg("toolErrorBg", text);
		}
		return (text: string) => theme.bg("toolSuccessBg", text);
	}
	if (settledError) {
		return (text: string) => theme.bg("toolErrorBg", text);
	}
	return (text: string) => theme.bg("toolPendingBg", text);
}

/** Separator background for the first/last padding lines of the edit block. */
function getEditSeparatorBg(
	preview: EditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): ((text: string) => string) | undefined {
	if (!isMessageSeparator()) {
		return undefined;
	}
	return getEditHeaderBgColor(preview, settledError, theme);
}
function buildEditCallComponent(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	theme: Theme,
	cwd: string,
	outputPad: number,
	streamingArgs: boolean,
	expanded: boolean,
): EditCallRenderComponent {
	component.setBgFn(getEditHeaderBg(component.preview, component.settledError, theme));
	component.setSeparatorBg(getEditSeparatorBg(component.preview, component.settledError, theme));
	component.setPaddingX(outputPad);
	component.clear();
	component.addChild(new Text(formatEditCall(args, theme, cwd), 0, 0));

	if (!component.preview && streamingArgs) {
		const body = formatStreamingPreview(args, expanded, theme);
		if (body !== undefined) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(body, 0, 0));
		}
	}

	if (!component.preview) {
		return component;
	}

	const body =
		"error" in component.preview ? theme.fg("error", component.preview.error) : renderDiff(component.preview.diff);
	component.addChild(new Spacer(1));
	component.addChild(new Text(body, 0, 0));
	return component;
}
function setEditPreview(
	component: EditCallRenderComponent,
	preview: EditPreview,
	argsKey: string | undefined,
): boolean {
	const current = component.preview;
	const changed =
		current === undefined ||
		("error" in current && "error" in preview
			? current.error !== preview.error
			: "error" in current !== "error" in preview) ||
		(!("error" in current) &&
			!("error" in preview) &&
			(current.diff !== preview.diff || current.firstChangedLine !== preview.firstChangedLine));
	component.preview = preview;
	component.previewArgsKey = argsKey;
	component.previewPending = false;
	return changed;
}

export const editRenderers: Pick<ToolDefinition<any, any>, "renderCall" | "renderResult"> = {
	renderCall(args, theme, context) {
		const component = getEditCallRenderComponent(context.state, context.lastComponent);
		const previewInput = getRenderablePreviewInput(args as RenderableEditArgs | undefined);
		const argsKey = previewInput ? JSON.stringify({ path: previewInput.path, edits: previewInput.edits }) : undefined;

		if (component.previewArgsKey !== argsKey) {
			component.preview = undefined;
			component.previewArgsKey = argsKey;
			component.previewPending = false;
			component.settledError = false;
		}

		if (context.argsComplete && previewInput && !component.preview && !component.previewPending) {
			component.previewPending = true;
			const requestKey = argsKey;
			void computeEditsDiff(previewInput.path, previewInput.edits, context.cwd).then((preview) => {
				if (component.previewArgsKey === requestKey) {
					setEditPreview(component, preview, requestKey);
					context.invalidate();
				}
			});
		}

		return buildEditCallComponent(
			component,
			args as RenderableEditArgs | undefined,
			theme,
			context.cwd,
			context.outputPad,
			!context.argsComplete,
			context.expanded,
		);
	},
	renderResult(result, _options, theme, context) {
		const callComponent = context.state.callComponent;
		const previewInput = getRenderablePreviewInput(context.args as RenderableEditArgs | undefined);
		const argsKey = previewInput ? JSON.stringify({ path: previewInput.path, edits: previewInput.edits }) : undefined;
		const typedResult = result as EditToolResultLike;
		const resultDiff = !context.isError ? typedResult.details?.diff : undefined;
		let changed = false;
		if (callComponent) {
			if (typeof resultDiff === "string") {
				changed =
					setEditPreview(
						callComponent,
						{ diff: resultDiff, firstChangedLine: typedResult.details?.firstChangedLine },
						argsKey,
					) || changed;
			}
			if (callComponent.settledError !== context.isError) {
				callComponent.settledError = context.isError;
				changed = true;
			}
			if (changed) {
				// Streaming-args state matches the call renderer's view: a stopped
				// call (argsComplete false) keeps its streamed-text preview after
				// the error result settles, a completed call shows only the diff.
				buildEditCallComponent(
					callComponent,
					context.args as RenderableEditArgs | undefined,
					theme,
					context.cwd,
					context.outputPad,
					!context.argsComplete,
					context.expanded,
				);
			}
		}

		const output = formatEditResult(
			context.args as RenderableEditArgs | undefined,
			callComponent?.preview,
			typedResult,
			theme,
			context.isError,
		);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		if (!output) {
			return component;
		}
		component.addChild(new Spacer(1));
		component.addChild(new Text(output, context.outputPad, 0));
		return component;
	},
};

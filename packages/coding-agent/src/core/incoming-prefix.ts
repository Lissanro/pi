/**
 * Weighted sampling and recording of incoming-message prefix items.
 *
 * The `incomingMessagePrefixes` setting holds variant items per message class.
 * One item per class is sampled per event: "user" items prefix incoming user
 * message text, "assistant" items prefill a partial assistant reasoning block
 * after the incoming user message. Weights normalize within each class, so two
 * items with 1.0 and 1.0 each win half the time. An item with null probability
 * never wins (disabled, kept around); a sampled item with null or empty prefix
 * wins but contributes nothing.
 *
 * Applied prefixes are recorded deterministically: the user-class text rides
 * on the message (`UserMessage.incomingPrefix`) so session replay renders
 * byte-identically, and the assistant-class text of a run is persisted as a
 * `custom` session entry (`INCOMING_PREFIX_CUSTOM_TYPE`) that never enters
 * LLM context.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { IncomingMessagePrefixItem } from "./settings-schema.ts";

/** customType of the session entry recording a run's assistant-class prefill. */
export const INCOMING_PREFIX_CUSTOM_TYPE = "incoming-prefix";

export type IncomingMessagePrefixClass = IncomingMessagePrefixItem["class"];

/**
 * Samples one item of `className` by normalized weight. Returns undefined when
 * no enabled item exists or no item carries positive weight.
 *
 * Settings files are JSON parsed without schema validation, so the item shape
 * is checked here rather than trusted from the types.
 */
export function sampleIncomingPrefixItem(
	items: IncomingMessagePrefixItem[] | undefined,
	className: IncomingMessagePrefixClass,
): IncomingMessagePrefixItem | undefined {
	let total = 0;
	const candidates: Array<{ item: IncomingMessagePrefixItem; weight: number }> = [];
	for (const item of items ?? []) {
		if (item?.class !== className) continue;
		const weight = item.probability;
		if (typeof weight !== "number" || !(weight > 0)) continue;
		total += weight;
		candidates.push({ item, weight });
	}
	if (candidates.length === 0) return undefined;
	let roll = Math.random() * total;
	for (const candidate of candidates) {
		roll -= candidate.weight;
		if (roll < 0) return candidate.item;
	}
	return candidates[candidates.length - 1]?.item;
}

/** Prefix text of a sampled item, or undefined when the item contributes nothing (null/empty prefix). */
export function incomingPrefixText(item: IncomingMessagePrefixItem | undefined): string | undefined {
	const text = item?.prefix;
	return typeof text === "string" && text.length > 0 ? text : undefined;
}

/**
 * Text of a recorded assistant-class prefix entry, or undefined when the entry
 * is malformed. Session files are JSON parsed without schema validation, so the
 * shape is checked at the read boundary.
 */
export function incomingPrefixRecordText(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const text = (data as Record<string, unknown>).text;
	return typeof text === "string" && text.length > 0 ? text : undefined;
}

/**
 * Applies each user message's recorded `incomingPrefix` to its text blocks at
 * LLM conversion time. The prefix was sampled and attached to the message when
 * it was created, so conversion is deterministic: the same session always
 * renders the same prompts, across turns and across resume. Stored messages
 * stay clean for UI rendering; the returned messages are conversion-time
 * copies. Messages without a recorded prefix pass through unchanged.
 */
export function applyIncomingPrefixes(messages: AgentMessage[]): AgentMessage[] {
	return messages.map((msg): AgentMessage => {
		if (msg.role !== "user") return msg;
		const prefix = msg.incomingPrefix;
		if (typeof prefix !== "string" || prefix.length === 0) return msg;
		if (!Array.isArray(msg.content)) return msg;
		const newContent = msg.content.map((c) =>
			c.type === "text" ? { type: "text" as const, text: prefix + c.text } : c,
		);
		return { ...msg, content: newContent };
	});
}

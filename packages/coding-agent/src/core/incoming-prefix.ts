/**
 * Weighted sampling of incoming-message prefix items.
 *
 * The `incomingMessagePrefixes` setting holds variant items per message class.
 * One item per class is sampled per event: "user" items prefix incoming user
 * message text, "assistant" items prefill a partial assistant reasoning block
 * after the incoming user message. Weights normalize within each class, so two
 * items with 1.0 and 1.0 each win half the time. An item with null probability
 * never wins (disabled, kept around); a sampled item with null or empty prefix
 * wins but contributes nothing.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { IncomingMessagePrefixItem } from "./settings-schema.ts";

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
 * Per-session applier of the sampled user-class prefix to the messages of a
 * request conversion. The prefix renders into every historical user message,
 * so the item is sampled once per applier: a per-request re-sample would
 * rewrite the rendered history and invalidate the prompt cache from the top.
 * (Assistant-class items are sampled per run instead; their prefill occupies
 * the trailing position, which the incremental cache never extends past.)
 */
export function createUserPrefixApplier(
	getItems: () => IncomingMessagePrefixItem[] | undefined,
): (messages: AgentMessage[]) => AgentMessage[] {
	let sampled = false;
	let prefix: string | undefined;
	const prefixOnce = (): string | undefined => {
		if (!sampled) {
			sampled = true;
			prefix = incomingPrefixText(sampleIncomingPrefixItem(getItems(), "user"));
		}
		return prefix;
	};
	return (messages) => {
		const framePrefix = prefixOnce();
		if (framePrefix === undefined) return messages;
		return messages.map((msg): AgentMessage => {
			if (msg.role === "user" && Array.isArray(msg.content)) {
				const newContent = msg.content.map((c) =>
					c.type === "text" ? { type: "text" as const, text: framePrefix + c.text } : c,
				);
				return { ...msg, content: newContent };
			}
			return msg;
		});
	};
}

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getSystemMessageText,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { describe, expect, test } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	buildSystemPromptSections,
	buildSystemPromptState,
	diffSystemPromptSections,
} from "../src/core/system-prompt.ts";
import type { ExtensionFactory } from "../src/index.ts";
import { createHarness } from "./suite/harness.ts";
import { createTestResourceLoader } from "./utilities.ts";

/** A resource loader whose append prompt a test mutates in place, standing in for edited files. */
function controllableAppendLoader(): {
	loader: ReturnType<typeof createTestResourceLoader>;
	setAppend: (text: string | undefined) => void;
} {
	const stub = createTestResourceLoader();
	let append: string | undefined;
	return {
		loader: {
			...stub,
			getAppendSystemPrompt: () => (append === undefined ? [] : [append]),
		},
		setAppend: (text) => {
			append = text;
		},
	};
}

/** Rewrite every entry of a session JSONL file in place, as an older binary would have saved it. */
function rewriteSessionFile(
	file: string,
	transform: (entry: {
		type: string;
		message?: { role: string; sections?: Record<string, string>; toolsAdded?: unknown };
		sections?: Record<string, string>;
		systemPrompt?: string;
		options?: { model?: { name?: string; template?: string | false; modelSection?: string | false } };
	}) => unknown,
): void {
	const lines = readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.stringify(transform(JSON.parse(line))))
		.join("\n");
	writeFileSync(file, `${lines}\n`);
}

describe("system prompt updates", () => {
	test("declares the prompt and tools once and reuses them across resume", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			await harness.session.prompt("two");
			const systemEntries = harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && entry.message.role === "system");
			expect(systemEntries).toHaveLength(1);
			expect(harness.session.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
				"assistant",
				"user",
				"assistant",
			]);
			const head = harness.session.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			expect(head.content).toBe("");
			expect(Object.keys(head.sections ?? {})).toEqual(["preamble", "tools", "rules", "docs", "model", "cwd"]);
			expect(head.toolsAdded?.map((tool) => tool.name)).toEqual(["read", "bash", "edit", "write"]);
			expect(getSystemMessageText(head)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("names the request's model and patches only that section after a model switch", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One" },
				{ id: "faux-2", name: "Two" },
			],
		});
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses(
				["first", "second"].map((text) => (providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage(text);
				}),
			);
			const { provider } = harness.getModel("faux-1")!;
			await harness.session.prompt("one");
			const head = requests[0]?.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			expect(head.sections?.model).toBe(`<model>\nRunning model One (id: faux-1, provider: ${provider}).\n</model>`);

			await harness.session.setModel(harness.getModel("faux-2")!);
			expect(harness.session.systemPrompt).toContain("Running model Two (id: faux-2");
			await harness.session.prompt("two");
			const update = requests[1]?.messages.filter((message) => message.role === "system").at(-1);
			expect(update?.sections).toEqual({
				model: `<model>\nRunning model Two (id: faux-2, provider: ${provider}).\n</model>`,
			});
			expect(getCurrentSystemPrompt(harness.session.messages)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("before_agent_start sees the model of the request after a model switch", async () => {
		const seen: { prompt: string; options: string | undefined; ctx: string }[] = [];
		const extension: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", (event, ctx) => {
				seen.push({
					prompt: event.systemPrompt,
					options: event.systemPromptOptions.model?.id,
					ctx: ctx.getSystemPrompt(),
				});
				// Extensions that extend the prompt send the text they were given.
				return { systemPrompt: `${event.systemPrompt}\nextended` };
			});
		};
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One" },
				{ id: "faux-2", name: "Two" },
			],
			extensionFactories: [extension],
		});
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("ok");
				},
			]);
			await harness.session.setModel(harness.getModel("faux-2")!);
			await harness.session.prompt("which model?");
			const named = "Running model Two (id: faux-2";
			expect(seen[0]?.prompt).toContain(named);
			expect(seen[0]?.options).toBe("faux-2");
			expect(seen[0]?.ctx).toContain(named);
			const head = requests[0]?.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			expect(head.content).toContain(named);
			expect(head.content).not.toContain("model One");
		} finally {
			harness.cleanup();
		}
	});

	// #11495
	test("does not patch the prompt when the active tools are only reordered", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			const before = harness.session.getActiveToolNames();
			harness.session.setActiveToolsByName([...before].reverse());
			expect(harness.session.getActiveToolNames()).toEqual(before);
			await harness.session.prompt("two");
			const systemMessages = harness.session.messages.filter((message) => message.role === "system");
			expect(systemMessages).toHaveLength(1);
		} finally {
			harness.cleanup();
		}
	});

	test("opens a transcript without a system message and declares the prompt on the first request", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-system-prompt-migration-"));
		try {
			const sessionManager = SessionManager.inMemory(tempDir);
			sessionManager.appendMessage({ role: "user", content: "existing", timestamp: 1 });
			const created = await createAgentSession({
				cwd: tempDir,
				agentDir: join(tempDir, "agent"),
				model: getModel("anthropic", "claude-sonnet-4-6")!,
				settingsManager: SettingsManager.inMemory(),
				sessionManager,
				noTools: "all",
			});
			try {
				// Nothing is synthesized or persisted until a request needs it.
				expect(created.session.messages.map((message) => message.role)).toEqual(["user"]);
				expect(sessionManager.buildSessionContext().messages.map((message) => message.role)).toEqual(["user"]);
				expect(getCurrentSystemMessage(created.session.messages)).toBeUndefined();
			} finally {
				created.session.dispose();
			}
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("diffs sections into a patch", () => {
		const previous = buildSystemPromptSections({ cwd: "/tmp", sections: { plan_mode: "Plan only." } });
		const current = buildSystemPromptSections({ cwd: "/tmp", sections: { plan_mode: "Implementation allowed." } });
		expect(diffSystemPromptSections(previous, current)).toEqual({
			plan_mode: "<plan_mode>\nImplementation allowed.\n</plan_mode>",
		});
		expect(diffSystemPromptSections(previous, previous)).toBeUndefined();
		expect(diffSystemPromptSections(previous, buildSystemPromptSections({ cwd: "/tmp" }))).toEqual({
			plan_mode: null,
		});
	});

	test("keeps the preamble untagged and replaces it like any section", () => {
		const previous = buildSystemPromptSections({ customPrompt: "You are A.", cwd: "/tmp" });
		const current = buildSystemPromptSections({ customPrompt: "You are B.", cwd: "/tmp" });
		expect(previous.preamble).toBe("You are A.");
		expect(diffSystemPromptSections(previous, current)).toEqual({ preamble: "You are B." });

		expect(buildSystemPromptState({ forceSystemPrompt: "Exact prompt.", cwd: "/tmp" })).toEqual({
			content: "Exact prompt.",
		});
		expect(buildSystemPromptState({ cwd: "/tmp" })).toEqual({
			content: "",
			sections: buildSystemPromptSections({ cwd: "/tmp" }),
		});
		expect(() => buildSystemPromptSections({ cwd: "/tmp", sections: { preamble: "x" } })).toThrow(
			"Invalid system prompt section name",
		);
	});

	test("a forced prompt is sent as the leading prompt for the run and never recorded", async () => {
		let turn = 0;
		const extension: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", (event) => {
				if (++turn === 3) event.systemPromptOptions.sections.plan_mode = "Plan only.";
				return turn === 2 || turn === 3 ? { systemPrompt: "Exact prompt." } : undefined;
			});
		};
		const harness = await createHarness({ extensionFactories: [extension] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses(
				["one", "two", "three", "four"].map((text) => (providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage(text);
				}),
			);
			for (const text of ["one", "two", "three", "four"]) await harness.session.prompt(text);
			const systemMessages = requests.map((request) =>
				request.messages.filter((message) => message.role === "system"),
			);
			// Forced turns collapse to one leading message; the unforced fourth turn passes the
			// recorded head and both plan_mode patches through.
			expect(systemMessages.map((messages) => messages.length)).toEqual([1, 1, 1, 3]);

			const forced = systemMessages[1]?.at(-1);
			expect(forced).toEqual({
				role: "system",
				content: "Exact prompt.",
				toolsAdded: systemMessages[0]?.[0]?.toolsAdded,
				timestamp: systemMessages[0]?.[0]?.timestamp,
			});
			expect(systemMessages[2]?.at(-1)).toEqual(forced);
			expect(getCurrentSystemPrompt(requests[2]!.messages)).toBe("Exact prompt.");
			expect(requests[2]!.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
				"assistant",
				"user",
				"assistant",
				"user",
			]);

			// The transcript only records the structured sections, never the forced text.
			const recorded = harness.session.messages.flatMap((message) =>
				message.role === "system" ? [message.sections] : [],
			);
			expect(recorded).toEqual([
				systemMessages[0]?.[0]?.sections,
				{ plan_mode: "<plan_mode>\nPlan only.\n</plan_mode>" },
				{ plan_mode: null },
			]);
			expect(getCurrentSystemPrompt(harness.session.messages)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("setActiveTools emits prompt sections and tool changes before the next request", async () => {
		const extension: ExtensionFactory = (pi) => {
			for (const name of ["first", "second"]) {
				pi.registerTool({
					name,
					label: name,
					description: `${name} description`,
					promptSnippet: `${name} prompt snippet`,
					promptGuidelines: [`Use ${name} carefully.`],
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
				});
			}
		};
		const harness = await createHarness({ extensionFactories: [extension], initialActiveToolNames: ["first"] });
		try {
			// Faux response callbacks swallow thrown assertions, so capture and assert afterwards.
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("first");
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage([fauxToolCall("first", {})], { stopReason: "toolUse" });
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("second");
				},
			]);
			await harness.session.prompt("first");
			harness.session.setActiveToolsByName(["second"]);
			await harness.session.prompt("second");
			expect(requests).toHaveLength(3);

			expect(Object.keys(requests[0] ?? {})).toEqual(["messages"]);
			const initial = requests[0]?.messages[0];
			if (initial?.role !== "system") throw new Error("expected initial system message");
			expect(initial.toolsAdded?.map((value) => value.name)).toEqual(["first", "second"]);
			expect(initial.sections?.tools).toContain("first prompt snippet");

			const update = requests[1]?.messages.filter((message) => message.role === "system").at(-1);
			expect(update).toEqual({
				role: "system",
				content: "",
				sections: { tools: expect.stringContaining("second prompt snippet"), rules: expect.any(String) },
				toolsRemoved: [{ name: "first" }],
				timestamp: expect.any(Number),
			});
			expect(update?.sections?.tools).not.toContain("first prompt snippet");
			expect(update?.sections?.rules).not.toContain("Use first carefully.");

			const result = requests[2]?.messages.filter((message) => message.role === "toolResult").at(-1);
			expect(result).toMatchObject({ role: "toolResult", toolName: "first", isError: true });

			const current = getCurrentSystemMessage(harness.session.messages);
			expect(current?.toolsAdded?.map((value) => value.name)).toEqual(["second"]);
			expect(getSystemMessageText(current!)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("setActiveTools in before_agent_start controls the same request", async () => {
		const extension: ExtensionFactory = (pi) => {
			for (const name of ["first", "second"]) {
				pi.registerTool({
					name,
					label: name,
					description: `${name} description`,
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
				});
			}
			let turn = 0;
			pi.on("before_agent_start", () => {
				if (turn++ === 1) pi.setActiveTools(["second"]);
			});
		};
		const harness = await createHarness({ extensionFactories: [extension], initialActiveToolNames: ["first"] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("first");
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("second");
				},
			]);
			await harness.session.prompt("first");
			await harness.session.prompt("second");
			expect(requests).toHaveLength(2);
			const update = requests[1]?.messages.filter((message) => message.role === "system").at(-1);
			expect(update?.toolsRemoved).toEqual([{ name: "first" }]);
			expect(update?.toolsAdded).toBeUndefined();
			expect(harness.session.getActiveToolNames()).toEqual(["second"]);
		} finally {
			harness.cleanup();
		}
	});

	test("resume keeps the saved prompt verbatim when tool guidelines changed on disk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-prompt-restore-"));
		try {
			const sessionsDir = join(dir, "sessions");
			const extension =
				(guideline: string): ExtensionFactory =>
				(pi) => {
					pi.registerTool({
						name: "sample",
						label: "Sample",
						description: "sample description",
						promptGuidelines: [guideline],
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "sample" }], details: {} }),
					});
				};
			const first = await createHarness({
				extensionFactories: [extension("Use sample V1.")],
				sessionManager: SessionManager.create(dir, sessionsDir),
			});
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			expect(first.sessionManager.getSavedSystemPrompt()?.systemPrompt).toContain("Use sample V1.");
			first.cleanup();

			// The harness now ships different guideline text for the same tool: a silent
			// prompt change. Resuming must keep the saved prompt byte-identical so the
			// prefill cache survives.
			const second = await createHarness({
				extensionFactories: [extension("Use sample V2.")],
				sessionManager: SessionManager.open(sessionFile),
			});
			const requests: TranscriptContext[] = [];
			second.setResponses([
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("second");
				},
			]);
			await second.session.prompt("two");
			const head = getCurrentSystemMessage(requests[0]!.messages);
			expect(getSystemMessageText(head!)).toContain("Use sample V1.");
			expect(getSystemMessageText(head!)).not.toContain("Use sample V2.");
			// The snapshot was not rewritten by the resumed turn either.
			expect(second.sessionManager.getSavedSystemPrompt()?.systemPrompt).toContain("Use sample V1.");
			expect(second.sessionManager.getSavedSystemPrompt()?.systemPrompt).not.toContain("Use sample V2.");
			second.cleanup();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resume keeps the saved prompt's model-section state, including its absence", async () => {
		// A session saved by a binary that rendered no model section: neither the transcript's
		// system message nor the persisted snapshot carries one, and the resumed session must
		// keep it that way - the section sits at the prompt's end, so injecting one invalidates
		// every cached token after it.
		const dir = mkdtempSync(join(tmpdir(), "pi-model-section-absence-"));
		try {
			const first = await createHarness({ sessionManager: SessionManager.create(dir, join(dir, "sessions")) });
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			expect(first.session.systemPrompt).toContain("<model>");
			first.cleanup();

			// Age the save to a pre-model-section binary: drop the section from the system
			// message, the snapshot's sections, its captured options, and the snapshot text.
			rewriteSessionFile(sessionFile, (entry) => {
				if (entry.type === "message" && entry.message?.role === "system" && entry.message.sections) {
					const { model: _model, ...sections } = entry.message.sections;
					entry.message.sections = sections;
				}
				if (entry.type === "system_prompt" && entry.sections && entry.options?.model) {
					const { model: _sectionModel, ...sections } = entry.sections;
					entry.sections = sections;
					entry.systemPrompt = entry.systemPrompt?.replace(/\n*<model>[\s\S]*?<\/model>/, "");
					entry.options.model.modelSection = false;
				}
				return entry;
			});

			const second = await createHarness({ sessionManager: SessionManager.open(sessionFile) });
			try {
				const requests: TranscriptContext[] = [];
				second.setResponses([
					(providerContext) => {
						requests.push(providerContext);
						return fauxAssistantMessage("second");
					},
				]);
				await second.session.prompt("two");
				// The replayed system messages still resolve to a prompt without a model section:
				// none was injected on resume. (A resume also carries the tool-declaration system
				// message the loop inserts for replay; the merged view is what the model sees.)
				expect(getCurrentSystemMessage(requests[0]!.messages)!.sections?.model).toBeUndefined();
				expect(second.session.systemPrompt).not.toContain("<model>");
				// The snapshot was not rewritten with a model section either.
				expect(second.sessionManager.getSavedSystemPrompt()?.sections?.model).toBeUndefined();
			} finally {
				second.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resume pins the saved model section text verbatim", async () => {
		// A session saved by a binary whose model section rendered differently: while the model
		// identity (verifyModel) is unchanged, the saved text is the truth the resumed session
		// reproduces - renderer changes and models.json overrides for new sessions never
		// rewrite existing session caches.
		const dir = mkdtempSync(join(tmpdir(), "pi-model-section-pin-"));
		try {
			const first = await createHarness({ sessionManager: SessionManager.create(dir, join(dir, "sessions")) });
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			const legacySection = "<model>\nYou are powered by the model One (id: faux-1).\n</model>";
			first.cleanup();

			// Age the save to a binary that spelled the section differently.
			rewriteSessionFile(sessionFile, (entry) => {
				if (entry.type === "message" && entry.message?.role === "system" && entry.message.sections) {
					entry.message.sections.model = legacySection;
				}
				if (entry.type === "system_prompt" && entry.sections && entry.systemPrompt && entry.options?.model) {
					entry.sections.model = legacySection;
					entry.systemPrompt = entry.systemPrompt.replace(/<model>[\s\S]*?<\/model>/, legacySection);
					entry.options.model.modelSection = "You are powered by the model One (id: faux-1).";
				}
				return entry;
			});

			const second = await createHarness({ sessionManager: SessionManager.open(sessionFile) });
			try {
				const requests: TranscriptContext[] = [];
				second.setResponses([
					(providerContext) => {
						requests.push(providerContext);
						return fauxAssistantMessage("second");
					},
				]);
				await second.session.prompt("two");
				// The saved text survives byte-identical; the renderer never re-spells it.
				expect(getCurrentSystemMessage(requests[0]!.messages)!.sections?.model).toBe(legacySection);
				expect(second.session.systemPrompt).toContain("You are powered by the model One (id: faux-1)");
				expect(second.sessionManager.getSavedSystemPrompt()?.sections?.model).toBe(legacySection);
			} finally {
				second.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resume of a session without captured prompt inputs does not inject the model section", async () => {
		// A session saved by a binary that captured no prompt inputs at all rebuilds from live
		// state on resume - but the model section stays whatever the saved prompt carried. The
		// reported regression: restarting such a session injected the section at the prompt's
		// end and invalidated the whole prefill cache.
		const dir = mkdtempSync(join(tmpdir(), "pi-model-section-no-options-"));
		try {
			const first = await createHarness({ sessionManager: SessionManager.create(dir, join(dir, "sessions")) });
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			first.cleanup();

			// Age the save to the pre-capture shape: no sections, no options on the snapshot.
			rewriteSessionFile(sessionFile, (entry) => {
				if (entry.type === "system_prompt") {
					delete entry.sections;
					delete entry.options;
					entry.systemPrompt = entry.systemPrompt?.replace(/\n*<model>[\s\S]*?<\/model>/, "");
				}
				if (entry.type === "message" && entry.message?.role === "system" && entry.message.sections) {
					const { model: _model, ...sections } = entry.message.sections;
					entry.message.sections = sections;
				}
				return entry;
			});

			const second = await createHarness({ sessionManager: SessionManager.open(sessionFile) });
			try {
				const requests: TranscriptContext[] = [];
				second.setResponses([
					(providerContext) => {
						requests.push(providerContext);
						return fauxAssistantMessage("second");
					},
				]);
				await second.session.prompt("two");
				// The rebuilt prompt keeps the saved prompt's section state: no model section,
				// in the request, in the live prompt, and in whatever was re-persisted.
				expect(getCurrentSystemMessage(requests[0]!.messages)!.sections?.model).toBeUndefined();
				expect(second.session.systemPrompt).not.toContain("<model>");
				expect(second.sessionManager.getSavedSystemPrompt()?.systemPrompt).not.toContain("<model>");
			} finally {
				second.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a frozen section template survives a models.json edit, and /update adopts the new one", async () => {
		// The template is part of the prompt's frozen text: a models.json edit belongs to new
		// sessions, because rewriting a resumed session's section invalidates every cached token
		// after it. /update is the deliberate way to force the new template into a live session.
		const dir = mkdtempSync(join(tmpdir(), "pi-model-section-template-"));
		const modelsJson = (template: string) => ({
			providers: { faux: { modelOverrides: { "faux-1": { modelSection: template } } } },
		});
		try {
			const first = await createHarness({
				modelsJson: modelsJson("Alpha serves {model}."),
				sessionManager: SessionManager.create(dir, join(dir, "sessions")),
			});
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			expect(first.session.systemPrompt).toContain("<model>\nAlpha serves Faux Model.\n</model>");
			first.cleanup();

			const second = await createHarness({
				modelsJson: modelsJson("Bravo serves {model}."),
				sessionManager: SessionManager.open(sessionFile),
			});
			try {
				const requests: TranscriptContext[] = [];
				const capture = (providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage(`answer-${requests.length}`);
				};
				second.setResponses([capture]);
				await second.session.prompt("two");
				expect(getCurrentSystemMessage(requests[0]!.messages)!.sections?.model).toBe(
					"<model>\nAlpha serves Faux Model.\n</model>",
				);

				second.session.reloadSystemPromptFromFiles();
				second.setResponses([capture]);
				await second.session.prompt("three");
				expect(getCurrentSystemMessage(requests[1]!.messages)!.sections?.model).toBe(
					"<model>\nBravo serves Faux Model.\n</model>",
				);
			} finally {
				second.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("/update model adopts only the new model template and keeps every other saved input", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-model-only-update-"));
		const modelsJson = (template: string) => ({
			providers: { faux: { modelOverrides: { "faux-1": { modelSection: template } } } },
		});
		try {
			const first = await createHarness({
				modelsJson: modelsJson("Alpha serves {model}."),
				sessionManager: SessionManager.create(dir, join(dir, "sessions")),
			});
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			const savedBefore = first.sessionManager.getSavedSystemPrompt()!;
			first.cleanup();

			const second = await createHarness({
				modelsJson: modelsJson("Bravo serves {model}."),
				sessionManager: SessionManager.open(sessionFile),
			});
			try {
				second.session.reloadModelSectionFromFiles();
				const savedAfter = second.sessionManager.getSavedSystemPrompt()!;
				expect(savedAfter.sections?.model).toBe("<model>\nBravo serves Faux Model.\n</model>");
				const beforeOther = Object.fromEntries(
					Object.entries(savedBefore.sections ?? {}).filter(([name]) => name !== "model"),
				);
				const afterOther = Object.fromEntries(
					Object.entries(savedAfter.sections ?? {}).filter(([name]) => name !== "model"),
				);
				expect(afterOther).toEqual(beforeOther);
				expect(savedAfter.options?.customPrompt).toEqual(savedBefore.options?.customPrompt);
			} finally {
				second.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resume keeps the saved section template and re-renders its values", async () => {
		// Only the template is frozen with a session: a resumed session keeps the spelling its
		// prompt was built with, while the values substituted into it follow the model the next
		// request goes to. A section saved as plain rendered text (no placeholders) therefore
		// reproduces byte-identically, and a saved template picks up the live identity.
		const dir = mkdtempSync(join(tmpdir(), "pi-model-section-values-"));
		try {
			const first = await createHarness({ sessionManager: SessionManager.create(dir, join(dir, "sessions")) });
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			const { provider } = first.getModel("faux-1")!;
			first.cleanup();

			// Age the save to a session that froze a template while models.json named the model
			// something else. The template is what survives; the values are live.
			rewriteSessionFile(sessionFile, (entry) => {
				if (entry.type === "message" && entry.message?.role === "system" && entry.message.sections) {
					entry.message.sections.model = `<model>\nServing Retired-Name via ${provider}.\n</model>`;
				}
				if (entry.type === "system_prompt" && entry.sections && entry.systemPrompt && entry.options?.model) {
					entry.sections.model = `<model>\nServing Retired-Name via ${provider}.\n</model>`;
					entry.systemPrompt = entry.systemPrompt.replace(
						/<model>[\s\S]*?<\/model>/,
						`<model>\nServing Retired-Name via ${provider}.\n</model>`,
					);
					entry.options.model.name = "Retired-Name";
					entry.options.model.template = "Serving {model} via {provider}.";
				}
				return entry;
			});

			const second = await createHarness({ sessionManager: SessionManager.open(sessionFile) });
			try {
				const requests: TranscriptContext[] = [];
				second.setResponses([
					(providerContext) => {
						requests.push(providerContext);
						return fauxAssistantMessage("second");
					},
				]);
				await second.session.prompt("two");
				// The frozen template survives; its value is the current model, not the retired name.
				const expected = `<model>\nServing Faux Model via ${provider}.\n</model>`;
				expect(getCurrentSystemMessage(requests[0]!.messages)!.sections?.model).toBe(expected);
				expect(second.session.systemPrompt).not.toContain("Retired-Name");
			} finally {
				second.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("activating a new tool on a resumed session still updates the prompt sections", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-prompt-restore-loadout-"));
		try {
			const sessionsDir = join(dir, "sessions");
			const extension =
				(guideline: string): ExtensionFactory =>
				(pi) => {
					pi.registerTool({
						name: "sample",
						label: "Sample",
						description: "sample description",
						promptGuidelines: [guideline],
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "sample" }], details: {} }),
					});
					pi.registerTool({
						name: "extra",
						label: "Extra",
						description: "extra description",
						promptGuidelines: ["EXTRA-TOOL-GUIDELINE"],
						defaultActive: false,
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "extra" }], details: {} }),
					});
				};
			const first = await createHarness({
				extensionFactories: [extension("Use sample V1.")],
				sessionManager: SessionManager.create(dir, sessionsDir),
			});
			first.setResponses([fauxAssistantMessage("first")]);
			await first.session.prompt("one");
			const sessionFile = first.sessionManager.getSessionFile()!;
			first.cleanup();

			const second = await createHarness({
				extensionFactories: [extension("Use sample V2.")],
				sessionManager: SessionManager.open(sessionFile),
			});
			const requests: TranscriptContext[] = [];
			second.setResponses([
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("second");
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("third");
				},
			]);
			await second.session.prompt("two");
			expect(getSystemMessageText(getCurrentSystemMessage(requests[0]!.messages)!)).toContain("Use sample V1.");

			// Activating the inactive tool is a manual loadout change: the new tool's
			// guidelines must appear while the captured wording of existing tools
			// stays verbatim.
			second.session.setActiveToolsByName([...second.session.getActiveToolNames(), "extra"]);
			await second.session.prompt("three");
			const updated = getSystemMessageText(getCurrentSystemMessage(requests[1]!.messages)!);
			expect(updated).toContain("EXTRA-TOOL-GUIDELINE");
			expect(updated).toContain("Use sample V1.");
			expect(updated).not.toContain("Use sample V2.");
			second.cleanup();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("keeps tool declarations stable across a session JSON round-trip", async () => {
		const executableTool: AgentTool = {
			name: "plain",
			label: "Plain",
			description: "Plain tool",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: {} }),
		};
		const harness = await createHarness({ tools: [executableTool], initialActiveToolNames: ["plain"] });
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			const head = harness.session.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			const declaration = head.toolsAdded?.[0];
			if (!declaration) throw new Error("expected tool declaration");
			expect(Object.hasOwn(declaration, "constrainedSampling")).toBe(false);
			expect(Object.hasOwn(declaration, "execute")).toBe(false);

			// Simulate a resume: the persisted JSON must replay to the same declarations.
			harness.session.agent.state.messages = JSON.parse(JSON.stringify(harness.session.messages));
			await harness.session.prompt("two");
			expect(harness.session.messages.filter((message) => message.role === "system")).toHaveLength(1);
		} finally {
			harness.cleanup();
		}
	});

	test("reloadSystemPromptFromFiles applies the new prompt to the transcript immediately", async () => {
		const { loader, setAppend } = controllableAppendLoader();
		const dir = mkdtempSync(join(tmpdir(), "pi-prompt-update-apply-"));
		const harness = await createHarness({
			resourceLoader: loader,
			sessionManager: SessionManager.create(dir, join(dir, "sessions")),
		});
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			const before = getCurrentSystemPrompt(harness.session.messages);

			setAppend("updated append");
			harness.session.reloadSystemPromptFromFiles();

			// No run in between: the transcript already replays the updated prompt,
			// so a continuation sends it instead of rebuilding the old one.
			const after = getCurrentSystemPrompt(harness.session.messages);
			expect(after).toContain("updated append");
			expect(after).not.toBe(before);
			expect(harness.session.systemPrompt).toContain("updated append");
			expect(harness.sessionManager.getSavedSystemPrompt()?.systemPrompt).toContain("updated append");

			// The next run diffs against the already-applied sections: no duplicate patch.
			await harness.session.prompt("two");
			expect(harness.session.messages.filter((message) => message.role === "system")).toHaveLength(2);
		} finally {
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("undoLastUpdate restores the pre-update prompt on the transcript and in the session", async () => {
		const { loader, setAppend } = controllableAppendLoader();
		const dir = mkdtempSync(join(tmpdir(), "pi-prompt-update-undo-"));
		const harness = await createHarness({
			resourceLoader: loader,
			sessionManager: SessionManager.create(dir, join(dir, "sessions")),
		});
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			const before = getCurrentSystemPrompt(harness.session.messages);

			setAppend("updated append");
			harness.session.reloadSystemPromptFromFiles();
			expect(getCurrentSystemPrompt(harness.session.messages)).toContain("updated append");

			harness.session.undoLastUpdate();

			expect(getCurrentSystemPrompt(harness.session.messages)).toBe(before);
			expect(harness.session.systemPrompt).toBe(before);
			expect(harness.sessionManager.getSavedSystemPrompt()?.systemPrompt).toBe(before);

			// The next run diffs against the restored sections: no duplicate patch.
			await harness.session.prompt("two");
			expect(harness.session.messages.filter((message) => message.role === "system")).toHaveLength(3);

			// Single level: the captured state was consumed by the first undo.
			expect(() => harness.session.undoLastUpdate()).toThrow();
		} finally {
			harness.cleanup();
		}
	});

	test("setCustomSystemPrompt applies to the transcript immediately", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			harness.session.setCustomSystemPrompt("custom base prompt");
			expect(getCurrentSystemPrompt(harness.session.messages)).toContain("custom base prompt");
			await harness.session.prompt("two");
			expect(harness.session.messages.filter((message) => message.role === "system")).toHaveLength(2);
		} finally {
			harness.cleanup();
		}
	});

	test("an update patch at the tail does not hide the completed response from /continue", async () => {
		const { loader, setAppend } = controllableAppendLoader();
		const harness = await createHarness({ resourceLoader: loader });
		try {
			harness.setResponses([fauxAssistantMessage("first")]);
			await harness.session.prompt("one");
			setAppend("updated append");
			harness.session.reloadSystemPromptFromFiles();
			// The patch tails the transcript; /continue must still see the completed
			// response behind it and refuse instead of silently regenerating it.
			await expect(harness.session.continue()).rejects.toThrow(/completed response/);
		} finally {
			harness.cleanup();
		}
	});

	test("getSwipeGroup ignores a trailing update patch", async () => {
		const { loader, setAppend } = controllableAppendLoader();
		const harness = await createHarness({ resourceLoader: loader });
		try {
			harness.setResponses([fauxAssistantMessage("first")]);
			await harness.session.prompt("one");
			setAppend("updated append");
			harness.session.reloadSystemPromptFromFiles();
			// Prompt state at the tail is not a swipe unit: the unit sits before it.
			expect(harness.session.getSwipeGroup()).toBeDefined();
		} finally {
			harness.cleanup();
		}
	});

	test("a prompt update during a run defers to the next run's loadout", async () => {
		const { loader, setAppend } = controllableAppendLoader();
		const harness = await createHarness({ resourceLoader: loader });
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			setAppend("updated append");
			(harness.session as unknown as { _isAgentRunActive: boolean })._isAgentRunActive = true;
			harness.session.reloadSystemPromptFromFiles();
			// The in-flight request keeps its context: no transcript patch while streaming.
			expect(getCurrentSystemPrompt(harness.session.messages)).not.toContain("updated append");
			(harness.session as unknown as { _isAgentRunActive: boolean })._isAgentRunActive = false;
			await harness.session.prompt("two");
			expect(getCurrentSystemPrompt(harness.session.messages)).toContain("updated append");
		} finally {
			harness.cleanup();
		}
	});
});

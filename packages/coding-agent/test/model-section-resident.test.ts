import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, getCurrentSystemMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

/** The model section the request's system messages resolve to. */
function requestModelSection(context: TranscriptContext): string | null | undefined {
	return getCurrentSystemMessage(context.messages)?.sections?.model;
}

/** Serve a swappable model catalog on every `/models` request; other requests keep the harness fetch. */
function stubCatalog(initial: unknown): { set: (catalog: unknown) => void; urls: string[]; restore: () => void } {
	const previousFetch = globalThis.fetch;
	let catalog = initial;
	const urls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("/models")) {
			urls.push(url);
			return Response.json(catalog);
		}
		return previousFetch(input, init);
	}) as typeof globalThis.fetch;
	return {
		set: (next) => {
			catalog = next;
		},
		urls,
		restore: () => {
			globalThis.fetch = previousFetch;
		},
	};
}

/** Point the harness model at an endpoint a catalog probe can meaningfully read. */
async function selfHostedModel(harness: Harness): Promise<void> {
	await harness.session.setModel({ ...harness.getModel(), baseUrl: "http://localhost:5000" });
}

describe("model section resident identity", () => {
	test("the section names the model the server reports, not the declared one", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t-a104b-q2_k_xl.gguf" }] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			await harness.session.prompt("one");
			const { id, provider } = harness.getModel();
			expect(requestModelSection(requests[0]!)).toBe(
				`<model>\nRunning model Kimi-K3-2.8t-a104b-q2_k_xl (id: ${id}, provider: ${provider}).\n</model>`,
			);
			expect(stub.urls[0]).toContain("/models");
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a key-protected catalog is read with the provider's API key", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const previousFetch = globalThis.fetch;
		const seenAuth: Array<string | null> = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/models")) {
				const headers = (init?.headers ?? {}) as Record<string, string | null>;
				const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization");
				const auth = entry?.[1] ?? null;
				seenAuth.push(auth);
				if (auth !== "Bearer faux-key") return new Response("unauthorized", { status: 401 });
				return Response.json({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
			}
			return previousFetch(input, init);
		}) as typeof globalThis.fetch;
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			await harness.session.prompt("one");
			expect(seenAuth).toContain("Bearer faux-key");
			expect(requestModelSection(requests[0]!)).toContain("Kimi-K3-2.8t");
		} finally {
			globalThis.fetch = previousFetch;
			harness.cleanup();
		}
	});

	test("an explicit model switch probes immediately for the footer", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/GLM-5.2-744b.gguf" }] });
		try {
			await harness.session.setModel({
				...harness.getModel(),
				id: "declared-next",
				name: "Declared Next",
				baseUrl: "http://localhost:5000",
			});
			expect(stub.urls.length).toBeGreaterThan(0);
			expect(harness.session.residentModelName).toBe("GLM-5.2-744b");

			// A catalog that cannot determine the next resident must not leave the previous name displayed.
			stub.set({ data: [{ id: "hosted-a" }, { id: "hosted-b" }] });
			await harness.session.setModel({
				...harness.getModel(),
				id: "declared-other",
				baseUrl: "http://localhost:5000",
			});
			expect(harness.session.residentModelName).toBeUndefined();
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a swapped substrate is named by the next request, and an unchanged one stays byte-identical", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
		try {
			const requests: TranscriptContext[] = [];
			const capture = (context: TranscriptContext) => {
				requests.push(context);
				return fauxAssistantMessage(`answer-${requests.length}`);
			};
			harness.setResponses([capture]);
			await harness.session.prompt("one");
			expect(stub.urls.length).toBeGreaterThan(0);

			// Nothing changed on the server: the catalog is read again before this request, and the
			// section it carries is byte-identical, so its prefill cache survives.
			const beforeUrls = stub.urls.length;
			harness.setResponses([capture]);
			await harness.session.prompt("two");
			expect(stub.urls.length).toBeGreaterThan(beforeUrls);
			expect(requestModelSection(requests[1]!)).toBe(requestModelSection(requests[0]!));
			expect(requestModelSection(requests[1]!)).toContain("Kimi-K3-2.8t");

			// The server now serves another core: the request that follows names it.
			stub.set({ data: [{ id: "/mnt/neuro/models/GLM-5.2-744b.gguf" }] });
			harness.setResponses([capture]);
			await harness.session.prompt("three");
			expect(requestModelSection(requests[2]!)).toContain("GLM-5.2-744b");
			expect(harness.session.systemPrompt).toContain("GLM-5.2-744b");
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("an unreachable catalog is retried until the server answers, not guessed", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
		const previousFetch = globalThis.fetch;
		let failures = 2; // both catalog locations of the first attempt
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).endsWith("/models") && failures > 0) {
				failures--;
				throw new Error("connection refused");
			}
			return previousFetch(input, init);
		}) as typeof globalThis.fetch;
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			await harness.session.prompt("one");
			expect(failures).toBe(0);
			expect(requestModelSection(requests[0]!)).toContain("Kimi-K3-2.8t");
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a catalog listing the model as loading delays the request until it names the real one", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const loading = { data: [{ id: "/mnt/neuro/models/Qwen4-35B.gguf", status: { value: "loading" } }] };
		const loaded = { data: [{ id: "/mnt/neuro/models/Qwen4-35B.gguf", status: { value: "loaded" } }] };
		const stub = stubCatalog(loading);
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			// The request must wait through the load and go out naming the resident model, not the
			// declared label: a prompt sent with the declared name would be rewritten by the next
			// request once the load finishes, taking the prefill cache down with it.
			const loadedTimer = setTimeout(() => stub.set(loaded), 700);
			try {
				await harness.session.prompt("one");
			} finally {
				clearTimeout(loadedTimer);
			}
			expect(requestModelSection(requests[0]!)).toContain("Qwen4-35B");
			expect(requestModelSection(requests[0]!)).not.toContain("Running model Faux Model");
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a catalog that determines nothing keeps the declared identity", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "hosted-a" }, { id: "hosted-b" }] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			await harness.session.prompt("one");
			const { id, name, provider } = harness.getModel();
			expect(requestModelSection(requests[0]!)).toBe(
				`<model>\nRunning model ${name} (id: ${id}, provider: ${provider}).\n</model>`,
			);
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a listing that stops determining resets the observed identity to the declared name", async () => {
		const harness = await createHarness();
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
		try {
			const requests: TranscriptContext[] = [];
			const capture = (context: TranscriptContext) => {
				requests.push(context);
				return fauxAssistantMessage(`answer-${requests.length}`);
			};
			harness.setResponses([capture]);
			await harness.session.prompt("one");
			expect(requestModelSection(requests[0]!)).toContain("Kimi-K3-2.8t");

			// A listing that determines nothing carries no permission to assert an identity, and a
			// previous observation is no evidence the server still serves the same model: naming one
			// the catalog stopped confirming is a false record in the prompt. The section falls back
			// to the declared name, which claims nothing the probe could not verify.
			stub.set({ data: [{ id: "hosted-a" }, { id: "hosted-b" }] });
			harness.setResponses([capture]);
			await harness.session.prompt("two");
			const { id, name, provider } = harness.getModel();
			expect(requestModelSection(requests[1]!)).toBe(
				`<model>\nRunning model ${name} (id: ${id}, provider: ${provider}).\n</model>`,
			);
			expect(harness.session.residentModelName).toBeUndefined();
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a continue attempt probes again and names a substrate swapped mid-run", async () => {
		const harness = await createHarness({
			fauxApi: "openai-completions",
			compat: { supportsPrefillContinuation: true },
		});
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("partial", { stopReason: "aborted" });
				},
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("partial continued");
				},
			]);
			await harness.session.prompt("one");
			stub.set({ data: [{ id: "/mnt/neuro/models/GLM-5.2-744b.gguf" }] });
			await harness.session.continue();
			expect(requests).toHaveLength(2);
			expect(requestModelSection(requests[1]!)).toContain("GLM-5.2-744b");
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("a frozen absence of the section is never probed and stays absent", async () => {
		const harness = await createHarness({
			modelsJson: { providers: { faux: { modelOverrides: { "faux-1": { modelSection: false } } } } },
		});
		await selfHostedModel(harness);
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			await harness.session.prompt("one");
			expect(stub.urls).toHaveLength(0);
			expect(requestModelSection(requests[0]!)).toBeUndefined();
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});

	test("resume without a saved template uses the live template instead of the rendered text", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-resident-resume-"));
		const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
		const modelsJson = { providers: { faux: { baseUrl: "http://localhost:5000/v1" } } };
		const first = await createHarness({ sessionManager, modelsJson });
		first.setResponses([fauxAssistantMessage("first")]);
		await first.session.prompt("one");
		const saved = sessionManager.getSavedSystemPrompt();
		expect(saved?.options?.model?.template).toBeUndefined();
		expect(saved?.sections?.model).toContain("Faux Model");
		first.cleanup();

		const second = await createHarness({ sessionManager, modelsJson });
		// The resume restores the saved model id; give that model its real endpoint without
		// triggering a model switch, which would intentionally re-adopt the template.
		second.session.agent.state.model = { ...second.session.agent.state.model, baseUrl: "http://localhost:5000/v1" };
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/Kimi-K3-2.8t.gguf" }] });
		try {
			const requests: TranscriptContext[] = [];
			second.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("second");
				},
			]);
			await second.session.prompt("two");
			expect(requestModelSection(requests[0]!)).toContain("Kimi-K3-2.8t");
			expect(requestModelSection(requests[0]!)).not.toContain("Running model Faux Model");
		} finally {
			stub.restore();
			second.cleanup();
		}
	});

	test("a hosted provider's catalog is never probed and its declared identity stands", async () => {
		const harness = await createHarness();
		const stub = stubCatalog({ data: [{ id: "/mnt/neuro/models/ignored.gguf" }] });
		try {
			const local = harness.getModel();
			await harness.session.setModel({
				...local,
				id: "hosted-model",
				name: "Hosted",
				baseUrl: "https://openrouter.ai/api/v1",
			});
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("answer");
				},
			]);
			await harness.session.prompt("one");
			expect(stub.urls).toHaveLength(0);
			expect(requestModelSection(requests[0]!)).toContain("Running model Hosted (id: hosted-model");
		} finally {
			stub.restore();
			harness.cleanup();
		}
	});
});

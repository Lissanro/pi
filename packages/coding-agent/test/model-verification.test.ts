import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	Provider,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { isRetryableErrorMessage, lazyStream, normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ModelConfig } from "../src/core/model-config.ts";
import { composeModelProvider } from "../src/core/provider-composer.ts";

const PROVIDER_ID = "test-provider";
const BASE_URL = "http://llama.local:5000/v1";
const CATALOG_URL = "http://llama.local:5000/v1/models";
const ROOT_CATALOG_URL = "http://llama.local:5000/models";

function fakeModel(): Model<Api> {
	return {
		id: "test-model",
		name: "Test model",
		api: "openai-completions" as Api,
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
		reasoning: false,
	};
}

function fakeAssistantMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function okStream(model: Model<Api>): AssistantMessageEventStream {
	return lazyStream(model, async () =>
		(async function* (): AsyncGenerator<AssistantMessageEvent> {
			yield { type: "done", reason: "stop", message: fakeAssistantMessage(model) };
		})(),
	);
}

/** Base stream implementation that reports raw provider chunks through the stream hook, like a real api. */
function chunkStream(model: Model<Api>, chunks: unknown[]) {
	return (options: StreamOptions | undefined): AssistantMessageEventStream =>
		lazyStream(model, async () =>
			(async function* (): AsyncGenerator<AssistantMessageEvent> {
				for (const chunk of chunks) await options?.onProviderStreamEvent?.(chunk, model);
				yield { type: "done", reason: "stop", message: fakeAssistantMessage(model) };
			})(),
		);
}

function fakeBase(stream?: (options: StreamOptions | undefined) => AssistantMessageEventStream): Provider {
	const provider: Provider = {
		id: PROVIDER_ID,
		name: "Test provider",
		baseUrl: BASE_URL,
		auth: {
			apiKey: {
				name: "Test key",
				resolve: async () => ({ auth: { apiKey: "test-key" } }),
			},
		},
		getModels: () => [fakeModel()],
		stream: (_model, _context, options) => stream?.(options) ?? okStream(_model),
		streamSimple: (_model, _context, options) => stream?.(options) ?? okStream(_model),
	};
	return provider;
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function errorMessages(events: AssistantMessageEvent[]): string[] {
	return events
		.filter((event): event is Extract<AssistantMessageEvent, { type: "error" }> => event.type === "error")
		.map((event) => event.error.errorMessage ?? "");
}

describe("models.json verifyModel (resident model and response stream verification)", () => {
	let tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
		tempDirs = [];
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function stubCatalog(catalog: unknown): { fetchMock: ReturnType<typeof vi.fn> } {
		const fetchMock = vi.fn(
			async () => ({ ok: true, status: 200, json: async () => catalog }) as unknown as Response,
		);
		vi.stubGlobal("fetch", fetchMock);
		return { fetchMock };
	}

	async function setup(options: {
		verifyModel?: string;
		modelOverrides?: Record<string, unknown>;
		stream?: (streamOptions: StreamOptions | undefined) => AssistantMessageEventStream;
	}): Promise<{ provider: Provider; model: Model<Api> }> {
		const dir = mkdtempSync(join(tmpdir(), "pi-test-model-verification-"));
		tempDirs.push(dir);
		const modelsJson = {
			providers: {
				[PROVIDER_ID]: {
					apiKey: "test-key",
					baseUrl: BASE_URL,
					api: "openai-completions",
					models: [
						{
							id: "test-model",
							name: "Test model",
							...(options.verifyModel !== undefined ? { verifyModel: options.verifyModel } : {}),
						},
					],
					...(options.modelOverrides ? { modelOverrides: options.modelOverrides } : {}),
				},
			},
		};
		const path = join(dir, "models.json");
		writeFileSync(path, JSON.stringify(modelsJson));
		const modelConfig = await ModelConfig.load(path);
		const provider = fakeBase(options.stream);
		const composed = composeModelProvider(PROVIDER_ID, provider, modelConfig, undefined);
		const model = composed.getModels().find((entry) => entry.id === "test-model");
		if (!model) throw new Error("composed provider lost the test model");
		return { provider: composed, model };
	}

	test("single-model catalog serving the expected core passes and forwards to the base stream", async () => {
		const { fetchMock } = stubCatalog({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL-00001-of-00019.gguf" }] });
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledWith(
			CATALOG_URL,
			expect.objectContaining({ headers: { Accept: "application/json" } }),
		);
	});

	test("the catalog probe carries the resolved request API key", async () => {
		const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
			const headers = (init?.headers ?? {}) as Record<string, string | null>;
			const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization");
			if (entry?.[1] !== "Bearer test-key") return { ok: false, status: 401 } as unknown as Response;
			return {
				ok: true,
				status: 200,
				json: async () => ({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL.gguf" }] }),
			} as unknown as Response;
		});
		vi.stubGlobal("fetch", fetchMock);
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(
			provider.stream(model, normalizeContext({ messages: [] }), { apiKey: "test-key" } as StreamOptions),
		);
		expect(errorMessages(events)).toHaveLength(0);
		expect(fetchMock).toHaveBeenCalledWith(
			CATALOG_URL,
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
			}),
		);
	});

	test("a server that only serves the catalog at its root is still verified", async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url === CATALOG_URL) return { ok: false, status: 404 } as unknown as Response;
			return {
				ok: true,
				status: 200,
				json: async () => ({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL.gguf" }] }),
			} as unknown as Response;
		});
		vi.stubGlobal("fetch", fetchMock);
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
		expect(fetchMock).toHaveBeenCalledWith(
			ROOT_CATALOG_URL,
			expect.objectContaining({ headers: { Accept: "application/json" } }),
		);
	});

	test("single-model catalog serving a different core fails with a retryable verification error", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/GLM-5.2-744b-ud_q4_k_m.gguf" }] });
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		const messages = errorMessages(events);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("model verification failed");
		expect(messages[0]).toContain("GLM-5.2-744b-ud_q4_k_m.gguf");
		expect(isRetryableErrorMessage(messages[0]!)).toBe(true);
	});

	test("router catalog with the wrong core loaded fails", async () => {
		stubCatalog({
			data: [
				{ id: "glm-5.2", status: { value: "loaded" } },
				{ id: "kimi-k3", status: { value: "unloaded" } },
			],
		});
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		const messages = errorMessages(events);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("glm-5.2");
	});

	test("router catalog with the expected core loaded passes", async () => {
		stubCatalog({ data: [{ id: "ai-kimi-k3-2.8t", status: { value: "loaded" } }] });
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
	});

	test("router catalog with the expected core only sleeping passes (nothing wrong is resident)", async () => {
		stubCatalog({ data: [{ id: "kimi-k3", status: { value: "sleeping" } }] });
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
	});

	test("aliases participate in matching", async () => {
		stubCatalog({ data: [{ id: "some-other-name", aliases: ["kimi-k3-alias"], status: { value: "loaded" } }] });
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
	});

	test("no verifyModel configured: no catalog request is made", async () => {
		const { fetchMock } = stubCatalog({ data: [] });
		const { provider, model } = await setup({});
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("modelOverrides set verifyModel on a model without a definition-level requirement", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/GLM-5.2-744b.gguf" }] });
		const { provider, model } = await setup({ modelOverrides: { "test-model": { verifyModel: "kimi-k3" } } });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)[0]).toContain('expected model "kimi-k3"');
	});

	test("modelOverrides win over the definition-level requirement", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/GLM-5.2-744b.gguf" }] });
		const { provider, model } = await setup({
			verifyModel: "kimi-k3",
			modelOverrides: { "test-model": { verifyModel: "glm" } },
		});
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		expect(errorMessages(events)).toHaveLength(0);
	});

	test("catalog query transport failure surfaces as a retryable verification error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("fetch failed");
			}),
		);
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		const messages = errorMessages(events);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("could not query the model catalog");
		expect(isRetryableErrorMessage(messages[0]!)).toBe(true);
	});

	test("catalog HTTP failure surfaces as a retryable verification error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }) as unknown as Response),
		);
		const { provider, model } = await setup({ verifyModel: "kimi-k3" });
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		const messages = errorMessages(events);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("HTTP 404");
		expect(isRetryableErrorMessage(messages[0]!)).toBe(true);
	});

	test("a streamed model field that mismatches the requirement aborts the stream without retries", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL-00001-of-00019.gguf" }] });
		const { provider, model } = await setup({
			verifyModel: "kimi-k3",
			stream: chunkStream(fakeModel(), [{ model: "/mnt/models/GLM-5.2-744b-ud_q4_k_m.gguf" }]),
		});
		const events = await collect(provider.stream(model, normalizeContext({ messages: [] }), undefined));
		const messages = errorMessages(events);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("model stream mismatch");
		expect(messages[0]).toContain("GLM-5.2-744b-ud_q4_k_m.gguf");
		expect(isRetryableErrorMessage(messages[0]!)).toBe(false);
		expect(events.filter((event) => event.type === "done")).toHaveLength(0);
	});

	test("a streamed model field that matches passes and the caller's stream hook still runs", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL-00001-of-00019.gguf" }] });
		const chunk = { model: "/mnt/models/Kimi-K3-UD-Q2_K_XL-00001-of-00019.gguf" };
		const { provider, model } = await setup({
			verifyModel: "kimi-k3",
			stream: chunkStream(fakeModel(), [chunk]),
		});
		const callerHook = vi.fn();
		const events = await collect(
			provider.stream(model, normalizeContext({ messages: [] }), { onProviderStreamEvent: callerHook }),
		);
		expect(errorMessages(events)).toHaveLength(0);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
		expect(callerHook).toHaveBeenCalledWith(chunk, expect.objectContaining({ id: "test-model" }));
	});

	test("streamed events without a model field pass the stream guard untouched", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL-00001-of-00019.gguf" }] });
		const chunks = [{ delta: { content: "2+2 is 4" } }, null];
		const { provider, model } = await setup({
			verifyModel: "kimi-k3",
			stream: chunkStream(fakeModel(), chunks),
		});
		const callerHook = vi.fn();
		const events = await collect(
			provider.stream(model, normalizeContext({ messages: [] }), { onProviderStreamEvent: callerHook }),
		);
		expect(errorMessages(events)).toHaveLength(0);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
		expect(callerHook).toHaveBeenCalledTimes(2);
	});

	test("streamSimple applies the same stream guard", async () => {
		stubCatalog({ data: [{ id: "/mnt/models/Kimi-K3-UD-Q2_K_XL-00001-of-00019.gguf" }] });
		const { provider, model } = await setup({
			verifyModel: "kimi-k3",
			stream: chunkStream(fakeModel(), [{ model: "/mnt/models/GLM-5.2-744b-ud_q4_k_m.gguf" }]),
		});
		const events = await collect(provider.streamSimple(model, normalizeContext({ messages: [] }), undefined));
		const messages = errorMessages(events);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("model stream mismatch");
		expect(isRetryableErrorMessage(messages[0]!)).toBe(false);
	});
});

import { describe, expect, test } from "vitest";
import {
	catalogIdMatches,
	catalogReportsLoading,
	isSelfHostedBaseUrl,
	probeModelCatalog,
	residentCatalogIds,
	residentDisplayName,
} from "../src/core/model-catalog.ts";

describe("model catalog", () => {
	describe("residentCatalogIds", () => {
		test("a single-entry catalog is the served model", () => {
			expect(residentCatalogIds({ data: [{ id: "/mnt/models/GLM-5.2-Q4.gguf", aliases: ["glm"] }] })).toEqual([
				"/mnt/models/GLM-5.2-Q4.gguf",
				"glm",
			]);
		});

		test("a router catalog serves the loaded entries only", () => {
			expect(
				residentCatalogIds({
					data: [
						{ id: "glm-5.2", status: { value: "loaded" } },
						{ id: "kimi-k3", status: { value: "unloaded" } },
						{ id: "qwen4", status: { value: "sleeping" } },
					],
				}),
			).toEqual(["glm-5.2"]);
			expect(
				residentCatalogIds({
					data: [
						{ id: "alpha", status: { value: "loaded" } },
						{ id: "beta", status: { value: "loaded" } },
					],
				}),
			).toEqual(["alpha", "beta"]);
			expect(residentCatalogIds({ data: [{ id: "alpha", status: { value: "sleeping" } }] })).toBeUndefined();
		});

		test("a multi-model catalog without router status determines nothing", () => {
			expect(residentCatalogIds({ data: [{ id: "a" }, { id: "b" }] })).toBeUndefined();
			expect(residentCatalogIds({})).toBeUndefined();
			expect(residentCatalogIds({ data: [] })).toBeUndefined();
			expect(residentCatalogIds({ data: [{ id: 7 }] })).toBeUndefined();
		});
	});

	describe("catalogReportsLoading", () => {
		test("a loading or starting row reports a model on its way", () => {
			expect(catalogReportsLoading({ data: [{ id: "alpha", status: { value: "loading" } }] })).toBe(true);
			expect(catalogReportsLoading({ data: [{ id: "alpha", status: { value: "starting" } }] })).toBe(true);
			expect(
				catalogReportsLoading({
					data: [
						{ id: "alpha", status: { value: "unloaded" } },
						{ id: "beta", status: { value: "loading" } },
					],
				}),
			).toBe(true);
		});

		test("stable states and entries without status report nothing pending", () => {
			expect(catalogReportsLoading({ data: [{ id: "alpha", status: { value: "loaded" } }] })).toBe(false);
			expect(catalogReportsLoading({ data: [{ id: "alpha", status: { value: "unloaded" } }] })).toBe(false);
			expect(catalogReportsLoading({ data: [{ id: "alpha", status: { value: "failed" } }] })).toBe(false);
			expect(catalogReportsLoading({ data: [{ id: "alpha" }] })).toBe(false);
			expect(catalogReportsLoading({ data: [] })).toBe(false);
			expect(catalogReportsLoading({})).toBe(false);
		});
	});

	describe("residentDisplayName", () => {
		test("a path-shaped identity names the weights", () => {
			expect(residentDisplayName("/mnt/neuro/models/Kimi-K3-UD-Q2_K_XL.gguf")).toBe("Kimi-K3-UD-Q2_K_XL");
			expect(residentDisplayName("C:\\models\\Qwen4-35B.GGUF")).toBe("Qwen4-35B");
			expect(residentDisplayName("kimi-k3-2.8t")).toBe("kimi-k3-2.8t");
		});
	});

	describe("isSelfHostedBaseUrl", () => {
		test("local and private hosts are self-hosted", () => {
			for (const url of [
				"http://localhost:5000/v1",
				"http://127.0.0.1:5000/v1",
				"http://192.168.1.3:5000/v1",
				"http://ryzen.local:5000/v1",
				"http://10.0.0.5/v1",
				"http://172.20.1.2/v1",
				"http://workstation:5000/v1",
			]) {
				expect(isSelfHostedBaseUrl(url), url).toBe(true);
			}
		});

		test("public hosts and unparsable URLs are not", () => {
			for (const url of [
				"https://openrouter.ai/api/v1",
				"https://api.anthropic.com/v1",
				"https://172.32.1.2/v1",
				"not a url",
			]) {
				expect(isSelfHostedBaseUrl(url), url).toBe(false);
			}
		});
	});

	describe("catalogIdMatches", () => {
		test("exact id or alias matches, and a substring of it does too", () => {
			expect(catalogIdMatches("kimi-k3-2.8t", "KIMI-K3-2.8T")).toBe(true);
			expect(catalogIdMatches("/mnt/models/Kimi-K3-UD-Q2_K_XL.gguf", "kimi-k3")).toBe(true);
			expect(catalogIdMatches("glm-5.2", "kimi-k3")).toBe(false);
		});
	});

	describe("probeModelCatalog", () => {
		const respond = (handler: (url: string) => Response) => {
			const previousFetch = globalThis.fetch;
			const urls: string[] = [];
			globalThis.fetch = (async (input: string | URL | Request) => {
				const url = String(input);
				urls.push(url);
				return handler(url);
			}) as typeof globalThis.fetch;
			return {
				urls,
				restore: () => {
					globalThis.fetch = previousFetch;
				},
			};
		};

		test("queries the configured API surface first and reports the resident entries", async () => {
			const stub = respond(() => Response.json({ data: [{ id: "kimi-k3" }] }));
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "resident",
					ids: ["kimi-k3"],
				});
				expect(stub.urls).toEqual(["http://llama.local:5000/v1/models"]);
			} finally {
				stub.restore();
			}
		});

		test("falls back to the server root when the prefixed path is missing", async () => {
			const stub = respond((url) =>
				url.endsWith("/v1/models")
					? new Response("missing", { status: 404 })
					: Response.json({ data: [{ id: "kimi-k3" }] }),
			);
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "resident",
					ids: ["kimi-k3"],
				});
				expect(stub.urls).toEqual(["http://llama.local:5000/v1/models", "http://llama.local:5000/models"]);
			} finally {
				stub.restore();
			}
		});

		test("an undetermined catalog and an unreachable server are reported distinctly", async () => {
			const undetermined = respond(() => Response.json({ data: [{ id: "a" }, { id: "b" }] }));
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "undetermined",
				});
			} finally {
				undetermined.restore();
			}

			const unreachable = respond(() => {
				throw new Error("connection refused");
			});
			try {
				const probe = await probeModelCatalog("http://llama.local:5000/v1", undefined);
				expect(probe).toEqual({ kind: "unreachable", reason: "connection refused", retryable: true });
			} finally {
				unreachable.restore();
			}
		});

		test("an empty catalog is retryable while a self-hosted server loads its model", async () => {
			const stub = respond(() => Response.json({ data: [] }));
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "unreachable",
					reason: "the model catalog is empty while the server loads a model",
					retryable: true,
				});
			} finally {
				stub.restore();
			}
		});

		test("a catalog listing the model as loading is retryable, its name already known", async () => {
			const loading = respond(() => Response.json({ data: [{ id: "alpha", status: { value: "loading" } }] }));
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "unreachable",
					reason: "the model catalog reports the model is still loading",
					retryable: true,
				});
			} finally {
				loading.restore();
			}

			const starting = respond(() =>
				Response.json({
					data: [
						{ id: "alpha", status: { value: "starting" } },
						{ id: "beta", status: { value: "starting" } },
					],
				}),
			);
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "unreachable",
					reason: "the model catalog reports the model is still loading",
					retryable: true,
				});
			} finally {
				starting.restore();
			}
		});

		test("a loaded entry beside a loading one still determines the resident identity", async () => {
			const stub = respond(() =>
				Response.json({
					data: [
						{ id: "alpha", status: { value: "loaded" } },
						{ id: "beta", status: { value: "loading" } },
					],
				}),
			);
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "resident",
					ids: ["alpha"],
				});
			} finally {
				stub.restore();
			}
		});

		test("a routed catalog of stable states is undetermined, not retried", async () => {
			const stub = respond(() =>
				Response.json({
					data: [
						{ id: "alpha", status: { value: "unloaded" } },
						{ id: "beta", status: { value: "failed" } },
					],
				}),
			);
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "undetermined",
				});
			} finally {
				stub.restore();
			}
		});

		test("the request auth rides on the catalog request", async () => {
			const previousFetch = globalThis.fetch;
			const seen: Array<Record<string, string> | undefined> = [];
			globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				seen.push(init?.headers as Record<string, string> | undefined);
				return Response.json({ data: [{ id: "kimi-k3" }] });
			}) as typeof globalThis.fetch;
			try {
				await probeModelCatalog("http://llama.local:5000/v1", undefined, { apiKey: "local-key" });
				expect(seen[0]).toEqual({ Accept: "application/json", Authorization: "Bearer local-key" });
			} finally {
				globalThis.fetch = previousFetch;
			}
		});

		test("provider headers override the API key's Authorization and a null value removes a default", async () => {
			const previousFetch = globalThis.fetch;
			const seen: Array<Record<string, string> | undefined> = [];
			globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				seen.push(init?.headers as Record<string, string> | undefined);
				return Response.json({ data: [{ id: "kimi-k3" }] });
			}) as typeof globalThis.fetch;
			try {
				await probeModelCatalog("http://llama.local:5000/v1", undefined, {
					apiKey: "local-key",
					headers: { authorization: "Token provider-token", Accept: null },
				});
				expect(seen[0]).toEqual({ authorization: "Token provider-token" });
			} finally {
				globalThis.fetch = previousFetch;
			}
		});

		test("a key-protected server answers the catalog only with its key", async () => {
			const previousFetch = globalThis.fetch;
			globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = (init?.headers ?? {}) as Record<string, string>;
				if (headers.Authorization !== "Bearer local-key") return new Response("unauthorized", { status: 401 });
				return Response.json({ data: [{ id: "deepseek-v4" }] });
			}) as typeof globalThis.fetch;
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "unreachable",
					reason: "the model catalog returned HTTP 401",
					retryable: false,
				});
				await expect(
					probeModelCatalog("http://llama.local:5000/v1", undefined, { apiKey: "local-key" }),
				).resolves.toEqual({ kind: "resident", ids: ["deepseek-v4"] });
			} finally {
				globalThis.fetch = previousFetch;
			}
		});

		test("a missing catalog endpoint is not retryable, but a loading server is", async () => {
			const missing = respond(() => new Response("missing", { status: 404 }));
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "unreachable",
					reason: "the model catalog returned HTTP 404",
					retryable: false,
				});
			} finally {
				missing.restore();
			}

			const loading = respond(() => new Response("loading", { status: 503 }));
			try {
				await expect(probeModelCatalog("http://llama.local:5000/v1", undefined)).resolves.toEqual({
					kind: "unreachable",
					reason: "the model catalog returned HTTP 503",
					retryable: true,
				});
			} finally {
				loading.restore();
			}
		});
	});
});

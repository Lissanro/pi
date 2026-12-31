/**
 * Reading and probing a provider's model catalog: which model a server actually serves.
 *
 * A self-hosted server answers with whatever core it was started with, regardless of the model id
 * a request addresses, so the catalog is the only place the served identity can be observed before
 * a request. `/models` is the OpenAI-compatible listing; llama.cpp serves it at the server root and
 * under `/v1`, and registers both to the same handler.
 */

/** Fields of a catalog entry this module reads. Entries are untrusted wire data. */
interface CatalogEntry {
	id?: unknown;
	aliases?: unknown;
	status?: { value?: unknown };
}

/** The outcome of asking a server which model it serves. */
export type ModelCatalogProbe =
	/** The identities the server reports as resident, most specific first. */
	| { kind: "resident"; ids: string[] }
	/** Reachable, but the catalog says nothing about what is served (for example a hosted catalog). */
	| { kind: "undetermined" }
	/**
	 * The catalog could not be read, or the model it lists is not resident yet. `retryable` distinguishes
	 * a server that may answer soon (network failure, 5xx, an empty catalog, a catalog whose model is
	 * still loading) from one that is up but has no catalog endpoint or refuses the request (4xx): the
	 * former can race the request if an identity is assumed, the latter simply has no resident identity
	 * to report.
	 */
	| { kind: "unreachable"; reason: string; retryable: boolean };

/**
 * Request auth for a catalog probe on a server that requires an API key, mirroring the auth the
 * request that follows carries: the resolved key and any provider headers, where a null header value
 * removes a default header.
 */
export interface ModelCatalogAuth {
	apiKey?: string;
	headers?: Record<string, string | null>;
}

function catalogEntryIds(entry: CatalogEntry): string[] {
	const ids = [entry.id, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
	return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

// The catalog entries of a payload: untrusted wire data, so keep the objects and drop anything else.
function catalogEntries(payload: unknown): CatalogEntry[] {
	const data = (payload as { data?: unknown } | null)?.data;
	return Array.isArray(data)
		? data.filter((entry): entry is CatalogEntry => typeof entry === "object" && entry !== null)
		: [];
}

/**
 * The served identities from a catalog payload, or undefined when the payload does not determine
 * them. A router marks the loaded entry with `status.value === "loaded"`; a single-model server
 * lists the served model as its only entry; a hosted catalog lists many unrelated models and
 * determines nothing.
 */
export function residentCatalogIds(payload: unknown): string[] | undefined {
	const entries = catalogEntries(payload);
	const routed = entries.filter((entry) => typeof entry.status?.value === "string");
	if (routed.length > 0) {
		const loaded = routed
			.filter((entry) => entry.status?.value === "loaded")
			.flatMap((entry) => catalogEntryIds(entry));
		return loaded.length > 0 ? loaded : undefined;
	}
	if (entries.length === 1) {
		const ids = catalogEntryIds(entries[0]!);
		return ids.length > 0 ? ids : undefined;
	}
	return undefined;
}

// Router statuses that announce a model not resident yet but already named by the listing: the
// identity is coming, unlike a catalog that only lists stable states (`unloaded`, `failed`).
const LOADING_CATALOG_STATUSES = new Set(["loading", "starting"]);

/**
 * Whether the payload lists a model that is still loading rather than reporting stable load states.
 * Such a listing already names the future resident, so the caller waits for it instead of
 * assuming an identity: sending the declared label now would only let the next request correct it.
 */
export function catalogReportsLoading(payload: unknown): boolean {
	return catalogEntries(payload).some(
		(entry) => typeof entry.status?.value === "string" && LOADING_CATALOG_STATUSES.has(entry.status.value),
	);
}

/**
 * The display name of a served identity. A launcher without `--alias` reports the weights path as
 * the model name, so the section names the weights rather than the mount point.
 */
export function residentDisplayName(id: string): string {
	const basename = id.split(/[\\/]/u).pop() ?? id;
	return basename.replace(/\.gguf$/iu, "") || id;
}

/** Whether a base URL points at a self-hosted server, whose catalog describes one machine's loaded core. */
export function isSelfHostedBaseUrl(baseUrl: string): boolean {
	let host: string;
	try {
		const url = new URL(baseUrl);
		// Port 0 cannot address a listening server, so there is no catalog to read.
		if (url.port === "0") return false;
		host = url.hostname.toLowerCase();
	} catch {
		return false;
	}
	if (host === "localhost" || host === "[::1]" || host.endsWith(".local") || host.endsWith(".localhost")) return true;
	if (!host.includes(".") && !host.includes(":")) return true;
	const octets = host.split(".");
	if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/u.test(octet))) return false;
	const [a, b] = octets.map(Number) as [number, number, number, number];
	if (a === 10 || a === 127 || (a === 192 && b === 168) || (a === 169 && b === 254)) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	return a === 100 && b >= 64 && b <= 127;
}

/** Whether a catalog identity is the one a request addresses: exact id or alias first, substring second. */
export function catalogIdMatches(residentId: string, expected: string): boolean {
	const resident = residentId.toLowerCase();
	const needle = expected.toLowerCase();
	return resident === needle || resident.includes(needle);
}

/**
 * Query a server's model catalog. Both catalog locations are tried, because a base URL carries
 * whichever prefix its provider configured: llama.cpp answers at the root and under `/v1`,
 * servers that only expose one of the two still answer here.
 */
function catalogRequestHeaders(auth: ModelCatalogAuth | undefined): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	const replace = (name: string, value: string | null) => {
		for (const key of Object.keys(headers)) {
			if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
		}
		if (value !== null) headers[name] = value;
	};
	for (const [name, value] of Object.entries(auth?.headers ?? {})) replace(name, value);
	// Only an API key adds the Authorization header, and never over one the provider headers already set.
	if (auth?.apiKey && !Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
		headers.Authorization = `Bearer ${auth.apiKey}`;
	}
	return headers;
}

export async function probeModelCatalog(
	baseUrl: string,
	signal: AbortSignal | undefined,
	auth?: ModelCatalogAuth,
): Promise<ModelCatalogProbe> {
	const trimmed = baseUrl.replace(/\/+$/u, "");
	const urls = [...new Set([`${trimmed}/models`, `${trimmed.replace(/\/v1$/u, "")}/models`])];
	const headers = catalogRequestHeaders(auth);
	let reason = "";
	let retryable = false;
	for (const url of urls) {
		try {
			const response = await fetch(url, { signal, headers });
			if (!response.ok) {
				reason = `the model catalog returned HTTP ${response.status}`;
				if (response.status >= 500) retryable = true;
				continue;
			}
			const payload = await response.json();
			const ids = residentCatalogIds(payload);
			// An empty catalog is a server still loading its model, not a multi-model provider whose
			// catalog determines nothing. Retrying closes the race between loading and the request.
			const empty =
				Array.isArray((payload as { data?: unknown } | null)?.data) &&
				(payload as { data: unknown[] }).data.length === 0;
			if (ids === undefined && empty) {
				return {
					kind: "unreachable",
					reason: "the model catalog is empty while the server loads a model",
					retryable: true,
				};
			}
			// A server that lists its model with a loading status names the resident identity already:
			// it is this server's model, not yet woken. Waiting for it beats sending the declared label,
			// which the next request would rewrite and take the prefill cache down with it.
			if (ids === undefined && catalogReportsLoading(payload)) {
				return {
					kind: "unreachable",
					reason: "the model catalog reports the model is still loading",
					retryable: true,
				};
			}
			return ids === undefined ? { kind: "undetermined" } : { kind: "resident", ids };
		} catch (error) {
			retryable = true;
			reason = error instanceof Error ? error.message : String(error);
		}
	}
	return { kind: "unreachable", reason: reason || "the model catalog could not be queried", retryable };
}

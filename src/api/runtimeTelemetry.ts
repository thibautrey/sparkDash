/**
 * Live request/token telemetry for inference runtimes.
 *
 * The operator backend exposes these read-only views on the same origin as
 * sparkDash (`/api/v1/*`). A plain sparkDash deployment answers with its SPA
 * fallback instead of JSON, which the caller treats as "feature not present".
 * Every field is optional on the wire: absent metrics stay `null` (unknown)
 * and are never coerced to zero.
 */

export const RUNTIME_TELEMETRY_PATH = "/api/v1/telemetry";
export const RUNTIME_ACTIVITY_PATH = "/api/v1/inference/activity";
/** A stalled scrape must not pin the poll loop or leave stale readings marked live. */
const RUNTIME_FETCH_TIMEOUT_MS = 10_000;

export type RuntimeSourceErrorKind = "unsupported" | "unreachable" | "invalid";

/** A telemetry read failed. `unsupported` means the origin does not serve the API. */
export class RuntimeSourceError extends Error {
  readonly kind: RuntimeSourceErrorKind;

  constructor(kind: RuntimeSourceErrorKind) {
    super(`runtime telemetry source ${kind}`);
    this.name = "RuntimeSourceError";
    this.kind = kind;
  }
}

/** One runtime's latest measured values. `null` means the engine did not report it. */
export interface RuntimeTelemetryMetrics {
  sampledAt: string | null;
  available: boolean | null;
  inputTokensTotal: number | null;
  outputTokensTotal: number | null;
  cachedTokensTotal: number | null;
  requestsTotal: number | null;
  requestErrorsTotal: number | null;
  runtimeHealthy: boolean | null;
  requestP95Ms: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  interTokenP50Ms: number | null;
  interTokenP95Ms: number | null;
  prefillTokensPerSecond: number | null;
  decodeTokensPerSecond: number | null;
  speculativeAcceptanceRate: number | null;
  gpuKvCacheUsage: number | null;
  activeRequests: number | null;
  queuedRequests: number | null;
}

export interface RuntimeTelemetryPayload {
  /** Top-level source availability, independent of each runtime's own flag. */
  available: boolean;
  sampledAt: string | null;
  runtimes: Record<string, RuntimeTelemetryMetrics>;
}

export interface RuntimePoolModel {
  profileId: string | null;
  modelId: string | null;
}

export interface RuntimePool {
  id: string;
  name: string | null;
  activeModel: string | null;
  residents: RuntimePoolModel[];
}

/** One completed request from the activity feed, limited to prompt-free numeric fields. */
export interface RuntimeRecentRequest {
  modelId: string | null;
  clusterId: string | null;
  outcome: string | null;
  status: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  decodeTokensPerSecond: number | null;
  finishedAt: number | null;
}

export interface RuntimeActivityPayload {
  pools: RuntimePool[];
  recent: RuntimeRecentRequest[];
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function boolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function normalizeRuntimeEntry(raw: unknown): RuntimeTelemetryMetrics | null {
  if (!isRecord(raw)) return null;
  return {
    sampledAt: text(raw.sampled_at),
    available: boolean(raw.available),
    inputTokensTotal: finiteNumber(raw.input_tokens_total),
    outputTokensTotal: finiteNumber(raw.output_tokens_total),
    cachedTokensTotal: finiteNumber(raw.cached_tokens_total),
    requestsTotal: finiteNumber(raw.requests_total),
    requestErrorsTotal: finiteNumber(raw.request_errors_total),
    runtimeHealthy: boolean(raw.runtime_healthy),
    requestP95Ms: finiteNumber(raw.request_p95_ms),
    ttftP50Ms: finiteNumber(raw.ttft_p50_ms),
    ttftP95Ms: finiteNumber(raw.ttft_p95_ms),
    interTokenP50Ms: finiteNumber(raw.inter_token_p50_ms),
    interTokenP95Ms: finiteNumber(raw.inter_token_p95_ms),
    prefillTokensPerSecond: finiteNumber(raw.prefill_tokens_per_second),
    decodeTokensPerSecond: finiteNumber(raw.decode_tokens_per_second),
    speculativeAcceptanceRate: finiteNumber(raw.speculative_acceptance_rate),
    gpuKvCacheUsage: finiteNumber(raw.gpu_kv_cache_usage),
    activeRequests: finiteNumber(raw.active_requests),
    queuedRequests: finiteNumber(raw.queued_requests),
  };
}

/** Validate the telemetry envelope. Returns `null` when the payload is not this contract. */
export function normalizeRuntimeTelemetry(raw: unknown): RuntimeTelemetryPayload | null {
  if (!isRecord(raw) || !isRecord(raw.runtimes)) return null;
  const runtimes: Record<string, RuntimeTelemetryMetrics> = {};
  for (const [id, value] of Object.entries(raw.runtimes)) {
    if (!id) continue;
    const entry = normalizeRuntimeEntry(value);
    if (entry) runtimes[id] = entry;
  }
  return {
    available: raw.available === true,
    sampledAt: text(raw.sampled_at),
    runtimes,
  };
}

function normalizePool(raw: unknown): RuntimePool | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id);
  if (!id) return null;
  const residents: RuntimePoolModel[] = [];
  if (Array.isArray(raw.resident_models)) {
    for (const item of raw.resident_models) {
      if (!isRecord(item)) continue;
      const resident = { profileId: text(item.profile_id), modelId: text(item.model_id) };
      if (resident.profileId || resident.modelId) residents.push(resident);
    }
  }
  return {
    id,
    name: text(raw.name),
    activeModel: text(raw.active_model),
    residents,
  };
}

function normalizeRecentRequest(raw: unknown): RuntimeRecentRequest | null {
  if (!isRecord(raw)) return null;
  return {
    modelId: text(raw.model_id),
    clusterId: text(raw.cluster_id),
    outcome: text(raw.outcome),
    status: finiteNumber(raw.status),
    durationMs: finiteNumber(raw.duration_ms),
    ttftMs: finiteNumber(raw.ttft_ms),
    inputTokens: finiteNumber(raw.input_tokens),
    outputTokens: finiteNumber(raw.output_tokens),
    cachedTokens: finiteNumber(raw.cached_tokens),
    decodeTokensPerSecond: finiteNumber(raw.decode_tokens_per_second),
    finishedAt: finiteNumber(raw.finished_at),
  };
}

/**
 * Keep only the prompt-free activity fields this block reads. The activity
 * endpoint carries much more; none of it is retained in browser state here.
 */
export function normalizeRuntimeActivity(raw: unknown): RuntimeActivityPayload | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.pools) && !Array.isArray(raw.recent)) return null;
  const pools: RuntimePool[] = [];
  if (Array.isArray(raw.pools)) {
    for (const item of raw.pools) {
      const pool = normalizePool(item);
      if (pool) pools.push(pool);
    }
  }
  const recent: RuntimeRecentRequest[] = [];
  if (Array.isArray(raw.recent)) {
    for (const item of raw.recent) {
      const request = normalizeRecentRequest(item);
      if (request) recent.push(request);
    }
  }
  return { pools, recent };
}

async function fetchJson(path: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(RUNTIME_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new RuntimeSourceError("unreachable");
  }
  if (!response.ok) {
    // 404/405/410/501: this origin does not expose the operator API.
    if ([404, 405, 410, 501].includes(response.status)) throw new RuntimeSourceError("unsupported");
    throw new RuntimeSourceError("unreachable");
  }
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("json")) throw new RuntimeSourceError("unsupported");
  try {
    return await response.json();
  } catch {
    throw new RuntimeSourceError("invalid");
  }
}

/** Read `/api/v1/telemetry`. Throws `RuntimeSourceError`; never surfaces transport details. */
export async function fetchRuntimeTelemetry(): Promise<RuntimeTelemetryPayload> {
  const payload = normalizeRuntimeTelemetry(await fetchJson(RUNTIME_TELEMETRY_PATH));
  if (!payload) throw new RuntimeSourceError("invalid");
  return payload;
}

/** Read `/api/v1/inference/activity` for pool/model names and recent request outcomes. */
export async function fetchRuntimeActivity(): Promise<RuntimeActivityPayload> {
  const payload = normalizeRuntimeActivity(await fetchJson(RUNTIME_ACTIVITY_PATH));
  if (!payload) throw new RuntimeSourceError("invalid");
  return payload;
}

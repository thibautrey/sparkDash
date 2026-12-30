/**
 * Pure derivations and formatting for the Runtime pulse block.
 *
 * The runtime already reports token rates and counters; this module turns
 * consecutive samples into request-rate history, maps runtime ids to the
 * model/pool names the activity feed uses, and derives recent prompt-cache
 * reuse and request outcomes. Nothing here invents a value for a missing
 * metric: unknown stays null and is rendered as an em dash.
 */
import { formatTokensCompact } from "../../shared/tokenFormat";
import type {
  RuntimeActivityPayload,
  RuntimePool,
  RuntimeRecentRequest,
  RuntimeTelemetryMetrics,
  RuntimeTelemetryPayload,
} from "../../api/runtimeTelemetry";

export const RUNTIME_POLL_MS = 5_000;
/** A sample younger than this reads as live; older samples are stale. */
export const RUNTIME_FRESH_MS = 30_000;
/** Rolling window used to derive a stable request rate from cumulative counters. */
export const REQUEST_RATE_WINDOW_MS = 60_000;
/** Points kept per trend line (24 × 5 s = two minutes). */
export const RUNTIME_SERIES_CAP = 24;
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60_000;

export type RuntimeHealth = "live" | "stale" | "unavailable" | "unknown";
export type MeterTone = "normal" | "warn" | "danger";

export interface RuntimeTarget {
  id: string;
  /** Model name when the activity feed resolves it, otherwise the runtime id. */
  name: string;
  /** Pool/host context, e.g. "Spark DeepSeek TP2". */
  context: string;
  clusterId: string | null;
  modelId: string | null;
}

export interface RuntimeSeriesBucket {
  lastSampledAt: string | undefined;
  lastAt: number;
  lastRequestsTotal: number | null;
  anchors: Array<{ at: number; value: number }>;
  requestsPerSec: number | null;
  decode: number[];
  prefill: number[];
  requestRates: number[];
}

export type RuntimeSeriesStore = Record<string, RuntimeSeriesBucket>;

export interface RuntimeRecentStats {
  /** Recognised completed requests: ok + failed. Cancellations are not failures. */
  total: number;
  ok: number;
  failed: number;
  cancelled: number;
  /** ok / total over completed recent requests; null when there are none. */
  successRate: number | null;
  /** Sum(cached) / Sum(input) over recent entries with token usage; null when none. */
  cacheReuse: number | null;
  cacheSamples: number;
}

export interface RuntimePulseCard {
  id: string;
  name: string;
  context: string;
  health: RuntimeHealth;
  /** Age of this runtime's sample at render time; null when unparseable. */
  ageMs: number | null;
  decodeTps: number | null;
  prefillTps: number | null;
  requestsPerSec: number | null;
  kvUsage: number | null;
  activeRequests: number | null;
  queuedRequests: number | null;
  inputTokensTotal: number | null;
  outputTokensTotal: number | null;
  requestsTotal: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  interTokenP50Ms: number | null;
  interTokenP95Ms: number | null;
  requestP95Ms: number | null;
  recent: RuntimeRecentStats;
  series: { decode: number[]; prefill: number[]; requests: number[] };
}

export function createRuntimeSeriesStore(): RuntimeSeriesStore {
  return {};
}

function pushCapped(list: number[], value: number, cap = RUNTIME_SERIES_CAP): void {
  list.push(value);
  if (list.length > cap) list.splice(0, list.length - cap);
}

function emptyBucket(nowMs: number): RuntimeSeriesBucket {
  return {
    lastSampledAt: undefined,
    lastAt: nowMs,
    lastRequestsTotal: null,
    anchors: [],
    requestsPerSec: null,
    decode: [],
    prefill: [],
    requestRates: [],
  };
}

/**
 * Fold a telemetry sample into the per-runtime trend store.
 *
 * A repeated `sampled_at` is ignored so cached polls and React StrictMode
 * double effects do not draw duplicate points. Request rate is the counter
 * delta over up to the last 60 s of fresh samples. A counter that moves
 * backwards is a runtime restart: its rate history restarts too.
 */
export function recordRuntimeSeries(
  store: RuntimeSeriesStore,
  runtimes: Record<string, RuntimeTelemetryMetrics>,
  nowMs: number,
): void {
  for (const [id, entry] of Object.entries(runtimes)) {
    if (entry.available !== true) continue;
    const bucket = store[id] ?? (store[id] = emptyBucket(nowMs));

    if (entry.sampledAt !== null) {
      if (bucket.lastSampledAt === entry.sampledAt) continue;
      bucket.lastSampledAt = entry.sampledAt;
    } else if (bucket.lastAt === nowMs && bucket.lastRequestsTotal !== null) {
      continue;
    }

    if (entry.decodeTokensPerSecond !== null) pushCapped(bucket.decode, entry.decodeTokensPerSecond);
    if (entry.prefillTokensPerSecond !== null) pushCapped(bucket.prefill, entry.prefillTokensPerSecond);

    // A long gap (outage, tab suspended) breaks the rate window instead of
    // averaging one counter delta over minutes.
    if (nowMs - bucket.lastAt > REQUEST_RATE_WINDOW_MS) {
      bucket.anchors = [];
      bucket.lastRequestsTotal = null;
      bucket.requestsPerSec = null;
      bucket.requestRates = [];
    }

    const current = entry.requestsTotal;
    if (current === null) {
      bucket.lastRequestsTotal = null;
      bucket.anchors = [];
      bucket.requestsPerSec = null;
    } else if (bucket.lastRequestsTotal === null) {
      bucket.anchors = [{ at: nowMs, value: current }];
      bucket.lastRequestsTotal = current;
      bucket.requestsPerSec = null;
    } else if (current < bucket.lastRequestsTotal) {
      bucket.anchors = [{ at: nowMs, value: current }];
      bucket.lastRequestsTotal = current;
      bucket.requestsPerSec = null;
      bucket.requestRates = [];
    } else {
      bucket.anchors.push({ at: nowMs, value: current });
      while (bucket.anchors.length > 2 && bucket.anchors[1].at < nowMs - REQUEST_RATE_WINDOW_MS) {
        bucket.anchors.shift();
      }
      const first = bucket.anchors[0];
      const elapsedSeconds = (nowMs - first.at) / 1000;
      if (elapsedSeconds >= 1) {
        const rate = (current - first.value) / elapsedSeconds;
        bucket.requestsPerSec = rate;
        pushCapped(bucket.requestRates, rate);
      }
      bucket.lastRequestsTotal = current;
    }
    bucket.lastAt = nowMs;
  }
}

export function parseSampleMs(sampledAt: string | null | undefined): number | null {
  if (!sampledAt) return null;
  const ms = Date.parse(sampledAt);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Freshness of one runtime's sample. Explicit unavailability wins; without a
 * parseable timestamp a runtime cannot be called live, so it stays unknown.
 */
export function runtimeHealth(entry: RuntimeTelemetryMetrics, nowMs: number): RuntimeHealth {
  if (entry.available === false) return "unavailable";
  if (entry.available !== true) return "unknown";
  const sampledMs = parseSampleMs(entry.sampledAt);
  if (sampledMs === null) return "unknown";
  const age = nowMs - sampledMs;
  if (age < -CLOCK_SKEW_TOLERANCE_MS) return "unknown";
  return age <= RUNTIME_FRESH_MS ? "live" : "stale";
}

export function overallHealth(healths: RuntimeHealth[], transportFailed: boolean): RuntimeHealth {
  if (transportFailed && healths.length > 0) return "stale";
  if (healths.includes("live")) return "live";
  if (healths.includes("stale")) return "stale";
  if (healths.includes("unavailable")) return "unavailable";
  return "unknown";
}

/** Map an operator runtime id onto the pool and model that activity requests carry. */
export function resolveRuntimeTarget(id: string, pools: RuntimePool[]): RuntimeTarget {
  const external = id.startsWith("external:");
  const externalCluster = external ? id.slice("external:".length) : null;
  let pool: RuntimePool | undefined;

  if (external) pool = pools.find((candidate) => candidate.id === externalCluster);
  if (!pool && id.startsWith("model-")) {
    pool = pools.find((candidate) => candidate.residents.some((resident) => resident.profileId === id));
  }
  if (!pool) pool = pools.find((candidate) => candidate.id === id || candidate.name === id);

  let modelId: string | null = null;
  if (id.startsWith("model-")) {
    const resident = pool?.residents.find((candidate) => candidate.profileId === id);
    modelId = resident?.modelId ?? pool?.activeModel ?? null;
  } else {
    modelId = pool?.activeModel ?? pool?.residents[0]?.modelId ?? null;
  }

  return {
    id,
    name: modelId ?? id,
    context: pool?.name ?? externalCluster ?? id,
    clusterId: pool?.id ?? externalCluster,
    modelId,
  };
}

/**
 * Recent completions for one runtime. Matching is exact on cluster id and
 * model id so traffic from another alias or pool is never attributed here.
 */
export function recentForTarget(recent: RuntimeRecentRequest[], target: RuntimeTarget): RuntimeRecentRequest[] {
  if (!target.clusterId || !target.modelId) return [];
  return recent.filter((request) => request.clusterId === target.clusterId && request.modelId === target.modelId);
}

type RequestOutcome = "ok" | "failed" | "cancelled";

function requestOutcome(request: RuntimeRecentRequest): RequestOutcome | null {
  const outcome = request.outcome?.toLowerCase();
  if (outcome === "successful" || outcome === "success" || outcome === "ok") return "ok";
  if (outcome === "failed" || outcome === "failure" || outcome === "error") return "failed";
  if (outcome === "cancelled" || outcome === "canceled") return "cancelled";
  if (outcome) return null;
  if (request.status !== null) {
    if (request.status >= 200 && request.status < 400) return "ok";
    if (request.status >= 400) return "failed";
  }
  return null;
}

export function summarizeRecent(matched: RuntimeRecentRequest[]): RuntimeRecentStats {
  let total = 0;
  let ok = 0;
  let failed = 0;
  let cancelled = 0;
  let inputSum = 0;
  let cachedSum = 0;
  let cacheSamples = 0;

  for (const request of matched) {
    const outcome = requestOutcome(request);
    if (outcome === "ok") {
      ok += 1;
      total += 1;
    } else if (outcome === "failed") {
      failed += 1;
      total += 1;
    } else if (outcome === "cancelled") {
      // Client cancellations (e.g. short embedding timeouts) stay out of the
      // success ratio: they are neither completions nor engine failures.
      cancelled += 1;
    }

    // Prompt-cache reuse describes successful generations only; failed,
    // cancelled or unrecognised entries never contribute token denominators.
    if (outcome !== "ok") continue;
    if (
      request.inputTokens !== null &&
      request.inputTokens > 0 &&
      request.cachedTokens !== null &&
      request.cachedTokens >= 0
    ) {
      inputSum += request.inputTokens;
      cachedSum += request.cachedTokens;
      cacheSamples += 1;
    }
  }

  return {
    total,
    ok,
    failed,
    cancelled,
    successRate: total > 0 ? ok / total : null,
    cacheReuse: cacheSamples > 0 && inputSum > 0 ? Math.min(1, Math.max(0, cachedSum / inputSum)) : null,
    cacheSamples,
  };
}

export function buildRuntimeCards(
  telemetry: RuntimeTelemetryPayload,
  activity: RuntimeActivityPayload | null,
  store: RuntimeSeriesStore,
  nowMs: number,
): RuntimePulseCard[] {
  const pools = activity?.pools ?? [];
  const recent = activity?.recent ?? [];
  const cards = Object.entries(telemetry.runtimes).map(([id, entry]): RuntimePulseCard => {
    const target = resolveRuntimeTarget(id, pools);
    const bucket = store[id];
    const sampledMs = parseSampleMs(entry.sampledAt);
    return {
      id,
      name: target.name,
      context: target.context,
      health: runtimeHealth(entry, nowMs),
      ageMs: sampledMs === null ? null : Math.max(0, nowMs - sampledMs),
      decodeTps: entry.decodeTokensPerSecond,
      prefillTps: entry.prefillTokensPerSecond,
      requestsPerSec: bucket?.requestsPerSec ?? null,
      kvUsage: entry.gpuKvCacheUsage,
      activeRequests: entry.activeRequests,
      queuedRequests: entry.queuedRequests,
      inputTokensTotal: entry.inputTokensTotal,
      outputTokensTotal: entry.outputTokensTotal,
      requestsTotal: entry.requestsTotal,
      ttftP50Ms: entry.ttftP50Ms,
      ttftP95Ms: entry.ttftP95Ms,
      interTokenP50Ms: entry.interTokenP50Ms,
      interTokenP95Ms: entry.interTokenP95Ms,
      requestP95Ms: entry.requestP95Ms,
      recent: summarizeRecent(recentForTarget(recent, target)),
      series: {
        decode: bucket?.decode ?? [],
        prefill: bucket?.prefill ?? [],
        requests: bucket?.requestRates ?? [],
      },
    };
  });
  return cards.sort(
    (a, b) => a.context.localeCompare(b.context) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

export function kvTone(usage: number | null): MeterTone {
  if (usage === null) return "normal";
  if (usage >= 0.95) return "danger";
  if (usage >= 0.85) return "warn";
  return "normal";
}

export function successTone(rate: number | null): MeterTone {
  if (rate === null) return "normal";
  if (rate < 0.8) return "danger";
  if (rate < 0.95) return "warn";
  return "normal";
}

export function clampRatio(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

function trimFixed(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** Token throughput: compact above 10k, whole numbers above 100, up to two decimals below 10. */
export function formatRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "—";
  if (value >= 10_000) return formatTokensCompact(value);
  if (value >= 1000) return Math.round(value).toLocaleString("en-US");
  if (value >= 100) return String(Math.round(value));
  if (value >= 10) return trimFixed(value.toFixed(1));
  return trimFixed(value.toFixed(2));
}

/** Derived request rate; tiny non-zero rates stay visibly non-zero. */
export function formatRequestsPerSecond(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "—";
  if (value === 0) return "0";
  if (value < 0.01) return "<0.01";
  if (value < 100) return trimFixed(value.toFixed(value < 1 ? 2 : 1));
  if (value < 10_000) return Math.round(value).toLocaleString("en-US");
  return formatTokensCompact(value);
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  return `${Math.round(clampRatio(ratio)! * 100)}%`;
}

export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "—";
  return formatTokensCompact(value);
}

export function formatLatencyMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) {
    const seconds = value / 1000;
    const digits = seconds < 10 ? 2 : seconds < 100 ? 1 : 0;
    return `${trimFixed(seconds.toFixed(digits))} s`;
  }
  let seconds = Math.round(value / 1000);
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds -= minutes * 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m ${seconds}s`;
}

export function formatLatencyRange(p50: number | null | undefined, p95: number | null | undefined): string {
  return `${formatLatencyMs(p50)} / ${formatLatencyMs(p95)}`;
}

/** Compact elapsed time for the "updated …" header. */
export function formatAge(ageMs: number | null | undefined): string {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(ageMs)) return "—";
  const ms = Math.max(0, ageMs);
  if (ms < 1000) return "<1s";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${totalSeconds % 60}s`;
  const hours = Math.floor(totalMinutes / 60);
  return `${hours}h ${totalMinutes % 60}m`;
}

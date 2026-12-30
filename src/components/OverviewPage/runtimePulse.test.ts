import { describe, expect, it } from "vitest";
import {
  normalizeRuntimeActivity,
  normalizeRuntimeTelemetry,
  type RuntimeActivityPayload,
  type RuntimePool,
  type RuntimeRecentRequest,
  type RuntimeTelemetryMetrics,
  type RuntimeTelemetryPayload,
} from "../../api/runtimeTelemetry";
import {
  RUNTIME_SERIES_CAP,
  buildRuntimeCards,
  createRuntimeSeriesStore,
  formatAge,
  formatLatencyMs,
  formatLatencyRange,
  formatPercent,
  formatRate,
  formatRequestsPerSecond,
  formatTokens,
  kvTone,
  overallHealth,
  recentForTarget,
  recordRuntimeSeries,
  resolveRuntimeTarget,
  runtimeHealth,
  successTone,
  summarizeRecent,
  type RuntimeRecentStats,
} from "./runtimePulse";

const NOW = Date.parse("2026-12-30T09:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function entry(overrides: Partial<RuntimeTelemetryMetrics> = {}): RuntimeTelemetryMetrics {
  return {
    sampledAt: iso(-2_000),
    available: true,
    inputTokensTotal: 2_854_321_932,
    outputTokensTotal: 25_863_616,
    cachedTokensTotal: null,
    requestsTotal: 67_711,
    requestErrorsTotal: null,
    runtimeHealthy: null,
    requestP95Ms: 480_000,
    ttftP50Ms: 2_500,
    ttftP95Ms: 640_000,
    interTokenP50Ms: 150,
    interTokenP95Ms: 400,
    prefillTokensPerSecond: 19_120.4,
    decodeTokensPerSecond: 184.3,
    speculativeAcceptanceRate: null,
    gpuKvCacheUsage: 0.32673,
    activeRequests: 9,
    queuedRequests: 0,
    ...overrides,
  };
}

function telemetry(runtimes: Record<string, RuntimeTelemetryMetrics>, overrides: Partial<RuntimeTelemetryPayload> = {}): RuntimeTelemetryPayload {
  return { available: true, sampledAt: iso(-2_000), runtimes, ...overrides };
}

const POOLS: RuntimePool[] = [
  {
    id: "remote-f5c4b8c45158",
    name: "Spark DeepSeek TP2",
    activeModel: "deepseek-v4.1-flash",
    residents: [],
  },
  {
    id: "local-28c96f94e56b",
    name: "Unraid GPUs",
    activeModel: "groxaxo/qwen3-embed-8b-gptq",
    residents: [{ profileId: "model-99d5f6e20b4b", modelId: "groxaxo/qwen3-embed-8b-gptq" }],
  },
];

function recent(overrides: Partial<RuntimeRecentRequest> = {}): RuntimeRecentRequest {
  return {
    modelId: "deepseek-v4.1-flash",
    clusterId: "remote-f5c4b8c45158",
    outcome: "successful",
    status: 200,
    durationMs: 8_000,
    ttftMs: 2_000,
    inputTokens: 1_000,
    outputTokens: 100,
    cachedTokens: 800,
    decodeTokensPerSecond: 80,
    finishedAt: NOW / 1000,
    ...overrides,
  };
}

describe("runtime telemetry contract", () => {
  it("accepts the operator envelope and keeps missing metrics null, not zero", () => {
    const parsed = normalizeRuntimeTelemetry({
      available: true,
      sampled_at: iso(-1_000),
      ignored: "not retained",
      runtimes: {
        "external:remote": {
          available: true,
          sampled_at: iso(-1_000),
          decode_tokens_per_second: 0,
          prefill_tokens_per_second: "1200",
          input_tokens_total: undefined,
          requests_total: 5,
          gpu_kv_cache_usage: null,
          active_requests: 0,
          source: "http://private.example/metrics",
        },
        broken: "not an object",
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.available).toBe(true);
    expect(parsed!.sampledAt).toBe(iso(-1_000));
    expect(Object.keys(parsed!.runtimes)).toEqual(["external:remote"]);
    const metrics = parsed!.runtimes["external:remote"];
    expect(metrics.decodeTokensPerSecond).toBe(0);
    expect(metrics.activeRequests).toBe(0);
    expect(metrics.prefillTokensPerSecond).toBeNull();
    expect(metrics.inputTokensTotal).toBeNull();
    expect(metrics.gpuKvCacheUsage).toBeNull();
    expect(metrics.requestsTotal).toBe(5);
    expect(JSON.stringify(parsed)).not.toContain("private.example");
  });

  it("rejects payloads that are not the runtime telemetry contract", () => {
    expect(normalizeRuntimeTelemetry(null)).toBeNull();
    expect(normalizeRuntimeTelemetry("<html>sparkDash</html>")).toBeNull();
    expect(normalizeRuntimeTelemetry({ available: true, runtimes: [] })).toBeNull();
    expect(normalizeRuntimeTelemetry({ detail: "Cluster bridge is unreachable" })).toBeNull();
  });

  it("retains only prompt-free pool and recent numeric fields from activity", () => {
    const parsed = normalizeRuntimeActivity({
      pools: [
        { id: "remote-f5c4b8c45158", name: "Spark DeepSeek TP2", active_model: "deepseek-v4.1-flash", resident_models: null, machines: [{ secret: "ignored" }] },
        { id: "local", name: "Unraid GPUs", active_model: "embed", resident_models: [{ profile_id: "model-1", model_id: "embed", gpu_ids: ["GPU-0"] }] },
      ],
      recent: [
        { id: "req-1", model_id: "deepseek-v4.1-flash", cluster_id: "remote-f5c4b8c45158", outcome: "successful", status: 200, input_tokens: 10, cached_tokens: 8, ttft_ms: 500, prompt: "not retained", base_url: "http://private.example" },
        "bad",
      ],
      active: [{ id: "prompt-like", path: "v1/chat/completions" }],
      totals: { requests: 999 },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.pools).toHaveLength(2);
    expect(parsed!.pools[0].residents).toEqual([]);
    expect(parsed!.pools[1].residents).toEqual([{ profileId: "model-1", modelId: "embed" }]);
    expect(parsed!.recent).toHaveLength(1);
    expect(parsed!.recent[0]).toMatchObject({ modelId: "deepseek-v4.1-flash", inputTokens: 10, cachedTokens: 8, ttftMs: 500 });
    expect(JSON.stringify(parsed)).not.toMatch(/private\.example|prompt|secret|GPU-0|req-1|prompt-like/);
    expect(normalizeRuntimeActivity({ detail: "Not Found" })).toBeNull();
  });
});

describe("runtime identity and health", () => {
  it("maps external and resident runtime ids to their pool and model", () => {
    expect(resolveRuntimeTarget("external:remote-f5c4b8c45158", POOLS)).toMatchObject({
      name: "deepseek-v4.1-flash",
      context: "Spark DeepSeek TP2",
      clusterId: "remote-f5c4b8c45158",
      modelId: "deepseek-v4.1-flash",
    });
    expect(resolveRuntimeTarget("model-99d5f6e20b4b", POOLS)).toMatchObject({
      name: "groxaxo/qwen3-embed-8b-gptq",
      context: "Unraid GPUs",
      clusterId: "local-28c96f94e56b",
      modelId: "groxaxo/qwen3-embed-8b-gptq",
    });
    expect(resolveRuntimeTarget("external:unknown-cluster", POOLS)).toMatchObject({
      name: "external:unknown-cluster",
      context: "unknown-cluster",
      clusterId: "unknown-cluster",
      modelId: null,
    });
  });

  it("distinguishes fresh, stale, unavailable and unverifiable runtimes", () => {
    expect(runtimeHealth(entry({ sampledAt: iso(-30_000) }), NOW)).toBe("live");
    expect(runtimeHealth(entry({ sampledAt: iso(-30_001) }), NOW)).toBe("stale");
    expect(runtimeHealth(entry({ sampledAt: iso(-120_000) }), NOW)).toBe("stale");
    expect(runtimeHealth(entry({ available: false }), NOW)).toBe("unavailable");
    expect(runtimeHealth(entry({ available: null }), NOW)).toBe("unknown");
    expect(runtimeHealth(entry({ sampledAt: null }), NOW)).toBe("unknown");
    expect(runtimeHealth(entry({ sampledAt: "not-a-date" }), NOW)).toBe("unknown");
    expect(runtimeHealth(entry({ sampledAt: iso(240_000) }), NOW)).toBe("live");
    expect(runtimeHealth(entry({ sampledAt: iso(360_000) }), NOW)).toBe("unknown");
  });

  it("summarises overall health without hiding a live source or a lost transport", () => {
    expect(overallHealth(["live", "unavailable"], false)).toBe("live");
    expect(overallHealth(["stale", "unknown"], false)).toBe("stale");
    expect(overallHealth(["unavailable", "unknown"], false)).toBe("unavailable");
    expect(overallHealth(["unknown"], false)).toBe("unknown");
    expect(overallHealth([], false)).toBe("unknown");
    expect(overallHealth(["live"], true)).toBe("stale");
    expect(overallHealth([], true)).toBe("unknown");
  });
});

describe("runtime trend store", () => {
  it("derives request rate from counter deltas after the second fresh sample", () => {
    const store = createRuntimeSeriesStore();
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s0", requestsTotal: 100, decodeTokensPerSecond: 184, prefillTokensPerSecond: null }) }, NOW);
    expect(store.r.decode).toEqual([184]);
    expect(store.r.prefill).toEqual([]);
    expect(store.r.requestsPerSec).toBeNull();
    expect(store.r.requestRates).toEqual([]);

    // A cached poll with the same sampled_at adds nothing.
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s0", requestsTotal: 108, decodeTokensPerSecond: 999 }) }, NOW + 5_000);
    expect(store.r.decode).toEqual([184]);
    expect(store.r.requestsPerSec).toBeNull();

    recordRuntimeSeries(store, { r: entry({ sampledAt: "s1", requestsTotal: 105, decodeTokensPerSecond: 200, prefillTokensPerSecond: 0 }) }, NOW + 5_000);
    expect(store.r.requestsPerSec).toBe(1);
    expect(store.r.requestRates).toEqual([1]);
    expect(store.r.decode).toEqual([184, 200]);
    // Measured zero is a real point; null is not.
    expect(store.r.prefill).toEqual([0]);

    recordRuntimeSeries(store, { r: entry({ sampledAt: "s2", requestsTotal: 110, decodeTokensPerSecond: null, prefillTokensPerSecond: 100 }) }, NOW + 10_000);
    expect(store.r.requestsPerSec).toBe(1);
    expect(store.r.decode).toEqual([184, 200]);
    expect(store.r.prefill).toEqual([0, 100]);
  });

  it("restarts request-rate history when a counter moves backwards", () => {
    const store = createRuntimeSeriesStore();
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s0", requestsTotal: 100 }) }, NOW);
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s1", requestsTotal: 110 }) }, NOW + 5_000);
    expect(store.r.requestsPerSec).toBe(2);
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s2", requestsTotal: 4 }) }, NOW + 10_000);
    expect(store.r.requestsPerSec).toBeNull();
    expect(store.r.requestRates).toEqual([]);
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s3", requestsTotal: 8 }) }, NOW + 15_000);
    expect(store.r.requestsPerSec).toBe(0.8);
    expect(store.r.requestRates).toEqual([0.8]);
  });

  it("does not average a counter delta across a long gap or count unavailable samples", () => {
    const store = createRuntimeSeriesStore();
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s0", requestsTotal: 10 }) }, NOW);
    recordRuntimeSeries(store, { r: entry({ sampledAt: "down", available: false, requestsTotal: 999, decodeTokensPerSecond: 999 }) }, NOW + 30_000);
    expect(store.r.decode).toEqual([184.3]);
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s1", requestsTotal: 70 }) }, NOW + 120_000);
    expect(store.r.requestsPerSec).toBeNull();
    expect(store.r.requestRates).toEqual([]);
    recordRuntimeSeries(store, { r: entry({ sampledAt: "s2", requestsTotal: 75 }) }, NOW + 125_000);
    expect(store.r.requestsPerSec).toBe(1);
  });

  it("caps every trend at 24 points", () => {
    const store = createRuntimeSeriesStore();
    for (let i = 0; i < 30; i += 1) {
      recordRuntimeSeries(
        store,
        { r: entry({ sampledAt: `s${i}`, requestsTotal: 100 + i * 5 }) },
        NOW + i * 5_000,
      );
    }
    expect(RUNTIME_SERIES_CAP).toBe(24);
    expect(store.r.decode).toHaveLength(24);
    expect(store.r.prefill).toHaveLength(24);
    expect(store.r.requestRates).toHaveLength(24);
    expect(store.r.requestsPerSec).toBe(1);
  });
});

describe("recent request attribution", () => {
  it("matches only the runtime's own cluster and model", () => {
    const target = resolveRuntimeTarget("external:remote-f5c4b8c45158", POOLS);
    const local = resolveRuntimeTarget("model-99d5f6e20b4b", POOLS);
    const feed = [
      recent(),
      recent({ modelId: "deepseek-v4.1-flash-weightless" }),
      recent({ clusterId: "remote-other" }),
      recent({ modelId: "groxaxo/qwen3-embed-8b-gptq", clusterId: "local-28c96f94e56b", inputTokens: 0, cachedTokens: 0 }),
    ];
    expect(recentForTarget(feed, target)).toHaveLength(1);
    expect(recentForTarget(feed, local)).toHaveLength(1);
    expect(recentForTarget(feed, resolveRuntimeTarget("external:unknown", POOLS))).toEqual([]);
  });

  it("derives success rate and prompt-cache reuse from recent usage only", () => {
    const stats = summarizeRecent([
      recent({ inputTokens: 1_000, cachedTokens: 800 }),
      recent({ inputTokens: 500, cachedTokens: 450 }),
      recent({ outcome: "failed", status: null, inputTokens: null, cachedTokens: null }),
      recent({ outcome: "cancelled", status: null, inputTokens: 0, cachedTokens: 0 }),
      recent({ outcome: null, status: 503 }),
      recent({ outcome: "mystery" }),
    ]);
    expect(stats).toMatchObject({ total: 4, ok: 2, failed: 2, cancelled: 1, cacheSamples: 2 });
    expect(stats.successRate).toBeCloseTo(0.5);
    expect(stats.cacheReuse).toBeCloseTo(1250 / 1500);
  });

  it("does not turn client cancellations into a failing success rate", () => {
    const stats = summarizeRecent([
      recent({ outcome: "cancelled", status: null, inputTokens: null, cachedTokens: null }),
      recent({ outcome: "cancelled", status: null, inputTokens: null, cachedTokens: null }),
    ]);
    expect(stats).toMatchObject({ total: 0, ok: 0, failed: 0, cancelled: 2, successRate: null, cacheReuse: null, cacheSamples: 0 });
  });

  it("keeps unknown stats null instead of inventing a zero rate", () => {
    const empty: RuntimeRecentStats = summarizeRecent([]);
    expect(empty).toMatchObject({ total: 0, ok: 0, failed: 0, cancelled: 0, successRate: null, cacheReuse: null, cacheSamples: 0 });
    const noUsage = summarizeRecent([recent({ inputTokens: null, cachedTokens: null })]);
    expect(noUsage.successRate).toBe(1);
    expect(noUsage.cacheReuse).toBeNull();
    expect(summarizeRecent([recent({ inputTokens: 100, cachedTokens: 150 })]).cacheReuse).toBe(1);
  });
});

describe("runtime pulse cards", () => {
  it("sorts runtimes by context and joins activity enrichment with live series", () => {
    const store = createRuntimeSeriesStore();
    const runtimes = {
      "model-99d5f6e20b4b": entry({
        sampledAt: iso(-2_000),
        inputTokensTotal: 160_752,
        outputTokensTotal: 0,
        requestsTotal: 1_157,
        decodeTokensPerSecond: 0,
        prefillTokensPerSecond: 0,
        gpuKvCacheUsage: 0,
        activeRequests: 0,
        ttftP50Ms: 40,
        ttftP95Ms: 2_500,
        interTokenP50Ms: 10,
        interTokenP95Ms: 10,
        requestP95Ms: 2_000,
      }),
      "external:remote-f5c4b8c45158": entry(),
    };
    recordRuntimeSeries(store, runtimes, NOW - 1_000);
    const feed: RuntimeActivityPayload = {
      pools: POOLS,
      recent: [
        recent({ inputTokens: 1_000, cachedTokens: 900, outcome: "successful" }),
        recent({ inputTokens: 1_000, cachedTokens: 900, outcome: "successful" }),
        recent({ outcome: "failed", inputTokens: null, cachedTokens: null }),
      ],
    };
    const cards = buildRuntimeCards(telemetry(runtimes), feed, store, NOW);
    expect(cards.map((card) => card.name)).toEqual(["deepseek-v4.1-flash", "groxaxo/qwen3-embed-8b-gptq"]);

    const remote = cards[0];
    expect(remote).toMatchObject({
      context: "Spark DeepSeek TP2",
      health: "live",
      ageMs: 2_000,
      decodeTps: 184.3,
      prefillTps: 19_120.4,
      kvUsage: 0.32673,
      activeRequests: 9,
      queuedRequests: 0,
      inputTokensTotal: 2_854_321_932,
      ttftP50Ms: 2_500,
      requestP95Ms: 480_000,
    });
    expect(remote.series.decode).toEqual([184.3]);
    expect(remote.recent.total).toBe(3);
    expect(remote.recent.cacheReuse).toBeCloseTo(0.9);
    expect(remote.recent.cacheSamples).toBe(2);

    const local = cards[1];
    expect(local).toMatchObject({ context: "Unraid GPUs", decodeTps: 0, activeRequests: 0 });
    expect(local.recent.total).toBe(0);
    expect(local.recent.cacheReuse).toBeNull();
  });
});

describe("runtime pulse formatting and tones", () => {
  it("colors only attention states: KV pressure and failing requests", () => {
    expect(kvTone(null)).toBe("normal");
    expect(kvTone(0.5)).toBe("normal");
    expect(kvTone(0.85)).toBe("warn");
    expect(kvTone(0.95)).toBe("danger");
    expect(successTone(null)).toBe("normal");
    expect(successTone(0.96)).toBe("normal");
    expect(successTone(0.95)).toBe("normal");
    expect(successTone(0.94)).toBe("warn");
    expect(successTone(0.8)).toBe("warn");
    expect(successTone(0.79)).toBe("danger");
  });

  it("formats token and request rates compactly without turning unknown into zero", () => {
    expect(formatRate(null)).toBe("—");
    expect(formatRate(0)).toBe("0");
    expect(formatRate(0.123)).toBe("0.12");
    expect(formatRate(5.5)).toBe("5.5");
    expect(formatRate(184.3)).toBe("184");
    expect(formatRate(217.95)).toBe("218");
    expect(formatRate(6_401.8)).toBe("6,402");
    expect(formatRate(19_120.4)).toBe("19.1k");
    expect(formatRate(2_850_000)).toBe("2.85M");

    expect(formatRequestsPerSecond(null)).toBe("—");
    expect(formatRequestsPerSecond(0)).toBe("0");
    expect(formatRequestsPerSecond(0.004)).toBe("<0.01");
    expect(formatRequestsPerSecond(0.25)).toBe("0.25");
    expect(formatRequestsPerSecond(1)).toBe("1");
    expect(formatRequestsPerSecond(12.34)).toBe("12.3");
    expect(formatRequestsPerSecond(1_234)).toBe("1,234");
  });

  it("formats ratios, counters and latencies for the aligned rows", () => {
    expect(formatPercent(null)).toBe("—");
    expect(formatPercent(0.32673)).toBe("33%");
    expect(formatPercent(0.94)).toBe("94%");
    expect(formatPercent(1.2)).toBe("100%");
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(67_711)).toBe("67.7k");
    expect(formatLatencyMs(null)).toBe("—");
    expect(formatLatencyMs(150)).toBe("150 ms");
    expect(formatLatencyMs(2_500)).toBe("2.5 s");
    expect(formatLatencyMs(10_031)).toBe("10 s");
    expect(formatLatencyMs(480_000)).toBe("8m 0s");
    expect(formatLatencyMs(640_000)).toBe("10m 40s");
    expect(formatLatencyMs(3_723_000)).toBe("1h 2m");
    expect(formatLatencyRange(150, 400)).toBe("150 ms / 400 ms");
    expect(formatLatencyRange(null, 400)).toBe("— / 400 ms");
    expect(formatLatencyRange(undefined, undefined)).toBe("— / —");
    expect(formatAge(null)).toBe("—");
    expect(formatAge(400)).toBe("<1s");
    expect(formatAge(2_500)).toBe("2s");
    expect(formatAge(65_000)).toBe("1m 5s");
    expect(formatAge(3_725_000)).toBe("1h 2m");
  });
});

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RuntimeActivityPayload,
  RuntimePool,
  RuntimeRecentRequest,
  RuntimeTelemetryMetrics,
  RuntimeTelemetryPayload,
} from "../../api/runtimeTelemetry";

vi.mock("../../api/runtimeTelemetry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/runtimeTelemetry")>();
  return { ...actual, fetchRuntimeTelemetry: vi.fn(), fetchRuntimeActivity: vi.fn() };
});

import { RuntimeSourceError, fetchRuntimeActivity, fetchRuntimeTelemetry } from "../../api/runtimeTelemetry";
import { cleanupRenders, flush, render } from "../../testing/render";
import { RuntimePulsePanel } from "./RuntimePulsePanel";

const NOW = Date.parse("2026-12-30T09:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const fetchTelemetry = vi.mocked(fetchRuntimeTelemetry);
const fetchActivity = vi.mocked(fetchRuntimeActivity);

const POOLS: RuntimePool[] = [
  { id: "remote-f5c4b8c45158", name: "Spark DeepSeek TP2", activeModel: "deepseek-v4.1-flash", residents: [] },
  {
    id: "local-28c96f94e56b",
    name: "Unraid GPUs",
    activeModel: "groxaxo/qwen3-embed-8b-gptq",
    residents: [{ profileId: "model-99d5f6e20b4b", modelId: "groxaxo/qwen3-embed-8b-gptq" }],
  },
];

function metrics(overrides: Partial<RuntimeTelemetryMetrics> = {}): RuntimeTelemetryMetrics {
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

function liveTelemetry(runtimes: Record<string, RuntimeTelemetryMetrics> = { "external:remote-f5c4b8c45158": metrics() }, sampledAt = iso(-2_000)): RuntimeTelemetryPayload {
  return { available: true, sampledAt, runtimes };
}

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
    cachedTokens: 900,
    decodeTokensPerSecond: 80,
    finishedAt: NOW / 1000,
    ...overrides,
  };
}

const ACTIVITY: RuntimeActivityPayload = {
  pools: POOLS,
  // Mirrors the live mix: mostly successful cached generations, with a failed request in the recent window.
  recent: [
    ...Array.from({ length: 9 }, () => recent()),
    recent({ outcome: "failed", status: null, inputTokens: null, cachedTokens: null }),
  ],
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  fetchTelemetry.mockResolvedValue(liveTelemetry());
  fetchActivity.mockResolvedValue(ACTIVITY);
});

afterEach(() => {
  cleanupRenders();
  vi.useRealTimers();
});

async function poll(ms = 5_000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

describe("RuntimePulsePanel", () => {
  it("shows live request and token performance with pool and model names", async () => {
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    const text = container.textContent ?? "";

    expect(text).toContain("Runtime pulse");
    expect(text).toContain("Live");
    expect(text).toContain("Updated 2s ago");
    expect(text).toContain("polls every 5s");
    expect(text).toContain("deepseek-v4.1-flash");
    expect(text).toContain("Spark DeepSeek TP2");
    expect(text).toContain("184 tok/s");
    expect(text).toContain("19.1k tok/s");
    expect(text).toContain("measuring…");
    expect(text).toContain("33% · 9 active · 0 queued");
    expect(text).toContain("90% reused · 9 recent");
    expect(text).toContain("90% ok · 9 of 10 recent");
    expect(text).toContain("2.5 s / 10m 40s");
    expect(text).toContain("150 ms / 400 ms");
    expect(text).toContain("8m 0s");
    expect(text).toContain("2.85B");
    expect(text).toContain("25.9M");
    expect(text).toContain("67.7k");

    const warn = container.querySelector(".rp-row__reading.is-warn");
    expect(warn?.textContent).toBe("90% ok · 9 of 10 recent");
    // Two healthy ratio bars (KV cache, prompt cache) are quiet gray; success is amber-tinted.
    expect(container.querySelectorAll(".rp-meter--normal .rp-meter__fill")).toHaveLength(2);
    expect(container.querySelectorAll(".rp-meter--warn .rp-meter__fill")).toHaveLength(1);
    expect(container.querySelectorAll(".rp-meter--danger")).toHaveLength(0);
    expect(text).not.toMatch(/Bearer|private|source/);
  });

  it("derives the request rate from fresh counter samples and grows trend lines", async () => {
    fetchTelemetry
      .mockResolvedValueOnce(liveTelemetry({ "external:remote-f5c4b8c45158": metrics({ sampledAt: iso(-5_000), requestsTotal: 100 }) }, iso(-5_000)))
      .mockResolvedValueOnce(liveTelemetry({ "external:remote-f5c4b8c45158": metrics({ sampledAt: iso(0), requestsTotal: 105, decodeTokensPerSecond: 190 }) }, iso(0)))
      .mockResolvedValueOnce(liveTelemetry({ "external:remote-f5c4b8c45158": metrics({ sampledAt: iso(5_000), requestsTotal: 110, decodeTokensPerSecond: 195 }) }, iso(5_000)));

    const { container } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.textContent).toContain("measuring…");
    expect(container.querySelectorAll(".rp-trend-empty")).toHaveLength(3);
    expect(container.querySelectorAll(".rp-trend svg")).toHaveLength(0);

    await poll();
    expect(container.textContent).toContain("1 req/s");
    expect(container.textContent).toContain("190 tok/s");
    expect(container.querySelectorAll(".rp-trend svg")).toHaveLength(2);

    await poll();
    expect(container.textContent).toContain("1 req/s");
    expect(container.textContent).toContain("195 tok/s");
    expect(container.querySelectorAll(".rp-trend svg")).toHaveLength(3);
    expect(fetchTelemetry).toHaveBeenCalledTimes(3);
    expect(fetchActivity).toHaveBeenCalledTimes(3);
  });

  it("keeps measured zero distinct from an unknown reading", async () => {
    const unknown = Object.fromEntries(
      Object.entries(metrics()).map(([key, value]) => [key, key === "sampledAt" || key === "available" ? value : null]),
    ) as unknown as RuntimeTelemetryMetrics;
    fetchTelemetry.mockResolvedValue(
      liveTelemetry({
        "model-99d5f6e20b4b": metrics({
          decodeTokensPerSecond: 0,
          prefillTokensPerSecond: 0,
          gpuKvCacheUsage: 0,
          activeRequests: 0,
          queuedRequests: 0,
          inputTokensTotal: 160_752,
          outputTokensTotal: 0,
          requestsTotal: 1_157,
          ttftP50Ms: 40,
          ttftP95Ms: 2_500,
          interTokenP50Ms: 10,
          interTokenP95Ms: 10,
          requestP95Ms: 2_000,
        }),
        "external:unknown": unknown,
      }),
    );
    fetchActivity.mockResolvedValue({ pools: POOLS, recent: [] });

    const { container } = render(<RuntimePulsePanel />);
    await flush();
    const cards = [...container.querySelectorAll<HTMLElement>(".rp-card")];
    expect(cards).toHaveLength(2);

    const local = cards.find((card) => card.getAttribute("aria-label") === "groxaxo/qwen3-embed-8b-gptq")!;
    expect(local.textContent).toContain("0 tok/s");
    expect(local.textContent).toContain("0% · 0 active · 0 queued");
    expect(local.textContent).toContain("— · no recent usage");
    // Measured zero still draws a 0% KV fill; recent cache/success stay unknown because no local request was sampled.
    const localFill = local.querySelector<HTMLElement>(".rp-meter__fill")!;
    expect(local.querySelectorAll(".rp-meter__fill")).toHaveLength(1);
    expect(localFill.style.width).toBe("0%");
    expect(local.querySelectorAll(".rp-meter--unknown")).toHaveLength(2);

    const unknownCard = cards.find((card) => card.getAttribute("aria-label") === "external:unknown")!;
    expect(unknownCard.textContent).toContain("—");
    expect(unknownCard.textContent).not.toMatch(/0 tok\/s|0% ·|req\/s/);
    expect(unknownCard.querySelectorAll(".rp-meter__fill")).toHaveLength(0);
    expect(unknownCard.querySelectorAll(".rp-meter--unknown")).toHaveLength(3);
    expect(unknownCard.querySelectorAll(".rp-totals b.is-unknown")).toHaveLength(3);
    expect(unknownCard.querySelectorAll(".rp-latency dd.is-unknown")).toHaveLength(3);
  });

  it("shows a valid unavailable telemetry answer as an explicit unknown state", async () => {
    fetchTelemetry.mockResolvedValue({ available: false, sampledAt: null, runtimes: {} });
    fetchActivity.mockResolvedValue({ pools: [], recent: [] });
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.textContent).toContain("Runtime pulse");
    expect(container.textContent).toContain("Unavailable");
    expect(container.textContent).toContain("Runtime telemetry is unavailable. Request and token readings are unknown.");
    expect(container.querySelector(".rp-status--unavailable")).not.toBeNull();
    expect(container.querySelectorAll(".rp-card")).toHaveLength(0);
  });

  it("does not present an unavailable runtime's old numbers as live", async () => {
    fetchTelemetry.mockResolvedValue(
      liveTelemetry({
        "external:remote-f5c4b8c45158": metrics({ available: false, decodeTokensPerSecond: 500, requestsTotal: 5 }),
      }),
    );
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    const card = container.querySelector<HTMLElement>(".rp-card")!;
    expect(card.className).toContain("rp-card--unavailable");
    expect(card.textContent).toContain("Unavailable");
    expect(card.textContent).toContain("This runtime is not reporting. Its request and token readings are unknown.");
    expect(card.textContent).not.toMatch(/500 tok\/s|500|tok\/s/);
    expect(card.querySelectorAll(".rp-meter, .rp-trend, .rp-totals").length).toBe(0);
    expect(container.querySelector(".rp-status--unavailable")).not.toBeNull();
  });

  it("marks the panel stale when the transport drops after a live sample, then recovers", async () => {
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.textContent).toContain("Live");
    expect(container.querySelector(".rp-status--live")).not.toBeNull();

    fetchTelemetry.mockRejectedValueOnce(new RuntimeSourceError("unreachable"));
    await poll();
    expect(container.textContent).toContain("Stale");
    expect(container.querySelector(".rp-status--stale")).not.toBeNull();
    expect(container.querySelector(".rp-card--stale")).not.toBeNull();
    expect(container.textContent).toContain("Connection lost — showing the last sample received. Readings may be out of date.");
    expect(container.textContent).toContain("184 tok/s");
    expect(container.textContent).toContain("Updated ");

    const fresh = liveTelemetry({ "external:remote-f5c4b8c45158": metrics({ sampledAt: iso(5_000), decodeTokensPerSecond: 205 }) }, iso(5_000));
    fetchTelemetry.mockResolvedValueOnce(fresh);
    await poll();
    expect(container.querySelector(".rp-status--live")).not.toBeNull();
    expect(container.querySelector(".rp-card--live")).not.toBeNull();
    expect(container.querySelector(".rp-notice")).toBeNull();
    expect(container.textContent).toContain("205 tok/s");
  });

  it("marks an aged sample stale even while the transport still answers", async () => {
    fetchTelemetry.mockResolvedValue(
      liveTelemetry({ "external:remote-f5c4b8c45158": metrics({ sampledAt: iso(-45_000) }) }, iso(-45_000)),
    );
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.querySelector(".rp-status--stale")).not.toBeNull();
    expect(container.querySelector(".rp-card--stale")).not.toBeNull();
    expect(container.textContent).toContain("Updated 45s ago");
    expect(container.querySelector(".rp-notice")).toBeNull();
  });

  it("hides itself and stops polling when the origin does not serve the operator API", async () => {
    fetchTelemetry.mockRejectedValue(new RuntimeSourceError("unsupported"));
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.textContent).toBe("");
    expect(container.querySelector(".rp")).toBeNull();
    await poll(15_000);
    expect(fetchTelemetry).toHaveBeenCalledTimes(1);
    expect(fetchActivity).toHaveBeenCalledTimes(1);
  });

  it("retries while unreachable, then appears once telemetry answers", async () => {
    fetchTelemetry.mockRejectedValueOnce(new RuntimeSourceError("unreachable"));
    const { container } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.textContent).toBe("");
    await poll();
    expect(container.textContent).toContain("Runtime pulse");
    expect(container.textContent).toContain("Live");
    expect(fetchTelemetry).toHaveBeenCalledTimes(2);
  });

  it("clears its poll timer on unmount", async () => {
    const { container, root } = render(<RuntimePulsePanel />);
    await flush();
    expect(container.textContent).toContain("Runtime pulse");
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    await poll(20_000);
    expect(fetchTelemetry).toHaveBeenCalledTimes(1);
  });
});

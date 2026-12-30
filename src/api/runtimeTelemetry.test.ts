import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RUNTIME_ACTIVITY_PATH,
  RUNTIME_TELEMETRY_PATH,
  RuntimeSourceError,
  fetchRuntimeActivity,
  fetchRuntimeTelemetry,
} from "./runtimeTelemetry";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function failure(promise: Promise<unknown>): Promise<RuntimeSourceError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RuntimeSourceError);
    return error as RuntimeSourceError;
  }
  throw new Error("expected the read to fail");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runtime telemetry client", () => {
  it("reads the same-origin operator API without caching and normalises the result", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json({
        available: true,
        sampled_at: "2026-12-30T09:00:00Z",
        runtimes: { "external:remote": { available: true, decode_tokens_per_second: 184.3, active_requests: 0 } },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const telemetry = await fetchRuntimeTelemetry();
    expect(telemetry.available).toBe(true);
    expect(telemetry.runtimes["external:remote"]).toMatchObject({ decodeTokensPerSecond: 184.3, activeRequests: 0, queuedRequests: null });
    expect(fetchMock).toHaveBeenCalledWith(
      RUNTIME_TELEMETRY_PATH,
      expect.objectContaining({ cache: "no-store", headers: { Accept: "application/json" } }),
    );
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats the sparkDash SPA fallback and absent routes as unsupported, not as JSON data", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("<!DOCTYPE html><html></html>", { status: 200, headers: { "Content-Type": "text/html" } }))
      .mockResolvedValueOnce(json({ detail: "Not Found" }, 404));
    vi.stubGlobal("fetch", fetchMock);
    expect((await failure(fetchRuntimeTelemetry())).kind).toBe("unsupported");
    expect((await failure(fetchRuntimeActivity())).kind).toBe("unsupported");
  });

  it("keeps gateway failures, malformed JSON and network errors retryable without leaking details", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ detail: "Cluster bridge is unreachable" }, 502))
      .mockResolvedValueOnce(new Response("{not json", { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockRejectedValueOnce(new TypeError("Bearer secret-token http://private.example refused"));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = await failure(fetchRuntimeTelemetry());
    expect(gateway.kind).toBe("unreachable");
    expect(gateway.message).not.toMatch(/bridge|private|secret/);
    expect((await failure(fetchRuntimeTelemetry())).kind).toBe("invalid");
    const network = await failure(fetchRuntimeTelemetry());
    expect(network.kind).toBe("unreachable");
    expect(network.message).not.toMatch(/Bearer|secret|private/);
  });

  it("rejects a JSON answer that is not the telemetry contract", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ available: false, detail: "different api" }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await failure(fetchRuntimeTelemetry())).kind).toBe("invalid");
    fetchMock.mockResolvedValueOnce(json({ detail: "different api" }));
    expect((await failure(fetchRuntimeActivity())).kind).toBe("invalid");
  });

  it("normalises activity pools and recent requests from the operator API", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json({
        pools: [{ id: "remote-1", name: "Spark DeepSeek TP2", active_model: "deepseek-v4.1-flash", resident_models: [] }],
        recent: [{ model_id: "deepseek-v4.1-flash", cluster_id: "remote-1", outcome: "successful", status: 200, input_tokens: 10, cached_tokens: 8 }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const activity = await fetchRuntimeActivity();
    expect(fetchMock).toHaveBeenCalledWith(RUNTIME_ACTIVITY_PATH, expect.objectContaining({ cache: "no-store" }));
    expect(activity.pools[0]).toMatchObject({ id: "remote-1", name: "Spark DeepSeek TP2", activeModel: "deepseek-v4.1-flash" });
    expect(activity.recent[0]).toMatchObject({ modelId: "deepseek-v4.1-flash", clusterId: "remote-1", outcome: "successful", inputTokens: 10, cachedTokens: 8 });
  });
});

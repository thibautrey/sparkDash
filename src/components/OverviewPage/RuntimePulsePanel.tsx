import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  RuntimeSourceError,
  fetchRuntimeActivity,
  fetchRuntimeTelemetry,
  type RuntimeActivityPayload,
  type RuntimeTelemetryPayload,
} from "../../api/runtimeTelemetry";
import { ActivityIcon } from "../ui/icons";
import { Panel } from "../ui/Panel";
import { TrendLine } from "../ui/TrendLine";
import {
  RUNTIME_POLL_MS,
  buildRuntimeCards,
  clampRatio,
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
  parseSampleMs,
  recordRuntimeSeries,
  successTone,
  type MeterTone,
  type RuntimeHealth,
  type RuntimePulseCard,
  type RuntimeSeriesStore,
} from "./runtimePulse";
import "../../styles/runtimePulse.css";

function latestSampleMs(telemetry: RuntimeTelemetryPayload): number | null {
  let latest = parseSampleMs(telemetry.sampledAt);
  for (const entry of Object.values(telemetry.runtimes)) {
    if (entry.available !== true) continue;
    const ms = parseSampleMs(entry.sampledAt);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

function TrendRow({
  label,
  reading,
  values,
  unknown = false,
}: {
  label: string;
  reading: string;
  values: readonly number[];
  unknown?: boolean;
}) {
  return (
    <div className="rp-row">
      <div className="rp-row__head">
        <span className="rp-row__label">{label}</span>
        <span className={`rp-row__reading${unknown ? " is-unknown" : ""}`}>{reading}</span>
      </div>
      {values.length >= 2 ? (
        <TrendLine data={values} height={28} color="var(--color-muted-strong)" min={0} className="rp-trend" />
      ) : (
        <div className="rp-trend-empty" aria-hidden>
          <i />
        </div>
      )}
    </div>
  );
}

function Meter({
  value,
  tone = "normal",
}: {
  value: number | null;
  tone?: MeterTone;
}) {
  if (value === null) return <div className="rp-meter rp-meter--unknown" aria-hidden />;
  const pct = Math.round(clampRatio(value)! * 10_000) / 100;
  return (
    <div className={`rp-meter rp-meter--${tone}`} aria-hidden>
      <div className="rp-meter__track">
        <div className="rp-meter__fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function RuntimeCard({ card }: { card: RuntimePulseCard }) {
  const { t } = useTranslation("overview");
  const healthText: Record<RuntimeHealth, string> = {
    live: t("runtimePulse.status.live"),
    stale: t("runtimePulse.status.stale"),
    unavailable: t("runtimePulse.status.unavailable"),
    unknown: t("runtimePulse.status.unknown"),
  };

  const dash = "—";
  const decodeReading = card.decodeTps === null ? dash : `${formatRate(card.decodeTps)} tok/s`;
  const prefillReading = card.prefillTps === null ? dash : `${formatRate(card.prefillTps)} tok/s`;
  const requestReading =
    card.requestsPerSec !== null
      ? `${formatRequestsPerSecond(card.requestsPerSec)} req/s`
      : card.requestsTotal !== null
        ? t("runtimePulse.measuring")
        : dash;

  const usage = card.kvUsage === null ? dash : formatPercent(card.kvUsage);
  const kvReading =
    card.activeRequests === null && card.queuedRequests === null
      ? usage
      : t("runtimePulse.kvReading", {
          usage,
          active: card.activeRequests === null ? dash : String(Math.round(card.activeRequests)),
          queued: card.queuedRequests === null ? dash : String(Math.round(card.queuedRequests)),
        });

  const cacheReading =
    card.recent.cacheReuse === null
      ? t("runtimePulse.noRecentUsage")
      : t("runtimePulse.cacheReading", {
          percent: formatPercent(card.recent.cacheReuse),
          count: card.recent.cacheSamples,
        });
  const successReading =
    card.recent.successRate === null
      ? t("runtimePulse.noRecentRequests")
      : t("runtimePulse.successReading", {
          percent: formatPercent(card.recent.successRate),
          ok: card.recent.ok,
          total: card.recent.total,
        });

  const kvState = kvTone(card.kvUsage);
  const successState = successTone(card.recent.successRate);
  const latency = [
    {
      label: t("runtimePulse.ttft"),
      value: formatLatencyRange(card.ttftP50Ms, card.ttftP95Ms),
      unknown: card.ttftP50Ms === null && card.ttftP95Ms === null,
    },
    {
      label: t("runtimePulse.interToken"),
      value: formatLatencyRange(card.interTokenP50Ms, card.interTokenP95Ms),
      unknown: card.interTokenP50Ms === null && card.interTokenP95Ms === null,
    },
    { label: t("runtimePulse.requestP95"), value: formatLatencyMs(card.requestP95Ms), unknown: card.requestP95Ms === null },
  ];
  const totals = [
    { label: t("runtimePulse.inputTokens"), value: formatTokens(card.inputTokensTotal) },
    { label: t("runtimePulse.outputTokens"), value: formatTokens(card.outputTokensTotal) },
    { label: t("runtimePulse.requestsTotal"), value: formatTokens(card.requestsTotal) },
  ];

  return (
    <article className={`rp-card rp-card--${card.health}`} aria-label={card.name}>
      <header className="rp-card__head">
        <div className="rp-card__identity">
          <span className="rp-card__dot" aria-hidden />
          <div className="rp-card__names">
            <h4 className="rp-card__name" title={card.name}>{card.name}</h4>
            <p className="rp-card__context" title={card.context}>{card.context}</p>
          </div>
        </div>
        <span className="rp-card__state">{healthText[card.health]}</span>
      </header>

      {card.health === "unavailable" ? (
        <p className="rp-card__down">{t("runtimePulse.runtimeUnavailable")}</p>
      ) : (
        <>
          <div className="rp-rows">
            <TrendRow label={t("runtimePulse.decode")} reading={decodeReading} values={card.series.decode} unknown={card.decodeTps === null} />
            <TrendRow label={t("runtimePulse.prefill")} reading={prefillReading} values={card.series.prefill} unknown={card.prefillTps === null} />
            <TrendRow
              label={t("runtimePulse.requestRate")}
              reading={requestReading}
              values={card.series.requests}
              unknown={card.requestsPerSec === null}
            />

            <div className="rp-row">
              <div className="rp-row__head">
                <span className="rp-row__label">{t("runtimePulse.kvCache")}</span>
                <span className={`rp-row__reading${kvState === "normal" ? (card.kvUsage === null ? " is-unknown" : "") : ` is-${kvState}`}`}>
                  {kvReading}
                </span>
              </div>
              <Meter value={card.kvUsage} tone={kvState} />
            </div>

            <div className="rp-row">
              <div className="rp-row__head">
                <span className="rp-row__label">{t("runtimePulse.promptCache")}</span>
                <span className={`rp-row__reading${card.recent.cacheReuse === null ? " is-unknown" : ""}`}>{cacheReading}</span>
              </div>
              <Meter value={card.recent.cacheReuse} />
            </div>

            <div className="rp-row">
              <div className="rp-row__head">
                <span className="rp-row__label">{t("runtimePulse.requestSuccess")}</span>
                <span className={`rp-row__reading${successState === "normal" ? (card.recent.successRate === null ? " is-unknown" : "") : ` is-${successState}`}`}>
                  {successReading}
                </span>
              </div>
              <Meter value={card.recent.successRate} tone={successState} />
            </div>
          </div>

          <dl className="rp-latency">
            {latency.map((item) => (
              <div key={item.label} className="rp-latency__item">
                <dt>{item.label}</dt>
                <dd className={item.unknown ? "is-unknown" : undefined}>{item.value}</dd>
              </div>
            ))}
          </dl>

          <footer className="rp-totals">
            {totals.map((item) => (
              <div key={item.label} className="rp-totals__item">
                <span>{item.label}</span>
                <b className={item.value === dash ? "is-unknown" : undefined}>{item.value}</b>
              </div>
            ))}
          </footer>
        </>
      )}
    </article>
  );
}

/**
 * Live request and token performance for the inference runtimes.
 *
 * Hidden when the origin has no operator telemetry API; a valid response
 * with `available: false` shows an explicit unavailable state instead.
 */
export function RuntimePulsePanel() {
  const { t } = useTranslation("overview");
  const seriesRef = useRef<RuntimeSeriesStore>(createRuntimeSeriesStore());
  const hadValidResponse = useRef(false);
  const [telemetry, setTelemetry] = useState<RuntimeTelemetryPayload | null>(null);
  const [activity, setActivity] = useState<RuntimeActivityPayload | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [transportFailed, setTransportFailed] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  useEffect(() => {
    let alive = true;
    let stopped = false;
    let inFlight = false;

    const load = async () => {
      if (inFlight || stopped) return;
      inFlight = true;
      const [telemetryResult, activityResult] = await Promise.allSettled([fetchRuntimeTelemetry(), fetchRuntimeActivity()]);
      if (!alive) return;
      inFlight = false;

      if (activityResult.status === "fulfilled") setActivity(activityResult.value);

      if (telemetryResult.status === "fulfilled") {
        const payload = telemetryResult.value;
        hadValidResponse.current = true;
        if (payload.available) recordRuntimeSeries(seriesRef.current, payload.runtimes, Date.now());
        setTelemetry(payload);
        setTransportFailed(false);
      } else {
        const kind = telemetryResult.reason instanceof RuntimeSourceError ? telemetryResult.reason.kind : "unreachable";
        if (kind === "unsupported" && !hadValidResponse.current) {
          stopped = true;
          setUnsupported(true);
          return;
        }
        if (hadValidResponse.current) setTransportFailed(true);
      }
      setNowMs(Date.now());
    };

    void load();
    const timer = window.setInterval(() => void load(), RUNTIME_POLL_MS);
    return () => {
      alive = false;
      stopped = true;
      window.clearInterval(timer);
    };
  }, []);

  const cards = useMemo(
    () => (telemetry?.available ? buildRuntimeCards(telemetry, activity, seriesRef.current, nowMs) : []),
    [telemetry, activity, nowMs],
  );

  if (unsupported || !telemetry) return null;

  const displayCards: RuntimePulseCard[] = cards.map((card) =>
    transportFailed && card.health === "live" ? { ...card, health: "stale" } : card,
  );
  const overall: RuntimeHealth = !telemetry.available
    ? "unavailable"
    : overallHealth(displayCards.map((card) => card.health), transportFailed);
  const statusText: Record<RuntimeHealth, string> = {
    live: t("runtimePulse.status.live"),
    stale: t("runtimePulse.status.stale"),
    unavailable: t("runtimePulse.status.unavailable"),
    unknown: t("runtimePulse.status.unknown"),
  };
  const sampledMs = telemetry.available ? latestSampleMs(telemetry) : null;
  const ageMs = sampledMs === null ? null : Math.max(0, nowMs - sampledMs);
  const showStaleNotice = transportFailed && telemetry.available && displayCards.length > 0;

  return (
    <Panel
      title={t("runtimePulse.title")}
      hint={t("runtimePulse.hint")}
      icon={<ActivityIcon className="h-3.5 w-3.5" />}
      className="rp"
      bodyClassName="rp__body"
      actions={
        <div className="rp-head">
          <span className={`rp-status rp-status--${overall}`}>
            <i aria-hidden />
            {statusText[overall]}
          </span>
          {telemetry.available && ageMs !== null ? (
            <span className="rp-updated">{t("runtimePulse.sampled", { age: formatAge(ageMs) })}</span>
          ) : null}
          <span className="rp-cadence">{t("runtimePulse.cadence", { seconds: RUNTIME_POLL_MS / 1000 })}</span>
        </div>
      }
    >
      {showStaleNotice ? (
        <p className="rp-notice rp-notice--warn" role="status">{t("runtimePulse.connectionLost")}</p>
      ) : null}

      {!telemetry.available ? (
        <p className="rp-empty">{t("runtimePulse.unavailable")}</p>
      ) : displayCards.length === 0 ? (
        <p className="rp-empty">{t("runtimePulse.empty")}</p>
      ) : (
        <div className="rp-grid">
          {displayCards.map((card) => (
            <RuntimeCard key={card.id} card={card} />
          ))}
        </div>
      )}
    </Panel>
  );
}

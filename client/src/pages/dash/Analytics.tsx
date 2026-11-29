import { useCallback, useEffect, useState } from "react";
import { BarChart3, Download } from "lucide-react";
import { api } from "../../lib/api";
import { canDo, ensureToken, getAccessToken } from "../../lib/auth";
import { useNet } from "../../lib/store";
import { toast } from "../../lib/toast";

type MetricSeries = {
  metric: string;
  timeBase: string;
  buckets: Array<{ label: string; value: number }>;
  definition: string;
};

/** Operational analytics — real persisted metrics with explicit time semantics
 * (occurrence vs server receipt) and permission-controlled exports. */
export default function Analytics() {
  const liveTick = useNet((s) => s.liveTick);
  const [metrics, setMetrics] = useState<MetricSeries[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState(7);
  const canExport = canDo("analytics.export");

  const refresh = useCallback(async () => {
    try {
      const res = await api.analytics(days);
      setMetrics(res.metrics);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load analytics");
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 30000);
    return () => clearInterval(t);
  }, [refresh, liveTick]);

  const fmtDuration = (ms: number) => {
    if (ms <= 0) return "no data";
    if (ms < 90_000) return `${Math.round(ms / 1000)}s`;
    if (ms < 5_400_000) return `${Math.round(ms / 60_000)} min`;
    return `${(ms / 3_600_000).toFixed(1)} h`;
  };

  /** Exports are memory-token authenticated, so plain hrefs would 401 — fetch
   * with the Bearer header and stream the blob into a programmatic download. */
  const downloadExport = async (fmt: "json" | "csv" | "pdf") => {
    const attempt = () =>
      fetch(`/api/analytics/export?days=${days}&format=${fmt}`, {
        headers: getAccessToken() ? { Authorization: `Bearer ${getAccessToken()}` } : undefined,
      });
    try {
      let res = await attempt();
      if (res.status === 401 && (await ensureToken())) res = await attempt();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `beacon-analytics-${days}d.${fmt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast("Export failed", "Could not download the export — try again.", "error");
    }
  };

  return (
    <div className="mx-auto max-w-[960px] p-6">
      <div className="flex flex-wrap items-center gap-2.5">
        <BarChart3 size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">
          Operational analytics
        </h1>
        <select
          className="cmd-input ml-auto w-auto"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          aria-label="Window"
        >
          {[1, 7, 14, 30].map((d) => (
            <option key={d} value={d}>
              {d} day{d > 1 ? "s" : ""}
            </option>
          ))}
        </select>
        {canExport && (
          <div className="flex gap-1.5">
            {(["json", "csv", "pdf"] as const).map((fmt) => (
              <button
                key={fmt}
                className="flex items-center gap-1 rounded-lg border border-dline bg-dpanel2 px-2.5 py-1.5 text-[12px] font-medium text-dink hover:border-dline2"
                onClick={() => void downloadExport(fmt)}
              >
                <Download size={12} /> {fmt.toUpperCase()}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Metrics distinguish occurrence time (device) from server receipt time. Latency metrics are
        receipt-time based.
      </p>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">Loading metrics…</div>
      ) : (
        <div className="mt-4 space-y-3">
          {metrics.map((m) => {
            const max = Math.max(1, ...m.buckets.map((b) => b.value));
            const isLatency = m.metric.includes("_ms");
            return (
              <div key={m.metric} className="rounded-xl border border-dline bg-dpanel p-4">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-[13.5px] font-semibold text-dink">
                    {m.metric.replace(/_/g, " ")}
                  </span>
                  <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10px] uppercase text-dink3">
                    {m.timeBase}
                  </span>
                  {isLatency && m.buckets.length === 1 && (
                    <span className="ml-auto text-[14px] font-bold text-dink">
                      {fmtDuration(m.buckets[0].value)}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex h-2 gap-0.5 overflow-hidden rounded-full bg-dline">
                  {m.buckets.map((b) => (
                    <div
                      key={b.label}
                      className="h-full bg-dred"
                      style={{ width: `${(b.value / max) * 100}%` }}
                      title={`${b.label}: ${b.value}`}
                    />
                  ))}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-dink3">
                  {m.buckets.map((b) => (
                    <span key={b.label}>
                      {b.label}:{" "}
                      <span className="font-semibold text-dink2">
                        {isLatency && m.buckets.length > 1 ? fmtDuration(b.value) : b.value}
                      </span>
                    </span>
                  ))}
                </div>
                <p className="mt-1 text-[10.5px] leading-snug text-dink3">{m.definition}</p>
              </div>
            );
          })}
        </div>
      )}

      {!canExport && (
        <p className="mt-4 text-[11px] text-dink3">
          CSV/JSON/PDF exports require the analytics.export permission.
        </p>
      )}
    </div>
  );
}

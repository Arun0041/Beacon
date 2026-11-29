import { useCallback, useEffect, useState } from "react";
import { Megaphone, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";
import { toast } from "../../lib/toast";

type Alert = {
  alertId: string;
  kind: string;
  title: string;
  instructions: string;
  severity: string;
  urgency: string;
  certainty: string;
  target: { lat: number; lng: number; radiusM: number };
  authority: string;
  status: string;
  version: number;
};

/** Official alert authoring: draft → review → approved → published.
 * Publication requires alerts.publish (commander/admin); the published alert
 * is portal-signed and propagates to every citizen device. */
export default function Alerts() {
  const liveTick = useNet((s) => s.liveTick);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    kind: "flood_warning",
    title: "",
    instructions: "",
    severity: "severe",
    urgency: "immediate",
    certainty: "observed",
    authority: "",
    targetLat: "31.2537",
    targetLng: "75.7033",
    radiusM: "5000",
  });

  const refresh = useCallback(async () => {
    try {
      setAlerts((await api.allAlerts()) as Alert[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load alerts");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15000);
    return () => clearInterval(t);
  }, [refresh, liveTick]);

  const create = async () => {
    setBusy("create");
    try {
      await api.createAlert({
        kind: form.kind,
        title: form.title.trim(),
        instructions: form.instructions.trim(),
        severity: form.severity,
        urgency: form.urgency,
        certainty: form.certainty,
        authority: form.authority.trim() || "Beacon Command",
        target: {
          lat: Number(form.targetLat),
          lng: Number(form.targetLng),
          radiusM: Math.max(50, Number(form.radiusM) || 5000),
        },
      });
      setForm({ ...form, title: "", instructions: "" });
      setShowForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "create failed");
    } finally {
      setBusy(null);
    }
  };

  const transition = async (a: Alert, status: string) => {
    setBusy(a.alertId);
    try {
      await api.setAlertStatus(a.alertId, status);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "transition failed");
    } finally {
      setBusy(null);
    }
  };

  const NEXT: Record<string, string | null> = {
    draft: "review",
    review: "approved",
    approved: "published",
  };

  return (
    <div className="mx-auto max-w-[920px] p-6">
      <div className="flex items-center gap-2.5">
        <Megaphone size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Official alerts</h1>
        {canDo("alerts.manage") && (
          <button
            className="btn-secondary ml-auto rounded-lg px-3 py-1.5 text-[13px]"
            onClick={() => setShowForm((v) => !v)}
          >
            Draft alert
          </button>
        )}
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Published alerts are portal-signed and propagate to citizens over the mesh (verified, dedup
        by alert id + version).
      </p>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {showForm && canDo("alerts.manage") && (
        <form
          className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-dline bg-dpanel p-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <select
            className="cmd-input"
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value })}
            aria-label="Alert kind"
          >
            {[
              "flood_warning",
              "earthquake_info",
              "evacuation_instruction",
              "fire_warning",
              "severe_weather",
              "dangerous_road",
              "shelter_closure",
              "all_clear",
            ].map((k) => (
              <option key={k} value={k}>
                {k.replace(/_/g, " ")}
              </option>
            ))}
          </select>
          <select
            className="cmd-input"
            value={form.severity}
            onChange={(e) => setForm({ ...form, severity: e.target.value })}
            aria-label="Severity"
          >
            {["extreme", "severe", "moderate", "minor"].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <input
            className="cmd-input col-span-2"
            placeholder="Title"
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
          <textarea
            className="cmd-input col-span-2 min-h-[64px]"
            placeholder="Instructions to citizens"
            value={form.instructions}
            onChange={(e) => setForm({ ...form, instructions: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Issuing authority"
            value={form.authority}
            onChange={(e) => setForm({ ...form, authority: e.target.value })}
          />
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <input
              className="cmd-input min-w-[96px] flex-1"
              placeholder="Centre lat"
              value={form.targetLat}
              onChange={(e) => setForm({ ...form, targetLat: e.target.value })}
            />
            <input
              className="cmd-input min-w-[96px] flex-1"
              placeholder="Centre lng"
              value={form.targetLng}
              onChange={(e) => setForm({ ...form, targetLng: e.target.value })}
            />
            <input
              className="cmd-input min-w-[96px] flex-1"
              placeholder="Radius m"
              value={form.radiusM}
              onChange={(e) => setForm({ ...form, radiusM: e.target.value })}
            />
          </div>
          <button
            type="submit"
            disabled={busy === "create" || !form.title.trim()}
            className="col-span-2 flex items-center justify-center gap-2 rounded-lg bg-dred py-2 text-[13px] font-semibold text-white disabled:opacity-50"
          >
            {busy === "create" && <Loader2 size={14} className="animate-spin" />} Create draft
          </button>
        </form>
      )}

      {loading ? (
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </div>
      ) : alerts.length === 0 ? (
        <p className="mt-6 text-[13px] text-dink2">No alerts yet.</p>
      ) : (
        <div className="mt-4 space-y-2.5">
          {alerts.map((a) => (
            <div key={a.alertId} className="rounded-xl border border-dline bg-dpanel p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-semibold text-dink">{a.title}</span>
                <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] uppercase text-dink2">
                  {a.kind.replace(/_/g, " ")}
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10.5px] font-bold uppercase ${a.severity === "extreme" ? "bg-dred text-white" : "border border-dline text-dink2"}`}
                >
                  {a.severity}
                </span>
                <span className="rounded border border-dblue/40 bg-dbluebg px-1.5 py-0.5 text-[10.5px] font-semibold text-dblue">
                  {a.status}
                </span>
                <span className="text-[11px] text-dink3">v{a.version}</span>
                <span className="ml-auto text-[11px] text-dink3">{a.authority}</span>
              </div>
              {a.instructions && (
                <p className="mt-1.5 whitespace-pre-line text-[12.5px] text-dink2">
                  {a.instructions}
                </p>
              )}
              <div className="mt-1 text-[10.5px] text-dink3">
                target {a.target.lat.toFixed(4)}, {a.target.lng.toFixed(4)} r{a.target.radiusM}m ·
                urgency {a.urgency} · certainty {a.certainty}
              </div>
              {canDo("alerts.manage") && NEXT[a.status] && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <button
                    className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink disabled:opacity-50"
                    disabled={busy === a.alertId}
                    onClick={() => void transition(a, NEXT[a.status]!)}
                  >
                    Advance → {NEXT[a.status]}
                  </button>
                  {!["published", "cancelled"].includes(a.status) && (
                    <button
                      className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dred disabled:opacity-50"
                      disabled={busy === a.alertId}
                      onClick={() => void transition(a, "cancelled")}
                    >
                      Cancel
                    </button>
                  )}
                  {!(canDo("alerts.publish") && NEXT[a.status] === "published") &&
                    NEXT[a.status] === "published" && (
                      <span className="text-[10.5px] text-dink3">
                        publishing requires alerts.publish
                      </span>
                    )}
                </div>
              )}
              {canDo("alerts.manage") && a.status === "published" && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <button
                    className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink disabled:opacity-50"
                    disabled={busy === a.alertId}
                    onClick={() =>
                      void api
                        .updateAlert(a.alertId, {
                          title: a.title,
                          instructions: `${a.instructions}\n[updated]`,
                        })
                        .then(refresh)
                        .catch(() =>
                          toast(
                            "Update not published",
                            "Save failed — check your connection and try again.",
                            "error",
                          ),
                        )
                    }
                  >
                    Publish update (v{a.version + 1})
                  </button>
                  <button
                    className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dred disabled:opacity-50"
                    disabled={busy === a.alertId}
                    onClick={() => void transition(a, "cancelled")}
                  >
                    Cancel alert
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { FolderTree, Loader2, Plus } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";
import type { Incident, IncidentStatus } from "../../lib/types";

const LIFECYCLE: IncidentStatus[] = [
  "draft",
  "active",
  "response",
  "recovery",
  "closed",
  "archived",
];

/** Incident management — commanders create disasters and drive the lifecycle;
 * every view on the dashboard can scope to one incident. */
export default function Incidents() {
  const liveTick = useNet((s) => s.liveTick);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    name: "",
    type: "flood",
    severity: "high",
    region: "",
    lat: "31.2537",
    lng: "75.7033",
    radiusM: "5000",
    authority: "",
  });

  const refresh = useCallback(async () => {
    try {
      const rows = (await api.incidents()) as Incident[];
      setIncidents(rows);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load incidents");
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
    if (busy || !form.name.trim()) return;
    setBusy(true);
    try {
      await api.createIncident({
        name: form.name.trim(),
        type: form.type,
        severity: form.severity,
        region: form.region.trim(),
        boundary: {
          lat: Number(form.lat),
          lng: Number(form.lng),
          radiusM: Math.max(50, Math.floor(Number(form.radiusM) || 5000)),
        },
        authority: form.authority.trim(),
      });
      setForm({ ...form, name: "", authority: "" });
      setShowForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create incident");
    } finally {
      setBusy(false);
    }
  };

  const transition = async (id: string, status: IncidentStatus) => {
    try {
      await api.setIncidentStatus(id, status);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Transition rejected");
    }
  };

  const nextOf = (status: IncidentStatus): IncidentStatus | null => {
    const idx = LIFECYCLE.indexOf(status);
    return idx >= 0 && idx < LIFECYCLE.length - 1 ? LIFECYCLE[idx + 1] : null;
  };

  const canWrite = canDo("incident.write");

  return (
    <div className="mx-auto max-w-[880px] p-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <FolderTree size={19} className="text-dred" />
          <h1 className="text-[17px] font-semibold tracking-tight text-dink">Disaster incidents</h1>
        </div>
        {canWrite && (
          <button
            className="btn-secondary flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px]"
            onClick={() => setShowForm((v) => !v)}
          >
            <Plus size={15} /> New incident
          </button>
        )}
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Reports, hazards and shelters attach to an incident by location or by a commander. Lifecycle
        is forward-only.
      </p>

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {showForm && canWrite && (
        <form
          className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-dline bg-dpanel p-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input
            className="cmd-input col-span-2"
            placeholder="Incident name (e.g. Phagwara floods 2026)"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <select
            className="cmd-input"
            value={form.type}
            onChange={(e) => setForm({ ...form, type: e.target.value })}
            aria-label="Incident type"
          >
            {["flood", "earthquake", "fire", "landslide", "cyclone", "other"].map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <select
            className="cmd-input"
            value={form.severity}
            onChange={(e) => setForm({ ...form, severity: e.target.value })}
            aria-label="Incident severity"
          >
            {["critical", "high", "medium", "low"].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <input
            className="cmd-input"
            placeholder="Region (e.g. Punjab-West)"
            value={form.region}
            onChange={(e) => setForm({ ...form, region: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Responsible authority"
            value={form.authority}
            onChange={(e) => setForm({ ...form, authority: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Boundary lat"
            value={form.lat}
            onChange={(e) => setForm({ ...form, lat: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Boundary lng"
            value={form.lng}
            onChange={(e) => setForm({ ...form, lng: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Radius (m)"
            value={form.radiusM}
            onChange={(e) => setForm({ ...form, radiusM: e.target.value })}
          />
          <button
            type="submit"
            disabled={busy || !form.name.trim()}
            className="btn-primary flex items-center justify-center gap-2 rounded-lg bg-dred py-2 text-[13px] font-semibold text-white disabled:opacity-50"
          >
            {busy ? <Loader2 size={15} className="animate-spin" /> : null} Create incident
          </button>
        </form>
      )}

      {loading ? (
        <div className="mt-8 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading incidents…
        </div>
      ) : incidents.length === 0 ? (
        <div className="mt-8 rounded-xl border border-dline bg-dpanel p-6 text-center text-[13px] text-dink2">
          No incidents yet. Create one to scope reports, hazards and shelters to a disaster.
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {incidents.map((inc) => {
            const next = nextOf(inc.status as IncidentStatus);
            return (
              <div key={inc.id} className="rounded-xl border border-dline bg-dpanel p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[14.5px] font-semibold text-dink">{inc.name}</span>
                  <span className="rounded-md border border-dline bg-dpanel2 px-2 py-0.5 text-[11px] uppercase tracking-wide text-dink2">
                    {inc.type} · {inc.severity}
                  </span>
                  <span className="rounded-md border border-dblue/30 bg-dbluebg px-2 py-0.5 text-[11px] font-semibold text-dblue">
                    {inc.status}
                  </span>
                  {inc.region && (
                    <span className="text-[11.5px] text-dink3">region: {inc.region}</span>
                  )}
                  {inc.authority && (
                    <span className="text-[11.5px] text-dink3">· {inc.authority}</span>
                  )}
                </div>
                <p className="mt-1.5 text-[12px] text-dink3">
                  Boundary {inc.boundary.lat.toFixed(4)}, {inc.boundary.lng.toFixed(4)} · r{" "}
                  {inc.boundary.radiusM}m
                </p>
                {canWrite && next && (
                  <button
                    className="mt-2.5 rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12.5px] font-medium text-dink transition-colors hover:border-dline2"
                    onClick={() => void transition(inc.id, next)}
                  >
                    Advance → {next}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

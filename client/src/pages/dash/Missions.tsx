import { useCallback, useEffect, useState } from "react";
import { Loader2, Radio } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";

type Mission = {
  id: string;
  title: string;
  kind: string;
  priority: string;
  status: string;
  teamId: string | null;
  targetLat: number;
  targetLng: number;
  note: string;
};

const STATUS_LABEL: Record<string, string> = {
  unassigned: "Unassigned",
  assigned: "Assigned",
  accepted: "Accepted",
  en_route: "En route",
  arrived: "Arrived",
  assistance_in_progress: "Assistance in progress",
  completed: "Completed",
  blocked: "Blocked",
  reassigned: "Reassigned",
  cancelled: "Cancelled",
  unsuccessful: "Unsuccessful",
};

/** Dispatcher mission board: create → recommend → assign (human confirms) → monitor. */
export default function Missions() {
  const liveTick = useNet((s) => s.liveTick);
  const [missions, setMissions] = useState<Mission[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [recs, setRecs] = useState<
    { teamId: string; name: string; score: number; reasons: Record<string, number> }[] | null
  >(null);
  const [form, setForm] = useState({
    title: "",
    kind: "search_rescue",
    priority: "p1",
    targetLat: "31.2537",
    targetLng: "75.7033",
    note: "",
  });

  const refresh = useCallback(async () => {
    try {
      setMissions((await api.missions()) as Mission[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 10000);
    return () => clearInterval(t);
  }, [refresh, liveTick]);

  const create = async () => {
    setBusy("create");
    try {
      await api.createMission({
        title: form.title.trim(),
        kind: form.kind,
        priority: form.priority,
        targetLat: Number(form.targetLat),
        targetLng: Number(form.targetLng),
        note: form.note.trim(),
      });
      setShowForm(false);
      setForm({ ...form, title: "", note: "" });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "create failed");
    } finally {
      setBusy(null);
    }
  };

  const recommend = async (m: Mission) => {
    setBusy(m.id);
    try {
      const res = await api.recommendTeams(m.kind, m.targetLat, m.targetLng);
      setRecs(res.recommendations);
    } catch (err) {
      setError(err instanceof Error ? err.message : "recommendation failed");
    } finally {
      setBusy(null);
    }
  };

  const assign = async (m: Mission, teamId: string) => {
    setBusy(m.id);
    try {
      await api.assignMission(m.id, teamId);
      setRecs(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "assignment failed");
    } finally {
      setBusy(null);
    }
  };

  const advance = async (m: Mission, status: string) => {
    setBusy(m.id);
    try {
      await api.missionStatus(m.id, status);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "update failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto max-w-[960px] p-6">
      <div className="flex items-center gap-2.5">
        <Radio size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Rescue missions</h1>
        {canDo("missions.assign") && (
          <button
            className="btn-secondary ml-auto rounded-lg px-3 py-1.5 text-[13px]"
            onClick={() => setShowForm((v) => !v)}
          >
            New mission
          </button>
        )}
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Recommendations are inputs — a human dispatcher confirms every assignment. A team holds at
        most one active mission.
      </p>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {showForm && canDo("missions.assign") && (
        <form
          className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-dline bg-dpanel p-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input
            className="cmd-input col-span-2"
            placeholder="Mission title"
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
          <select
            className="cmd-input"
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value })}
            aria-label="Mission kind"
          >
            {[
              "medical",
              "evacuation",
              "transport",
              "search_rescue",
              "logistics",
              "shelter_assistance",
            ].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <select
            className="cmd-input"
            value={form.priority}
            onChange={(e) => setForm({ ...form, priority: e.target.value })}
            aria-label="Priority"
          >
            {["p0", "p1", "p2"].map((p) => (
              <option key={p} value={p}>
                {p.toUpperCase()}
              </option>
            ))}
          </select>
          <input
            className="cmd-input"
            placeholder="Target lat"
            value={form.targetLat}
            onChange={(e) => setForm({ ...form, targetLat: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Target lng"
            value={form.targetLng}
            onChange={(e) => setForm({ ...form, targetLng: e.target.value })}
          />
          <input
            className="cmd-input col-span-2"
            placeholder="Notes (optional)"
            value={form.note}
            onChange={(e) => setForm({ ...form, note: e.target.value })}
          />
          <button
            type="submit"
            disabled={busy === "create" || !form.title.trim()}
            className="col-span-2 flex items-center justify-center gap-2 rounded-lg bg-dred py-2 text-[13px] font-semibold text-white disabled:opacity-50"
          >
            {busy === "create" && <Loader2 size={14} className="animate-spin" />} Create mission
          </button>
        </form>
      )}

      {loading ? (
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </div>
      ) : missions.length === 0 ? (
        <p className="mt-6 text-[13px] text-dink2">No missions yet.</p>
      ) : (
        <div className="mt-4 space-y-2.5">
          {missions.map((m) => (
            <div key={m.id} className="rounded-xl border border-dline bg-dpanel p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-semibold text-dink">{m.title}</span>
                <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] uppercase text-dink2">
                  {m.kind}
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10.5px] font-bold uppercase ${m.priority === "p0" ? "bg-dred text-white" : "border border-dline text-dink2"}`}
                >
                  {m.priority}
                </span>
                <span className="rounded border border-dblue/40 bg-dbluebg px-1.5 py-0.5 text-[10.5px] font-semibold text-dblue">
                  {STATUS_LABEL[m.status] ?? m.status}
                </span>
                {m.teamId && (
                  <span className="text-[11px] text-dink3">team {m.teamId.slice(0, 14)}</span>
                )}
              </div>
              {m.note && <p className="mt-1 text-[12px] text-dink2">{m.note}</p>}
              {canDo("missions.assign") && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {["unassigned", "reassigned"].includes(m.status) && (
                    <button
                      className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink disabled:opacity-50"
                      disabled={busy === m.id}
                      onClick={() => void recommend(m)}
                    >
                      Recommend teams
                    </button>
                  )}
                  {m.status === "assigned" && (
                    <button
                      className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink disabled:opacity-50"
                      disabled={busy === m.id}
                      onClick={() => void advance(m, "cancelled")}
                    >
                      Cancel
                    </button>
                  )}
                  {["assigned", "accepted"].includes(m.status) && (
                    <button
                      className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink disabled:opacity-50"
                      disabled={busy === m.id}
                      onClick={() => void advance(m, "blocked")}
                    >
                      Mark blocked
                    </button>
                  )}
                </div>
              )}
              {recs && canDo("missions.assign") && (
                <div className="mt-2.5 rounded-lg border border-dline bg-dpanel2 p-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-dink3">
                    Recommended teams (human confirms)
                  </div>
                  {recs.length === 0 && (
                    <p className="mt-1 text-[12px] text-dink2">
                      No on-duty teams — assign anyway is refused; bring teams on duty first.
                    </p>
                  )}
                  {recs.map((r) => (
                    <button
                      key={r.teamId}
                      className="mt-2 flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-dline px-3 py-2 text-left text-[12.5px] text-dink hover:border-dline2"
                      disabled={busy !== null}
                      onClick={() => void assign(m, r.teamId)}
                    >
                      <span className="font-semibold">{r.name}</span>
                      <span className="text-dink3">score {r.score}</span>
                      <span className="ml-auto text-[10.5px] text-dink3">
                        cap {r.reasons.capability} · prox {Math.round(r.reasons.proximity ?? 0)} ·
                        avail {r.reasons.availability}
                      </span>
                      <span className="font-semibold text-dgreen">Assign</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { Users } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";
import { toast } from "../../lib/toast";

type Team = {
  id: string;
  name: string;
  capabilities: string[];
  memberCount: number;
  onDuty: boolean;
  activeMissionId: string | null;
  stagingLat: number | null;
  stagingLng: number | null;
};

/** Rescue team registry + duty toggles (dispatcher/commander). */
export default function Teams() {
  const liveTick = useNet((s) => s.liveTick);
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    name: "",
    capabilities: ["medical"] as string[],
    memberCount: "4",
    stagingLat: "31.2537",
    stagingLng: "75.7033",
  });

  const refresh = useCallback(async () => {
    try {
      setTeams((await api.teams()) as Team[]);
    } catch {
      /* offline */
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
    try {
      await api.createTeam({
        name: form.name.trim(),
        capabilities: form.capabilities,
        memberCount: Math.max(1, Number(form.memberCount) || 1),
        stagingLat: Number(form.stagingLat),
        stagingLng: Number(form.stagingLng),
      });
      setForm({ ...form, name: "" });
      setShowForm(false);
      await refresh();
    } catch {
      /* surfaced via state */
    }
  };

  const toggleDuty = async (t: Team) => {
    try {
      await api.setTeamDuty(t.id, !t.onDuty);
      await refresh();
    } catch {
      toast("Duty status unchanged", "Save failed — check your connection and try again.", "error");
    }
  };

  return (
    <div className="mx-auto max-w-[880px] p-6">
      <div className="flex items-center gap-2.5">
        <Users size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Rescue teams</h1>
        {canDo("teams.manage") && (
          <button
            className="btn-secondary ml-auto rounded-lg px-3 py-1.5 text-[13px]"
            onClick={() => setShowForm((v) => !v)}
          >
            New team
          </button>
        )}
      </div>

      {showForm && canDo("teams.manage") && (
        <form
          className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-dline bg-dpanel p-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input
            className="cmd-input col-span-2"
            placeholder="Team name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <div className="col-span-2 flex flex-wrap gap-1.5">
            {[
              "medical",
              "evacuation",
              "transport",
              "search_rescue",
              "logistics",
              "shelter_assistance",
            ].map((c) => (
              <button
                key={c}
                type="button"
                onClick={() =>
                  setForm({
                    ...form,
                    capabilities: form.capabilities.includes(c)
                      ? form.capabilities.filter((x) => x !== c)
                      : [...form.capabilities, c],
                  })
                }
                className={`rounded-full border px-2.5 py-1 text-[11.5px] ${
                  form.capabilities.includes(c)
                    ? "border-dblue/50 bg-dbluebg text-dblue"
                    : "border-dline text-dink2"
                }`}
              >
                {c.replace(/_/g, " ")}
              </button>
            ))}
          </div>
          <input
            className="cmd-input"
            placeholder="Members"
            value={form.memberCount}
            onChange={(e) => setForm({ ...form, memberCount: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Staging lat"
            value={form.stagingLat}
            onChange={(e) => setForm({ ...form, stagingLat: e.target.value })}
          />
          <input
            className="cmd-input"
            placeholder="Staging lng"
            value={form.stagingLng}
            onChange={(e) => setForm({ ...form, stagingLng: e.target.value })}
          />
          <button
            type="submit"
            disabled={!form.name.trim()}
            className="col-span-2 rounded-lg bg-dred py-2 text-[13px] font-semibold text-white disabled:opacity-50"
          >
            Create team
          </button>
        </form>
      )}

      {loading ? (
        <p className="mt-6 text-[13px] text-dink2">Loading…</p>
      ) : teams.length === 0 ? (
        <p className="mt-6 text-[13px] text-dink2">No teams registered yet.</p>
      ) : (
        <div className="mt-4 space-y-2.5">
          {teams.map((t) => (
            <div key={t.id} className="rounded-xl border border-dline bg-dpanel p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-semibold text-dink">{t.name}</span>
                {t.capabilities.map((c) => (
                  <span
                    key={c}
                    className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10px] text-dink2"
                  >
                    {c.replace(/_/g, " ")}
                  </span>
                ))}
                <span
                  className={`ml-auto rounded px-2 py-0.5 text-[10.5px] font-bold uppercase ${t.onDuty ? "bg-dgreen text-dbg" : "border border-dline text-dink2"}`}
                >
                  {t.onDuty ? "on duty" : "off duty"}
                </span>
              </div>
              <div className="mt-1 text-[11.5px] text-dink3">
                {t.memberCount} members · staging {t.stagingLat?.toFixed(4) ?? "—"},{" "}
                {t.stagingLng?.toFixed(4) ?? "—"}
                {t.activeMissionId ? ` · active mission ${t.activeMissionId.slice(0, 14)}` : ""}
              </div>
              {canDo("teams.manage") && (
                <button
                  className="mt-2 rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink"
                  onClick={() => void toggleDuty(t)}
                >
                  {t.onDuty ? "Take off duty" : "Put on duty"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

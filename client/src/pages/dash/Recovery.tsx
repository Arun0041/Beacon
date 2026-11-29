import { useCallback, useEffect, useState } from "react";
import { Building2, Check, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";
import { toast } from "../../lib/toast";

type Assessment = {
  assessmentId: string;
  category: string;
  damageLevel: string;
  verified: boolean;
  assessedBy: string;
  notes: string;
  ts: number;
  locationLat: number;
  locationLng: number;
};
type Need = {
  needId: string;
  category: string;
  description: string;
  status: string;
  priority: string;
};
type Milestone = {
  milestoneId: string;
  title: string;
  detail: string;
  done: boolean;
  dueAt: number | null;
};

/** Disaster recovery: assessments (reported vs verified), needs, milestones. */
export default function Recovery() {
  const liveTick = useNet((s) => s.liveTick);
  const [assessments, setAssessments] = useState<Assessment[]>([]);
  const [needs, setNeeds] = useState<Need[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showNeed, setShowNeed] = useState(false);
  const [needForm, setNeedForm] = useState({
    category: "shelter",
    description: "",
    priority: "p1",
  });

  const refresh = useCallback(async () => {
    try {
      setAssessments((await api.recoveryAssessments()) as Assessment[]);
      setNeeds((await api.recoveryNeeds()) as Need[]);
      setMilestones((await api.recoveryMilestones()) as Milestone[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load recovery data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15000);
    return () => clearInterval(t);
  }, [refresh, liveTick]);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "operation failed");
    } finally {
      setBusy(null);
    }
  };

  /** Real completion: PATCHes the milestone, then re-syncs the list. */
  const completeMilestone = async (m: Milestone) => {
    setBusy(m.milestoneId);
    try {
      await api.recoveryMilestoneComplete(m.milestoneId);
      toast("Milestone complete", m.title, "ok");
      await refresh();
    } catch (err) {
      toast(
        "Could not complete milestone",
        err instanceof Error ? err.message : "check your connection and try again",
        "error",
      );
    } finally {
      setBusy(null);
    }
  };

  const canManage = canDo("recovery.manage");

  return (
    <div className="mx-auto max-w-[920px] p-6">
      <div className="flex items-center gap-2.5">
        <Building2 size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Disaster recovery</h1>
        {canManage && (
          <button
            className="btn-secondary ml-auto rounded-lg px-3 py-1.5 text-[13px]"
            onClick={() => setShowNeed((v) => !v)}
          >
            Record need
          </button>
        )}
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Reported damage is community-sourced; verified assessments come from authorized teams.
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
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </div>
      ) : (
        <>
          <section className="mt-4">
            <h2 className="text-[14px] font-semibold text-dink">Damage assessments</h2>
            <div className="mt-2 space-y-2">
              {assessments.length === 0 && (
                <p className="text-[12.5px] text-dink2">No assessments recorded.</p>
              )}
              {assessments.slice(0, 12).map((a) => (
                <div
                  key={a.assessmentId}
                  className="rounded-xl border border-dline bg-dpanel p-3.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-dink">{a.category}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-bold uppercase ${a.damageLevel === "destroyed" ? "bg-dred text-white" : "border border-dline text-dink2"}`}
                    >
                      {a.damageLevel}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${a.verified ? "bg-dgreen text-dbg" : "border border-damber/40 bg-damber/10 text-damber"}`}
                    >
                      {a.verified ? "verified assessment" : "reported"}
                    </span>
                    <span className="ml-auto text-[11px] text-dink3">
                      {a.assessedBy.slice(0, 16)}
                    </span>
                  </div>
                  {a.notes && <p className="mt-1 text-[12px] text-dink2">{a.notes}</p>}
                  {canManage && !a.verified && (
                    <button
                      className="mt-2 flex items-center gap-1.5 rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dgreen"
                      disabled={busy === a.assessmentId}
                      onClick={() =>
                        void run(a.assessmentId, () => api.verifyAssessment(a.assessmentId))
                      }
                    >
                      <Check size={13} /> Mark verified
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="mt-6">
            <h2 className="text-[14px] font-semibold text-dink">Community needs</h2>
            <div className="mt-2 space-y-2">
              {needs.length === 0 && (
                <p className="text-[12.5px] text-dink2">No unresolved needs.</p>
              )}
              {needs.slice(0, 12).map((n) => (
                <div key={n.needId} className="rounded-xl border border-dline bg-dpanel p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-bold uppercase ${n.priority === "p0" ? "bg-dred text-white" : "border border-dline text-dink2"}`}
                    >
                      {n.priority}
                    </span>
                    <span className="text-[13.5px] font-medium text-dink">{n.category}</span>
                    <span className="rounded border border-dline px-1.5 py-0.5 text-[10.5px] text-dink2">
                      {n.status}
                    </span>
                  </div>
                  <p className="mt-1 text-[12.5px] text-dink2">{n.description}</p>
                  {canManage && n.status !== "closed" && (
                    <div className="mt-2 flex gap-2">
                      <button
                        className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dink"
                        disabled={busy === "needs"}
                        onClick={() => void run("needs", () => api.recoveryNeeds())}
                      >
                        Refresh
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            {canManage && showNeed && (
              <form
                className="mt-2.5 grid grid-cols-1 gap-2 rounded-xl border border-dline bg-dpanel p-3 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run("need", () =>
                    api.createRecoveryNeed({
                      category: needForm.category,
                      description: needForm.description,
                      priority: needForm.priority,
                    }),
                  );
                }}
              >
                <select
                  className="cmd-input"
                  value={needForm.category}
                  onChange={(e) => setNeedForm({ ...needForm, category: e.target.value })}
                  aria-label="Need category"
                >
                  {["shelter", "food", "water", "medical", "transport", "power", "other"].map(
                    (c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ),
                  )}
                </select>
                <select
                  className="cmd-input"
                  value={needForm.priority}
                  onChange={(e) => setNeedForm({ ...needForm, priority: e.target.value })}
                  aria-label="Priority"
                >
                  {["p0", "p1", "p2"].map((p) => (
                    <option key={p} value={p}>
                      {p.toUpperCase()}
                    </option>
                  ))}
                </select>
                <input
                  className="cmd-input col-span-2"
                  placeholder="Need description"
                  value={needForm.description}
                  onChange={(e) => setNeedForm({ ...needForm, description: e.target.value })}
                />
                <button
                  type="submit"
                  className="col-span-2 rounded-lg bg-dred py-1.5 text-[12.5px] font-semibold text-white"
                >
                  Record need
                </button>
              </form>
            )}
          </section>

          <section className="mt-6">
            <h2 className="text-[14px] font-semibold text-dink">Recovery milestones</h2>
            <div className="mt-2 space-y-2">
              {milestones.length === 0 && (
                <p className="text-[12.5px] text-dink2">No milestones defined.</p>
              )}
              {milestones.map((m) => (
                <div
                  key={m.milestoneId}
                  className="flex items-center gap-2.5 rounded-xl border border-dline bg-dpanel p-3.5"
                >
                  <span
                    className={`flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold ${m.done ? "bg-dgreen text-dbg" : "border border-dline text-dink3"}`}
                  >
                    {m.done ? "✓" : ""}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div
                      className={`text-[13px] font-medium ${m.done ? "text-dink3 line-through" : "text-dink"}`}
                    >
                      {m.title}
                    </div>
                    {m.detail && <div className="text-[11.5px] text-dink2">{m.detail}</div>}
                  </div>
                  {canManage && !m.done && (
                    <button
                      className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dgreen"
                      disabled={busy === m.milestoneId}
                      onClick={() => void completeMilestone(m)}
                    >
                      Complete
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

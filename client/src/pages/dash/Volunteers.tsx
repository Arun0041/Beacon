import { useCallback, useEffect, useState } from "react";
import { HandHeart, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";
import { toast } from "../../lib/toast";

type Volunteer = {
  volunteerId: string;
  displayName: string;
  skills: string[];
  languages: string[];
  region: string;
  qualifications: string;
  verified: boolean;
  available: boolean;
};
type Task = {
  taskId: string;
  kind: string;
  title: string;
  description: string;
  region: string;
  requiredQualification: string;
  hazardous: boolean;
  status: string;
};

/** Volunteer coordination: registry verification, task publishing, qualification gates. */
export default function Volunteers() {
  const liveTick = useNet((s) => s.liveTick);
  const [vols, setVols] = useState<Volunteer[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    kind: "shelter_assistance",
    title: "",
    description: "",
    requiredQualification: "none",
    hazardous: false,
  });

  const refresh = useCallback(async () => {
    try {
      if (canDo("volunteers.manage")) setVols((await api.volunteers()) as Volunteer[]);
      setTasks((await api.volunteerTasks()) as Task[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load volunteers");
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
      await api.createVolunteerTask({
        ...form,
        title: form.title.trim(),
        description: form.description.trim(),
      });
      setForm({ ...form, title: "", description: "" });
      setShowForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "create failed");
    } finally {
      setBusy(null);
    }
  };

  const verify = async (volunteerId: string, verified: boolean) => {
    setBusy(volunteerId);
    try {
      await api.verifyVolunteer(volunteerId, verified);
      await refresh();
    } catch (err) {
      toast(
        verified ? "Could not verify volunteer" : "Could not revoke verification",
        err instanceof Error ? err.message : "check your connection and try again",
        "error",
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto max-w-[920px] p-6">
      <div className="flex items-center gap-2.5">
        <HandHeart size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Volunteers</h1>
        {canDo("volunteers.manage") && (
          <button
            className="btn-secondary ml-auto rounded-lg px-3 py-1.5 text-[13px]"
            onClick={() => setShowForm((v) => !v)}
          >
            Publish task
          </button>
        )}
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Hazardous and qualified tasks accept only verified volunteers with matching qualifications.
        Contact details are released only after assignment.
      </p>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {showForm && canDo("volunteers.manage") && (
        <form
          className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-dline bg-dpanel p-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input
            className="cmd-input col-span-2"
            placeholder="Task title"
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
          <select
            className="cmd-input"
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value })}
            aria-label="Task kind"
          >
            {[
              "shelter_assistance",
              "food_distribution",
              "resource_transport",
              "translation",
              "community_checkins",
              "information_verification",
              "administrative_support",
            ].map((k) => (
              <option key={k} value={k}>
                {k.replace(/_/g, " ")}
              </option>
            ))}
          </select>
          <select
            className="cmd-input"
            value={form.requiredQualification}
            onChange={(e) => setForm({ ...form, requiredQualification: e.target.value })}
            aria-label="Required qualification"
          >
            {["none", "medical", "search_rescue", "heavy_vehicle"].map((q) => (
              <option key={q} value={q}>
                {q}
              </option>
            ))}
          </select>
          <textarea
            className="cmd-input col-span-2 min-h-[56px]"
            placeholder="Description"
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
          <label className="col-span-2 flex items-center gap-2 text-[12.5px] text-dink2">
            <input
              type="checkbox"
              checked={form.hazardous}
              onChange={(e) => setForm({ ...form, hazardous: e.target.checked })}
            />
            Hazardous (restricted-area work — verified volunteers only)
          </label>
          <button
            type="submit"
            disabled={busy === "create" || !form.title.trim()}
            className="col-span-2 rounded-lg bg-dred py-2 text-[13px] font-semibold text-white disabled:opacity-50"
          >
            Publish task
          </button>
        </form>
      )}

      {loading ? (
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </div>
      ) : (
        <>
          {canDo("volunteers.manage") && (
            <section className="mt-5">
              <h2 className="text-[14px] font-semibold text-dink">Registered volunteers</h2>
              <div className="mt-2 space-y-2">
                {vols.length === 0 && (
                  <p className="text-[12.5px] text-dink2">
                    No volunteers registered yet — citizens register from the field app.
                  </p>
                )}
                {vols.map((v) => (
                  <div
                    key={v.volunteerId}
                    className="flex flex-wrap items-center gap-2 rounded-xl border border-dline bg-dpanel p-3.5"
                  >
                    <span className="text-[13.5px] font-medium text-dink">{v.displayName}</span>
                    <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] text-dink2">
                      {v.qualifications}
                    </span>
                    {v.region && <span className="text-[11px] text-dink3">{v.region}</span>}
                    <span
                      className={`ml-auto rounded px-2 py-0.5 text-[10.5px] font-bold uppercase ${v.verified ? "bg-dgreen text-dbg" : "border border-damber/40 bg-damber/10 text-damber"}`}
                    >
                      {v.verified ? "verified" : "unverified"}
                    </span>
                    <button
                      className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dink"
                      disabled={busy === v.volunteerId}
                      onClick={() => void verify(v.volunteerId, !v.verified)}
                    >
                      {v.verified ? "Revoke" : "Verify"}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="mt-5">
            <h2 className="text-[14px] font-semibold text-dink">Tasks</h2>
            <div className="mt-2 space-y-2">
              {tasks.length === 0 && (
                <p className="text-[12.5px] text-dink2">No tasks published.</p>
              )}
              {tasks.map((t) => (
                <div key={t.taskId} className="rounded-xl border border-dline bg-dpanel p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-dink">{t.title}</span>
                    <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] text-dink2">
                      {t.kind.replace(/_/g, " ")}
                    </span>
                    {t.requiredQualification !== "none" && (
                      <span className="rounded border border-dblue/40 bg-dbluebg px-1.5 py-0.5 text-[10.5px] font-semibold text-dblue">
                        requires {t.requiredQualification.replace(/_/g, " ")}
                      </span>
                    )}
                    {t.hazardous && (
                      <span className="rounded border border-dred/40 bg-dredbg px-1.5 py-0.5 text-[10.5px] font-semibold text-dred">
                        hazardous
                      </span>
                    )}
                    <span className="rounded border border-dline px-1.5 py-0.5 text-[10.5px] text-dink2">
                      {t.status}
                    </span>
                  </div>
                  {t.description && <p className="mt-1 text-[12px] text-dink2">{t.description}</p>}
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

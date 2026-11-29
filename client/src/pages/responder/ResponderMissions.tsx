import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { ensureToken, getRole } from "../../lib/auth";
import { useNet } from "../../lib/store";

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

/** Missions list for the responder — assigned work first, offline-cached. */
export default function ResponderMissions() {
  const [missions, setMissions] = useState<Array<Record<string, unknown>>>([]);
  const [state, setState] = useState<"loading" | "ready" | "anon">("loading");
  const liveTick = useNet((s) => s.liveTick);

  const refresh = useCallback(async () => {
    if (!getRole()) return;
    try {
      const rows = (await api.missions()) as Array<Record<string, unknown>>;
      const active = rows.filter((m) =>
        ["assigned", "accepted", "en_route", "arrived", "assistance_in_progress"].includes(
          String(m.status),
        ),
      );
      setMissions([...active, ...rows.filter((m) => !active.includes(m))].slice(0, 30));
      setState("ready");
    } catch {
      setState("ready");
    }
  }, []);

  useEffect(() => {
    ensureToken().then((ok) => {
      if (!ok) {
        setState("anon");
        return;
      }
      void refresh();
    });
  }, [refresh, liveTick]);

  return (
    <div className="min-h-dvh bg-dbg">
      <header className="flex items-center gap-2 border-b border-dline bg-dpanel px-4 py-3">
        <Link to="/responder" className="text-dink2 hover:text-dink" aria-label="Back">
          <ArrowLeft size={16} />
        </Link>
        <h1 className="text-[14.5px] font-semibold text-dink">Missions</h1>
        <button
          className="ml-auto text-[12px] text-dink2 hover:text-dink"
          onClick={() => void refresh()}
        >
          Refresh
        </button>
      </header>
      <main className="mx-auto max-w-[520px] space-y-2 p-4">
        {state === "loading" && (
          <div className="flex items-center gap-2 text-[13px] text-dink2">
            <Loader2 size={15} className="animate-spin" /> Loading…
          </div>
        )}
        {state === "anon" && <p className="text-[13px] text-dink2">Responder sign-in required.</p>}
        {state === "ready" && missions.length === 0 && (
          <p className="text-[13px] text-dink2">
            No missions yet — the dispatcher assigns from the command centre.
          </p>
        )}
        {missions.map((m) => (
          <Link
            key={String(m.id)}
            to={`/responder/missions/${m.id}`}
            className="block rounded-xl border border-dline bg-dpanel p-3.5 transition-colors hover:border-dline2"
          >
            <div className="flex items-center gap-2">
              <span className="text-[13.5px] font-semibold text-dink">{String(m.title)}</span>
              <span className="ml-auto rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] uppercase text-dink2">
                {STATUS_LABEL[String(m.status)] ?? String(m.status)}
              </span>
            </div>
            <div className="mt-1 text-[11.5px] text-dink3">
              {String(m.kind)} · priority {String(m.priority)} · {Number(m.targetLat).toFixed(4)},{" "}
              {Number(m.targetLng).toFixed(4)}
            </div>
          </Link>
        ))}
      </main>
    </div>
  );
}

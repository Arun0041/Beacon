import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Check, Loader2, X } from "lucide-react";
import { api } from "../../lib/api";
import { canDo, ensureToken } from "../../lib/auth";
import { toast } from "../../lib/toast";

type HazardRow = {
  id: string;
  kind: string;
  severity: string;
  verification: string;
  confidence: number;
  confidenceParts: { evidence: number; independent: number; freshness: number; responder: number };
  observedAt: number;
  note: string;
  fresh: boolean;
};

/** Field hazard verification queue — responders confirm or clear reported hazards. */
export default function ResponderHazards() {
  const [rows, setRows] = useState<HazardRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "anon">("loading");
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRows((await api.hazards2("active")) as HazardRow[]);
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
  }, [refresh]);

  const act = async (id: string, action: "verify" | "clear") => {
    setBusy(id);
    try {
      const res = await api.verifyHazard(id, action);
      toast(
        action === "verify" ? "Hazard verified" : "Hazard cleared",
        `Verification now: ${res.verification.replace(/_/g, " ")}`,
        action === "verify" ? "ok" : "info",
      );
      await refresh();
    } catch {
      toast("Not saved", "Save failed — check your connection and try again.", "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-dvh bg-dbg">
      <header className="flex items-center gap-2 border-b border-dline bg-dpanel px-4 py-3">
        <Link to="/responder" className="text-dink2 hover:text-dink" aria-label="Back">
          <ArrowLeft size={16} />
        </Link>
        <h1 className="text-[14.5px] font-semibold text-dink">Hazard verification</h1>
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
        {state === "anon" && (
          <p className="text-[13px] text-dink2">
            Responder sign-in required (hazard.verify permission).
          </p>
        )}
        {state === "ready" && rows.length === 0 && (
          <p className="text-[13px] text-dink2">No active hazards.</p>
        )}
        {rows.map((h) => (
          <div key={h.id} className="rounded-xl border border-dline bg-dpanel p-3.5">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-dink">
                {h.kind.replace(/_/g, " ")}
              </span>
              <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10px] uppercase text-dink2">
                {h.severity}
              </span>
              <span
                className={`ml-auto rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  h.verification === "responder_verified"
                    ? "border border-dgreen/40 bg-dgreenbg text-dgreen"
                    : h.verification === "corroborated"
                      ? "border border-damber/40 bg-damber/10 text-damber"
                      : "border border-dline text-dink2"
                }`}
              >
                {h.verification.replace(/_/g, " ")}
              </span>
            </div>
            {h.note && <p className="mt-1 text-[12px] text-dink2">{h.note}</p>}
            <div className="mt-1.5 text-[10.5px] text-dink3">
              confidence {h.confidence}/100 · evidence {h.confidenceParts.evidence} · independent{" "}
              {h.confidenceParts.independent} · freshness {h.confidenceParts.freshness} · responder{" "}
              {h.confidenceParts.responder} {h.fresh ? "" : "· stale"}
            </div>
            {canDo("hazard.verify") && (
              <div className="mt-2 flex gap-2">
                <button
                  className="btn-secondary flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-dline py-1.5 text-[12px] font-medium text-dgreen disabled:opacity-50"
                  disabled={busy === h.id || h.verification === "responder_verified"}
                  onClick={() => void act(h.id, "verify")}
                >
                  <Check size={13} /> Verify
                </button>
                <button
                  className="btn-secondary flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-dline py-1.5 text-[12px] font-medium text-dred disabled:opacity-50"
                  disabled={busy === h.id || h.verification === "cleared"}
                  onClick={() => void act(h.id, "clear")}
                >
                  <X size={13} /> Clear
                </button>
              </div>
            )}
          </div>
        ))}
      </main>
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, ShieldAlert, X } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";

type HazardRow = {
  id: string;
  kind: string;
  geometry: { shape: string };
  severity: string;
  verification: string;
  confidence: number;
  confidenceParts: { evidence: number; independent: number; freshness: number; responder: number };
  observedAt: number;
  note: string;
  author: string;
  fresh: boolean;
};

/** Hazard verification console — confidence is fully transparent. */
export default function HazardVerify() {
  const liveTick = useNet((s) => s.liveTick);
  const [rows, setRows] = useState<HazardRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRows((await api.hazards2("active")) as HazardRow[]);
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

  const act = async (id: string, action: "verify" | "clear") => {
    setBusy(id);
    try {
      await api.verifyHazard(id, action);
      await refresh();
    } catch {
      /* surfaced by state */
    } finally {
      setBusy(null);
    }
  };

  const canVerify = canDo("hazard.verify");

  return (
    <div className="mx-auto max-w-[900px] p-6">
      <div className="flex items-center gap-2.5">
        <ShieldAlert size={19} className="text-damber" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Hazard verification</h1>
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Confidence = evidence + independent observers (distinct devices — self-issued identities
        never stack) + freshness + responder verification.
      </p>

      {loading ? (
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="mt-6 text-[13px] text-dink2">No active hazards.</p>
      ) : (
        <div className="mt-4 space-y-2.5">
          {rows.map((h) => (
            <div key={h.id} className="rounded-xl border border-dline bg-dpanel p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-semibold text-dink">
                  {h.kind.replace(/_/g, " ")}
                </span>
                <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] uppercase text-dink2">
                  {h.severity}
                </span>
                <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] text-dink3">
                  {h.geometry.shape}
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                    h.verification === "responder_verified"
                      ? "border border-dgreen/40 bg-dgreenbg text-dgreen"
                      : h.verification === "corroborated"
                        ? "border border-damber/40 bg-damber/10 text-damber"
                        : "border border-dline text-dink2"
                  }`}
                >
                  {h.verification.replace(/_/g, " ")}
                </span>
                {!h.fresh && <span className="text-[10.5px] text-damber">stale</span>}
                <span className="ml-auto text-[12px] font-semibold text-dink">
                  confidence {h.confidence}/100
                </span>
              </div>
              <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-dline">
                <div
                  className="bg-dgreen"
                  style={{ width: `${h.confidenceParts.evidence}%` }}
                  title={`evidence ${h.confidenceParts.evidence}`}
                />
                <div
                  className="bg-dblue"
                  style={{ width: `${h.confidenceParts.independent}%` }}
                  title={`independent ${h.confidenceParts.independent}`}
                />
                <div
                  className="bg-damber"
                  style={{ width: `${h.confidenceParts.freshness}%` }}
                  title={`freshness ${h.confidenceParts.freshness}`}
                />
                <div
                  className="bg-dred"
                  style={{ width: `${h.confidenceParts.responder}%` }}
                  title={`responder ${h.confidenceParts.responder}`}
                />
              </div>
              <div className="mt-1 text-[10.5px] text-dink3">
                evidence {h.confidenceParts.evidence} · independent {h.confidenceParts.independent}{" "}
                · freshness {h.confidenceParts.freshness} · responder {h.confidenceParts.responder}{" "}
                · first report {h.author.slice(0, 10)}
              </div>
              {h.note && <p className="mt-1.5 text-[12.5px] text-dink2">{h.note}</p>}
              {canVerify && (
                <div className="mt-2.5 flex gap-2">
                  <button
                    className="flex items-center gap-1.5 rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dgreen disabled:opacity-50"
                    disabled={busy === h.id || h.verification === "responder_verified"}
                    onClick={() => void act(h.id, "verify")}
                  >
                    <Check size={13} /> Verify
                  </button>
                  <button
                    className="flex items-center gap-1.5 rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dred disabled:opacity-50"
                    disabled={busy === h.id || h.verification === "cleared"}
                    onClick={() => void act(h.id, "clear")}
                  >
                    <X size={13} /> Clear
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

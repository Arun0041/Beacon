import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Loader2, Lock } from "lucide-react";
import { api } from "../../lib/api";
import { canDo, ensureToken, getRole } from "../../lib/auth";
import { toast } from "../../lib/toast";

const FLOW: readonly string[] = [
  "accepted",
  "en_route",
  "arrived",
  "assistance_in_progress",
  "completed",
];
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

/** Mission detail + field status updates + authorized medical information.
 * Status updates need a live portal connection — failures surface honestly
 * instead of pretending to queue. */
export default function ResponderMissionDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [mission, setMission] = useState<Record<string, unknown> | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "anon">("loading");
  const [busy, setBusy] = useState(false);
  const [medicalShown, setMedicalShown] = useState(false);
  const [shareLocation, setShareLocation] = useState(false);

  const refresh = useCallback(async () => {
    if (!getRole() || !id) return;
    try {
      const rows = (await api.missions()) as Array<Record<string, unknown>>;
      const mine = rows.find((m) => m.id === id);
      if (mine) setMission(mine);
      setState("ready");
    } catch {
      setState("ready");
    }
  }, [id]);

  useEffect(() => {
    ensureToken().then((ok) => {
      if (!ok) {
        setState("anon");
        return;
      }
      void refresh();
    });
  }, [refresh]);

  const advance = async (status: string) => {
    if (!id || busy) return;
    setBusy(true);
    try {
      await api.missionStatus(id, status);
      toast("Mission updated", `Status → ${STATUS_LABEL[status] ?? status}`, "ok");
      await refresh();
    } catch {
      toast("Not saved", "Save failed — check your connection and try again.", "error");
    } finally {
      setBusy(false);
    }
  };

  /** One-shot voluntary location share: a single GPS fix is POSTed to the
   * command centre as a mission tracking event. Nothing is monitored after. */
  const toggleShareLocation = async (on: boolean) => {
    setShareLocation(on);
    if (!on || !id) return;
    try {
      if (!navigator.geolocation) throw new Error("location unavailable");
      const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          timeout: 8000,
          enableHighAccuracy: true,
        }),
      );
      await api.missionTrack(id, pos.coords.latitude, pos.coords.longitude);
      toast("Location shared", "Command centre received your current position.", "ok");
    } catch {
      setShareLocation(false);
      toast(
        "Location not shared",
        "Could not get a GPS fix or reach the portal — try again.",
        "error",
      );
    }
  };

  const showMedical = async () => {
    if (!mission?.sos_id) {
      toast("No linked report", "This mission is not linked to a signed SOS report.", "info");
      return;
    }
    try {
      const res = await api.entityEvents(String(mission.sos_id));
      const created = res.events.find((e) => e.type === "sos.created");
      const { openSealedIce } = await import("../../lib/responderKeys");
      const card = await openSealedIce((created?.payload as { iceSealed?: never }).iceSealed);
      setMedicalShown(true);
      if (card) {
        toast(
          "Medical card (decrypted locally)",
          `Blood ${card.blood} · ${card.allergies || "no allergies"} · ${card.contact} ${card.phone}`,
          "info",
        );
      } else {
        toast("Sealed card", "No envelope opened with your responder key.", "error");
      }
    } catch {
      toast("Unavailable", "Could not fetch the sealed envelope while offline.", "error");
    }
  };

  if (state === "loading") {
    return (
      <div className="flex h-dvh items-center justify-center bg-dbg text-[13px] text-dink2">
        <Loader2 size={16} className="mr-2 animate-spin" /> Loading mission…
      </div>
    );
  }
  if (state === "anon") {
    return (
      <div className="flex h-dvh items-center justify-center bg-dbg text-[13px] text-dink2">
        Responder sign-in required.
      </div>
    );
  }

  const next: string | null = mission
    ? FLOW[(FLOW.indexOf(String(mission.status)) + 1) % FLOW.length]
    : null;
  const canUpdate = canDo("missions.update");

  return (
    <div className="min-h-dvh bg-dbg">
      <header className="flex items-center gap-2 border-b border-dline bg-dpanel px-4 py-3">
        <button
          className="text-dink2 hover:text-dink"
          aria-label="Back"
          onClick={() => navigate("/responder/missions")}
        >
          <ArrowLeft size={16} />
        </button>
        <h1 className="text-[14.5px] font-semibold text-dink">
          {mission ? String(mission.title) : "Mission"}
        </h1>
      </header>
      {!mission ? (
        <p className="p-4 text-[13px] text-dink2">
          Mission not found (it may have been reassigned).
        </p>
      ) : (
        <main className="mx-auto max-w-[520px] space-y-3 p-4">
          <div className="rounded-xl border border-dline bg-dpanel p-4">
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-bold uppercase tracking-wide text-damber">
                {STATUS_LABEL[String(mission.status)]}
              </span>
              <span className="ml-auto text-[11px] text-dink3">
                {String(mission.kind)} · {String(mission.priority)}
              </span>
            </div>
            <p className="mt-2 text-[12.5px] text-dink2">
              Target {Number(mission.targetLat).toFixed(5)}, {Number(mission.targetLng).toFixed(5)}
            </p>
            {mission.note ? (
              <p className="mt-1 text-[12.5px] text-dink2">{String(mission.note)}</p>
            ) : null}
          </div>

          {canUpdate && next && String(mission.status) !== "completed" && (
            <button
              className="btn-primary w-full rounded-lg bg-dred py-2.5 text-[13.5px] font-semibold text-white disabled:opacity-50"
              disabled={busy}
              onClick={() => void advance(next as string)}
            >
              {busy ? (
                <Loader2 size={15} className="mx-auto animate-spin" />
              ) : (
                `Advance → ${STATUS_LABEL[next]}`
              )}
            </button>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              className="rounded-xl border border-dline bg-dpanel p-3.5 text-left text-dink transition-colors hover:border-dline2"
              onClick={() => void showMedical()}
            >
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                <Lock size={13} className="text-dgreen" /> Medical card
              </div>
              <div className="mt-1 text-[11px] text-dink2">
                {medicalShown ? "Opened locally" : "Authorized decryption"}
              </div>
            </button>
            <Link
              to="/offline-map"
              className="rounded-xl border border-dline bg-dpanel p-3.5 text-dink transition-colors hover:border-dline2"
            >
              <div className="text-[12.5px] font-semibold">Offline navigation</div>
              <div className="mt-1 text-[11px] text-dink2">Route to target</div>
            </Link>
          </div>

          {canUpdate && (
            <label className="flex items-center gap-2.5 rounded-xl border border-dline bg-dpanel p-3.5 text-[12.5px] text-dink2">
              <input
                type="checkbox"
                checked={shareLocation}
                onChange={(e) => void toggleShareLocation(e.target.checked)}
              />
              Share my current location once with the command centre (voluntary)
            </label>
          )}

          <div className="rounded-xl border border-dline bg-dpanel p-3.5 text-[11px] leading-relaxed text-dink3">
            Status updates need a live portal connection — if a save fails, retry once reconnected.
            Medical information is decrypted on this device only.
          </div>
        </main>
      )}
    </div>
  );
}

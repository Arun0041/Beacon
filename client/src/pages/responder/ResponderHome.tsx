import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { HardHat, Loader2, MapPin, ShieldAlert, TriangleAlert } from "lucide-react";
import { api } from "../../lib/api";
import { getRole, ensureToken, canDo } from "../../lib/auth";
import { getDeviceId, useNet } from "../../lib/store";
import { getLocation } from "../../lib/geo";
import { toast } from "../../lib/toast";

/**
 * Responder home — mobile-first. Duty status, assigned missions, quick links.
 * Requires responder sign-in (silent refresh from the dashboard session or a
 * fresh login). Citizens never see this surface: it is not linked from the
 * field app chrome.
 */
export default function ResponderHome() {
  const [state, setState] = useState<"checking" | "authed" | "anon">("checking");
  const [role, setRole] = useState<string | null>(null);
  const [missions, setMissions] = useState<Array<Record<string, unknown>>>([]);
  const [onDutyTeams, setOnDutyTeams] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const liveTick = useNet((s) => s.liveTick);
  const officialAlerts = useNet((s) => s.officialAlerts);

  const refresh = useCallback(async () => {
    if (!getRole()) return;
    try {
      // missions relevant to my role: dispatchers see all, field roles see assigned
      const rows = (await api.missions()) as Array<Record<string, unknown>>;
      setMissions(
        rows.filter((m) =>
          ["assigned", "accepted", "en_route", "arrived", "assistance_in_progress"].includes(
            String(m.status),
          ),
        ),
      );
      try {
        const teams = (await api.teams()) as Array<Record<string, unknown>>;
        setOnDutyTeams(teams.filter((t) => t.on_duty === true || t.onDuty === true));
      } catch {
        /* roles without teams.manage skip the duty list */
      }
    } catch {
      /* offline — cached data continues */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    ensureToken().then((ok) => {
      if (!ok) {
        setState("anon");
        setLoading(false);
        return;
      }
      setRole(getRole());
      setState("authed");
      void refresh();
    });
  }, [refresh, liveTick]);

  if (state === "checking") {
    return (
      <div className="flex h-dvh items-center justify-center bg-dbg text-[13px] text-dink2">
        <Loader2 size={16} className="mr-2 animate-spin" /> Checking responder session…
      </div>
    );
  }
  if (state === "anon") {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-dbg px-6 text-center">
        <ShieldAlert size={26} className="text-dred" />
        <p className="text-[14px] font-semibold text-dink">Responder sign-in required</p>
        <p className="text-[12.5px] text-dink2">
          Sign in from the command console, then return here.
        </p>
        <Link
          to="/dashboard"
          className="btn-primary rounded-lg bg-dred px-4 py-2 text-[13px] font-semibold text-white"
        >
          Go to sign-in
        </Link>
      </div>
    );
  }

  return (
    <div className="min-h-dvh bg-dbg pb-8">
      <header className="flex items-center gap-2.5 border-b border-dline bg-dpanel px-4 py-3">
        <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-dred">
          <HardHat size={16} className="text-white" />
        </span>
        <div>
          <div className="text-[14.5px] font-semibold text-dink">Beacon Responder</div>
          <div className="text-[11px] text-dink3">{role}</div>
        </div>
        <Link
          to="/dashboard"
          className="ml-auto text-[12px] font-medium text-dink2 hover:text-dink"
        >
          Console
        </Link>
      </header>

      <main className="mx-auto max-w-[520px] space-y-3 p-4">
        {officialAlerts
          .filter((a) => a.status === "published")
          .slice(0, 1)
          .map((a) => (
            <div
              key={`${a.alertId}-v${a.version}`}
              role="alert"
              className="rounded-xl border border-damber/40 bg-damber/10 px-3 py-2.5 text-[12.5px] text-damber"
            >
              <span className="font-bold uppercase">{a.kind.replace(/_/g, " ")}</span> · {a.title}
            </div>
          ))}

        <div className="grid grid-cols-2 gap-2">
          <Link
            to="/responder/missions"
            className="rounded-xl border border-dline bg-dpanel p-4 text-dink transition-colors hover:border-dline2"
          >
            <div className="text-[13px] font-semibold">My missions</div>
            <div className="mt-1 text-[11.5px] text-dink2">
              {loading ? "…" : `${missions.length} active`}
            </div>
          </Link>
          <Link
            to="/responder/hazards"
            className="rounded-xl border border-dline bg-dpanel p-4 text-dink transition-colors hover:border-dline2"
          >
            <div className="flex items-center gap-1.5 text-[13px] font-semibold">
              <TriangleAlert size={14} className="text-damber" /> Hazard verify
            </div>
            <div className="mt-1 text-[11.5px] text-dink2">Field verification queue</div>
          </Link>
          <Link
            to="/offline-map"
            className="rounded-xl border border-dline bg-dpanel p-4 text-dink transition-colors hover:border-dline2"
          >
            <div className="flex items-center gap-1.5 text-[13px] font-semibold">
              <MapPin size={14} className="text-dblue" /> Offline navigation
            </div>
            <div className="mt-1 text-[11.5px] text-dink2">Packs · routes · search</div>
          </Link>
          <Link
            to="/dashboard"
            className="rounded-xl border border-dline bg-dpanel p-4 text-dink transition-colors hover:border-dline2"
          >
            <div className="text-[13px] font-semibold">Command centre</div>
            <div className="mt-1 text-[11.5px] text-dink2">Full operational view</div>
          </Link>
        </div>

        <div className="rounded-xl border border-dline bg-dpanel p-4">
          <div className="text-[13px] font-semibold text-dink">
            Duty teams {onDutyTeams.length > 0 && `(${onDutyTeams.length} on duty)`}
          </div>
          {onDutyTeams.length === 0 ? (
            <p className="mt-1.5 text-[11.5px] text-dink2">No teams on duty recorded.</p>
          ) : (
            <ul className="mt-2 space-y-1 text-[12px] text-dink2">
              {onDutyTeams.slice(0, 4).map((t) => (
                <li key={String(t.id)} className="flex items-center justify-between">
                  <span>{String(t.name)}</span>
                  <span className="text-dink3">
                    {canDo("missions.update") ? "mission-capable" : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-[10.5px] leading-snug text-dink3">
            Location sharing is voluntary and off by default — enable per mission from the mission
            screen (device {getDeviceId().slice(0, 8)}).
          </p>
        </div>

        <button
          className="btn-secondary w-full rounded-lg py-2 text-[12.5px] text-dink2"
          onClick={() => {
            void getLocation().then((loc) => {
              if (loc)
                toast(
                  "Location fix",
                  `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)} ±${Math.round(loc.acc ?? 0)}m`,
                  "info",
                );
              else toast("No fix", "GPS unavailable — use manual pin on the offline map.", "error");
            });
          }}
        >
          Refresh my GPS fix
        </button>
      </main>
    </div>
  );
}

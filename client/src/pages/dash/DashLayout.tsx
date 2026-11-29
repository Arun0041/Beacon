import { useEffect, useState } from "react";
import { NavLink, Outlet, Link, useLocation } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import {
  Boxes,
  HandHeart,
  Building2,
  BarChart3,
  FolderTree,
  LayoutGrid,
  ListChecks,
  Loader2,
  LogOut,
  Megaphone,
  Menu,
  Radio,
  ScrollText,
  ShieldAlert,
  Siren,
  Tent,
  Users,
  X,
} from "lucide-react";
import { api } from "../../lib/api";
import { canDo, ensureToken, getAccessToken, getRole, logout } from "../../lib/auth";
import { useNet, type TickerItem } from "../../lib/store";
import Login from "./Login";

const nav = [
  { to: "/dashboard", icon: LayoutGrid, label: "Board", end: true },
  { to: "/dashboard/sos", icon: ListChecks, label: "Requests" },
  { to: "/dashboard/hazards-verify", icon: ShieldAlert, label: "Hazards" },
  { to: "/dashboard/missions", icon: Radio, label: "Missions" },
  { to: "/dashboard/teams", icon: Users, label: "Teams" },
  { to: "/dashboard/alerts", icon: Megaphone, label: "Alerts" },
  { to: "/dashboard/shelters", icon: Tent, label: "Shelters" },
  { to: "/dashboard/volunteers", icon: HandHeart, label: "Volunteers" },
  { to: "/dashboard/recovery", icon: Building2, label: "Recovery" },
  { to: "/dashboard/relief", icon: Boxes, label: "Relief" },
  { to: "/dashboard/analytics", icon: BarChart3, label: "Analytics" },
  { to: "/dashboard/incidents", icon: FolderTree, label: "Incidents" },
  ...(canDo("audit.read") ? [{ to: "/dashboard/audit", icon: ScrollText, label: "Audit" }] : []),
];

const sevColor: Record<string, string> = {
  critical: "#ef4444",
  high: "#f59e0b",
  medium: "#60a5fa",
  low: "#9aa1ad",
};

function describeEvent(evt: any): TickerItem | null {
  const ts = Date.now();
  const id = `${ts}-${Math.random().toString(36).slice(2, 8)}`;
  const ll = (lat: unknown, lng: unknown) => `${Number(lat).toFixed(3)}, ${Number(lng).toFixed(3)}`;
  switch (evt?.type) {
    case "sos.new":
      return {
        id,
        ts,
        color: sevColor[evt.severity] ?? "#ef4444",
        text: `${evt.kind === "help" ? "HELP" : "SOS"} ${String(evt.severity ?? "").toUpperCase()} · ${ll(evt.lat, evt.lng)} · ${evt.origin ?? "unknown"}`,
      };
    case "hazard.new":
      return {
        id,
        ts,
        color: "#f59e0b",
        text: `HAZARD ${String(evt.kind ?? "").toUpperCase()} · ${ll(evt.lat, evt.lng)} · ${evt.origin ?? "unknown"}`,
      };
    case "sos.status":
      return {
        id,
        ts,
        color: "#60a5fa",
        text: `STATUS → ${String(evt.status ?? "").toUpperCase()} · ${String(evt.id).slice(0, 8)}`,
      };
    case "sync":
      return {
        id,
        ts,
        color: "#34d399",
        text: `MULE SYNC · ${String(evt.deviceId ?? "")
          .slice(0, 8)
          .toUpperCase()} · +${evt.pushed ?? 0} pushed`,
      };
    case "checkin":
      return { id, ts, color: "#34d399", text: `SAFE CHECK-IN · ${evt.name ?? "anonymous"}` };
    case "shelter.new":
      return { id, ts, color: "#34d399", text: `SHELTER REGISTERED · ${evt.name ?? ""}` };
    case "sos.removed":
      return { id, ts, color: "#9aa1ad", text: "REQUEST CANCELLED BY DEVICE" };
    default:
      return null;
  }
}

type AuthState = "checking" | "authed" | "anon";

export default function DashLayout() {
  const [live, setLive] = useState(false);
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [role, setRole] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const route = useLocation();

  // navigating closes the drawer (mobile)
  useEffect(() => {
    setDrawerOpen(false);
  }, [route.pathname]);

  // Responder gate: silent refresh on mount, login screen if it fails.
  useEffect(() => {
    let cancelled = false;
    ensureToken()
      .then((ok) => {
        if (cancelled) return;
        setAuthState(ok ? "authed" : "anon");
        setRole(getRole());
      })
      .catch(() => {
        if (!cancelled) setAuthState("anon");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const signOut = async () => {
    await logout();
    setRole(null);
    setAuthState("anon");
  };

  useEffect(() => {
    if (authState !== "authed") return;
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/live`;
    let ws: WebSocket | null = null;
    let closed = false;
    let timer: number | undefined;

    const connect = () => {
      try {
        ws = new WebSocket(url);
      } catch {
        return;
      }
      ws.onopen = () => {
        // first-message auth handshake — keeps the token out of URLs
        const token = getAccessToken();
        if (token) ws?.send(JSON.stringify({ t: "auth", token }));
      };
      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg?.t === "ready") {
            setLive(true);
            return;
          }
          useNet.setState((s) => ({ liveTick: s.liveTick + 1 }));
          const item = describeEvent(msg);
          if (item) useNet.setState((s) => ({ ticker: [item, ...s.ticker].slice(0, 40) }));
        } catch {
          /* malformed event */
        }
      };
      ws.onclose = () => {
        setLive(false);
        if (!closed) timer = window.setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [authState]);

  // seed the ticker with recent requests so it never starts empty
  useEffect(() => {
    api
      .sos()
      .then((rows) => {
        const seed = rows.slice(0, 8).map((r) => ({
          id: r.id,
          ts: r.ts,
          color: sevColor[r.severity] ?? "#9aa1ad",
          text: `${r.kind === "help" ? "HELP" : "SOS"} ${r.severity.toUpperCase()} · ${r.lat.toFixed(3)}, ${r.lng.toFixed(3)} · ${r.origin}`,
        }));
        if (seed.length) useNet.setState((s) => (s.ticker.length ? s : { ticker: seed }));
      })
      .catch(() => {});
  }, []);

  if (authState === "checking") {
    return (
      <div className="cmd flex h-dvh items-center justify-center bg-dbg">
        <div className="flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={16} className="animate-spin" />
          Checking responder session…
        </div>
      </div>
    );
  }
  if (authState === "anon") {
    return (
      <Login
        onAuthed={() => {
          setAuthState("authed");
          setRole(getRole());
        }}
      />
    );
  }

  return (
    <div className="cmd flex h-dvh">
      {/* labelled sidebar (desktop) */}
      <aside className="hidden w-[216px] flex-none flex-col border-r border-dline bg-dpanel md:flex">
        <div className="flex items-center gap-2.5 px-5 py-5">
          <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-dred">
            <span className="h-2.5 w-2.5 rounded-full bg-white" />
          </span>
          <div>
            <div className="text-[14.5px] font-semibold tracking-tight text-dink">Beacon</div>
            <div className="text-[11px] text-dink3">Command centre</div>
          </div>
        </div>

        <nav className="mt-1 space-y-0.5 px-3">
          {nav.map(({ to, icon: Icon, label, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13.5px] font-medium transition-colors ${
                  isActive
                    ? "bg-dpanel2 text-dink"
                    : "text-dink2 hover:bg-dpanel2/60 hover:text-dink"
                }`
              }
            >
              <Icon size={16} strokeWidth={1.9} />
              {label}
            </NavLink>
          ))}
        </nav>

        <div className="mt-auto space-y-3 px-5 pb-5">
          <div className="flex items-center gap-2 text-[12px] text-dink2">
            <span className={`dot ${live ? "dot-live" : "dot-bad"}`} />
            {live ? "Live feed connected" : "Live feed offline"}
          </div>
          {role && (
            <div className="flex items-center justify-between gap-2">
              <span className="rounded-md border border-dline bg-dpanel2 px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-dink2">
                {role}
              </span>
              <button
                type="button"
                onClick={() => void signOut()}
                className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] font-medium text-dink2 transition-colors hover:bg-dpanel2 hover:text-dink"
              >
                <LogOut size={13} />
                Sign out
              </button>
            </div>
          )}
          <Link
            to="/"
            className="flex items-center gap-2 text-[13px] font-medium text-dink2 transition-colors hover:text-dink"
          >
            <Siren size={15} className="text-dred" />
            Open field app
          </Link>
        </div>
      </aside>

      <div className="min-w-0 flex-1 overflow-y-auto">
        {/* mobile top bar — hamburger opens the navigation drawer */}
        <div className="sticky top-0 z-30 flex items-center gap-2.5 border-b border-dline bg-dpanel px-3 py-2.5 md:hidden">
          <button
            type="button"
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
            className="flex h-9 w-9 flex-none items-center justify-center rounded-lg text-dink2 transition-colors hover:bg-dpanel2 hover:text-dink"
          >
            <Menu size={19} />
          </button>
          <span className="flex h-7 w-7 flex-none items-center justify-center rounded-[9px] bg-dred">
            <span className="h-2 w-2 rounded-full bg-white" />
          </span>
          <span className="text-[13.5px] font-semibold text-dink">Beacon Command</span>
          <span
            className={`dot ml-auto ${live ? "dot-live" : "dot-bad"}`}
            title={live ? "Live feed connected" : "Live feed offline"}
          />
        </div>
        <Outlet />
      </div>

      {/* mobile navigation drawer (slide-in, mirrors the desktop sidebar) */}
      <AnimatePresence>
        {drawerOpen && (
          <div className="fixed inset-0 z-50 md:hidden">
            <motion.div
              className="absolute inset-0 bg-black/60"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: "easeOut" }}
              onClick={() => setDrawerOpen(false)}
            />
            <motion.aside
              className="cmd absolute inset-y-0 left-0 flex w-[280px] max-w-[85vw] flex-col border-r border-dline bg-dpanel shadow-2xl"
              initial={{ x: "-100%" }}
              animate={{ x: 0 }}
              exit={{ x: "-100%" }}
              transition={{ duration: 0.26, ease: [0.32, 0.72, 0, 1] }}
              aria-label="Command navigation"
            >
              <div className="flex items-center gap-2.5 px-4 py-4">
                <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-dred">
                  <span className="h-2.5 w-2.5 rounded-full bg-white" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-semibold tracking-tight text-dink">Beacon</div>
                  <div className="text-[11px] text-dink3">Command centre</div>
                </div>
                <button
                  type="button"
                  aria-label="Close navigation"
                  onClick={() => setDrawerOpen(false)}
                  className="flex h-8 w-8 flex-none items-center justify-center rounded-lg text-dink2 transition-colors hover:bg-dpanel2 hover:text-dink"
                >
                  <X size={17} />
                </button>
              </div>

              <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
                {nav.map(({ to, icon: Icon, label, end }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    className={({ isActive }) =>
                      `flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13.5px] font-medium transition-colors ${
                        isActive
                          ? "bg-dpanel2 text-dink"
                          : "text-dink2 hover:bg-dpanel2/60 hover:text-dink"
                      }`
                    }
                  >
                    <Icon size={16} strokeWidth={1.9} />
                    {label}
                  </NavLink>
                ))}
              </nav>

              <div className="space-y-3 border-t border-dline px-4 py-4">
                <div className="flex items-center gap-2 text-[12px] text-dink2">
                  <span className={`dot ${live ? "dot-live" : "dot-bad"}`} />
                  {live ? "Live feed connected" : "Live feed offline"}
                </div>
                {role && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="rounded-md border border-dline bg-dpanel2 px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-dink2">
                      {role}
                    </span>
                    <button
                      type="button"
                      onClick={() => void signOut()}
                      className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] font-medium text-dink2 transition-colors hover:bg-dpanel2 hover:text-dink"
                    >
                      <LogOut size={13} />
                      Sign out
                    </button>
                  </div>
                )}
                <Link
                  to="/"
                  className="flex items-center gap-2 text-[13px] font-medium text-dink2 transition-colors hover:text-dink"
                >
                  <Siren size={15} className="text-dred" />
                  Open field app
                </Link>
              </div>
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}

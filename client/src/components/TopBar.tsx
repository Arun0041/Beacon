import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { BatteryLow, Gauge, Siren } from "lucide-react";
import { useNet } from "../lib/store";
import { useT } from "../lib/i18n";
import Sheet from "./Sheet";
import NearbyDevices from "./NearbyDevices";

/** Minimal citizen header — identity left, console link + live mesh metrics right.
 * Battery and detail live on the Profile page, not here. The mesh chip shows
 * actual measured state: peer count, connection mode and pending packets.
 * The power chip appears only when a non-normal power mode is active. */
export default function TopBar() {
  const me = useNet((s) => s.me);
  const conn = useNet((s) => s.conn);
  const serverOnline = useNet((s) => s.serverOnline);
  const meshHealth = useNet((s) => s.meshHealth);
  const nearbyDevices = useNet((s) => s.nearbyDevices);
  const powerMode = useNet((s) => s.powerMode);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const navigate = useNavigate();
  const t = useT();

  const pending = meshHealth.queues.reduce((n, q) => n + q, 0);
  const modeLabel =
    meshHealth.mode === "mesh" ? "mesh" : meshHealth.mode === "p2p" ? "p2p" : t("mesh.noPeers");
  const hasDirectPeers = meshHealth.peerCount > 0;

  return (
    <>
      <header className="sticky top-0 z-40 border-b border-line bg-bg/85 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-[520px] items-center gap-3 px-4">
          <Link to="/" className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-[9px] bg-red">
              <span className="h-2.5 w-2.5 rounded-full bg-white" />
            </span>
            <span className="text-[15.5px] font-bold tracking-tight text-ink">Beacon</span>
          </Link>

          <div className="ml-auto flex items-center gap-2.5">
            {powerMode === "low_power" && (
              <span
                className="flex items-center gap-1 rounded-full bg-amberbg px-1.5 py-0.5 text-[10px] font-semibold text-amber ring-1 ring-amberline"
                title="Low power mode — sync and healing intervals widened to save battery"
              >
                <BatteryLow size={12} />
                Low power
              </span>
            )}
            {powerMode === "emergency" && (
              <span
                className="flex items-center gap-1 rounded-full bg-redbg px-1.5 py-0.5 text-[10px] font-semibold text-red ring-1 ring-redline"
                title="Emergency mode — full cadence for critical traffic"
              >
                <Siren size={12} />
                Emergency
              </span>
            )}
            <button
              type="button"
              onClick={() => setDevicesOpen(true)}
              className="flex items-center gap-1.5 rounded-full px-2 py-1 text-[11.5px] font-medium text-ink3 transition-colors hover:bg-surface2 hover:text-ink"
              title={
                conn === "online" || hasDirectPeers
                  ? `${meshHealth.peerCount} linked · ${nearbyDevices.length} nearby · ${modeLabel} · ${pending} pending · ${serverOnline ? "server syncing" : "offline P2P"}`
                  : "Looking for nearby devices — tap to view or pair offline"
              }
            >
              <span
                className={`dot ${
                  conn === "online" || hasDirectPeers
                    ? serverOnline
                      ? "dot-ok"
                      : "dot-warn"
                    : "dot-bad"
                }`}
              />
              {conn === "online" || hasDirectPeers
                ? `${meshHealth.peerCount} · ${modeLabel}`
                : t("mesh.scanning")}
            </button>
            {pending > 0 && (
              <span
                className="rounded-full bg-amberbg px-1.5 py-0.5 text-[10px] font-semibold text-amber ring-1 ring-amberline"
                title={`${pending} outgoing packet(s) queued by priority`}
              >
                q{pending}
              </span>
            )}
            <Link
              to="/dashboard"
              aria-label="Command console"
              title="Responder command console"
              className="flex h-8 w-8 items-center justify-center rounded-full text-ink2 transition-colors hover:bg-surface2 hover:text-ink"
            >
              <Gauge size={17} />
            </Link>
            <Link
              to="/profile"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-bluebg text-[13px] font-semibold text-blue ring-1 ring-blueline"
              aria-label="Profile"
            >
              {(me?.name ?? "?").slice(0, 1).toUpperCase()}
            </Link>
          </div>
        </div>
      </header>

      <Sheet
        open={devicesOpen}
        onClose={() => setDevicesOpen(false)}
        title={`Nearby devices (${nearbyDevices.length})`}
        subtitle="Peers connected via WebRTC P2P, offline QR, native radio, or same-device tabs."
      >
        <NearbyDevices
          onPairClick={() => {
            setDevicesOpen(false);
            void navigate("/chat");
          }}
        />
      </Sheet>
    </>
  );
}

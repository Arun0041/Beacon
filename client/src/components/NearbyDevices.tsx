import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bluetooth, Laptop, QrCode, Radio, Smartphone, Wifi } from "lucide-react";
import { isCapacitorNative, requestNativeNearbyPermissions } from "../lib/native";
import { mesh } from "../lib/net";
import { toast } from "../lib/toast";
import { useNet, type NearbyDevice } from "../lib/store";

const TRANSPORT_LABEL: Record<NearbyDevice["transport"], string> = {
  webrtc: "WebRTC P2P",
  "qr-p2p": "Offline QR P2P",
  native: "Bluetooth / Wi-Fi Direct",
  "same-device": "Same Device",
  "lan-ws": "LAN Discovered",
};

function TransportIcon({ transport }: { transport: NearbyDevice["transport"] }) {
  if (transport === "qr-p2p") return <QrCode size={15} className="text-blue" />;
  if (transport === "same-device") return <Laptop size={15} className="text-green" />;
  if (transport === "native") return <Radio size={15} className="text-green" />;
  if (transport === "webrtc") return <Wifi size={15} className="text-green" />;
  return <Smartphone size={15} className="text-ink3" />;
}

/** Live list of discovered & P2P-connected nearby devices across Bluetooth /
 * Wi-Fi Direct (Capacitor), WebRTC, offline QR pairing, and same-device tabs. */
export default function NearbyDevices({
  compact = false,
  onPairClick,
}: {
  compact?: boolean;
  onPairClick?: () => void;
}) {
  const devices = useNet((s) => s.nearbyDevices);
  const navigate = useNavigate();
  const [enablingNative, setEnablingNative] = useState(false);
  const nativeCap = isCapacitorNative();

  const openChatPair = () => {
    if (onPairClick) onPairClick();
    else void navigate("/chat");
  };

  const enableNearbyRadios = async () => {
    if (enablingNative) return;
    setEnablingNative(true);
    try {
      const granted = await requestNativeNearbyPermissions();
      if (granted) {
        mesh.enableNativeTransport();
        toast(
          "Nearby mesh enabled",
          "Scanning over Bluetooth & Wi-Fi Direct — no Wi-Fi router needed.",
          "ok",
        );
      } else {
        toast(
          "Permissions required",
          "Allow Bluetooth, Nearby Wi-Fi, and Location permissions to discover peers without a router.",
          "error",
        );
      }
    } finally {
      setEnablingNative(false);
    }
  };

  if (devices.length === 0) {
    return (
      <div className="card p-4 text-center">
        <p className="text-[13px] text-ink2">No nearby devices detected yet.</p>
        <p className="mt-1 text-[11.5px] text-ink3">
          {nativeCap
            ? "Enable Bluetooth + Wi-Fi Direct to discover nearby phones with no Wi-Fi router or internet."
            : "Devices on the same Wi-Fi/hotspot or paired via Offline QR appear here automatically."}
        </p>
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          {nativeCap && (
            <button
              onClick={() => void enableNearbyRadios()}
              disabled={enablingNative}
              className="btn btn-primary btn-sm"
            >
              <Bluetooth size={14} />
              {enablingNative ? "Enabling…" : "Enable Bluetooth / Wi-Fi Direct"}
            </button>
          )}
          <button onClick={openChatPair} className="btn btn-secondary btn-sm">
            <QrCode size={14} />
            Pair device offline (QR)
          </button>
        </div>
      </div>
    );
  }

  const shown = compact ? devices.slice(0, 4) : devices;

  return (
    <div className="card divide-y divide-line overflow-hidden">
      {shown.map((d) => (
        <div key={d.id} className="flex items-center gap-3 px-4 py-2.5">
          <span className="flex h-8 w-8 flex-none items-center justify-center rounded-lg bg-surface2">
            <TransportIcon transport={d.transport} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-[13.5px] font-medium text-ink">{d.name}</span>
              <span
                className={`dot ${d.connected ? "dot-ok" : "dot-warn"}`}
                title={d.connected ? "Connected" : "Discovered on LAN"}
              />
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[11px] text-ink3">
              <span>{TRANSPORT_LABEL[d.transport]}</span>
              <span className="num">· {d.id.slice(0, 8)}</span>
              {d.rttMs !== null && d.connected && <span className="num">· {d.rttMs} ms</span>}
            </div>
          </div>
          <span
            className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${
              d.connected
                ? "border-greenline bg-greenbg text-green"
                : "border-amberline bg-amberbg text-amber"
            }`}
          >
            {d.connected ? "Linked" : "Nearby"}
          </span>
        </div>
      ))}
      {compact && devices.length > 4 && (
        <div className="px-4 py-2 text-center text-[11.5px] text-ink3">
          +{devices.length - 4} more nearby device(s)
        </div>
      )}
    </div>
  );
}

import { create } from "zustand";
import type {
  ChatMessage,
  CheckinRecord,
  DeliveryState,
  HazardRecord,
  PeerInfo,
  ShelterRecord,
  SosRecord,
} from "./types";
import type { MeshHealth } from "./netTypes";

export type Me = { id: string; name: string };

export type NearbyDevice = {
  id: string;
  name: string;
  transport: "webrtc" | "qr-p2p" | "native" | "lan-ws" | "same-device";
  connected: boolean;
  rttMs: number | null;
  lastSeen: number | null;
};

export type TickerItem = { id: string; ts: number; text: string; color: string };

export type NetState = {
  me: Me | null;
  conn: "connecting" | "online" | "offline";
  peers: PeerInfo[];
  nearbyDevices: NearbyDevice[];
  battery: number | null;
  serverOnline: boolean;
  lastSync: number | null;
  sos: SosRecord[];
  hazards: HazardRecord[];
  messages: ChatMessage[];
  checkins: CheckinRecord[];
  shelters: ShelterRecord[];
  mySosId: string | null;
  liveTick: number;
  ticker: TickerItem[];
  shakeSos: boolean;
  /* ---- phase 1: signed events, mesh health, delivery evidence ---- */
  /** eventId → highest evidenced delivery state. */
  delivery: Record<string, DeliveryState>;
  meshHealth: MeshHealth;
  serverProtocol: number | null;
  /** Outbox depth pending server acknowledgement. */
  outboxPending: number;
  /** Outbox items past the retry ceiling (kept queued, surfaced as failed). */
  outboxFailed: number;
  /** Peer-observed gateway advertisement scores (deviceId → score). */
  gatewayScores: Record<string, number>;
  /* ---- phase 2 ---- */
  /** Portal-verified official alerts, deduped by (alertId, version). */
  officialAlerts: Array<{
    alertId: string;
    version: number;
    kind: string;
    title: string;
    instructions: string;
    severity: string;
    urgency: string;
    authority: string;
    target: { lat: number; lng: number; radiusM: number };
    publishedAt: number | null;
    status: string;
  }>;
  dismissedAlertKeys: string[];
  powerMode: import("@beacon/shared").PowerMode;
};

const meKey = "ll.me";
const deviceKey = "ll.device";
const mySosKey = "ll.mySosId";

function loadMe(): Me | null {
  try {
    const raw = localStorage.getItem(meKey);
    return raw ? (JSON.parse(raw) as Me) : null;
  } catch {
    return null;
  }
}

export function getDeviceId(): string {
  let id = localStorage.getItem(deviceKey);
  if (!id) {
    id = crypto.randomUUID?.() ?? `dev-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(deviceKey, id);
  }
  return id;
}

export function saveMe(name: string): Me {
  const me: Me = { id: getDeviceId(), name };
  localStorage.setItem(meKey, JSON.stringify(me));
  useNet.setState({ me });
  return me;
}

export const mySos = {
  get: () => localStorage.getItem(mySosKey),
  set: (id: string) => {
    localStorage.setItem(mySosKey, id);
    useNet.setState({ mySosId: id });
  },
  clear: () => {
    localStorage.removeItem(mySosKey);
    useNet.setState({ mySosId: null });
  },
};

export function setShakeSos(on: boolean) {
  localStorage.setItem("beacon.shake", on ? "1" : "0");
  useNet.setState({ shakeSos: on });
}

/** Dismiss an official alert by (alertId, version) key — stored centrally so
 * a dismissed alert stays dismissed for the whole session. */
export function dismissAlert(key: string): void {
  useNet.setState((s) =>
    s.dismissedAlertKeys.includes(key) ? s : { dismissedAlertKeys: [...s.dismissedAlertKeys, key] },
  );
}

export const useNet = create<NetState>()(() => ({
  me: loadMe(),
  conn: "connecting",
  peers: [],
  nearbyDevices: [],
  battery: null,
  serverOnline: false,
  lastSync: null,
  sos: [],
  hazards: [],
  messages: [],
  checkins: [],
  shelters: [],
  mySosId: localStorage.getItem(mySosKey),
  liveTick: 0,
  ticker: [],
  shakeSos: localStorage.getItem("beacon.shake") === "1",
  delivery: {},
  meshHealth: {
    peerCount: 0,
    mode: "isolated",
    queues: [0, 0, 0, 0, 0, 0],
    sent: 0,
    received: 0,
    dropped: 0,
    duplicateDropped: 0,
    rejectedEvents: 0,
  },
  serverProtocol: null,
  outboxPending: 0,
  outboxFailed: 0,
  gatewayScores: {},
  officialAlerts: [],
  dismissedAlertKeys: [],
  powerMode: "normal" as const,
}));

import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { MeshTransport } from "./netTypes";
import { getDeviceId, useNet } from "./store";

/**
 * Native bridge detection + nearby-transport integration point.
 *
 * Supports:
 *  1. `BeaconNearby` Capacitor plugin (Android Google Nearby Connections:
 *     Bluetooth + BLE + Wi-Fi Direct phone-to-phone without a router).
 *  2. Custom `window.BeaconNative` bridge (tests / custom wrappers).
 *
 * In the plain web PWA, neither is present and WebRTC remains active.
 */

type BeaconNearbyPeer = { id: string; name: string };

interface BeaconNearbyPlugin {
  requestNearbyPermissions(): Promise<{ granted: boolean }>;
  start(options: { deviceId: string; displayName: string }): Promise<void>;
  stop(): Promise<void>;
  connectedPeers(): Promise<{ peers: BeaconNearbyPeer[] }>;
  send(options: { peerId: string; dataB64: string }): Promise<{ ok: boolean }>;
  broadcast(options: { dataB64: string }): Promise<{ count: number }>;
  addListener(
    eventName: "frame",
    cb: (data: { peerId: string; dataB64: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "peersChanged",
    cb: (data: { peers: BeaconNearbyPeer[] }) => void,
  ): Promise<PluginListenerHandle>;
}

const BeaconNearby = registerPlugin<BeaconNearbyPlugin>("BeaconNearby");

declare global {
  interface Window {
    BeaconNative?: {
      start(): Promise<void>;
      stop(): Promise<void>;
      send(peerId: string, frame: Uint8Array): Promise<boolean>;
      onFrame(cb: (peerId: string, frame: Uint8Array) => void): void;
      onPeersChanged(cb: () => void): void;
      connectedPeers(): Promise<string[]>;
    };
  }
}

const nativePeerNames = new Map<string, string>();

export function getNativePeerName(peerId: string): string | undefined {
  return nativePeerNames.get(peerId);
}

export function isCapacitorNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function nativeBridgeAvailable(): boolean {
  if (typeof window === "undefined") return false;
  return (
    Boolean(window.BeaconNative) ||
    (isCapacitorNative() && Capacitor.isPluginAvailable("BeaconNearby"))
  );
}

export async function requestNativeNearbyPermissions(): Promise<boolean> {
  if (!isCapacitorNative() || !Capacitor.isPluginAvailable("BeaconNearby")) return false;
  try {
    const res = await BeaconNearby.requestNearbyPermissions();
    return Boolean(res.granted);
  } catch {
    return false;
  }
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Build a MeshTransport over the Capacitor Nearby plugin or window.BeaconNative. */
export function createNativeTransport(onUnavailable?: () => void): MeshTransport | null {
  if (typeof window === "undefined") return null;

  if (window.BeaconNative) {
    const native = window.BeaconNative;
    const frameHandlers: Array<(peerId: string, frame: Uint8Array) => void> = [];
    const peerHandlers: Array<() => void> = [];
    let cachedPeers: string[] = [];

    async function refreshPeers(): Promise<string[]> {
      try {
        cachedPeers = await native.connectedPeers();
      } catch {
        cachedPeers = [];
      }
      return cachedPeers;
    }

    native.onFrame((peerId, frame) => {
      if (!cachedPeers.includes(peerId)) cachedPeers = [...cachedPeers, peerId];
      for (const h of frameHandlers) h(peerId, new Uint8Array(frame));
    });
    native.onPeersChanged(() => {
      void refreshPeers().then(() => {
        for (const h of peerHandlers) h();
      });
    });

    return {
      id: "native-nearby",
      start() {
        void native
          .start()
          .then(() => refreshPeers())
          .then(() => {
            for (const h of peerHandlers) h();
          })
          .catch(() => onUnavailable?.());
      },
      stop() {
        void native.stop().catch(() => {});
      },
      connectedPeers() {
        return cachedPeers;
      },
      send(peerId, frame) {
        void native.send(peerId, frame);
        return true;
      },
      broadcast(frame) {
        const out: Record<string, boolean> = {};
        for (const peerId of cachedPeers) {
          void native.send(peerId, frame);
          out[peerId] = true;
        }
        return out;
      },
      onFrame(cb) {
        frameHandlers.push(cb);
      },
      onPeersChanged(cb) {
        peerHandlers.push(cb);
      },
    };
  }

  if (isCapacitorNative() && Capacitor.isPluginAvailable("BeaconNearby")) {
    const frameHandlers: Array<(peerId: string, frame: Uint8Array) => void> = [];
    const peerHandlers: Array<() => void> = [];
    let cachedPeers: string[] = [];
    let listenersAttached = false;

    const applyPeerList = (peers: BeaconNearbyPeer[]) => {
      cachedPeers = peers.map((p) => {
        if (p.name) nativePeerNames.set(p.id, p.name.split("|")[0] || p.name);
        return p.id;
      });
    };

    const ensureListeners = () => {
      if (listenersAttached) return;
      listenersAttached = true;
      void BeaconNearby.addListener("frame", ({ peerId, dataB64 }) => {
        if (!cachedPeers.includes(peerId)) cachedPeers = [...cachedPeers, peerId];
        const bytes = b64ToBytes(dataB64);
        for (const h of frameHandlers) h(peerId, bytes);
      });
      void BeaconNearby.addListener("peersChanged", ({ peers }) => {
        applyPeerList(peers ?? []);
        for (const h of peerHandlers) h();
      });
    };

    return {
      id: "native-nearby",
      start() {
        ensureListeners();
        const displayName = useNet.getState().me?.name || "Beacon";
        void BeaconNearby.start({ deviceId: getDeviceId(), displayName })
          .then(() => BeaconNearby.connectedPeers())
          .then(({ peers }) => {
            applyPeerList(peers ?? []);
            for (const h of peerHandlers) h();
          })
          .catch(() => onUnavailable?.());
      },
      stop() {
        void BeaconNearby.stop().catch(() => {});
      },
      connectedPeers() {
        return cachedPeers;
      },
      send(peerId, frame) {
        void BeaconNearby.send({ peerId, dataB64: bytesToB64(frame) }).catch(() => {});
        return true;
      },
      broadcast(frame) {
        void BeaconNearby.broadcast({ dataB64: bytesToB64(frame) }).catch(() => {});
        const out: Record<string, boolean> = {};
        for (const peerId of cachedPeers) out[peerId] = true;
        return out;
      },
      onFrame(cb) {
        frameHandlers.push(cb);
      },
      onPeersChanged(cb) {
        peerHandlers.push(cb);
      },
    };
  }

  return null;
}

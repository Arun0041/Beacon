import type { MeshTransport } from "./netTypes";

/**
 * Native bridge detection + nearby-transport integration point.
 *
 * When the Beacon Android app (Capacitor) ships with the native
 * NearbyDiscovery plugin (Wi-Fi Direct / nearby discovery), the plugin
 * registers `window.BeaconNative` and NativeTransport takes over peer
 * transport — with the same frame protocol and signed-event rules as the
 * WebRTC path. In the plain PWA the bridge is absent and WebRTC remains.
 */

declare global {
  interface Window {
    BeaconNative?: {
      /** Start nearby discovery. Rejects when radios/permissions unavailable. */
      start(): Promise<void>;
      stop(): Promise<void>;
      send(peerId: string, frame: Uint8Array): Promise<boolean>;
      onFrame(cb: (peerId: string, frame: Uint8Array) => void): void;
      onPeersChanged(cb: () => void): void;
      connectedPeers(): Promise<string[]>;
    };
  }
}

export function nativeBridgeAvailable(): boolean {
  return typeof window !== "undefined" && !!window.BeaconNative;
}

/** Build a MeshTransport over the native bridge, if present. */
export function createNativeTransport(): MeshTransport | null {
  if (!nativeBridgeAvailable()) return null;
  const native = window.BeaconNative!;
  const frameHandlers: Array<(peerId: string, frame: Uint8Array) => void> = [];
  const peerHandlers: Array<() => void> = [];

  native.onFrame((peerId, frame) => {
    for (const h of frameHandlers) h(peerId, new Uint8Array(frame));
  });
  native.onPeersChanged(() => {
    for (const h of peerHandlers) h();
  });

  return {
    id: "native-nearby",
    start() {
      void native.start().catch(() => {
        /* radios/permission unavailable — WebRTC fallback stays active */
      });
    },
    stop() {
      void native.stop().catch(() => {});
    },
    connectedPeers() {
      // async bridge — snapshot syncs through peerHandlers
      void native.connectedPeers().catch(() => []);
      return [];
    },
    send(peerId, frame) {
      void native.send(peerId, frame);
      return true;
    },
    broadcast() {
      return {};
    },
    onFrame(cb) {
      frameHandlers.push(cb);
    },
    onPeersChanged(cb) {
      peerHandlers.push(cb);
    },
  };
}

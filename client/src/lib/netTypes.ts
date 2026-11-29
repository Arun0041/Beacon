import type { DeliveryState } from "@beacon/shared";

/** Mesh connection health, surfaced in the TopBar and Profile. */
export type MeshHealth = {
  peerCount: number;
  mode: "isolated" | "p2p" | "mesh";
  /** Pending outbound packets per priority (P0..P5). */
  queues: number[];
  sent: number;
  received: number;
  dropped: number;
  duplicateDropped: number;
  /** Events rejected by signature/identity/chain verification. */
  rejectedEvents: number;
};

export type { DeliveryState };

/** Mesh transport abstraction — WebRTC today, other transports later. */
export interface MeshTransport {
  readonly id: string;
  /** Start the transport (idempotent). */
  start(): void;
  stop(): void;
  /** Connected peer ids (transport-level truth). */
  connectedPeers(): string[];
  /** Send a raw frame; false when the peer/channel cannot take it now. */
  send(peerId: string, frame: Uint8Array): boolean;
  /** Broadcast to all connected peers; returns per-peer acceptance. */
  broadcast(frame: Uint8Array): Record<string, boolean>;
  /** Register the inbound frame callback. */
  onFrame(handler: (peerId: string, frame: Uint8Array) => void): void;
  /** Register connection-state changes (peerId, connected). */
  onPeersChanged(handler: () => void): void;
}

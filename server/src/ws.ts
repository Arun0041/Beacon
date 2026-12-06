import { WebSocketServer, WebSocket } from "ws";
import { jwtVerify } from "jose";
import { bus } from "./events.js";
import { config } from "./config.js";
import { RESPONDER_ROLES, type ResponderRole } from "./routes/auth.js";

/**
 * Two WebSocket endpoints on the same HTTP server:
 *
 *   /ws/mesh — peer signalling + presence for the browser mesh.
 *              Phones exchange SDP offers/answers/ICE candidates here,
 *              then all application traffic flows P2P over DataChannels.
 *              This server never touches mesh payloads.
 *              Unauthenticated by design: it is the citizen signalling
 *              channel (mesh identity comes with signed reports, next phase).
 *              Bounded: payload caps, identity length caps, duplicate-id
 *              rejection, heartbeat eviction.
 *
 *   /ws/live — server push for the responder dashboard (REST changes).
 *              Requires a first-message auth handshake: the client sends
 *              {t:"auth", token} within LIVE_AUTH_TIMEOUT_MS or the socket
 *              is closed. Keeps responder tokens out of URLs.
 */

export const LIVE_AUTH_TIMEOUT_MS = 5000;

const MAX_PEER_ID_LEN = 128;
const MAX_PEER_NAME_LEN = 80;

/** ws has no built-in liveness flag; the heartbeat tags sockets itself. */
type AliveSocket = WebSocket & { isAlive: boolean };
const alive = (ws: WebSocket): AliveSocket => ws as AliveSocket;

type Client = { ws: WebSocket; name: string };
const meshClients = new Map<string, Client>();
const liveClients = new Set<WebSocket>();

export const meshWss = new WebSocketServer({
  noServer: true,
  maxPayload: config.ws.meshMaxPayload,
});
export const liveWss = new WebSocketServer({
  noServer: true,
  maxPayload: config.ws.liveMaxPayload,
});

function broadcastPeers() {
  for (const [id, client] of meshClients) {
    const peers = [...meshClients]
      .filter(([other]) => other !== id)
      .map(([other, c]) => ({ id: other, name: c.name }));
    send(client.ws, { t: "peers", peers });
  }
}

/** Notify online citizen devices on /ws/mesh that new events are ready to pull. */
export function broadcastSyncWake(excludeDeviceId?: string): void {
  for (const [id, client] of meshClients) {
    if (excludeDeviceId && id === excludeDeviceId) continue;
    send(client.ws, { t: "sync.wake" });
  }
}

function send(ws: WebSocket, msg: unknown) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* socket died between the readyState check and send — the heartbeat or
     * close handler evicts it; never let a dead socket throw into the bus. */
  }
}

/* Heartbeat: terminate half-open TCP sockets that never finish closing. */
function startHeartbeat() {
  const timer = setInterval(() => {
    for (const raw of [liveWss, meshWss].flatMap((wss) => [...wss.clients])) {
      const ws = alive(raw);
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, config.ws.heartbeatMs);
  return () => clearInterval(timer);
}
export const stopHeartbeat = startHeartbeat();

meshWss.on("connection", (raw) => {
  const ws = alive(raw);
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  let peerId: string | null = null;

  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.t === "hello" && typeof msg.id === "string") {
      const id: string = msg.id;
      if (id.length === 0 || id.length > MAX_PEER_ID_LEN) return;
      const name = String(msg.name ?? "device").slice(0, MAX_PEER_NAME_LEN);
      // Identity-takeover guard: a live id owned by ANOTHER socket is refused,
      // so a spoofer cannot steal a victim's presence or receive their signals.
      const owner = meshClients.get(id);
      if (owner && owner.ws !== ws) {
        send(ws, { t: "error", error: "id already in use" });
        return;
      }
      if (peerId && peerId !== id) meshClients.delete(peerId);
      peerId = id;
      meshClients.set(id, { ws, name });
      broadcastPeers();
      return;
    }
    if (msg.t === "signal" && peerId) {
      const target = meshClients.get(String(msg.to));
      if (target) send(target.ws, { t: "signal", from: peerId, data: msg.data });
      return;
    }
    // Online fallback relay for signed events when WebRTC DataChannels cannot
    // traverse NAT/AP-isolated Wi-Fi. Recipients verify Ed25519 signatures locally.
    if (msg.t === "relay" && peerId && msg.event && typeof msg.event === "object") {
      const targetId = typeof msg.to === "string" ? msg.to : null;
      if (targetId) {
        const target = meshClients.get(targetId);
        if (target) send(target.ws, { t: "relay", from: peerId, event: msg.event });
      } else {
        for (const [id, client] of meshClients) {
          if (id === peerId) continue;
          send(client.ws, { t: "relay", from: peerId, event: msg.event });
        }
      }
    }
  });

  ws.on("close", () => {
    // Evict only if THIS socket still owns the id — a successor that took
    // over a re-announced id must not be deleted by a stale socket's exit.
    if (peerId && meshClients.get(peerId)?.ws === ws) {
      meshClients.delete(peerId);
      broadcastPeers();
    }
  });
});

liveWss.on("connection", (raw) => {
  const ws = alive(raw);
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  let authenticated = false;
  const killTimer = setTimeout(() => {
    if (!authenticated) ws.close(4001, "unauthorized");
  }, LIVE_AUTH_TIMEOUT_MS);

  ws.on("close", () => {
    clearTimeout(killTimer);
    liveClients.delete(ws);
  });

  ws.on("message", async (raw) => {
    if (authenticated) return;
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg?.t !== "auth" || typeof msg.token !== "string") return;
    try {
      const verified = await jwtVerify(msg.token, new TextEncoder().encode(config.jwtSecret), {
        issuer: "beacon-portal",
        audience: "beacon-responder",
      });
      const role = verified.payload.role as ResponderRole;
      if (verified.payload.type !== "access" || !RESPONDER_ROLES.includes(role)) {
        ws.close(4003, "forbidden");
        return;
      }
      authenticated = true;
      clearTimeout(killTimer);
      liveClients.add(ws);
      send(ws, { t: "ready" });
    } catch {
      ws.close(4001, "unauthorized");
    }
  });
});

bus.on("event", (evt: unknown) => {
  for (const ws of liveClients) send(ws, evt);
});

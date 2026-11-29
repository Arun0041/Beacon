/**
 * Beacon deterministic mesh simulator — discrete-event engine.
 *
 * REUSED PRODUCTION LOGIC (imported, not copied):
 *   - planDials / gatewayScore / shouldPushNow / MESH_*_PEERS  ← client/src/lib/meshLogic.ts
 *   - P0–P5 priority classes, TTL 8, 4096-entry dedup cache    ← client/src/lib/net.ts (mirrored constants)
 *   - POWER_PROFILE cadences (normal / low_power / emergency)  ← @beacon/shared
 *
 * SIMULATED (explicitly NOT real networking):
 *   - Links model latency/loss/bandwidth statistically; no WebRTC, no radios.
 *   - Signature verification is modelled as a binary pass/fail step driven by
 *     a malformed-rate parameter — real Ed25519 verification is not executed
 *     (the focus is network dynamics, not crypto throughput).
 *   - Battery numbers are relative model estimates, never physical
 *     measurements.
 */
import {
  MESH_MAX_PEERS,
  MESH_TARGET_PEERS,
  gatewayScore,
  planDials,
  shouldPushNow,
} from "../../../client/src/lib/meshLogic";
import { POWER_PROFILE, type PowerMode } from "@beacon/shared";
import { makeRng, type Rng } from "./rng.js";

/* ---- production constants mirrored from client/src/lib/net.ts ---- */
const TTL_MAX = 8;
const DEDUP_CACHE_MAX = 4096;
const HEAL_INTERVAL_MS = 15_000;
const GW_ADV_INTERVAL_MS = 30_000;
const PRIORITY = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4, P5: 5 } as const;
const QUEUE_CAPS = [32, 32, 128, 128, 256, 128];

export type TopologyMode = "full" | "adaptive" | "ring4";
export type Scenario = "plain" | "churn" | "partition" | "failover";
export type SimEventType = "sos" | "alert" | "hazard" | "shelter" | "chat";

export interface SimConfig {
  name: string;
  seed: number;
  devices: number;
  mode: TopologyMode;
  scenario: Scenario;
  durationMs: number;
  fieldSize: number;
  latencyBaseMs: number;
  latencyJitterMs: number;
  lossRate: number;
  duplicateRate: number;
  malformedRate: number;
  bandwidthBytesPerMs: number;
  gatewayCount: number;
  sosCount: number;
  alertCount: number;
  hazardCount: number;
  shelterCount: number;
  chatCount: number;
  churnIntervalMs: number;
  churnProbability: number;
  churnOfflineMs: number;
  partitionGroups: number;
  partitionAtMs: number;
  partitionHealMs: number;
  gatewayFailAtMs: number | null;
  mobility: boolean;
  snapshotEveryMs: number;
  /** Battery budget per device, sim-mJ (relative model unit, not physical). */
  batteryBudgetMin: number;
  batteryBudgetMax: number;
  txMjPerByte: number;
  rxMjPerByte: number;
  idleMjPerWake: number;
}

export const BASE_CONFIG: SimConfig = {
  name: "sim",
  seed: 1,
  devices: 50,
  mode: "adaptive",
  scenario: "plain",
  durationMs: 600_000,
  fieldSize: 900,
  latencyBaseMs: 40,
  latencyJitterMs: 20,
  lossRate: 0.02,
  duplicateRate: 0.05,
  malformedRate: 0.005,
  bandwidthBytesPerMs: 120,
  gatewayCount: 2,
  sosCount: 8,
  alertCount: 3,
  hazardCount: 10,
  shelterCount: 6,
  chatCount: 24,
  churnIntervalMs: 20_000,
  churnProbability: 0.4,
  churnOfflineMs: 60_000,
  partitionGroups: 2,
  partitionAtMs: 180_000,
  partitionHealMs: 360_000,
  gatewayFailAtMs: null,
  mobility: true,
  snapshotEveryMs: 15_000,
  batteryBudgetMin: 60_000,
  batteryBudgetMax: 90_000,
  txMjPerByte: 0.006,
  rxMjPerByte: 0.003,
  idleMjPerWake: 0.5,
};

type Frame = {
  kind: "event" | "gwadv" | "ping";
  eventId?: string;
  eventType?: SimEventType;
  /** unique id for non-event frames (gwadv/ping) — production payloads are unique too */
  uid?: number;
  size: number;
  ttl: number;
  prio: number;
};

type StoreEntry = { ts: number; synced: boolean; type: SimEventType };

class Device {
  idx: number;
  id: string;
  x: number;
  y: number;
  wx: number;
  wy: number;
  batteryBudget: number;
  batteryLeft: number;
  mode: PowerMode = "normal";
  peers = new Set<number>();
  dialing = new Set<number>();
  queues: Frame[][] = QUEUE_CAPS.map(() => []);
  seen = new Set<string>();
  seenFifo: string[] = [];
  store = new Map<string, StoreEntry>();
  syncSuccess = 0;
  isGateway = false;
  gatewayDown = false;
  offlineUntil = 0;
  offline = false;
  private drainScheduled = false;
  lastAdv = 0;
  lastPush = 0;
  bestPeerGatewayScore = -Infinity;
  returnTs: number | null = null;
  firstFrameAfterReturnMs: number | null = null;
  stats = {
    sent: 0,
    recv: 0,
    dropped: 0,
    dupDropped: 0,
    rejected: 0,
    bytesTx: 0,
    bytesRx: 0,
    queueDrops: 0,
    relayed: 0,
  };

  constructor(idx: number, rng: Rng, cfg: SimConfig) {
    this.idx = idx;
    this.id = `d-${String(idx).padStart(4, "0")}`;
    this.x = rng.range(0, cfg.fieldSize);
    this.y = rng.range(0, cfg.fieldSize);
    this.wx = rng.range(0, cfg.fieldSize);
    this.wy = rng.range(0, cfg.fieldSize);
    this.batteryBudget = rng.range(cfg.batteryBudgetMin, cfg.batteryBudgetMax);
    this.batteryLeft = this.batteryBudget;
  }

  batteryPct(): number {
    return this.batteryLeft / this.batteryBudget;
  }

  enqueue(frame: Frame, prio: number, sim: Sim): void {
    const q = this.queues[prio];
    if (q.length >= QUEUE_CAPS[prio]) {
      this.stats.queueDrops++;
      return;
    }
    q.push(frame);
    if (!this.drainScheduled) {
      this.drainScheduled = true;
      const delay = prio === PRIORITY.P0 ? 1 : 3;
      sim.schedule(delay, () => {
        this.drainScheduled = false;
        this.drain(sim);
      });
    }
  }

  private drain(sim: Sim): void {
    let budget = 8;
    let more = false;
    for (let prio = 0; prio <= PRIORITY.P5 && budget > 0; prio++) {
      const q = this.queues[prio];
      while (q.length > 0 && budget > 0) {
        // low-power devices skip background relays (P5) to conserve battery;
        // P0–P4 (safety-relevant traffic) always forwards.
        if (this.mode === "low_power" && prio === PRIORITY.P5) {
          q.length = 0;
          break;
        }
        const frame = q.shift()!;
        this.broadcast(frame, prio, sim);
        budget--;
      }
      if (q.length > 0) more = true;
    }
    if (more) {
      this.drainScheduled = true;
      sim.schedule(3, () => {
        this.drainScheduled = false;
        this.drain(sim);
      });
    }
    this.batteryLeft -= sim.cfg.idleMjPerWake;
  }

  private broadcast(frame: Frame, prio: number, sim: Sim): void {
    for (const peer of this.peers) sim.sendTo(this.idx, peer, frame, prio);
  }

  cadenceMs(): number {
    return POWER_PROFILE[this.mode].syncMs;
  }
}

export interface Snapshot {
  t: number;
  positions: Array<[number, number]>;
  linkCount: number;
  links: Array<[number, number]> | null;
  gateways: number[];
  offline: number[];
  partitionOf: number[] | null;
  /** 0/1 string per tracked event: node i received tracked event k. */
  tracked: string[];
}

export interface RunMetrics {
  name: string;
  seed: number;
  devices: number;
  mode: TopologyMode;
  scenario: Scenario;
  durationMs: number;
  connectionsPeak: number;
  connectionsTimeAvg: number;
  sosCount: number;
  sosDeliveredToServer: number;
  sosDeliveryRate: number;
  sosLatencyAvgMs: number | null;
  sosLatencyP50Ms: number | null;
  sosLatencyP95Ms: number | null;
  sosLatencyP99Ms: number | null;
  convergenceAvgMs: number | null;
  coverageAvg: number;
  coverageMin: number;
  framesSent: number;
  framesDelivered: number;
  bytesSent: number;
  bytesDelivered: number;
  overheadBytesPerEvent: number;
  duplicatesDropped: number;
  malformedRejected: number;
  queueDrops: number;
  queueUtilization: number[];
  batteryAvgUsedPct: number;
  batteryMaxUsedPct: number;
  lowPowerNodeCount: number;
  reconnections: number;
  avgReconnectMs: number | null;
  gatewayFailoverMs: number | null;
  partitionRecoveryMs: number | null;
  wallMs: number;
}

interface TrackedEvent {
  eventId: string;
  type: SimEventType;
  createdAt: number;
  origin: number;
  first: Map<number, number>;
}

export class Sim {
  cfg: SimConfig;
  private rng: Rng;
  private heap: Array<{ t: number; s: number; f: () => void }> = [];
  private seq = 0;
  t = 0;
  devices: Device[] = [];
  private radioRange: number;
  private events = new Map<string, TrackedEvent>();
  private serverTs = new Map<string, number>();
  private trackedEventIds: string[] = [];
  private eventCounter = 0;
  private connSamples: number[] = [];
  private queueSamples: number[][] = QUEUE_CAPS.map(() => []);
  private snapshots: Snapshot[] = [];
  private partitionOf: number[] | null = null;
  private probeEventId: string | null = null;
  private failoverStartMs: number | null = null;
  private firstServerReceiptAfterFailMs: number | null = null;
  private reconnectSamples: number[] = [];

  constructor(cfg: SimConfig) {
    this.cfg = cfg;
    this.rng = makeRng(cfg.seed);
    // Radio range scaled so the mean neighbour count ≈ target peers, keeping
    // topology (not device density) the experimental variable. Full mesh
    // ignores radio range entirely.
    const meanNbrTarget = MESH_TARGET_PEERS + 2;
    this.radioRange = Math.min(
      450,
      Math.max(
        140,
        Math.sqrt((cfg.fieldSize * cfg.fieldSize * meanNbrTarget) / (Math.PI * cfg.devices)),
      ),
    );

    for (let i = 0; i < cfg.devices; i++) this.devices.push(new Device(i, this.rng, cfg));

    // gateways: highest-battery devices get internet access
    const gwCount = Math.max(1, Math.min(cfg.gatewayCount, cfg.devices));
    const byBattery = [...this.devices].sort((a, b) => b.batteryBudget - a.batteryBudget);
    for (let i = 0; i < gwCount; i++) byBattery[i].isGateway = true;

    this.buildTopology();
    this.scheduleTraffic();
    this.scheduleMaintenance();
  }

  /* ------------------------- event loop core ------------------------- */

  schedule(delayMs: number, f: () => void): void {
    const item = { t: this.t + delayMs, s: this.seq++, f };
    const a = this.heap;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >>> 1;
      if (a[p].t < a[i].t || (a[p].t === a[i].t && a[p].s < a[i].s)) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }

  private popNext(): { t: number; s: number; f: () => void } | undefined {
    const a = this.heap;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        const better = (x: number, y: number) =>
          a[x].t < a[y].t || (a[x].t === a[y].t && a[x].s < a[y].s);
        if (l < a.length && better(l, m)) m = l;
        if (r < a.length && better(r, m)) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }

  run(): RunMetrics {
    const wallStart = Date.now();
    // initial convergence kick for adaptive topology
    this.schedule(1, () => this.healTick());
    for (;;) {
      const ev = this.popNext();
      if (!ev || ev.t > this.cfg.durationMs) break;
      this.t = ev.t;
      ev.f();
    }
    return this.collect(wallStart);
  }

  /* ------------------------- topology ------------------------- */

  private buildTopology(): void {
    const n = this.cfg.devices;
    if (this.cfg.mode === "full") {
      for (const d of this.devices) {
        for (let j = 0; j < n; j++) if (j !== d.idx) d.peers.add(j);
      }
    } else if (this.cfg.mode === "ring4") {
      // deterministic 4-neighbour ring graph (classic flooding baseline)
      for (const d of this.devices) {
        for (const off of [1, 2, n - 1, n - 2]) d.peers.add((d.idx + off) % n);
      }
    }
    // adaptive: planDials maintenance runs via healTick
  }

  private inSamePartition(a: number, b: number): boolean {
    if (!this.partitionOf) return true;
    return this.partitionOf[a] === this.partitionOf[b];
  }

  private linkOk(a: number, b: number): boolean {
    const da = this.devices[a];
    const db = this.devices[b];
    if (da.offline || db.offline) return false;
    if (!this.inSamePartition(a, b)) return false;
    if (this.cfg.mode === "full") return true;
    if (this.cfg.mode === "ring4") return da.peers.has(b);
    const dist = Math.hypot(da.x - db.x, da.y - db.y);
    return da.peers.has(b) && dist <= this.radioRange * 1.35;
  }

  private healTick(): void {
    const cfg = this.cfg;
    if (cfg.mode === "adaptive") {
      for (const d of this.devices) {
        if (d.offline) continue;
        // mobility: move toward waypoint
        if (cfg.mobility) this.moveToward(d);
        // drop peers that drifted out of radio range
        for (const p of [...d.peers]) {
          const pd = this.devices[p];
          if (pd.offline || !this.inSamePartition(d.idx, p)) {
            d.peers.delete(p);
            continue;
          }
          if (Math.hypot(d.x - pd.x, d.y - pd.y) > this.radioRange * 1.35) {
            d.peers.delete(p);
            pd.peers.delete(d.idx);
          }
        }
        // re-dial using the PRODUCTION dial planner
        const candidates = this.devices
          .filter(
            (o) =>
              o.idx !== d.idx &&
              !o.offline &&
              this.inSamePartition(d.idx, o.idx) &&
              Math.hypot(d.x - o.x, d.y - o.y) <= this.radioRange,
          )
          .map((o) => ({ id: o.id }))
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        // planDials expects string ids (production uses device-id strings)
        const idOf = (i: number) => `d-${String(i).padStart(4, "0")}`;
        const dials = planDials({
          candidates,
          connected: new Set([...d.peers].map(idOf)),
          dialing: new Set([...d.dialing].map(idOf)),
          myId: d.id,
          maxPeers: MESH_MAX_PEERS,
        });
        for (const target of dials) {
          const td = this.devices[Number(target.slice(2))];
          if (td.offline) continue;
          d.dialing.add(td.idx);
          td.dialing.add(d.idx);
          d.peers.add(td.idx);
          td.peers.add(d.idx);
          this.schedule(50, () => {
            d.dialing.delete(td.idx);
            td.dialing.delete(d.idx);
          });
        }
      }
    } else if (cfg.mobility) {
      for (const d of this.devices) if (!d.offline) this.moveToward(d);
    }
    this.schedule(HEAL_INTERVAL_MS, () => this.healTick());
  }

  private moveToward(d: Device): void {
    const speed = 1.4 / 1000; // ~1.4 m/s walking, per ms
    const dx = d.wx - d.x;
    const dy = d.wy - d.y;
    const dist = Math.hypot(dx, dy);
    const step = speed * HEAL_INTERVAL_MS;
    if (dist <= step) {
      d.x = d.wx;
      d.y = d.wy;
      d.wx = this.rng.range(0, this.cfg.fieldSize);
      d.wy = this.rng.range(0, this.cfg.fieldSize);
    } else {
      d.x += (dx / dist) * step;
      d.y += (dy / dist) * step;
    }
  }

  /* ------------------------- frame plane ------------------------- */

  sendTo(from: number, to: number, frame: Frame, prio: number): void {
    const df = this.devices[from];
    if (!this.linkOk(from, to)) {
      df.stats.dropped++;
      return;
    }
    const latency = this.cfg.latencyBaseMs + this.rng.next() * this.cfg.latencyJitterMs;
    const arrival = latency + frame.size / this.cfg.bandwidthBytesPerMs;
    df.stats.sent++;
    df.stats.bytesTx += frame.size;
    df.batteryLeft -= frame.size * this.cfg.txMjPerByte;
    // injected duplicate (lossy retransmit model)
    if (this.rng.chance(this.cfg.duplicateRate)) {
      this.schedule(arrival, () => this.deliver(to, from, frame, true));
    }
    if (this.rng.chance(this.cfg.lossRate)) {
      df.stats.dropped++;
      return;
    }
    // injected corruption → receiver-side verification failure model
    const corrupt = this.rng.chance(this.cfg.malformedRate);
    this.schedule(arrival, () => this.deliver(to, from, frame, false, corrupt));
    void prio;
  }

  private deliver(
    to: number,
    from: number,
    frame: Frame,
    forcedDup: boolean,
    corrupt = false,
  ): void {
    const dt = this.devices[to];
    if (dt.offline) return;
    if (dt.returnTs !== null && dt.firstFrameAfterReturnMs === null) {
      dt.firstFrameAfterReturnMs = this.t - dt.returnTs;
      this.reconnectSamples.push(dt.firstFrameAfterReturnMs);
      dt.returnTs = null;
    }
    dt.stats.recv++;
    dt.stats.bytesRx += frame.size;
    dt.batteryLeft -= frame.size * this.cfg.rxMjPerByte;
    if (corrupt) {
      dt.stats.rejected++;
      return;
    }
    if (forcedDup || !this.markSeen(dt, frame)) {
      dt.stats.dupDropped++;
      return;
    }
    if (frame.kind === "event" && frame.eventId) {
      this.receiveEvent(dt, frame);
      if (frame.ttl > 1) {
        // enqueue ONE relay frame — drain broadcasts it to every peer exactly
        // once (mirrors production relayOthers semantics via the priority queue)
        if (!(dt.mode === "low_power" && frame.prio === PRIORITY.P5 && !dt.isGateway)) {
          dt.stats.relayed++;
          dt.enqueue({ ...frame, ttl: frame.ttl - 1 }, frame.prio, this);
        }
      }
    } else if (frame.kind === "gwadv" && frame.eventId === undefined) {
      // gateway advertisement carries the PRODUCTION gateway score
      const gw = this.devices[from];
      const score = gatewayScore(gw.syncSuccess, gw.store.size, Math.round(gw.batteryPct() * 100));
      if (score > dt.bestPeerGatewayScore) dt.bestPeerGatewayScore = score;
    }
    // ping/kind otherwise: counted, no state change
  }

  /** Mirrors net.ts: bounded FIFO dedup keyed on frame identity. */
  private markSeen(d: Device, frame: Frame): boolean {
    const key = `${frame.kind}:${frame.eventId ?? frame.uid ?? ""}`;
    if (d.seen.has(key)) return false;
    d.seen.add(key);
    d.seenFifo.push(key);
    if (d.seenFifo.length > DEDUP_CACHE_MAX) {
      const oldest = d.seenFifo.shift()!;
      d.seen.delete(oldest);
    }
    return true;
  }

  private receiveEvent(d: Device, frame: Frame): void {
    const ev = this.events.get(frame.eventId!);
    if (!ev) return;
    if (!ev.first.has(d.idx)) ev.first.set(d.idx, this.t);
    const cur = d.store.get(frame.eventId!);
    if (cur) {
      if (this.serverTs.has(frame.eventId!)) cur.synced = true;
    } else {
      d.store.set(frame.eventId!, {
        ts: this.t,
        synced: this.serverTs.has(frame.eventId!),
        type: frame.eventType!,
      });
    }
  }

  /* ------------------------- traffic ------------------------- */

  private scheduleTraffic(): void {
    const cfg = this.cfg;
    const nonGateway = this.devices.filter((d) => !d.isGateway);
    const spread = (
      count: number,
      kind: SimEventType,
      size: number,
      prio: number,
      fromGateway: boolean,
    ) => {
      for (let i = 0; i < count; i++) {
        const at =
          cfg.durationMs * (0.03 + (0.87 * (i + this.rng.next() * 0.6)) / Math.max(1, count));
        this.schedule(Math.max(1, at), () => {
          const d = fromGateway
            ? this.rng.pick(this.devices.filter((x) => x.isGateway))
            : this.rng.pick(nonGateway);
          this.emitEvent(d.idx, kind, size, prio);
        });
      }
    };
    // P0: SOS from citizens, official alerts from gateway
    spread(cfg.sosCount, "sos", 620, PRIORITY.P0, false);
    spread(cfg.alertCount, "alert", 520, PRIORITY.P0, true);
    spread(cfg.hazardCount, "hazard", 480, PRIORITY.P2, false);
    spread(cfg.shelterCount, "shelter", 420, PRIORITY.P3, false);
    spread(cfg.chatCount, "chat", 260, PRIORITY.P4, false);
  }

  emitEvent(origin: number, type: SimEventType, size: number, prio: number): string {
    const eventId = `${type}-${String(this.eventCounter++).padStart(4, "0")}`;
    const ev: TrackedEvent = { eventId, type, createdAt: this.t, origin, first: new Map() };
    this.events.set(eventId, ev);
    const d = this.devices[origin];
    d.store.set(eventId, { ts: this.t, synced: false, type });
    ev.first.set(origin, this.t);
    if (this.trackedEventIds.length < 4 && type === "sos") this.trackedEventIds.push(eventId);
    const frame: Frame = { kind: "event", eventId, eventType: type, size, ttl: TTL_MAX, prio };
    d.enqueue(frame, prio, this);
    return eventId;
  }

  /* ------------------------- maintenance ------------------------- */

  private scheduleMaintenance(): void {
    const cfg = this.cfg;
    // gateway push + advertisement loop (1 s cadence check)
    const gwTick = () => {
      for (const d of this.devices) {
        if (!d.isGateway) continue;
        // PRODUCTION election rule: push if best-known peer score is worse,
        // or immediately when P0 traffic is pending (direct upload fallback —
        // emergencies never wait for the sync cadence).
        const pendingCritical = [...d.store.values()].some(
          (e) => !e.synced && (e.type === "sos" || e.type === "alert"),
        );
        const myScore = gatewayScore(d.syncSuccess, d.store.size, Math.round(d.batteryPct() * 100));
        if (!d.gatewayDown && shouldPushNow(myScore, d.bestPeerGatewayScore, pendingCritical)) {
          // emergencies bypass the sync cadence entirely; routine sync respects it
          if (pendingCritical || this.t - d.lastPush >= d.cadenceMs()) {
            d.lastPush = this.t;
            this.gatewayPush(d);
          }
        }
        if (!d.gatewayDown && this.t - d.lastAdv >= GW_ADV_INTERVAL_MS) {
          d.lastAdv = this.t;
          d.enqueue(
            { kind: "gwadv", uid: this.seq, size: 90, ttl: TTL_MAX, prio: PRIORITY.P5 },
            PRIORITY.P5,
            this,
          );
        }
      }
      this.schedule(1000, gwTick);
    };
    this.schedule(1000, gwTick);

    // battery + mode recompute every 5 s
    const battTick = () => {
      for (const d of this.devices) {
        d.batteryLeft -= 0.1; // passive idle drain per 5 s
        d.mode = d.batteryPct() <= 0.2 ? "low_power" : "normal";
      }
      this.schedule(5000, battTick);
    };
    this.schedule(5000, battTick);

    // metrics sampling every 5 s
    const sampleTick = () => {
      let links = 0;
      for (const d of this.devices) links += d.peers.size;
      links = Math.floor(links / 2);
      this.connSamples.push(links);
      for (let prio = 0; prio < QUEUE_CAPS.length; prio++) {
        let depth = 0;
        for (const d of this.devices) depth += d.queues[prio].length;
        this.queueSamples[prio].push(depth / (this.cfg.devices * QUEUE_CAPS[prio]));
      }
      this.schedule(5000, sampleTick);
    };
    this.schedule(5000, sampleTick);

    // churn
    if (cfg.scenario === "churn") {
      const churnTick = () => {
        if (this.rng.chance(cfg.churnProbability)) {
          const victim = this.rng.pick(this.devices);
          victim.offline = true;
          victim.offlineUntil = this.t + cfg.churnOfflineMs;
          for (const p of victim.peers) this.devices[p].peers.delete(victim.idx);
          victim.peers.clear();
          this.schedule(cfg.churnOfflineMs, () => {
            victim.offline = false;
            victim.returnTs = this.t;
            victim.firstFrameAfterReturnMs = null;
          });
        }
        this.schedule(cfg.churnIntervalMs, churnTick);
      };
      this.schedule(cfg.churnIntervalMs, churnTick);
    }

    // partition
    if (cfg.scenario === "partition") {
      this.schedule(cfg.partitionAtMs, () => {
        this.partitionOf = this.devices.map((_, i) => i % cfg.partitionGroups);
        // sever cross-group links
        for (const d of this.devices) {
          for (const p of [...d.peers]) {
            if (this.partitionOf[d.idx] !== this.partitionOf[p]) {
              d.peers.delete(p);
              this.devices[p].peers.delete(d.idx);
            }
          }
        }
      });
      this.schedule(cfg.partitionHealMs, () => {
        this.partitionOf = null;
        // recovery probe: hazard emitted right after heal; recovery =
        // convergence of that probe across the whole fleet
        this.schedule(100, () => {
          const origin = this.devices.findIndex((d) => !d.offline);
          if (origin >= 0) this.probeEventId = this.emitEvent(origin, "hazard", 480, PRIORITY.P2);
        });
      });
    }

    // gateway failover
    if (cfg.scenario === "failover" && cfg.gatewayFailAtMs !== null) {
      this.schedule(cfg.gatewayFailAtMs, () => {
        const primary = this.devices.find((d) => d.isGateway && !d.gatewayDown);
        if (primary) {
          primary.gatewayDown = true;
          this.failoverStartMs = this.t;
        }
      });
    }

    // snapshots for the dev-only dashboard
    if (cfg.snapshotEveryMs > 0) {
      const snapTick = () => {
        this.takeSnapshot();
        this.schedule(cfg.snapshotEveryMs, snapTick);
      };
      this.schedule(cfg.snapshotEveryMs, snapTick);
    }
  }

  private gatewayPush(d: Device): void {
    let pushed = 0;
    for (const [eventId, entry] of d.store) {
      if (entry.synced) continue;
      entry.synced = true;
      pushed++;
      const entryTs = entry.ts;
      const latency = this.cfg.latencyBaseMs + this.rng.next() * this.cfg.latencyJitterMs;
      this.schedule(latency, () => {
        if (!this.serverTs.has(eventId)) {
          this.serverTs.set(eventId, this.t);
          // failover = first server receipt of an event the gateway received
          // AFTER the primary gateway failed (not backlog flushed late)
          if (
            this.failoverStartMs !== null &&
            this.firstServerReceiptAfterFailMs === null &&
            entryTs >= this.failoverStartMs
          ) {
            this.firstServerReceiptAfterFailMs = this.t - this.failoverStartMs;
          }
        }
      });
    }
    if (pushed > 0) d.syncSuccess++;
  }

  private takeSnapshot(): void {
    const allLinks = [...this.pairLinks()];
    const links: Array<[number, number]> | null = allLinks.length > 2000 ? null : allLinks;
    this.snapshots.push({
      t: this.t,
      positions: this.devices.map((d) => [Math.round(d.x), Math.round(d.y)] as [number, number]),
      linkCount: allLinks.length,
      links,
      gateways: this.devices.filter((d) => d.isGateway && !d.gatewayDown).map((d) => d.idx),
      offline: this.devices.filter((d) => d.offline).map((d) => d.idx),
      partitionOf: this.partitionOf ? [...this.partitionOf] : null,
      tracked: this.trackedEventIds.map((id) => {
        const ev = this.events.get(id);
        if (!ev) return "";
        let s = "";
        for (let i = 0; i < this.cfg.devices; i++) s += ev.first.has(i) ? "1" : "0";
        return s;
      }),
    });
  }

  private *pairLinks(): Generator<[number, number]> {
    for (const d of this.devices) {
      for (const p of d.peers) if (d.idx < p) yield [d.idx, p];
    }
  }

  /* ------------------------- metrics ------------------------- */

  private percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)];
  }

  private collect(wallStart: number): RunMetrics {
    const cfg = this.cfg;
    const sos = [...this.events.values()].filter((e) => e.type === "sos");
    const latencies = sos
      .filter((e) => this.serverTs.has(e.eventId))
      .map((e) => (this.serverTs.get(e.eventId) ?? 0) - e.createdAt)
      .sort((a, b) => a - b);
    const convergences = [...this.events.values()]
      .map((e) => {
        const last = Math.max(-1, ...e.first.values());
        return last < 0 ? cfg.durationMs - e.createdAt : last - e.createdAt;
      })
      .sort((a, b) => a - b);
    const probe = this.probeEventId ? this.events.get(this.probeEventId) : null;
    const partitionRecovery =
      probe && probe.first.size > 1 ? Math.max(0, ...probe.first.values()) - probe.createdAt : null;

    let framesSent = 0;
    let framesDelivered = 0;
    let bytesSent = 0;
    let bytesDelivered = 0;
    let dups = 0;
    let rejects = 0;
    let drops = 0;
    let lowPower = 0;
    let batteryUsed = 0;
    let batteryMaxUsed = 0;
    for (const d of this.devices) {
      framesSent += d.stats.sent;
      framesDelivered += d.stats.recv;
      bytesSent += d.stats.bytesTx;
      bytesDelivered += d.stats.bytesRx;
      dups += d.stats.dupDropped;
      rejects += d.stats.rejected;
      drops += d.stats.queueDrops;
      if (d.mode === "low_power") lowPower++;
      const used = 1 - d.batteryPct();
      batteryUsed += used;
      batteryMaxUsed = Math.max(batteryMaxUsed, used);
    }

    let reconnects = 0;
    let reconnectSum = 0;
    for (const ms of this.reconnectSamples) {
      reconnects++;
      reconnectSum += ms;
    }

    const connAvg =
      this.connSamples.length > 0
        ? this.connSamples.reduce((a, b) => a + b, 0) / this.connSamples.length
        : 0;

    const eventCount = this.events.size;
    const coverageVals = [...this.events.values()].map((e) => e.first.size / cfg.devices);

    return {
      name: cfg.name,
      seed: cfg.seed,
      devices: cfg.devices,
      mode: cfg.mode,
      scenario: cfg.scenario,
      durationMs: cfg.durationMs,
      connectionsPeak: Math.max(0, ...this.connSamples),
      connectionsTimeAvg: Math.round(connAvg),
      sosCount: sos.length,
      sosDeliveredToServer: latencies.length,
      sosDeliveryRate: sos.length > 0 ? latencies.length / sos.length : 0,
      sosLatencyAvgMs: latencies.length
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : null,
      sosLatencyP50Ms: latencies.length ? Math.round(this.percentile(latencies, 50)) : null,
      sosLatencyP95Ms: latencies.length ? Math.round(this.percentile(latencies, 95)) : null,
      sosLatencyP99Ms: latencies.length ? Math.round(this.percentile(latencies, 99)) : null,
      convergenceAvgMs: convergences.length
        ? Math.round(convergences.reduce((a, b) => a + b, 0) / convergences.length)
        : null,
      coverageAvg: coverageVals.length
        ? Number((coverageVals.reduce((a, b) => a + b, 0) / coverageVals.length).toFixed(4))
        : 0,
      coverageMin: coverageVals.length ? Math.min(...coverageVals) : 0,
      framesSent,
      framesDelivered,
      bytesSent,
      bytesDelivered,
      overheadBytesPerEvent: eventCount > 0 ? Math.round(bytesSent / eventCount) : 0,
      duplicatesDropped: dups,
      malformedRejected: rejects,
      queueDrops: drops,
      queueUtilization: this.queueSamples.map((s) =>
        s.length ? Number((s.reduce((a, b) => a + b, 0) / s.length).toFixed(4)) : 0,
      ),
      batteryAvgUsedPct: Number(((batteryUsed / cfg.devices) * 100).toFixed(2)),
      batteryMaxUsedPct: Number((batteryMaxUsed * 100).toFixed(2)),
      lowPowerNodeCount: lowPower,
      reconnections: reconnects,
      avgReconnectMs: reconnects ? Math.round(reconnectSum / reconnects) : null,
      gatewayFailoverMs: this.firstServerReceiptAfterFailMs,
      partitionRecoveryMs: partitionRecovery !== null ? Math.round(partitionRecovery) : null,
      wallMs: Date.now() - wallStart,
    };
  }

  getSnapshots(): Snapshot[] {
    return this.snapshots;
  }
}

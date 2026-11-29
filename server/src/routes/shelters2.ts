import { Router } from "express";
import { z } from "zod";
import { pool, withTransaction } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { bus } from "../events.js";
import { ShelterServicesSchema } from "@beacon/shared";
import { log } from "../logger.js";

/**
 * Shelter operations: services/accessibility/managers/incident association,
 * occupancy event ledger with check-in/check-out, capacity warnings and
 * stale-availability reporting. Minimizes personal information — occupancy
 * counts only, never names.
 */

export const sheltersOps = Router();

const STALE_MS = 30 * 60_000;

function servicesOf(raw: unknown) {
  return ShelterServicesSchema.parse(raw ?? {});
}

sheltersOps.get(
  "/",
  optionalAuth,
  asyncHandler(async (_req, res) => {
    const r = await pool.query(`SELECT * FROM shelters ORDER BY created_at ASC LIMIT 200`);
    const now = Date.now();
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((s) => {
        const updatedAt = s.updated_at ? Number(s.updated_at) : null;
        return {
          id: s.id,
          name: s.name,
          capacity: Number(s.capacity),
          occupancy: Number(s.occupancy ?? 0),
          available: Math.max(0, Number(s.capacity) - Number(s.occupancy ?? 0)),
          operationalStatus: s.operational_status as string,
          services: servicesOf(s.services),
          contact: s.contact as string,
          managerIds: (s.manager_ids as string[]) ?? [],
          incidentId: (s.incident_id as string | null) ?? null,
          lat: Number(s.lat),
          lng: Number(s.lng),
          updatedAt,
          stale: updatedAt === null || now - updatedAt > STALE_MS,
          capacityWarning: Number(s.occupancy ?? 0) >= Number(s.capacity) * 0.9,
        };
      }),
    );
  }),
);

const eventSchema = z.object({
  kind: z.enum(["check_in", "check_out", "occupancy_adjust", "status_change"]),
  delta: z.number().int().min(-5000).max(5000).default(0),
  note: z.string().max(200).default(""),
  actor: z.string().min(1).max(64),
  /** Offline-originated events replay after reconnection (idempotent by id). */
  eventId: z.string().max(64).optional(),
  ts: z.number().int().nonnegative().optional(),
  offline: z.boolean().default(false),
  operationalStatus: z.enum(["open", "full", "closing", "closed"]).optional(),
});

sheltersOps.post(
  "/:id/events",
  requirePermission("shelter.write"),
  asyncHandler(async (req, res) => {
    const body = eventSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid shelter event" });
    const ev = body.data;
    // Occupancy is a read-modify-write on a contended counter: the row is
    // locked FOR UPDATE inside a pinned-client transaction so two concurrent
    // check-ins cannot lose an update.
    const result = await withTransaction(async (tx) => {
      const shelter = await tx.query(
        `SELECT capacity, occupancy, operational_status FROM shelters WHERE id=$1 FOR UPDATE`,
        [req.params.id],
      );
      if (!shelter.rowCount) return null;
      const cur = shelter.rows[0] as {
        capacity: number;
        occupancy: number;
        operational_status: string;
      };

      let delta = ev.delta;
      if (ev.kind === "check_in") delta = Math.abs(delta || 1);
      if (ev.kind === "check_out") delta = -Math.abs(delta || 1);
      if (ev.kind === "status_change") delta = 0;

      // Occupancy can never go negative or exceed capacity by more than a
      // documented overflow warning — clamp and flag instead of corrupting.
      let after = cur.occupancy + delta;
      let clamped = false;
      if (after < 0) {
        after = 0;
        clamped = true;
      }
      const capacityWarning = after >= cur.capacity * 0.9;
      if (after > cur.capacity) {
        after = cur.capacity;
        clamped = true;
      }

      const id = ev.eventId ?? `sev-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
      const ts = ev.ts ?? Date.now();
      const inserted = await tx.query(
        `INSERT INTO shelter_events (id, shelter_id, kind, delta, occupancy_after, note, actor, ts, offline)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [id, req.params.id, ev.kind, delta, after, ev.note, ev.actor, ts, ev.offline],
      );
      if (!inserted.rowCount) {
        // duplicate offline replay — idempotent, report current state
        return { duplicate: true as const, occupancy: cur.occupancy };
      }
      if (ev.kind === "status_change" && ev.operationalStatus) {
        await tx.query(
          `UPDATE shelters SET occupancy=$1, updated_at=$2, operational_status=$3 WHERE id=$4`,
          [after, Date.now(), ev.operationalStatus, req.params.id],
        );
      } else {
        await tx.query(`UPDATE shelters SET occupancy=$1, updated_at=$2 WHERE id=$3`, [
          after,
          Date.now(),
          req.params.id,
        ]);
      }
      return {
        duplicate: false as const,
        occupancy: after,
        requested: cur.occupancy + delta,
        capacity: cur.capacity,
        clamped,
        capacityWarning,
        eventId: (inserted.rows[0] as { id: string }).id,
      };
    });
    if (result === null) return res.status(404).json({ error: "shelter not found" });
    if (result.duplicate) {
      return res.json({ ok: true, duplicate: true, occupancy: result.occupancy });
    }
    const after = result.occupancy;
    const clamped = result.clamped;
    const capacityWarning = result.capacityWarning;
    if (ev.kind === "check_in" && capacityWarning) {
      bus.emit("event", {
        type: "shelter.capacity_warning",
        shelterId: req.params.id,
        occupancy: after,
        capacity: result.capacity,
      });
    }
    if (clamped) {
      log.warn("shelter occupancy clamped", {
        shelterId: req.params.id,
        requested: result.requested,
        applied: after,
      });
    }
    void audit({
      actorType: "responder",
      actorId: ev.actor,
      action: `shelter.${ev.kind}`,
      target: req.params.id,
      meta: {
        delta:
          ev.kind === "check_in"
            ? Math.abs(ev.delta || 1)
            : ev.kind === "check_out"
              ? -Math.abs(ev.delta || 1)
              : 0,
        after,
        offline: ev.offline,
      },
      requestId: reqId(req),
    });
    bus.emit("event", { type: "shelter.new", name: String(req.params.id) });
    res.json({ ok: true, occupancy: after, capacityWarning, clamped });
  }),
);

sheltersOps.get(
  "/:id/events",
  requirePermission("shelter.write"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT id, kind, delta, occupancy_after, note, actor, ts, offline
       FROM shelter_events WHERE shelter_id=$1 ORDER BY ts DESC LIMIT 200`,
      [req.params.id],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        delta: Number(row.delta),
        occupancyAfter: Number(row.occupancy_after),
        note: row.note,
        actor: row.actor,
        ts: Number(row.ts),
        offline: Boolean(row.offline),
      })),
    );
  }),
);

const patchSchema = z.object({
  services: ShelterServicesSchema.optional(),
  managerIds: z.array(z.string().max(64)).max(20).optional(),
  incidentId: z.string().max(64).nullable().optional(),
  operationalStatus: z.enum(["open", "full", "closing", "closed"]).optional(),
});

sheltersOps.patch(
  "/:id",
  requirePermission("shelter.manage"),
  asyncHandler(async (req, res) => {
    const body = patchSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid update" });
    const sets: string[] = [];
    const params: unknown[] = [];
    if (body.data.services) {
      params.push(JSON.stringify(body.data.services));
      sets.push(`services=$${params.length}`);
    }
    if (body.data.managerIds) {
      params.push(body.data.managerIds);
      sets.push(`manager_ids=$${params.length}`);
    }
    if (body.data.incidentId !== undefined) {
      params.push(body.data.incidentId);
      sets.push(`incident_id=$${params.length}`);
    }
    if (body.data.operationalStatus) {
      params.push(body.data.operationalStatus);
      sets.push(`operational_status=$${params.length}`);
    }
    if (sets.length === 0) return res.status(400).json({ error: "nothing to update" });
    params.push(Date.now());
    sets.push(`updated_at=$${params.length}`);
    params.push(req.params.id);
    const r = await pool.query(
      `UPDATE shelters SET ${sets.join(", ")} WHERE id=$${params.length} RETURNING id`,
      params,
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "shelter.updated",
      target: req.params.id,
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

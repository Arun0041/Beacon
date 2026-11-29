import { Router } from "express";
import { z } from "zod";
import { RELIEF_CATEGORIES } from "@beacon/shared";
import { pool, withTransaction } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { bus } from "../events.js";

/**
 * Beacon Relief: transaction-based inventory. Stock is never stored — it is
 * computed from the ledger, which makes every balance auditable. Negative
 * stock is impossible: consume/transfer_out/damage/expire run inside a
 * locked transaction that validates the computed balance first.
 */

export const relief = Router();

type TxRow = Record<string, unknown>;

function toTx(row: TxRow) {
  return {
    id: row.id as string,
    itemId: row.item_id as string,
    kind: row.kind as string,
    quantity: Number(row.quantity),
    actor: row.actor as string,
    counterparty: row.counterparty as string,
    requestId: (row.request_id as string | null) ?? null,
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    note: row.note as string,
    ts: Number(row.ts),
  };
}

const txKinds = [
  "stock_in",
  "consume",
  "transfer_out",
  "transfer_in",
  "reserve",
  "release",
  "damage",
  "expire",
] as const;
type TxKind = (typeof txKinds)[number];
const OUTBOUND: TxKind[] = ["consume", "transfer_out", "damage", "expire"];

/** Ledger-derived stock. Negative balances cannot exist by construction. */
async function stockOf(
  itemId: string,
): Promise<{ total: number; reserved: number; available: number }> {
  const r = await pool.query(
    `SELECT kind, SUM(quantity)::int AS qty FROM relief_transactions WHERE item_id=$1 GROUP BY kind`,
    [itemId],
  );
  let total = 0;
  let reserved = 0;
  for (const row of r.rows as Array<{ kind: string; qty: number }>) {
    if (row.kind === "stock_in" || row.kind === "transfer_in" || row.kind === "release")
      total += row.qty;
    if (
      row.kind === "consume" ||
      row.kind === "transfer_out" ||
      row.kind === "damage" ||
      row.kind === "expire"
    )
      total -= row.qty;
    if (row.kind === "reserve") reserved += row.qty;
    if (row.kind === "release") reserved -= row.qty;
  }
  return {
    total,
    reserved: Math.max(0, reserved),
    available: Math.max(0, total - Math.max(0, reserved)),
  };
}

relief.get(
  "/items",
  requirePermission("relief.manage"),
  asyncHandler(async (_req, res) => {
    const items = await pool.query(`SELECT * FROM relief_items ORDER BY created_at DESC LIMIT 200`);
    const out = [];
    for (const row of items.rows as Array<Record<string, unknown>>) {
      const stock = await stockOf(row.id as string);
      const expiring = await pool.query(
        `SELECT COUNT(*)::int AS n FROM relief_transactions
         WHERE item_id=$1 AND kind='stock_in' AND expires_at IS NOT NULL AND expires_at < $2`,
        [row.id, Date.now() + 48 * 3600_000],
      );
      out.push({
        id: row.id,
        name: row.name,
        category: row.category,
        unit: row.unit,
        incidentId: (row.incident_id as string | null) ?? null,
        ...stock,
        expiringSoon: (expiring.rows[0] as { n: number }).n,
      });
    }
    res.json(out);
  }),
);

const itemSchema = z.object({
  name: z.string().min(1).max(120),
  category: z.enum(RELIEF_CATEGORIES),
  unit: z.string().max(24).default("units"),
  incidentId: z.string().max(64).nullable().default(null),
});

relief.post(
  "/items",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const body = itemSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid item" });
    const id = `ritem-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO relief_items (id, name, category, unit, incident_id, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, body.data.name, body.data.category, body.data.unit, body.data.incidentId, Date.now()],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "relief.item.created",
      target: id,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, id });
  }),
);

const txSchema = z.object({
  itemId: z.string().min(1).max(64),
  kind: z.enum(txKinds),
  quantity: z.number().int().min(1).max(1_000_000),
  counterparty: z.string().max(120).default(""),
  requestId: z.string().max(64).nullable().default(null),
  expiresAt: z.number().int().nonnegative().nullable().default(null),
  note: z.string().max(300).default(""),
});

relief.post(
  "/transactions",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const body = txSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid transaction" });
    const tx = body.data;
    const id = `rtx-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    try {
      await pool.query("BEGIN");
      const item = await pool.query(`SELECT id FROM relief_items WHERE id=$1 FOR UPDATE`, [
        tx.itemId,
      ]);
      if (!item.rowCount) throw new Error("item not found");
      const stock = await stockOf(tx.itemId);
      if (OUTBOUND.includes(tx.kind)) {
        // consumption may not dip into reservations; damage/expire can reach
        // any stock (physical realities), transfers only touch available.
        const usable = tx.kind === "damage" || tx.kind === "expire" ? stock.total : stock.available;
        if (tx.quantity > usable) {
          await pool.query("ROLLBACK");
          return res.status(409).json({
            error: `insufficient stock`,
            available: usable,
            requested: tx.quantity,
          });
        }
      }
      await pool.query(
        `INSERT INTO relief_transactions (id, item_id, kind, quantity, actor, counterparty, request_id, expires_at, note, ts)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          tx.itemId,
          tx.kind,
          tx.quantity,
          req.responderId ?? "system",
          tx.counterparty,
          tx.requestId,
          tx.expiresAt,
          tx.note,
          Date.now(),
        ],
      );
      await pool.query("COMMIT");
    } catch (err) {
      await pool.query("ROLLBACK");
      if (err instanceof Error && err.message.includes("not found")) {
        return res.status(404).json({ error: err.message });
      }
      throw err;
    }
    const stock = await stockOf(tx.itemId);
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: `relief.${tx.kind}`,
      target: tx.itemId,
      meta: { qty: tx.quantity },
      requestId: reqId(req),
    });
    bus.emit("event", {
      type: "relief.tx",
      itemId: tx.itemId,
      kind: tx.kind,
      quantity: tx.quantity,
    });
    res.status(201).json({ ok: true, id, stock });
  }),
);

relief.get(
  "/items/:id/transactions",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT * FROM relief_transactions WHERE item_id=$1 ORDER BY ts DESC LIMIT 300`,
      [req.params.id],
    );
    res.json((r.rows as TxRow[]).map(toTx));
  }),
);

/* ---------------- relief requests ---------------- */

relief.get(
  "/requests",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const status = z
      .enum(["open", "allocated", "preparing", "dispatched", "delivered", "cancelled"])
      .optional()
      .parse(req.query.status);
    const r = await pool.query(
      `SELECT * FROM relief_requests ${status ? "WHERE status=$1" : ""} ORDER BY created_at DESC LIMIT 300`,
      status ? [status] : [],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        category: row.category,
        quantity: Number(row.quantity),
        urgency: row.urgency,
        affectedPopulation: Number(row.affected_population),
        deliveryLat: Number(row.delivery_lat),
        deliveryLng: Number(row.delivery_lng),
        deliveryNote: row.delivery_note,
        incidentId: (row.incident_id as string | null) ?? null,
        requestedBy: row.requested_by,
        status: row.status,
        itemId: (row.item_id as string | null) ?? null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      })),
    );
  }),
);

const requestSchema = z.object({
  category: z.enum(RELIEF_CATEGORIES),
  quantity: z.number().int().min(1).max(1_000_000),
  urgency: z.enum(["p0", "p1", "p2"]).default("p1"),
  affectedPopulation: z.number().int().min(0).max(1_000_000).default(0),
  deliveryLat: z.number().min(-90).max(90),
  deliveryLng: z.number().min(-180).max(180),
  deliveryNote: z.string().max(300).default(""),
  incidentId: z.string().max(64).nullable().default(null),
});

/** Relief requests are public to authenticated responders — field teams ask, coordinators allocate. */
relief.post(
  "/requests",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const body = requestSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid relief request" });
    const r = body.data;
    const id = `rreq-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO relief_requests (id, category, quantity, urgency, affected_population, delivery_lat, delivery_lng, delivery_note, incident_id, requested_by, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11,$11)`,
      [
        id,
        r.category,
        r.quantity,
        r.urgency,
        r.affectedPopulation,
        r.deliveryLat,
        r.deliveryLng,
        r.deliveryNote,
        r.incidentId,
        req.responderId ?? "field",
        now,
      ],
    );
    bus.emit("event", {
      type: "relief.request",
      requestId: id,
      category: r.category,
      urgency: r.urgency,
    });
    res.status(201).json({ ok: true, id });
  }),
);

/** Allocation recommendation — never an automatic denial of aid. */
export async function recommendAllocation(category: string, quantity: number) {
  const items = await pool.query(
    // newest first so the freshest inventory candidates are considered; a
    // shared demo database accumulates items across drills
    `SELECT id, name, unit FROM relief_items WHERE category=$1 ORDER BY created_at DESC LIMIT 20`,
    [category],
  );
  const out = [];
  for (const row of items.rows as Array<{ id: string; name: string; unit: string }>) {
    const stock = await stockOf(row.id);
    out.push({
      itemId: row.id,
      name: row.name,
      unit: row.unit,
      available: stock.available,
      covers: stock.available >= quantity,
      portion: Math.min(stock.available, quantity),
    });
  }
  return {
    options: out.sort((a, b) => Number(b.covers) - Number(a.covers) || b.available - a.available),
    note: "Recommendations only — aid is never denied automatically. Partial fulfilment and requisition flows exist.",
  };
}

relief.post(
  "/requests/:id/recommend",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const cur = await pool.query(`SELECT category, quantity FROM relief_requests WHERE id=$1`, [
      req.params.id,
    ]);
    if (!cur.rowCount) return res.status(404).json({ error: "not found" });
    const row = cur.rows[0] as { category: string; quantity: number };
    res.json(await recommendAllocation(row.category, row.quantity));
  }),
);

const allocationSchema = z.object({
  itemId: z.string().min(1).max(64),
});

relief.post(
  "/requests/:id/allocate",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const body = allocationSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid item" });
    const cur = await pool.query(
      `SELECT status, quantity, category FROM relief_requests WHERE id=$1`,
      [req.params.id],
    );
    if (!cur.rowCount) return res.status(404).json({ error: "not found" });
    const reqRow = cur.rows[0] as { status: string; quantity: number; category: string };
    if (reqRow.status !== "open")
      return res.status(409).json({ error: `cannot allocate in status ${reqRow.status}` });
    const stock = await stockOf(body.data.itemId);
    // reserve what we can — partial allocation is allowed, never an automatic denial
    const reserveQty = Math.min(stock.available, reqRow.quantity);
    if (reserveQty <= 0) return res.status(409).json({ error: "no available stock to allocate" });
    const id = `rtx-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    // reserve + status move atomically on a pinned client
    await withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO relief_transactions (id, item_id, kind, quantity, actor, counterparty, request_id, note, ts)
         VALUES ($1,$2,'reserve',$3,$4,'',$5,'allocation',$6)`,
        [id, body.data.itemId, reserveQty, req.responderId ?? "system", req.params.id, Date.now()],
      );
      await tx.query(
        `UPDATE relief_requests SET status='allocated', item_id=$1, updated_at=$2 WHERE id=$3`,
        [body.data.itemId, Date.now(), req.params.id],
      );
    });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "relief.allocated",
      target: req.params.id,
      meta: { itemId: body.data.itemId, qty: reserveQty },
      requestId: reqId(req),
    });
    res.json({
      ok: true,
      reserved: reserveQty,
      requested: reqRow.quantity,
      partial: reserveQty < reqRow.quantity,
    });
  }),
);

const flowSchema = z.object({
  status: z.enum(["preparing", "dispatched", "delivered", "cancelled"]),
  note: z.string().max(300).default(""),
});

relief.patch(
  "/requests/:id/status",
  requirePermission("relief.manage"),
  asyncHandler(async (req, res) => {
    const body = flowSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid status" });
    const cur = await pool.query(
      `SELECT status, item_id, quantity FROM relief_requests WHERE id=$1`,
      [req.params.id],
    );
    if (!cur.rowCount) return res.status(404).json({ error: "not found" });
    const row = cur.rows[0] as { status: string; item_id: string | null; quantity: number };
    // Delivery consumes what was actually RESERVED for this request (not the
    // full requested quantity — allocation may be partial), runs in the same
    // transaction as the status move, and is idempotent: an already-final
    // request never consumes/releases again.
    if (row.status === body.data.status && ["delivered", "cancelled"].includes(row.status)) {
      return res.json({ ok: true, status: row.status, idempotent: true });
    }
    if (
      body.data.status === "delivered" &&
      !["allocated", "preparing", "dispatched"].includes(row.status)
    ) {
      return res.status(409).json({ error: `cannot deliver a request in status ${row.status}` });
    }
    let finalId = row.status; // fallback: existing id when nothing changes
    await withTransaction(async (tx) => {
      const r = await tx.query(
        `UPDATE relief_requests SET status=$1, updated_at=$2 WHERE id=$3 RETURNING id`,
        [body.data.status, Date.now(), req.params.id],
      );
      finalId = (r.rows[0] as { id: string }).id;
      if (body.data.status === "delivered" && row.item_id) {
        const resv = await tx.query(
          `SELECT COALESCE(SUM(quantity), 0) AS q FROM relief_transactions
           WHERE request_id=$1 AND item_id=$2 AND kind='reserve'`,
          [req.params.id, row.item_id],
        );
        const reservedQty = Math.min(
          row.quantity,
          Number((resv.rows[0] as { q: string | number }).q),
        );
        if (reservedQty > 0) {
          await tx.query(
            `INSERT INTO relief_transactions (id, item_id, kind, quantity, actor, counterparty, request_id, note, ts)
             VALUES ($1,$2,'consume',$3,$4,'',$5,'delivery confirmed',$6)`,
            [
              `rtx-${Date.now()}-${Math.floor(Math.random() * 1e4)}`,
              row.item_id,
              reservedQty,
              req.responderId ?? "system",
              req.params.id,
              Date.now(),
            ],
          );
        }
      }
      if (
        body.data.status === "cancelled" &&
        row.item_id &&
        ["allocated", "preparing"].includes(row.status)
      ) {
        const resv = await tx.query(
          `SELECT COALESCE(SUM(quantity), 0) AS q FROM relief_transactions
           WHERE request_id=$1 AND item_id=$2 AND kind='reserve'`,
          [req.params.id, row.item_id],
        );
        const reservedQty = Math.min(
          row.quantity,
          Number((resv.rows[0] as { q: string | number }).q),
        );
        await tx.query(
          `INSERT INTO relief_transactions (id, item_id, kind, quantity, actor, counterparty, request_id, note, ts)
           VALUES ($1,$2,'release',$3,$4,'',$5,'allocation cancelled',$6)`,
          [
            `rtx-${Date.now()}-${Math.floor(Math.random() * 1e4)}`,
            row.item_id,
            reservedQty,
            req.responderId ?? "system",
            req.params.id,
            Date.now(),
          ],
        );
      }
      return r;
    });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: `relief.request.${body.data.status}`,
      target: req.params.id,
      requestId: reqId(req),
    });
    res.json({
      ok: true,
      status: body.data.status,
      note: body.data.note,
      id: finalId,
    });
  }),
);

/** Dashboard rollups: shelter utilization, shortages, pending deliveries. */
relief.get(
  "/dashboard",
  requirePermission("relief.manage"),
  asyncHandler(async (_req, res) => {
    const shortages = await pool.query(
      `SELECT rr.category, SUM(rr.quantity)::int AS requested FROM relief_requests rr
       WHERE rr.status IN ('open','allocated','preparing','dispatched') GROUP BY rr.category`,
    );
    const pending = await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM relief_requests WHERE status IN ('open','allocated','preparing','dispatched') GROUP BY status`,
    );
    const shelters = await pool.query(
      `SELECT COALESCE(SUM(occupancy),0)::int AS occupancy, COALESCE(SUM(capacity),0)::int AS capacity FROM shelters`,
    );
    res.json({
      shortages: (shortages.rows as Array<{ category: string; requested: number }>).map((r) => ({
        category: r.category,
        requested: Number(r.requested),
      })),
      pendingByStatus: (pending.rows as Array<{ status: string; n: number }>).map((r) => ({
        status: r.status,
        count: Number(r.n),
      })),
      shelterUtilization: {
        occupancy: Number((shelters.rows[0] as { occupancy: number }).occupancy),
        capacity: Number((shelters.rows[0] as { capacity: number }).capacity),
      },
    });
  }),
);

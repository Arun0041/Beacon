import { pool } from "./db.js";
import { log } from "./logger.js";

export type AuditEntry = {
  actorType: "responder" | "device" | "system";
  actorId: string;
  action: string;
  target?: string;
  meta?: Record<string, unknown>;
  requestId?: string;
};

/**
 * Append an audit trail row. Audit failures are logged but never fail the
 * request — availability outranks bookkeeping in an emergency system.
 */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, target, meta, request_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        entry.actorType,
        entry.actorId,
        entry.action,
        entry.target ?? "",
        JSON.stringify(entry.meta ?? {}),
        entry.requestId ?? null,
      ],
    );
  } catch (err) {
    log.warn("audit write failed", {
      action: entry.action,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

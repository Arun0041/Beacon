import { Router } from "express";
import { z } from "zod";
import { deviceIdFromKey, seedFromBase64 } from "@beacon/crypto";
import { ResponderKeysResponseSchema } from "@beacon/shared";
import { pool, withTransaction } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { serverIdentity } from "../identity.js";

/**
 * Public-key distribution.
 *
 * GET /keys/server      — the portal's Ed25519 identity (verify receipts +
 *                         portal-signed status/shelter events offline).
 * GET /keys/responders  — active responder X25519 keys (citizens seal ICE to
 *                         ≤3 of these; cached offline on devices).
 * POST /keys/responders — a responder registers/rotates their own key.
 * DELETE /keys/responders/:keyId — key managers revoke a key (stops NEW seals).
 */

export const keys = Router();

const registerKeySchema = z.object({
  encryptionPublicKey: z.string().min(43).max(100),
});

keys.get(
  "/server",
  asyncHandler(async (_req, res) => {
    const identity = await serverIdentity();
    res.json({
      server: true,
      keyId: identity.keyId,
      signingPublicKey: identity.signingPublicKeyB64,
      alg: "Ed25519",
    });
  }),
);

keys.get(
  "/responders",
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT key_id, responder_user_id, encryption_public_key,
              EXTRACT(EPOCH FROM created_at) * 1000 AS created_ms,
              EXTRACT(EPOCH FROM revoked_at) * 1000 AS revoked_ms
       FROM responder_keys WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 100`,
    );
    const body = {
      keys: r.rows.map((row: any) => ({
        keyId: row.key_id,
        responderUserId: row.responder_user_id,
        encryptionPublicKey: row.encryption_public_key,
        createdAt: Number(row.created_ms),
        revokedAt: row.revoked_ms ? Number(row.revoked_ms) : null,
      })),
    };
    res.json(ResponderKeysResponseSchema.parse(body));
  }),
);

keys.post(
  "/responders",
  requirePermission("ice.open"),
  asyncHandler(async (req, res) => {
    const parsed = registerKeySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid key payload" });
    let keyBytes: Uint8Array;
    try {
      keyBytes = seedFromBase64(parsed.data.encryptionPublicKey);
    } catch {
      return res.status(400).json({ error: "invalid key encoding" });
    }
    if (keyBytes.length !== 32) return res.status(400).json({ error: "key must be 32 bytes" });

    const userId = req.responderId!;
    // Rotation: deactivate previous keys and insert the new one ATOMICALLY —
    // a failure between the two statements must never leave the responder
    // with zero active keys (citizens could no longer seal ICE to them).
    const keyId = deviceIdFromKey(keyBytes);
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE responder_keys SET revoked_at = now()
         WHERE responder_user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );
      await tx.query(
        `INSERT INTO responder_keys (key_id, responder_user_id, encryption_public_key)
         VALUES ($1,$2,$3)
         ON CONFLICT (key_id) DO UPDATE SET revoked_at = NULL, responder_user_id = EXCLUDED.responder_user_id`,
        [keyId, userId, parsed.data.encryptionPublicKey],
      );
    });
    void audit({
      actorType: "responder",
      actorId: userId,
      action: "keys.registered",
      target: keyId,
      requestId: reqId(req),
    });
    res.json({ ok: true, keyId });
  }),
);

keys.delete(
  "/responders/:keyId",
  requirePermission("keys.manage"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `UPDATE responder_keys SET revoked_at = now()
       WHERE key_id = $1 AND revoked_at IS NULL RETURNING key_id, responder_user_id`,
      [req.params.keyId],
    );
    if (!r.rowCount) return res.status(404).json({ error: "key not found or already revoked" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "keys.revoked",
      target: req.params.keyId,
      meta: { owner: (r.rows[0] as { responder_user_id: string }).responder_user_id },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

import {
  createIdentity,
  identityFromSeed,
  seedFromBase64,
  seedToBase64,
  type BeaconIdentity,
} from "@beacon/crypto";
import { pool } from "./db.js";
import { log } from "./logger.js";

/**
 * Portal identity — an Ed25519 keypair generated once and persisted in the
 * settings table so signatures and receipts stay verifiable across restarts.
 * The portal signs:
 *   - `status.changed` / `shelter.created` events (responder operational truth)
 *   - per-event delivery receipts ({received|acknowledged})
 * Citizens verify both against the public key served by GET /api/keys/server.
 */

export type PortalIdentity = {
  identity: BeaconIdentity;
  keyId: string;
  signingPublicKeyB64: string;
};

let cached: PortalIdentity | null = null;
const SETTINGS_KEY = "portal-identity-seed";

async function loadOrCreate(): Promise<BeaconIdentity> {
  const existing = await pool.query(`SELECT value FROM settings WHERE key = $1`, [SETTINGS_KEY]);
  if (existing.rows[0]) {
    const seedB64 = (existing.rows[0] as { value: string }).value;
    return identityFromSeed(seedFromBase64(seedB64));
  }
  const fresh = createIdentity();
  const seedB64 = seedToBase64(fresh.seed);
  // Insert-if-absent: a concurrent boot must not rotate the identity.
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, to_jsonb($2::text))
     ON CONFLICT (key) DO NOTHING`,
    [SETTINGS_KEY, seedB64],
  );
  const settled = await pool.query(`SELECT value FROM settings WHERE key = $1`, [SETTINGS_KEY]);
  if ((settled.rows[0] as { value: string } | undefined)?.value !== seedB64) {
    log.warn("portal identity seed already existed — using the persisted identity");
    return identityFromSeed(seedFromBase64((settled.rows[0] as { value: string }).value));
  }
  return fresh;
}

export async function serverIdentity(): Promise<PortalIdentity> {
  if (cached) return cached;
  const identity = await loadOrCreate();
  const publicKeyB64 = seedToBase64(identity.signingPublicKey).slice(0, 43);
  cached = {
    identity,
    keyId: publicKeyB64.slice(0, 12),
    signingPublicKeyB64: publicKeyB64,
  };
  log.info("portal identity ready", { keyId: cached.keyId });
  return cached;
}

/** Sign a portal-authored event envelope (sig over canonical envelope minus sig). */
export async function serverSignEvent(envelope: Record<string, unknown>): Promise<string> {
  const { identity } = await serverIdentity();
  const { signEvent } = await import("@beacon/crypto");
  return signEvent(envelope, identity.signingPrivateKey);
}

/** Sign a delivery receipt — the evidence clients display, verifiable offline. */
export async function signReceipt(
  eventId: string,
  state: "received" | "acknowledged",
): Promise<{ eventId: string; state: "received" | "acknowledged"; ts: number; sig: string }> {
  const { identity } = await serverIdentity();
  const { signEvent } = await import("@beacon/crypto");
  const receipt = { eventId, state, ts: Date.now() };
  return { ...receipt, sig: signEvent(receipt, identity.signingPrivateKey) };
}

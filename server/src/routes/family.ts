import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import {
  authFailure,
  verifySignedBody,
  verifySignedClaim,
  type VerifiedDevice,
} from "../deviceAuth.js";
import { optionalAuth } from "./auth.js";
import { audit } from "../audit.js";
import { FamilySafetyStatusSchema } from "@beacon/shared";

/**
 * Family groups: invite-token membership, voluntary location sharing with
 * explicit revocation, safety status derived from fresh evidence only.
 * Stale check-ins are NEVER reported as current safety.
 */

export const family = Router();

const FRESH_LOCATION_MS = 30 * 60_000;
const FRESH_CHECKIN_MS = 6 * 60 * 60_000;

type MemberRow = {
  group_id: string;
  device_id: string;
  display_name: string;
  encryption_public_key: string;
  joined_at: Date | number;
  revoked: boolean;
  share_location: boolean;
  role: string;
};

/* ---- device identity binding ----
 * Family data (locations, check-ins, safety status) is citizen-private.
 * Every family route authenticates with the caller's Ed25519 device identity
 * (x-beacon-key header + embedded `sig` over the request payload), and
 * group-scoped routes additionally require ACTIVE membership of the verified
 * device. A claimed deviceId that does not match the signing key fingerprint
 * is rejected — one member cannot act as, or read, another. */

function verifyWriteSignature(req: Request, extra: object): VerifiedDevice {
  return verifySignedBody(req, extra);
}

function verifyReadSignature(req: Request, groupId: string): VerifiedDevice {
  return verifySignedClaim(req, { groupId });
}

const familyWriteAuth: RequestHandler = (req, res, next) => {
  try {
    // group-scoped routes sign over {body, groupId}; POST /groups (create)
    // has no groupId yet and signs the body alone
    (req as Request & { verifiedDevice?: VerifiedDevice }).verifiedDevice = verifyWriteSignature(
      req,
      req.params.id ? { groupId: req.params.id } : {},
    );
    next();
  } catch (e) {
    res
      .status((e as { statusCode?: number }).statusCode ?? 401)
      .json({ error: (e as Error).message });
  }
};

async function assertMember(groupId: string, deviceId: string): Promise<void> {
  const m = await pool.query(
    "SELECT revoked FROM family_members WHERE group_id=$1 AND device_id=$2",
    [groupId, deviceId],
  );
  if (!m.rowCount || (m.rows[0] as { revoked: boolean }).revoked) {
    throw authFailure(403, "not an active member of this group");
  }
}

function verified(req: Request): VerifiedDevice {
  return (req as Request & { verifiedDevice?: VerifiedDevice }).verifiedDevice!;
}

family.post(
  "/keys",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        deviceId: z.string().min(1).max(64),
        encryptionPublicKey: z.string().min(43).max(100),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid key payload" });
    const device = verified(req);
    if (body.data.deviceId !== device.deviceId) {
      return res.status(403).json({ error: "deviceId does not match signing key" });
    }
    await pool.query(
      `INSERT INTO citizen_keys (device_id, encryption_public_key, registered_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (device_id) DO UPDATE SET encryption_public_key=EXCLUDED.encryption_public_key, registered_at=EXCLUDED.registered_at`,
      [device.deviceId, body.data.encryptionPublicKey, Date.now()],
    );
    void audit({
      actorType: "device",
      actorId: device.deviceId,
      action: "keys.citizen.registered",
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

family.get(
  "/keys/:deviceId",
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT device_id, encryption_public_key, registered_at FROM citizen_keys WHERE device_id=$1`,
      [req.params.deviceId],
    );
    if (!r.rowCount) return res.status(404).json({ error: "key not registered" });
    const row = r.rows[0] as {
      device_id: string;
      encryption_public_key: string;
      registered_at: string | number;
    };
    res.json({
      deviceId: row.device_id,
      encryptionPublicKey: row.encryption_public_key,
      registeredAt: Number(row.registered_at),
    });
  }),
);

family.post(
  "/groups",
  familyWriteAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        name: z.string().min(1).max(120),
        creatorDeviceId: z.string().min(1).max(64),
        creatorName: z.string().max(80).default("creator"),
        creatorEncryptionPublicKey: z.string().min(43).max(100),
        meetingPoint: z.string().max(200).default(""),
        meetingLat: z.number().nullable().default(null),
        meetingLng: z.number().nullable().default(null),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid group" });
    const device = verified(req);
    if (body.data.creatorDeviceId !== device.deviceId) {
      return res.status(403).json({ error: "creatorDeviceId does not match signing key" });
    }
    const groupId = `fam-${Date.now()}-${randomBytes(4).toString("hex")}`;
    await pool.query(
      `INSERT INTO family_groups (group_id, name, created_by, created_at, meeting_point, meeting_lat, meeting_lng)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        groupId,
        body.data.name,
        body.data.creatorDeviceId,
        Date.now(),
        body.data.meetingPoint,
        body.data.meetingLat,
        body.data.meetingLng,
      ],
    );
    await pool.query(
      `INSERT INTO family_members (group_id, device_id, display_name, encryption_public_key, joined_at, share_location, role)
       VALUES ($1,$2,$3,$4,$5,false,'creator')`,
      [
        groupId,
        body.data.creatorDeviceId,
        body.data.creatorName,
        body.data.creatorEncryptionPublicKey,
        Date.now(),
      ],
    );
    res.status(201).json({ ok: true, groupId });
  }),
);

family.post(
  "/groups/:id/invite",
  familyWriteAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        createdBy: z.string().min(1).max(64),
        ttlHours: z.number().int().min(1).max(168).default(72),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid invite" });
    const device = verified(req);
    if (body.data.createdBy !== device.deviceId) {
      return res.status(403).json({ error: "createdBy does not match signing key" });
    }
    await assertMember(req.params.id, device.deviceId);
    const token = randomBytes(16).toString("hex");
    await pool.query(
      `INSERT INTO family_invites (token, group_id, created_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5)`,
      [
        token,
        req.params.id,
        body.data.createdBy,
        Date.now(),
        Date.now() + body.data.ttlHours * 3_600_000,
      ],
    );
    res
      .status(201)
      .json({ ok: true, token, expiresAt: Date.now() + body.data.ttlHours * 3_600_000 });
  }),
);

family.post(
  "/groups/:id/join",
  familyWriteAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        token: z.string().min(8).max(64),
        deviceId: z.string().min(1).max(64),
        displayName: z.string().min(1).max(80),
        encryptionPublicKey: z.string().min(43).max(100),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid join" });
    const device = verified(req);
    if (body.data.deviceId !== device.deviceId) {
      return res.status(403).json({ error: "deviceId does not match signing key" });
    }
    // ATOMIC single-use redemption: the conditional UPDATE claims the token
    // only when it is unclaimed (or re-claimed by the same device), so two
    // concurrent joins cannot both pass a check-then-act window.
    const claim = await pool.query(
      `UPDATE family_invites SET used_by=$1
       WHERE token=$2 AND group_id=$3 AND expires_at > $4 AND (used_by IS NULL OR used_by=$1)
       RETURNING token`,
      [device.deviceId, body.data.token, req.params.id, Date.now()],
    );
    if (!claim.rowCount) {
      return res.status(409).json({ error: "invite invalid, already used, or expired" });
    }
    await pool.query(
      `INSERT INTO family_members (group_id, device_id, display_name, encryption_public_key, joined_at, share_location, role)
       VALUES ($1,$2,$3,$4,$5,false,'member')
       ON CONFLICT (group_id, device_id) DO UPDATE SET revoked=false, encryption_public_key=EXCLUDED.encryption_public_key`,
      [
        req.params.id,
        body.data.deviceId,
        body.data.displayName,
        body.data.encryptionPublicKey,
        Date.now(),
      ],
    );
    await pool.query(`UPDATE family_invites SET used_by=$1 WHERE token=$2`, [
      body.data.deviceId,
      body.data.token,
    ]);
    void audit({
      actorType: "device",
      actorId: body.data.deviceId,
      action: "family.joined",
      target: req.params.id,
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

family.post(
  "/groups/:id/revoke",
  familyWriteAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({ deviceId: z.string().min(1).max(64), revokedBy: z.string().min(1).max(64) })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid revoke" });
    const device = verified(req);
    if (body.data.revokedBy !== device.deviceId) {
      return res.status(403).json({ error: "revokedBy does not match signing key" });
    }
    const actorRow = await pool.query(
      `SELECT role FROM family_members WHERE group_id=$1 AND device_id=$2 AND revoked=false`,
      [req.params.id, device.deviceId],
    );
    if (!actorRow.rowCount) {
      return res.status(403).json({ error: "not an active member of this group" });
    }
    const actorRole = (actorRow.rows[0] as { role: string }).role;
    if (body.data.deviceId !== device.deviceId && actorRole !== "creator") {
      return res
        .status(403)
        .json({ error: "only the member themselves or the creator can revoke" });
    }
    const r = await pool.query(
      `UPDATE family_members SET revoked=true, share_location=false WHERE group_id=$1 AND device_id=$2 RETURNING device_id`,
      [req.params.id, body.data.deviceId],
    );
    if (!r.rowCount) return res.status(404).json({ error: "member not found" });
    await pool.query(`UPDATE family_shares SET revoked=true WHERE group_id=$1 AND device_id=$2`, [
      req.params.id,
      body.data.deviceId,
    ]);
    void audit({
      actorType: "device",
      actorId: body.data.revokedBy,
      action: "family.member.revoked",
      target: body.data.deviceId,
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

family.post(
  "/groups/:id/location-share",
  familyWriteAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        deviceId: z.string().min(1).max(64),
        share: z.boolean(),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        shelterName: z.string().max(120).default(""),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid share" });
    const device = verified(req);
    if (body.data.deviceId !== device.deviceId) {
      // identity binding: no member may write another member's location
      return res.status(403).json({ error: "deviceId does not match signing key" });
    }
    const member = await pool.query(
      `SELECT revoked FROM family_members WHERE group_id=$1 AND device_id=$2`,
      [req.params.id, device.deviceId],
    );
    if (!member.rowCount || (member.rows[0] as { revoked: boolean }).revoked) {
      return res.status(403).json({ error: "membership revoked" });
    }
    await pool.query(
      `UPDATE family_members SET share_location=$1 WHERE group_id=$2 AND device_id=$3`,
      [body.data.share, req.params.id, body.data.deviceId],
    );
    if (!body.data.share) {
      // revocation: stop exposing the last shared location immediately
      await pool.query(`UPDATE family_shares SET revoked=true WHERE group_id=$1 AND device_id=$2`, [
        req.params.id,
        body.data.deviceId,
      ]);
    } else if (body.data.lat !== undefined && body.data.lng !== undefined) {
      await pool.query(
        `INSERT INTO family_shares (group_id, device_id, lat, lng, shelter_name, ts) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          req.params.id,
          body.data.deviceId,
          body.data.lat,
          body.data.lng,
          body.data.shelterName,
          Date.now(),
        ],
      );
    }
    res.json({ ok: true, sharing: body.data.share });
  }),
);

family.post(
  "/groups/:id/meeting-point",
  familyWriteAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        meetingPoint: z.string().max(200),
        meetingLat: z.number().nullable().default(null),
        meetingLng: z.number().nullable().default(null),
        setBy: z.string().min(1).max(64),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid meeting point" });
    const device = verified(req);
    if (body.data.setBy !== device.deviceId) {
      return res.status(403).json({ error: "setBy does not match signing key" });
    }
    await assertMember(req.params.id, device.deviceId);
    await pool.query(
      `UPDATE family_groups SET meeting_point=$1, meeting_lat=$2, meeting_lng=$3 WHERE group_id=$4`,
      [body.data.meetingPoint, body.data.meetingLat, body.data.meetingLng, req.params.id],
    );
    res.json({ ok: true });
  }),
);

family.get(
  "/groups/:id/status",
  // family locations are member-private: a verified device signature from an
  // ACTIVE member of THIS group is required even to read the status
  asyncHandler(async (req, res) => {
    try {
      const device = verifyReadSignature(req, req.params.id);
      await assertMember(req.params.id, device.deviceId);
    } catch (e) {
      return res
        .status((e as { statusCode?: number }).statusCode ?? 401)
        .json({ error: (e as Error).message });
    }
    const members = await pool.query(
      `SELECT * FROM family_members WHERE group_id=$1 AND revoked=false ORDER BY joined_at ASC`,
      [req.params.id],
    );
    if (!members.rowCount) return res.status(404).json({ error: "group not found" });
    const now = Date.now();
    const out = [];
    for (const m of members.rows as MemberRow[]) {
      const deviceId = m.device_id;
      // evidence: newest of (a) voluntary location share, (b) signed check-in
      const share = m.share_location
        ? await pool.query(
            `SELECT lat, lng, shelter_name, ts FROM family_shares WHERE group_id=$1 AND device_id=$2 AND revoked=false ORDER BY ts DESC LIMIT 1`,
            [req.params.id, deviceId],
          )
        : { rowCount: 0, rows: [] as Array<Record<string, unknown>> };
      const checkin = await pool.query(
        `SELECT lat, lng, checked_at FROM checkins WHERE device_id=$1`,
        [deviceId],
      );
      const sosActive = await pool.query(
        `SELECT 1 FROM sos_reports WHERE origin_device=$1 AND status IN ('open','acknowledged','assigned','en_route') AND cancelled_at IS NULL LIMIT 1`,
        [deviceId],
      );

      let status: (typeof FamilySafetyStatusSchema.options)[number] = "unknown";
      let lastLocation: { lat: number; lng: number; ts: number } | null = null;
      let intendedShelter: string | null = null;
      let evidenceAgeMs = Number.MAX_SAFE_INTEGER;

      if ((sosActive.rowCount ?? 0) > 0) {
        status = "requesting_assistance";
      }
      if (share.rowCount) {
        const s = share.rows[0] as {
          lat: number;
          lng: number;
          ts: string | number;
          shelter_name: string;
        };
        const ts = Number(s.ts);
        lastLocation = { lat: Number(s.lat), lng: Number(s.lng), ts };
        intendedShelter = s.shelter_name || null;
        evidenceAgeMs = Math.min(evidenceAgeMs, now - ts);
      }
      if (checkin.rowCount) {
        const c = checkin.rows[0] as { lat: number; lng: number; checked_at: Date };
        const ts = new Date(c.checked_at).getTime();
        if (!lastLocation || ts > lastLocation.ts) {
          lastLocation = { lat: Number(c.lat), lng: Number(c.lng), ts };
        }
        evidenceAgeMs = Math.min(evidenceAgeMs, now - ts);
      }

      if (status !== "requesting_assistance") {
        if (evidenceAgeMs <= FRESH_CHECKIN_MS && evidenceAgeMs !== Number.MAX_SAFE_INTEGER) {
          status = "safe";
        } else if (evidenceAgeMs === Number.MAX_SAFE_INTEGER) {
          status = "awaiting_update";
        } else {
          // evidence exists but is stale — explicitly NOT current safety
          status = "unknown";
        }
      }

      out.push({
        deviceId,
        displayName: m.display_name,
        status,
        lastLocation,
        intendedShelter,
        locationFresh: lastLocation !== null && now - lastLocation.ts <= FRESH_LOCATION_MS,
        evidenceAgeMs: evidenceAgeMs === Number.MAX_SAFE_INTEGER ? null : evidenceAgeMs,
      });
    }
    const group = await pool.query(
      `SELECT name, meeting_point, meeting_lat, meeting_lng FROM family_groups WHERE group_id=$1`,
      [req.params.id],
    );
    const g = group.rows[0] as
      | {
          name: string;
          meeting_point: string;
          meeting_lat: number | null;
          meeting_lng: number | null;
        }
      | undefined;
    res.json({
      groupId: req.params.id,
      name: g?.name ?? "",
      meetingPoint: {
        text: g?.meeting_point ?? "",
        lat: g?.meeting_lat ?? null,
        lng: g?.meeting_lng ?? null,
      },
      members: out,
      note: "Statuses derive from the newest evidence; stale evidence shows unknown, never safety.",
    });
  }),
);

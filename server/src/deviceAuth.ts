import type { Request } from "express";
import { deviceIdFromKey, verifyRecord } from "@beacon/crypto";

/**
 * Shared device-identity authentication for citizen endpoints that have no
 * responder token (family, hazards, volunteers, missing-person photos).
 * The signing key travels in `x-beacon-key`; the signature is the embedded
 * `sig` over the canonical JSON of the signed claim. Identity binding: the
 * derived deviceId is the SHA-256 fingerprint of the signing key, so a
 * claimed id that does not match the key is rejected.
 */
export type VerifiedDevice = { deviceId: string; authorKey: string };

export function authFailure(code: number, msg: string): Error & { statusCode: number } {
  const e = new Error(msg) as Error & { statusCode: number };
  e.statusCode = code;
  return e;
}

export function deviceKeyFromHeaders(req: Request): { pub: Uint8Array; authorKey: string } {
  const keyB64 = String(req.header("x-beacon-key") ?? "");
  if (!keyB64) throw authFailure(401, "device key header required");
  let pub: Uint8Array;
  try {
    pub = new Uint8Array(Buffer.from(keyB64, "base64url"));
  } catch {
    throw authFailure(401, "invalid device key encoding");
  }
  if (pub.length !== 32) throw authFailure(401, "invalid device key length");
  return { pub, authorKey: keyB64 };
}

/** Writes: signature covers the merged {body, ...extra} canonical object. */
export function verifySignedBody(req: Request, extra: object = {}): VerifiedDevice {
  const { pub, authorKey } = deviceKeyFromHeaders(req);
  const merged = { ...((req.body ?? {}) as object), ...extra };
  if (!verifyRecord(merged, pub)) throw authFailure(401, "invalid device signature");
  return { deviceId: deviceIdFromKey(pub), authorKey };
}

/** Reads: signature covers the `claim` object and travels in x-beacon-sig. */
export function verifySignedClaim(req: Request, claim: object): VerifiedDevice {
  const { pub, authorKey } = deviceKeyFromHeaders(req);
  if (!verifyRecord({ ...claim, sig: String(req.header("x-beacon-sig") ?? "") }, pub)) {
    throw authFailure(401, "invalid device signature");
  }
  return { deviceId: deviceIdFromKey(pub), authorKey };
}

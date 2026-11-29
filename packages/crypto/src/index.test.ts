import { describe, expect, it } from "vitest";
import {
  createIdentity,
  deviceIdFromKey,
  identityFromSeed,
  openSealed,
  sealToResponder,
  signEvent,
  signRecord,
  verifyEvent,
  verifyRecord,
} from "./index";

describe("Beacon crypto", () => {
  it("round-trips signing and detects a tampered character", () => {
    const identity = createIdentity();
    const record = { id: "request-1", note: "Need water", deviceId: identity.deviceId };
    const signed = { ...record, sig: signRecord(record, identity.signingPrivateKey) };
    expect(verifyRecord(signed, identity.signingPublicKey)).toBe(true);
    expect(verifyRecord({ ...signed, note: "Need watrr" }, identity.signingPublicKey)).toBe(false);
  });

  it("derives the same identity from the same seed", () => {
    const first = createIdentity();
    const restored = identityFromSeed(first.seed);
    expect(restored.deviceId).toBe(first.deviceId);
    expect(restored.signingPublicKey).toEqual(first.signingPublicKey);
  });

  it("seals for a responder and rejects a wrong responder key", () => {
    const responder = createIdentity();
    const wrongResponder = createIdentity();
    const envelope = sealToResponder('{"blood":"O+"}', responder.encryptionPublicKey);
    expect(
      openSealed(envelope, responder.encryptionPrivateKey, responder.encryptionPublicKey),
    ).toBe('{"blood":"O+"}');
    expect(() =>
      openSealed(envelope, wrongResponder.encryptionPrivateKey, wrongResponder.encryptionPublicKey),
    ).toThrow();
  });

  it("signs event envelopes and detects payload tampering", () => {
    const identity = createIdentity();
    const event = {
      v: 1,
      eventId: "evt-12345678",
      entityId: "sos-123456",
      type: "sos.created",
      payload: { kind: "emergency", lat: 31.25, lng: 75.7 },
      ts: 1760000000000,
      seq: 0,
      prevEventId: null,
    };
    const signed = { ...event, author: { deviceId: identity.deviceId, signingPublicKey: "k" } };
    const sig = signEvent(signed, identity.signingPrivateKey);
    const envelope = { ...signed, sig };
    expect(verifyEvent(envelope, identity.signingPublicKey)).toBe(true);
    // payload tamper
    expect(
      verifyEvent(
        { ...envelope, payload: { kind: "emergency", lat: 32.25, lng: 75.7 } },
        identity.signingPublicKey,
      ),
    ).toBe(false);
    // key swap: signing with a different key must not verify against the original
    const other = createIdentity();
    const forged = { ...signed, sig: signEvent(signed, other.signingPrivateKey) };
    expect(verifyEvent(forged, identity.signingPublicKey)).toBe(false);
  });

  it("binds deviceId to the signing-key fingerprint", () => {
    const identity = createIdentity();
    expect(deviceIdFromKey(identity.signingPublicKey)).toBe(identity.deviceId);
    const other = createIdentity();
    expect(deviceIdFromKey(other.signingPublicKey)).not.toBe(identity.deviceId);
  });
});

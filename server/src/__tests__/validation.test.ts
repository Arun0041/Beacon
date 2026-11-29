import { describe, expect, it } from "vitest";
import {
  CheckinRecordSchema,
  HazardRecordSchema,
  ShelterInputSchema,
  SosRecordSchema,
  SyncEnvelopeSchema,
} from "@beacon/shared";

/** A record shaped exactly like the field app produces. */
const validSos = {
  id: "sos-1",
  kind: "emergency",
  lat: 31.2537,
  lng: 75.7033,
  severity: "critical",
  tags: ["trapped"],
  note: "Need extraction",
  origin: "device-abc",
  status: "open",
  ts: 1_760_000_000_000,
};

describe("SosRecordSchema", () => {
  it("accepts a well-formed record and fills defaults", () => {
    const parsed = SosRecordSchema.parse({ ...validSos, note: undefined, ice: null });
    expect(parsed.note).toBe("");
    expect(parsed.ice).toBeNull();
    expect(parsed.id).toBe("sos-1");
  });

  it("rejects numeric-string coordinates (the old isFinite hole)", () => {
    const result = SosRecordSchema.safeParse({ ...validSos, lat: "31.2537" });
    expect(result.success).toBe(false);
  });

  it("rejects out-of-range coordinates", () => {
    expect(SosRecordSchema.safeParse({ ...validSos, lat: 95 }).success).toBe(false);
    expect(SosRecordSchema.safeParse({ ...validSos, lng: -200 }).success).toBe(false);
  });

  it("rejects unknown severity, kind and status values", () => {
    expect(SosRecordSchema.safeParse({ ...validSos, severity: "urgent" }).success).toBe(false);
    expect(SosRecordSchema.safeParse({ ...validSos, kind: "question" }).success).toBe(false);
    expect(SosRecordSchema.safeParse({ ...validSos, status: "closed" }).success).toBe(false);
  });

  it("rejects oversized payloads and strips unknown keys", () => {
    expect(SosRecordSchema.safeParse({ ...validSos, note: "x".repeat(2001) }).success).toBe(false);
    expect(SosRecordSchema.safeParse({ ...validSos, tags: Array(11).fill("t") }).success).toBe(
      false,
    );
    const parsed = SosRecordSchema.parse({ ...validSos, injected: "evil" });
    expect((parsed as Record<string, unknown>).injected).toBeUndefined();
  });

  it("rejects non-integer or negative timestamps", () => {
    expect(SosRecordSchema.safeParse({ ...validSos, ts: "now" }).success).toBe(false);
    expect(SosRecordSchema.safeParse({ ...validSos, ts: -1 }).success).toBe(false);
  });
});

describe("HazardRecordSchema", () => {
  it("accepts a valid hazard", () => {
    const parsed = HazardRecordSchema.parse({
      id: "haz-1",
      kind: "flood",
      lat: 31.25,
      lng: 75.7,
      origin: "device-abc",
      ts: 1_760_000_000_000,
    });
    expect(parsed.note).toBe("");
  });

  it("rejects kinds outside the whitelist", () => {
    expect(
      HazardRecordSchema.safeParse({
        id: "haz-1",
        kind: "landslide",
        lat: 31.25,
        lng: 75.7,
        ts: 1,
      }).success,
    ).toBe(false);
  });
});

describe("CheckinRecordSchema", () => {
  it("accepts a valid check-in", () => {
    const parsed = CheckinRecordSchema.parse({
      deviceId: "device-abc",
      name: " survivor 7 ",
      lat: 0,
      lng: 0,
      ts: 1_760_000_000_000,
    });
    expect(parsed.deviceId).toBe("device-abc");
  });

  it("rejects missing or oversized fields", () => {
    expect(
      CheckinRecordSchema.safeParse({ deviceId: "", name: "a", lat: 0, lng: 0, ts: 0 }).success,
    ).toBe(false);
    expect(
      CheckinRecordSchema.safeParse({
        deviceId: "d",
        name: "x".repeat(81),
        lat: 0,
        lng: 0,
        ts: 0,
      }).success,
    ).toBe(false);
  });
});

describe("ShelterInputSchema", () => {
  it("accepts a shelter without id (server generates it)", () => {
    const parsed = ShelterInputSchema.parse({
      name: "School shelter",
      capacity: 120,
      lat: 31.25,
      lng: 75.7,
    });
    expect(parsed.contact).toBe("");
    expect(parsed.id).toBeUndefined();
  });

  it("rejects negative capacity and missing name", () => {
    expect(ShelterInputSchema.safeParse({ name: "x", capacity: -1, lat: 0, lng: 0 }).success).toBe(
      false,
    );
    expect(ShelterInputSchema.safeParse({ capacity: 5, lat: 0, lng: 0 }).success).toBe(false);
  });
});

describe("SyncEnvelopeSchema", () => {
  it("accepts a minimal envelope and defaults empty arrays", () => {
    const parsed = SyncEnvelopeSchema.parse({ deviceId: "device-abc" });
    expect(parsed.sos).toEqual([]);
    expect(parsed.hazards).toEqual([]);
    expect(parsed.checkins).toEqual([]);
    expect(parsed.removed).toEqual([]);
  });

  it("requires a bounded deviceId", () => {
    expect(SyncEnvelopeSchema.safeParse({}).success).toBe(false);
    expect(SyncEnvelopeSchema.safeParse({ deviceId: "" }).success).toBe(false);
    expect(SyncEnvelopeSchema.safeParse({ deviceId: "x".repeat(129) }).success).toBe(false);
  });

  it("caps each array at 500 items", () => {
    const envelope = { deviceId: "d", sos: Array.from({ length: 501 }, () => validSos) };
    expect(SyncEnvelopeSchema.safeParse(envelope).success).toBe(false);
    expect(
      SyncEnvelopeSchema.safeParse({
        deviceId: "d",
        sos: Array.from({ length: 500 }, () => validSos),
      }).success,
    ).toBe(true);
  });

  it("rejects non-array fields", () => {
    expect(SyncEnvelopeSchema.safeParse({ deviceId: "d", sos: "not-an-array" }).success).toBe(
      false,
    );
  });

  it("accepts items as unknown — item validation is the server's per-record job", () => {
    const parsed = SyncEnvelopeSchema.parse({
      deviceId: "d",
      sos: [{ whatever: true }],
    });
    expect(parsed.sos).toEqual([{ whatever: true }]);
  });
});

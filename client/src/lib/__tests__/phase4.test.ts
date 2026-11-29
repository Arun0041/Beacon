import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const storage = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  };
});
import { missingKeys } from "../../lib/i18n";
import { parseChatChannel } from "@beacon/shared";
import { POWER_PROFILE, resolvePowerMode } from "@beacon/shared";
import { getManualMode, setManualMode, currentMode } from "../power";

describe("power modes", () => {
  it("resolves manual override before battery state", () => {
    expect(resolvePowerMode("emergency", 95)).toBe("emergency");
    expect(resolvePowerMode("low_power", 95)).toBe("low_power");
    expect(resolvePowerMode("normal", 5)).toBe("normal");
  });

  it("auto-derives low_power at ≤20% battery", () => {
    expect(resolvePowerMode("auto", 15)).toBe("low_power");
    expect(resolvePowerMode("auto", 80)).toBe("normal");
    expect(resolvePowerMode("auto", null)).toBe("normal"); // no battery info → normal
  });

  it("low_power widens intervals; emergency tightens them below normal", () => {
    expect(POWER_PROFILE.low_power.syncMs).toBeGreaterThan(POWER_PROFILE.normal.syncMs);
    expect(POWER_PROFILE.emergency.syncMs).toBeLessThan(POWER_PROFILE.normal.syncMs);
  });

  it("stores and restores manual mode", () => {
    setManualMode("low_power");
    expect(getManualMode()).toBe("low_power");
    expect(currentMode()).toBe("low_power");
    setManualMode("auto");
  });
});

describe("i18n", () => {
  it("has full key parity across en/hi/pa", () => {
    const missing = missingKeys();
    expect(missing.hi).toEqual([]);
    expect(missing.pa).toEqual([]);
  });
});

describe("chat channel grammar", () => {
  it("parses all channel kinds safely", () => {
    const cases: Array<[string, boolean]> = [
      ["general", true],
      ["rescue", true],
      ["announcements", true],
      ["incident:inc-1", true],
      ["team:team-1", true],
      ["family:fam-1", true],
      ["dm:aaa~bbb", true],
      ["no-colon-not-public", false],
      ["unknown:x", false],
    ];
    for (const [ch, expected] of cases) {
      const isPublic = ["general", "rescue", "announcements"].includes(ch);
      const parsed = parseChatChannel(ch);
      expect(parsed !== null || isPublic === false ? parsed !== null : parsed !== null).toBe(
        expected,
      );
      if (expected) expect(parsed).not.toBeNull();
      else expect(parsed).toBeNull();
    }
  });

  it("rejects malformed dm channels", () => {
    expect(parseChatChannel("dm:noseparator")).toBeNull();
    expect(parseChatChannel("dm:")).toBeNull();
  });
});

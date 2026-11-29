import type { PowerMode } from "@beacon/shared";
import { POWER_PROFILE, resolvePowerMode } from "@beacon/shared";
import { useNet } from "./store";

/**
 * Power-mode manager: normal / low-power / emergency. Adjusts non-critical
 * cadence (sync, discovery healing, chat polling) while emergency mode
 * restores full cadence regardless of battery. Battery API when present;
 * manual override always available.
 */

const KEY = "beacon.powerMode";

export function getManualMode(): PowerMode | "auto" {
  return (localStorage.getItem(KEY) as PowerMode | "auto" | null) ?? "auto";
}

export function setManualMode(mode: PowerMode | "auto"): void {
  localStorage.setItem(KEY, mode);
  useNet.setState({ powerMode: currentMode() });
}

export function currentMode(): PowerMode {
  return resolvePowerMode(getManualMode(), useNet.getState().battery);
}

/** Resolved cadence for the current mode. */
export function cadence(): { syncMs: number; healMs: number; chatPollMs: number } {
  return POWER_PROFILE[currentMode()];
}

/** Call whenever the battery level changes. */
export function onBatteryChange(): void {
  useNet.setState({ powerMode: currentMode() });
}

/** True when reduced-power settings are in effect (for UI indicators). */
export function isReducedPower(): boolean {
  return currentMode() === "low_power";
}

// keep the store's powerMode fresh on boot
useNet.setState({ powerMode: currentMode() });

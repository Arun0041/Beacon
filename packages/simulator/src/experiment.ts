/**
 * Reproducible comparative experiments: full mesh vs adaptive partial mesh
 * with prioritized forwarding, across device counts and failure scenarios.
 * Every run is fully determined by (config, seed). Results are written as
 * CSV + JSON + SVG charts + a markdown summary — no invented numbers.
 */
import { BASE_CONFIG, Sim, type RunMetrics, type SimConfig, type TopologyMode } from "./sim.js";

export const DEVICE_COUNTS = [10, 25, 50, 100, 250, 500];
export const SEEDS = [1, 2, 3];

export function scenarioConfig(
  scenario: SimConfig["scenario"],
  devices: number,
  mode: TopologyMode,
  seed: number,
  durationMs = 600_000,
): SimConfig {
  const base: SimConfig = {
    ...BASE_CONFIG,
    devices,
    mode,
    seed,
    scenario,
    durationMs,
    name: `${scenario}-${mode}-${devices}-s${seed}`,
  };
  switch (scenario) {
    case "churn":
      return { ...base, churnIntervalMs: 15_000, churnProbability: 0.5, churnOfflineMs: 45_000 };
    case "partition":
      return {
        ...base,
        partitionGroups: 2,
        partitionAtMs: Math.round(durationMs * 0.25),
        partitionHealMs: Math.round(durationMs * 0.6),
      };
    case "failover":
      return { ...base, gatewayCount: 2, gatewayFailAtMs: Math.round(durationMs * 0.5) };
    default:
      return base;
  }
}

export function runOne(cfg: SimConfig): RunMetrics {
  return new Sim(cfg).run();
}

/** Full comparison matrix. `quick` limits sizes for local smoke runs. */
export function runMatrix(opts?: {
  quick?: boolean;
  outDir?: string;
}): Promise<import("./report.js").ExperimentBundle> {
  const counts = opts?.quick ? [10, 50, 100] : DEVICE_COUNTS;
  const runs: RunMetrics[] = [];
  // comparative plain runs: both topologies × sizes × seeds
  for (const n of counts) {
    for (const mode of ["full", "adaptive"] as const) {
      for (const seed of SEEDS) {
        runs.push(runOne(scenarioConfig("plain", n, mode, seed)));
      }
    }
  }
  // failure-scenario runs at 100 devices, both topologies
  for (const scenario of ["churn", "partition", "failover"] as const) {
    for (const mode of ["full", "adaptive"] as const) {
      for (const seed of SEEDS) {
        runs.push(runOne(scenarioConfig(scenario, 100, mode, seed)));
      }
    }
  }
  return import("./report.js").then((rep) =>
    rep.writeExperiment(opts?.outDir ?? "output", runs, counts),
  );
}

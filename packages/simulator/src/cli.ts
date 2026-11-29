#!/usr/bin/env node
/**
 * CLI: single runs, the full comparison matrix, and the dev-only dashboard.
 *
 *   node dist/cli.js run --devices 100 --mode adaptive --seed 1
 *   node dist/cli.js run --devices 100 --mode full --scenario partition
 *   node dist/cli.js experiment [--quick] [--out output]
 *   node dist/cli.js viz [--input output/results.json] [--out output/dashboard.html]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runMatrix, runOne, scenarioConfig } from "./experiment.js";
import type { Scenario, TopologyMode } from "./sim.js";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const cmd = process.argv[2] ?? "help";

if (cmd === "run") {
  const devices = Number(arg("devices", "50"));
  const mode = (arg("mode", "adaptive") ?? "adaptive") as TopologyMode;
  const scenario = (arg("scenario", "plain") ?? "plain") as Scenario;
  const seed = Number(arg("seed", "1"));
  const duration = Number(arg("duration", "600000"));
  const cfg = scenarioConfig(scenario, devices, mode, seed, duration);
  console.error(`running ${cfg.name} ...`);
  const m = runOne(cfg);
  writeFileSync(
    arg("out", "output/last-run.json")!,
    JSON.stringify({ config: cfg, metrics: m }, null, 2),
  );
  console.log(JSON.stringify(m, null, 2));
} else if (cmd === "experiment") {
  const quick = hasFlag("quick");
  const out = arg("out", "output")!;
  console.error(`running ${quick ? "quick" : "full"} experiment matrix -> ${out}/ ...`);
  runMatrix({ quick, outDir: out }).then((bundle) => {
    console.log(`wrote ${bundle.runs.length} runs, ${bundle.aggregated.length} aggregated rows`);
    console.log(`charts + SUMMARY.md + results.{json,csv} written to ${out}/`);
  });
} else if (cmd === "viz") {
  import("./viz.js").then((viz) => {
    const input = arg("input", "output/results.json")!;
    const outFile = arg("out", "output/dashboard.html")!;
    let experiment = null;
    if (existsSync(input)) experiment = JSON.parse(readFileSync(input, "utf-8"));
    let snapshotPart: {
      config: Record<string, unknown>;
      snapshots: import("./sim.js").Snapshot[];
    } = {
      config: { fieldSize: 900 },
      snapshots: [],
    };
    const lastRun = "output/last-run.json";
    if (existsSync(lastRun)) {
      const lr = JSON.parse(readFileSync(lastRun, "utf-8"));
      snapshotPart = { config: lr.config, snapshots: [] };
    }
    viz.writeDashboard({ snapshot: snapshotPart, experiment, outFile });
    console.log(`dashboard written to ${outFile} (dev only — simulated data)`);
  });
} else {
  console.log(`Beacon mesh simulator (dev only — simulated networking)
usage:
  node dist/cli.js run --devices 100 --mode adaptive|full|ring4 --scenario plain|churn|partition|failover --seed 1 [--duration 600000] [--out output/last-run.json]
  node dist/cli.js experiment [--quick] [--out output]
  node dist/cli.js viz [--input output/results.json] [--out output/dashboard.html]`);
}

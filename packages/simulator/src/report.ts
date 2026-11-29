/**
 * Experiment output writers: results.json (full fidelity), results.csv,
 * SVG charts generated from actual measurements, and a markdown summary.
 * Nothing here fabricates data — every plotted point comes from a run.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunMetrics } from "./sim.js";

export interface ExperimentBundle {
  generatedAt: string;
  note: string;
  runs: RunMetrics[];
  aggregated: Aggregated[];
}

export interface Aggregated {
  devices: number;
  mode: string;
  scenario: string;
  seeds: number;
  sosDeliveryRate: number;
  sosLatencyAvgMs: number | null;
  sosLatencyP95Ms: number | null;
  convergenceAvgMs: number | null;
  coverageAvg: number;
  connectionsTimeAvg: number;
  connectionsPeak: number;
  overheadBytesPerEvent: number;
  duplicatesDropped: number;
  queueDrops: number;
  batteryAvgUsedPct: number;
  batteryMaxUsedPct: number;
  reconnections: number;
  gatewayFailoverMs: number | null;
  partitionRecoveryMs: number | null;
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
function meanOrNull(xs: Array<number | null>): number | null {
  const v = xs.filter((x): x is number => x !== null) as number[];
  return v.length ? Math.round(mean(v)) : null;
}
function r3(x: number): number {
  return Number(x.toFixed(3));
}

export function aggregate(runs: RunMetrics[]): Aggregated[] {
  const key = (r: RunMetrics) => `${r.devices}|${r.mode}|${r.scenario}`;
  const groups = new Map<string, RunMetrics[]>();
  for (const r of runs) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  return [...groups.entries()].map(([k, rs]) => {
    const [devices, mode, scenario] = k.split("|");
    return {
      devices: Number(devices),
      mode,
      scenario,
      seeds: rs.length,
      sosDeliveryRate: r3(mean(rs.map((r) => r.sosDeliveryRate))),
      sosLatencyAvgMs: meanOrNull(rs.map((r) => r.sosLatencyAvgMs)),
      sosLatencyP95Ms: meanOrNull(rs.map((r) => r.sosLatencyP95Ms)),
      convergenceAvgMs: meanOrNull(rs.map((r) => r.convergenceAvgMs)),
      coverageAvg: r3(mean(rs.map((r) => r.coverageAvg))),
      connectionsTimeAvg: Math.round(mean(rs.map((r) => r.connectionsTimeAvg))),
      connectionsPeak: Math.max(...rs.map((r) => r.connectionsPeak)),
      overheadBytesPerEvent: Math.round(mean(rs.map((r) => r.overheadBytesPerEvent))),
      duplicatesDropped: Math.round(mean(rs.map((r) => r.duplicatesDropped))),
      queueDrops: Math.round(mean(rs.map((r) => r.queueDrops))),
      batteryAvgUsedPct: r3(mean(rs.map((r) => r.batteryAvgUsedPct))),
      batteryMaxUsedPct: r3(mean(rs.map((r) => r.batteryMaxUsedPct))),
      reconnections: Math.round(mean(rs.map((r) => r.reconnections))),
      gatewayFailoverMs: meanOrNull(rs.map((r) => r.gatewayFailoverMs)),
      partitionRecoveryMs: meanOrNull(rs.map((r) => r.partitionRecoveryMs)),
    };
  });
}

const CSV_COLUMNS: Array<keyof RunMetrics> = [
  "name",
  "seed",
  "devices",
  "mode",
  "scenario",
  "durationMs",
  "connectionsPeak",
  "connectionsTimeAvg",
  "sosCount",
  "sosDeliveredToServer",
  "sosDeliveryRate",
  "sosLatencyAvgMs",
  "sosLatencyP50Ms",
  "sosLatencyP95Ms",
  "sosLatencyP99Ms",
  "convergenceAvgMs",
  "coverageAvg",
  "coverageMin",
  "framesSent",
  "framesDelivered",
  "bytesSent",
  "bytesDelivered",
  "overheadBytesPerEvent",
  "duplicatesDropped",
  "malformedRejected",
  "queueDrops",
  "batteryAvgUsedPct",
  "batteryMaxUsedPct",
  "lowPowerNodeCount",
  "reconnections",
  "avgReconnectMs",
  "gatewayFailoverMs",
  "partitionRecoveryMs",
  "wallMs",
];

function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(runs: RunMetrics[]): string {
  const head = CSV_COLUMNS.join(",");
  const rows = runs.map((r) => CSV_COLUMNS.map((c) => csvEscape(r[c])).join(","));
  return [head, ...rows].join("\n") + "\n";
}

/* ------------------------- SVG charts ------------------------- */

const COLORS: Record<string, string> = { full: "#dc2626", adaptive: "#2563eb", ring4: "#059669" };

function svgLineChart(
  title: string,
  yLabel: string,
  series: Array<{ label: string; points: Array<[number, number]> }>,
  xLabel = "simulated devices",
): string {
  const W = 720;
  const H = 380;
  const M = { l: 70, r: 20, t: 46, b: 56 };
  const xs = series.flatMap((s) => s.points.map((p) => p[0]));
  const ys = series.flatMap((s) => s.points.map((p) => p[1]));
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const yMax = Math.max(...ys, 0.0001) * 1.12;
  const sx = (x: number) => M.l + ((x - xMin) / Math.max(1, xMax - xMin)) * (W - M.l - M.r);
  const sy = (y: number) => H - M.b - (y / yMax) * (H - M.t - M.b);
  const yTicks = 5;
  const tickLines = Array.from({ length: yTicks + 1 }, (_, i) => {
    const v = (yMax / yTicks) * i;
    return `<line x1="${M.l}" y1="${sy(v).toFixed(1)}" x2="${W - M.r}" y2="${sy(v).toFixed(1)}" stroke="#e5e7eb"/>
<text x="${M.l - 8}" y="${(sy(v) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#475467">${v >= 1000 ? `${Math.round(v / 1000)}k` : Number(v.toFixed(1))}</text>`;
  }).join("");
  const paths = series
    .map((s) => {
      const color = COLORS[s.label] ?? "#6b7280";
      const pts = s.points.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ");
      const dots = s.points
        .map(
          ([x, y]) =>
            `<circle cx="${sx(x).toFixed(1)}" cy="${sy(y).toFixed(1)}" r="3.2" fill="${color}"/>`,
        )
        .join("");
      return `<polyline fill="none" stroke="${color}" stroke-width="2.5" points="${pts}"/>${dots}`;
    })
    .join("");
  const xTickLabels = [...new Set(xs)]
    .map(
      (x) =>
        `<text x="${sx(x).toFixed(1)}" y="${H - M.b + 18}" text-anchor="middle" font-size="11" fill="#475467">${x}</text>`,
    )
    .join("");
  const legend = series
    .map(
      (s, i) =>
        `<g transform="translate(${M.l + i * 150}, 16)"><rect width="12" height="12" rx="3" fill="${COLORS[s.label] ?? "#6b7280"}"/><text x="18" y="11" font-size="12" fill="#101828">${s.label}</text></g>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, sans-serif">
<text x="${M.l}" y="40" font-size="14" font-weight="700" fill="#101828">${title}</text>
${legend}
<text x="${W / 2}" y="${H - 10}" text-anchor="middle" font-size="11" fill="#475467">${xLabel}</text>
<text x="14" y="${H / 2}" text-anchor="middle" font-size="11" fill="#475467" transform="rotate(-90 14 ${H / 2})">${yLabel}</text>
${tickLines}
${paths}
${xTickLabels}
</svg>`;
}

function seriesByDevice(
  aggs: Aggregated[],
  scenario: string,
  pick: (a: Aggregated) => number | null,
): Array<{ label: string; points: Array<[number, number]> }> {
  const modes = [...new Set(aggs.filter((a) => a.scenario === scenario).map((a) => a.mode))];
  return modes.map((mode) => ({
    label: mode,
    points: aggs
      .filter((a) => a.scenario === scenario && a.mode === mode)
      .sort((a, b) => a.devices - b.devices)
      .map((a) => [a.devices, pick(a) ?? 0] as [number, number]),
  }));
}

export function renderCharts(aggs: Aggregated[]): string[] {
  const sLat = seriesByDevice(aggs, "plain", (a) => a.sosLatencyAvgMs);
  const sOverhead = seriesByDevice(aggs, "plain", (a) => a.overheadBytesPerEvent);
  const sBattery = seriesByDevice(aggs, "plain", (a) => a.batteryAvgUsedPct);
  const sConv = seriesByDevice(aggs, "plain", (a) => a.convergenceAvgMs);
  const sConn = seriesByDevice(aggs, "plain", (a) => a.connectionsTimeAvg);
  const sFailover = seriesByDevice(aggs, "failover", (a) => a.gatewayFailoverMs);
  return [
    svgLineChart(
      "SOS latency to server vs fleet size (plain scenario, mean of 3 seeds)",
      "avg latency (ms)",
      sLat,
    ),
    svgLineChart("Mesh overhead per event vs fleet size", "bytes sent per event", sOverhead),
    svgLineChart(
      "Simulated battery use per device vs fleet size (model estimate — not physical measurement)",
      "% of budget used in 10 min",
      sBattery,
    ),
    svgLineChart("Convergence time (all fleet copies of an event) vs fleet size", "ms", sConv),
    svgLineChart("Average concurrent mesh connections vs fleet size", "connections", sConn),
    svgLineChart(
      "Gateway failover duration (primary gateway down at 50%)",
      "ms until next server receipt",
      sFailover,
    ),
  ];
}

/* ------------------------- summary + write ------------------------- */

function fmtRow(cells: Array<string | number | null>): string {
  return `| ${cells.map((c) => (c === null ? "—" : String(c))).join(" | ")} |`;
}

export function renderSummary(aggs: Aggregated[], runs: RunMetrics[]): string {
  const plain = aggs
    .filter((a) => a.scenario === "plain")
    .sort((a, b) => a.devices - b.devices || a.mode.localeCompare(b.mode));
  const lines: string[] = [];
  lines.push("# Mesh simulation experiment summary");
  lines.push("");
  lines.push(
    `Generated from ${runs.length} deterministic runs (seeds 1–3, 10-minute simulated drill each).`,
  );
  lines.push("");
  lines.push(
    "> **Scope notice:** these are *simulator* results — a discrete-event model that reuses Beacon's",
  );
  lines.push(
    "> production mesh policy (peer caps, gateway election, priority queues, TTL/dedup) but models",
  );
  lines.push(
    "> links statistically. They are not WebRTC measurements and not physical-device measurements.",
  );
  lines.push("> Battery figures are relative model estimates, explicitly not physical readings.");
  lines.push("");
  lines.push("## Full mesh vs adaptive partial mesh (plain scenario)");
  lines.push("");
  lines.push(
    "| Devices | Mode | SOS delivery | SOS latency avg | P95 | Convergence | Coverage | Connections avg | Overhead/event | Battery used avg | Battery worst | Duplicates |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const a of plain) {
    lines.push(
      fmtRow([
        a.devices,
        a.mode,
        `${Math.round(a.sosDeliveryRate * 100)}%`,
        a.sosLatencyAvgMs !== null ? `${a.sosLatencyAvgMs} ms` : null,
        a.sosLatencyP95Ms !== null ? `${a.sosLatencyP95Ms} ms` : null,
        a.convergenceAvgMs !== null ? `${a.convergenceAvgMs} ms` : null,
        `${Math.round(a.coverageAvg * 100)}%`,
        a.connectionsTimeAvg,
        `${a.overheadBytesPerEvent} B`,
        `${a.batteryAvgUsedPct}%`,
        `${a.batteryMaxUsedPct}%`,
        a.duplicatesDropped,
      ]),
    );
  }
  lines.push("");
  lines.push("## Failure scenarios (100 devices)");
  lines.push("");
  lines.push(
    "| Scenario | Mode | SOS delivery | Gateway failover | Partition recovery | Reconnections | Duplicates dropped |",
  );
  lines.push("|---|---|---|---|---|---|---|");
  for (const a of aggs
    .filter((x) => x.scenario !== "plain")
    .sort((x, y) => x.scenario.localeCompare(y.scenario) || x.mode.localeCompare(y.mode))) {
    lines.push(
      fmtRow([
        a.scenario,
        a.mode,
        `${Math.round(a.sosDeliveryRate * 100)}%`,
        a.gatewayFailoverMs !== null ? `${a.gatewayFailoverMs} ms` : null,
        a.partitionRecoveryMs !== null ? `${a.partitionRecoveryMs} ms` : null,
        a.reconnections,
        a.duplicatesDropped,
      ]),
    );
  }
  return lines.join("\n") + "\n";
}

export function writeExperiment(
  outDir: string,
  runs: RunMetrics[],
  _counts: number[],
): ExperimentBundle {
  mkdirSync(outDir, { recursive: true });
  const aggs = aggregate(runs);
  const bundle: ExperimentBundle = {
    generatedAt: new Date().toISOString(),
    note: "Simulator results (discrete-event model of Beacon mesh policy). Not WebRTC or physical-device measurements. Battery values are model estimates.",
    runs,
    aggregated: aggs,
  };
  writeFileSync(join(outDir, "results.json"), JSON.stringify(bundle, null, 2));
  writeFileSync(join(outDir, "results.csv"), toCsv(runs));
  const charts = renderCharts(aggs);
  charts.forEach((svg, i) => writeFileSync(join(outDir, `chart-${i + 1}.svg`), svg));
  writeFileSync(join(outDir, "SUMMARY.md"), renderSummary(aggs, runs));
  return bundle;
}

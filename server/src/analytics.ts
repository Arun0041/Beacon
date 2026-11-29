import { pool } from "./db.js";

/**
 * Operational analytics — metrics computed from persisted tables with
 * explicit timestamp semantics. "occurrence" = device time on the report;
 * "server_receipt" = when the portal stored it. The two are never mixed.
 */

export type MetricSeries = {
  metric: string;
  timeBase: "occurrence" | "server_receipt";
  buckets: Array<{ label: string; value: number }>;
  definition: string;
};

export async function emergencyVolume(days = 7): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT date_trunc('day', created_at) AS d, count(*)::int AS n
     FROM sos_reports WHERE created_at > now() - ($1 || ' days')::interval
     GROUP BY d ORDER BY d`,
    [String(days)],
  );
  return {
    metric: "emergency_volume",
    timeBase: "server_receipt",
    buckets: (r.rows as Array<{ d: Date; n: number }>).map((row) => ({
      label: new Date(row.d).toISOString().slice(0, 10),
      value: row.n,
    })),
    definition: "SOS/help reports per day, bucketed by server receipt time (created_at).",
  };
}

export async function criticalIncidents(days = 7): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT date_trunc('day', created_at) AS d, count(*)::int AS n
     FROM sos_reports WHERE severity='critical' AND created_at > now() - ($1 || ' days')::interval
     GROUP BY d ORDER BY d`,
    [String(days)],
  );
  return {
    metric: "critical_incidents",
    timeBase: "server_receipt",
    buckets: (r.rows as Array<{ d: Date; n: number }>).map((row) => ({
      label: new Date(row.d).toISOString().slice(0, 10),
      value: row.n,
    })),
    definition: "Critical-severity reports per day (server receipt time).",
  };
}

export async function acknowledgementRate(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT count(*)::int AS total,
       SUM(CASE WHEN status NOT IN ('open') THEN 1 ELSE 0 END)::int AS acknowledged
     FROM sos_reports WHERE cancelled_at IS NULL`,
  );
  const row = r.rows[0] as { total: number; acknowledged: number };
  const rate = row.total === 0 ? 0 : Math.round((row.acknowledged / row.total) * 100);
  return {
    metric: "acknowledgement_rate",
    timeBase: "server_receipt",
    buckets: [{ label: "overall", value: rate }],
    definition:
      "% of non-cancelled reports whose operational status left 'open' (portal-signed status events).",
  };
}

/** MTTA: SOS created_at → first assigned/acknowledged mission or status change. */
export async function timeToAcknowledgeMs(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT AVG(m.assigned_ms - CAST(EXTRACT(EPOCH FROM s.created_at) * 1000 AS bigint)) AS avg_ms
     FROM sos_reports s
     JOIN (
       SELECT sos_id, MIN(created_at) AS assigned_ms FROM rescue_missions WHERE sos_id IS NOT NULL AND team_id IS NOT NULL GROUP BY sos_id
     ) m ON m.sos_id = s.id
     WHERE s.cancelled_at IS NULL`,
  );
  const avg = Number((r.rows[0] as { avg_ms: number | null }).avg_ms ?? 0);
  return {
    metric: "time_to_acknowledge_ms",
    timeBase: "server_receipt",
    buckets: [{ label: "mean", value: Math.round(avg) }],
    definition:
      "Mean time from report creation (server receipt) to a rescue mission assignment for that report.",
  };
}

export async function timeToResolutionMs(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT AVG(me.resolved_at - CAST(EXTRACT(EPOCH FROM s.created_at) * 1000 AS bigint)) AS avg_ms
     FROM sos_reports s
     JOIN rescue_missions m ON m.sos_id = s.id
     JOIN (
       SELECT mission_id, MAX(ts) AS resolved_at FROM mission_events
       WHERE to_status IN ('completed','unsuccessful')
       GROUP BY mission_id
     ) me ON me.mission_id = m.id
     WHERE s.cancelled_at IS NULL`,
  );
  const avg = Number((r.rows[0] as { avg_ms: number | null }).avg_ms ?? 0);
  return {
    metric: "time_to_resolution_ms",
    timeBase: "server_receipt",
    buckets: [{ label: "mean", value: Math.round(avg) }],
    definition:
      "Mean time from report creation (server receipt) to mission completion (ledger ts).",
  };
}

export async function timeToArrivalMs(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT AVG(me.arrived_at - CAST(EXTRACT(EPOCH FROM s.created_at) * 1000 AS bigint)) AS avg_ms
     FROM sos_reports s
     JOIN rescue_missions m ON m.sos_id = s.id
     JOIN (
       SELECT mission_id, MAX(ts) AS arrived_at FROM mission_events WHERE to_status='arrived'
       GROUP BY mission_id
     ) me ON me.mission_id = m.id
     WHERE s.cancelled_at IS NULL`,
  );
  const avg = Number((r.rows[0] as { avg_ms: number | null }).avg_ms ?? 0);
  return {
    metric: "time_to_arrival_ms",
    timeBase: "server_receipt",
    buckets: [{ label: "mean", value: Math.round(avg) }],
    definition:
      "Mean time from report creation (server receipt) to team arrival (mission ledger 'arrived').",
  };
}

export async function missionCompletionRate(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT count(*)::int AS total,
       SUM(CASE WHEN status IN ('completed','unsuccessful') THEN 1 ELSE 0 END)::int AS closed
     FROM rescue_missions`,
  );
  const row = r.rows[0] as { total: number; closed: number };
  const rate = row.total === 0 ? 0 : Math.round((row.closed / row.total) * 100);
  return {
    metric: "mission_completion_rate",
    timeBase: "server_receipt",
    buckets: [{ label: "overall", value: rate }],
    definition: "% of missions that reached a terminal status (completed or unsuccessful).",
  };
}

export async function shelterOccupancy(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT COALESCE(SUM(occupancy),0)::int AS occ, COALESCE(SUM(capacity),0)::int AS cap FROM shelters`,
  );
  const row = r.rows[0] as { occ: number; cap: number };
  const pct = row.cap === 0 ? 0 : Math.round((row.occ / row.cap) * 100);
  return {
    metric: "shelter_occupancy",
    timeBase: "server_receipt",
    buckets: [{ label: "utilization %", value: pct }],
    definition: "Total shelter occupancy ÷ capacity × 100, from the occupancy event ledger.",
  };
}

export async function resourceShortages(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT category, SUM(quantity)::int AS requested FROM relief_requests
     WHERE status IN ('open','allocated','preparing','dispatched') GROUP BY category`,
  );
  return {
    metric: "resource_shortages",
    timeBase: "server_receipt",
    buckets: (r.rows as Array<{ category: string; requested: number }>).map((row) => ({
      label: row.category,
      value: row.requested,
    })),
    definition: "Open relief-request quantities by category (ledger-derived).",
  };
}

export async function volunteerUtilization(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT (SELECT count(*)::int FROM volunteers WHERE available=true) AS available,
       (SELECT count(*)::int FROM volunteer_tasks WHERE status IN ('assigned','in_progress')) AS assigned`,
  );
  const row = r.rows[0] as { available: number; assigned: number };
  return {
    metric: "volunteer_utilization",
    timeBase: "server_receipt",
    buckets: [
      { label: "available volunteers", value: row.available },
      { label: "assigned tasks", value: row.assigned },
    ],
    definition: "Available registered volunteers vs currently assigned volunteer tasks.",
  };
}

/** Delivery success + sync delay from the sync/event pipeline. */
export async function syncHealth(): Promise<{
  deliveryRate: MetricSeries;
  syncDelay: MetricSeries;
}> {
  const total = await pool.query(`SELECT count(*)::int AS n FROM event_log`);
  const verified = await pool.query(
    `SELECT count(*)::int AS n FROM event_log WHERE verified=true AND legacy=false`,
  );
  const delay = await pool.query(
    `SELECT AVG(ingested_at_epoch - ts)::bigint AS avg_ms FROM (
       SELECT ts, EXTRACT(EPOCH FROM ingested_at) * 1000 AS ingested_at_epoch
       FROM event_log WHERE legacy = false
     ) e WHERE ingested_at_epoch >= ts`,
  );
  const t = Number((total.rows[0] as { n: number }).n);
  const v = Number((verified.rows[0] as { n: number }).n);
  const avgDelay = Number((delay.rows[0] as { avg_ms: number | null }).avg_ms ?? 0);
  return {
    deliveryRate: {
      metric: "network_delivery_rate",
      timeBase: "server_receipt",
      buckets: [{ label: "verified %", value: t === 0 ? 0 : Math.round((v / t) * 100) }],
      definition:
        "% of stored events with verified signatures (non-legacy) — lower means more unverified/legacy traffic.",
    },
    syncDelay: {
      metric: "sync_delay_ms",
      timeBase: "server_receipt",
      buckets: [{ label: "mean ingest delay", value: Math.round(avgDelay) }],
      definition:
        "Mean event device timestamp → portal ingestion delay (ms). Occurrence vs receipt, quantified.",
    },
  };
}

export async function recoveryProgress(): Promise<MetricSeries> {
  const r = await pool.query(
    `SELECT count(*)::int AS total, SUM(CASE WHEN done THEN 1 ELSE 0 END)::int AS done FROM recovery_milestones`,
  );
  const row = r.rows[0] as { total: number; done: number };
  const pct = row.total === 0 ? 0 : Math.round((row.done / row.total) * 100);
  return {
    metric: "recovery_progress",
    timeBase: "server_receipt",
    buckets: [{ label: "milestones done %", value: pct }],
    definition: "Completed recovery milestones ÷ total milestones × 100.",
  };
}

/* ---------------- CSV / PDF writers (dependency-free) ---------------- */

export function seriesToCsv(series: MetricSeries[]): string {
  const lines: string[] = ["metric,time_base,bucket,value,definition"];
  for (const s of series) {
    for (const b of s.buckets) {
      lines.push(
        [
          s.metric,
          s.timeBase,
          b.label.replace(/,/g, ";"),
          String(b.value),
          s.definition.replace(/,/g, ";"),
        ].join(","),
      );
    }
  }
  return lines.join("\n") + "\n";
}

/** Minimal single-page text PDF (no dependencies) — enough for flat reports. */
export function seriesToPdf(series: MetricSeries[], title: string): Uint8Array {
  const lines: string[] = [title, `Generated: ${new Date().toISOString()}`, ""];
  for (const s of series) {
    lines.push(`${s.metric} (${s.timeBase})`);
    lines.push(`  Definition: ${s.definition}`);
    for (const b of s.buckets.slice(0, 24)) {
      lines.push(`    ${b.label}: ${b.value}`);
    }
    lines.push("");
  }
  const textLines = lines.slice(0, 60);
  const escape = (s: string) =>
    s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  let content = "BT /F1 10 Tf 40 760 Td 14 TL\n";
  for (const line of textLines) {
    content += `(${escape(line.slice(0, 110))}) Tj T*\n`;
  }
  content += "ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

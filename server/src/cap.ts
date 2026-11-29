import type { OfficialAlert } from "@beacon/shared";

/**
 * Common Alerting Protocol (CAP 1.2) integration — provider-independent.
 *
 * Import: parse a CAP 1.2 alert XML document (one <alert> with <info> blocks)
 * into Beacon's alert shape. Export: serialize a published Beacon alert to
 * CAP 1.2 XML so downstream CAP consumers can ingest it.
 *
 * Providers: the feed URL is operator-provided configuration (env), default
 * OFF. Beacon never invents endpoints or generates fake official warnings —
 * real Indian sources (NDMA, IMD, the SACHET/CAP platform) are documented in
 * docs/API.md for the operator to wire in. Provider outages are isolated:
 * the importer catches everything and Beacon's local functions continue.
 */

export type CapImportResult =
  | { ok: true; alerts: Array<Omit<OfficialAlert, "status" | "version" | "sig" | "publishedAt">> }
  | { ok: false; error: string };

function textOf(xml: string, tag: string, scope: string): string | null {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(scope);
  if (!m) return null;
  return m[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/** Map CAP severity/urgency/certainty onto Beacon's enums (CAP 1.2 §3.2.x). */
function mapSeverity(capSeverity: string | null): OfficialAlert["severity"] {
  switch ((capSeverity ?? "").toLowerCase()) {
    case "extreme":
      return "extreme";
    case "severe":
      return "severe";
    case "moderate":
      return "moderate";
    default:
      return "minor";
  }
}

function mapUrgency(capUrgency: string | null): OfficialAlert["urgency"] {
  switch ((capUrgency ?? "").toLowerCase()) {
    case "immediate":
      return "immediate";
    case "expected":
      return "expected";
    default:
      return "future";
  }
}

function mapCertainty(capCertainty: string | null): OfficialAlert["certainty"] {
  switch ((capCertainty ?? "").toLowerCase()) {
    case "observed":
      return "observed";
    case "likely":
      return "likely";
    default:
      return "possible";
  }
}

/** Parse circle or polygon geography (CAP 1.2 §3.2.5 area blocks). */
function parseTarget(areaXml: string): OfficialAlert["target"] | null {
  const polygon = textOf(areaXml, "polygon", areaXml);
  const circle = textOf(areaXml, "circle", areaXml);
  if (circle) {
    // "lat,lng radiusKm"
    const [center, radiusKm] = circle.split(/\s+/);
    const [lat, lng] = center.split(",").map(Number);
    const radiusKmNum = Number(radiusKm);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Number.isFinite(radiusKmNum)) {
      return { lat, lng, radiusM: Math.round(radiusKmNum * 1000) };
    }
  }
  if (polygon) {
    const pts = polygon
      .split(/\s+/)
      .map((pair) => pair.split(",").map(Number))
      .filter((p) => p.length === 2 && p.every(Number.isFinite))
      .map(([lat, lng]) => ({ lat, lng }));
    if (pts.length >= 3) {
      // centroid as the target centre; radius covering the polygon
      const lat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
      const lng = pts.reduce((s, p) => s + p.lng, 0) / pts.length;
      const radiusM = Math.max(
        ...pts.map((p: { lat: number; lng: number }) =>
          Math.hypot(
            (p.lat - lat) * 111_320,
            (p.lng - lng) * 111_320 * Math.cos((lat * Math.PI) / 180),
          ),
        ),
      );
      return { lat, lng, radiusM: Math.round(Math.max(50, radiusM)) };
    }
  }
  return null;
}

/** Map a CAP <category> / <event> onto Beacon alert kinds. */
function mapKind(event: string | null, headline: string): OfficialAlert["kind"] {
  const hay = `${event ?? ""} ${headline}`.toLowerCase();
  if (hay.includes("flood")) return "flood_warning";
  if (hay.includes("earthquake") || hay.includes("quake")) return "earthquake_info";
  if (hay.includes("evacuat")) return "evacuation_instruction";
  if (hay.includes("fire")) return "fire_warning";
  if (hay.includes("shelter")) return "shelter_closure";
  if (hay.includes("road") || hay.includes("traffic")) return "dangerous_road";
  if (hay.includes("all clear") || hay.includes("all-clear")) return "all_clear";
  return "severe_weather";
}

export function parseCapAlert(xml: string): CapImportResult {
  try {
    const alertMatch = /<alert[\s\S]*?<\/alert>/i.exec(xml);
    if (!alertMatch) return { ok: false, error: "no <alert> element found" };
    const doc = alertMatch[0];
    const infos = [...doc.matchAll(/<info[\s\S]*?<\/info>/gi)].map((m) => m[0]);
    if (infos.length === 0) return { ok: false, error: "no <info> block found" };

    const identifier = textOf(doc, "identifier", doc) ?? `cap-${Date.now()}`;
    const sender = textOf(doc, "sender", doc) ?? "unknown";
    const alerts = infos.map((info, index) => {
      const headline =
        textOf(info, "headline", info) ?? textOf(doc, "event", doc) ?? "Official alert";
      const description = textOf(info, "description", info) ?? "";
      const instruction = textOf(info, "instruction", info) ?? "";
      const target = parseTarget(info) ?? { lat: 0, lng: 0, radiusM: 50_000 };
      const expires = textOf(info, "expires", info);
      return {
        alertId: `cap-${identifier}-${index}`,
        kind: mapKind(textOf(doc, "event", doc), headline),
        title: headline.slice(0, 160),
        instructions: `${description}\n\n${instruction}`.trim().slice(0, 2000),
        severity: mapSeverity(textOf(info, "severity", info)),
        urgency: mapUrgency(textOf(info, "urgency", info)),
        certainty: mapCertainty(textOf(info, "certainty", info)),
        target,
        authority: sender.slice(0, 160),
        incidentId: null,
        language: (textOf(info, "language", info) ?? "en").slice(0, 16),
        expiresAt: expires ? Date.parse(expires) || null : null,
      };
    });
    return { ok: true, alerts };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "CAP parse failure" };
  }
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Export a published Beacon alert as CAP 1.2 XML. */
export function alertToCap(alert: OfficialAlert): string {
  const sent = new Date(alert.publishedAt ?? Date.now()).toISOString();
  const radiusKm = (alert.target.radiusM / 1000).toFixed(1);
  return `<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>${xmlEscape(alert.alertId)}</identifier>
  <sender>${xmlEscape(alert.authority)}</sender>
  <sent>${sent}</sent>
  <status>Actual</status>
  <msgType>Alert</msgType>
  <scope>Public</scope>
  <info>
    <language>${xmlEscape(alert.language)}</language>
    <category>Met</category>
    <event>${xmlEscape(alert.kind)}</event>
    <urgency>${xmlEscape(alert.urgency)}</urgency>
    <severity>${xmlEscape(alert.severity)}</severity>
    <certainty>${xmlEscape(alert.certainty)}</certainty>
    <headline>${xmlEscape(alert.title)}</headline>
    <description>${xmlEscape(alert.instructions)}</description>
    <area>
      <areaDesc>${xmlEscape(alert.authority)}</areaDesc>
      <circle>${alert.target.lat.toFixed(5)},${alert.target.lng.toFixed(5)} ${radiusKm}</circle>
    </area>
  </info>
</alert>`;
}

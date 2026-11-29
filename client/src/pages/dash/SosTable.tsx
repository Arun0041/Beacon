import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { openSealedIce } from "../../lib/responderKeys";
import { useNet } from "../../lib/store";
import { fmtAgo, fmtCoord } from "../../lib/geo";
import {
  SEVERITIES,
  STATUS_V2_LABELS,
  DELIVERY_LABELS,
  type RequestKind,
  type Severity,
  type SosRecord,
  type SosStatusV2,
  type IceCard,
} from "../../lib/types";

const OPERATIONAL_STATUSES = [
  "open",
  "acknowledged",
  "assigned",
  "en_route",
  "arrived",
  "resolved",
] as const;
const DELIVERY_ORDER = [
  "saved_locally",
  "shared_with_peers",
  "received_by_server",
  "acknowledged_by_responder",
] as const;

const severityDark: Record<Severity, string> = {
  critical: "#ef4444",
  high: "#f59e0b",
  medium: "#60a5fa",
  low: "#9aa1ad",
};

function statusAccent(s: string): string {
  switch (s) {
    case "open":
      return "#ef4444";
    case "acknowledged":
    case "assigned":
      return "#f59e0b";
    case "dispatched":
    case "en_route":
      return "#60a5fa";
    case "rescued":
    case "arrived":
    case "resolved":
      return "#34d399";
    default:
      return "#9aa1ad";
  }
}

type KindFilter = "all" | RequestKind;

const KIND_TABS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "emergency", label: "Emergencies" },
  { id: "help", label: "Help" },
];

/** Evidence-based delivery dots: Saved → Shared → Server → Responded. */
function DeliveryDots({ eventId }: { eventId?: string }) {
  const state = useNet((s) => (eventId ? s.delivery[eventId] : undefined)) ?? "saved_locally";
  const idx = DELIVERY_ORDER.indexOf(state as never);
  return (
    <span className="flex items-center gap-1" title={"Delivery: " + DELIVERY_LABELS[state]}>
      {DELIVERY_ORDER.map((step, i) => (
        <span
          key={step}
          className={`h-1.5 w-5 rounded-full ${i <= idx ? "bg-dgreen" : "bg-dline"}`}
        />
      ))}
    </span>
  );
}

export default function SosTable() {
  const liveTick = useNet((s) => s.liveTick);
  const [rows, setRows] = useState<SosRecord[]>([]);
  const [kind, setKind] = useState<KindFilter>("all");
  const [status, setStatus] = useState<SosStatusV2 | "all">("all");
  const [severity, setSeverity] = useState<Severity | "all">("all");
  const [iceView, setIceView] = useState<{ id: string; card: IceCard | null } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRows(await api.sos());
      useNet.setState({ serverOnline: true });
    } catch {
      useNet.setState({ serverOnline: false });
    }
  }, []);

  useEffect(() => {
    void refresh();
    const iv = setInterval(() => void refresh(), 10000);
    return () => clearInterval(iv);
  }, [refresh, liveTick]);

  const filtered = rows.filter(
    (r) =>
      (kind === "all" || r.kind === kind) &&
      (status === "all" || r.status === status) &&
      (severity === "all" || r.severity === severity),
  );

  async function changeStatus(id: string, s: SosStatusV2) {
    try {
      await api.setStatus(id, s);
      setRows((rs) => rs.map((r) => (r.id === id ? { ...r, status: s } : r)));
    } catch {
      void refresh();
    }
  }

  /** Open the sealed medical card locally — never via the server. */
  async function openIce(record: SosRecord) {
    const res = await api.entityEvents(record.id);
    const created = res.events.find((e) => e.type === "sos.created");
    const card = await openSealedIce(created?.payload.iceSealed as never);
    setIceView({ id: record.id, card });
  }

  return (
    <div className="mx-auto max-w-[1360px] px-4 py-5 sm:px-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[18px] font-semibold tracking-tight text-dink">Requests</h1>
        <span className="text-[12px] text-dink3">
          {filtered.length} of {rows.length}
        </span>

        {/* kind tabs */}
        <div className="ml-2 flex rounded-lg border border-dline p-0.5">
          {KIND_TABS.map((t) => (
            <button
              key={t.id}
              className={`rounded-md px-3 py-1 text-[12.5px] font-medium transition-colors ${
                kind === t.id ? "bg-dpanel2 text-dink" : "text-dink2 hover:text-dink"
              }`}
              onClick={() => setKind(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {(["all", ...OPERATIONAL_STATUSES] as const).map((s) => (
            <button
              key={s}
              className={`rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                status === s
                  ? "border-dred/60 bg-dredbg text-dred"
                  : "border-dline text-dink2 hover:text-dink"
              }`}
              onClick={() => setStatus(s)}
            >
              {s === "all" ? "All" : STATUS_V2_LABELS[s]}
            </button>
          ))}
          <select
            className="cmd-input"
            value={severity}
            onChange={(e) => setSeverity(e.target.value as Severity | "all")}
          >
            <option value="all">All severities</option>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl border border-dline bg-dpanel">
        <table className="w-full min-w-[920px] text-left text-[13px]">
          <thead>
            <tr className="border-b border-dline">
              {[
                "Time",
                "Kind",
                "Severity",
                "Note",
                "Needs",
                "Location",
                "Origin",
                "Delivery",
                "Status",
                "Trust",
              ].map((h) => (
                <th key={h} className="px-4 py-3 text-[12px] font-normal text-dink3">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 && (
              <tr>
                <td colSpan={10} className="px-4 py-10 text-center text-dink2">
                  No requests match this filter.
                </td>
              </tr>
            )}
            {filtered.map((r) => (
              <tr key={r.id} className="border-b border-dline/60 last:border-0 hover:bg-dpanel2/50">
                <td className="num whitespace-nowrap px-4 py-3 text-[12px] text-dink2">
                  {new Date(r.ts).toLocaleTimeString([], { hour12: false })}
                  <div className="text-[10.5px] text-dink3">{fmtAgo(r.ts)}</div>
                </td>
                <td className="px-4 py-3">
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${
                      r.kind === "help"
                        ? "border-damber/50 bg-damber/10 text-damber"
                        : "border-dred/50 bg-dredbg text-dred"
                    }`}
                  >
                    {r.kind === "help" ? "HELP" : "SOS"}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="dot" style={{ background: severityDark[r.severity] }} />
                    <span className="text-[12.5px] text-dink2">{r.severity}</span>
                  </div>
                </td>
                <td className="max-w-[230px] px-4 py-3">
                  <div className="truncate text-dink">{r.note || "—"}</div>
                </td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-1">
                    {canDo("ice.open") && (
                      <button
                        className="rounded border border-dred/50 bg-dredbg px-1.5 py-0.5 text-[10px] font-medium text-dred transition-colors hover:border-dred"
                        title="Open sealed medical card locally"
                        onClick={() => void openIce(r)}
                      >
                        ICE (sealed)
                      </button>
                    )}
                    {r.tags.length === 0 && !r.ice && !canDo("ice.open") && (
                      <span className="text-dink3">—</span>
                    )}
                    {r.tags.map((t) => (
                      <span
                        key={t}
                        className="rounded border border-dline px-1.5 py-0.5 text-[10.5px] text-dink2"
                      >
                        {t}
                      </span>
                    ))}
                  </div>
                </td>
                <td className="num whitespace-nowrap px-4 py-3 text-[12px] text-dink2">
                  {fmtCoord(r.lat)}, {fmtCoord(r.lng)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-[12.5px] text-dink2">{r.origin}</td>
                <td className="px-4 py-3">
                  <DeliveryDots eventId={(r as unknown as { eventId?: string }).eventId} />
                </td>
                <td className="px-4 py-3">
                  {canDo("sos.triage") ? (
                    <select
                      className="cmd-input border-l-[3px]"
                      style={{ borderLeftColor: statusAccent(r.status) }}
                      value={r.status}
                      onChange={(e) => void changeStatus(r.id, e.target.value as SosStatusV2)}
                    >
                      {[...OPERATIONAL_STATUSES, "dispatched", "rescued"].map((s) => (
                        <option key={s} value={s}>
                          {STATUS_V2_LABELS[s]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-[12.5px] text-dink2">
                      {STATUS_V2_LABELS[r.status] ?? r.status}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3">
                  {r.verified ? (
                    <span
                      className="rounded border border-dgreen/40 bg-dgreenbg px-1.5 py-0.5 text-[10px] font-medium text-dgreen"
                      title="Signature verified"
                    >
                      signed
                    </span>
                  ) : (
                    <span
                      className="rounded border border-damber/40 bg-damber/10 px-1.5 py-0.5 text-[10px] font-medium text-damber"
                      title="Legacy or unverified record"
                    >
                      unverified
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* opened sealed medical card — decrypted locally, never via the server */}
      {iceView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-label="Medical card"
          onClick={() => setIceView(null)}
        >
          <div
            className="max-h-[88dvh] w-full max-w-[420px] overflow-y-auto rounded-2xl border border-dline bg-dpanel p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-dink">
                Medical card (decrypted locally)
              </h2>
              <button
                className="text-dink2 hover:text-dink"
                onClick={() => setIceView(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <p className="mt-1 font-mono text-[11px] text-dink3">entity {iceView.id}</p>
            {iceView.card ? (
              <dl className="mt-3 space-y-1.5 text-[13px]">
                <div>
                  <dt className="inline text-dink3">Blood: </dt>
                  <dd className="inline text-dink">{iceView.card.blood}</dd>
                </div>
                <div>
                  <dt className="inline text-dink3">Allergies: </dt>
                  <dd className="inline text-dink">{iceView.card.allergies || "—"}</dd>
                </div>
                <div>
                  <dt className="inline text-dink3">Conditions: </dt>
                  <dd className="inline text-dink">{iceView.card.conditions || "—"}</dd>
                </div>
                <div>
                  <dt className="inline text-dink3">Contact: </dt>
                  <dd className="inline text-dink">
                    {iceView.card.contact} {iceView.card.phone}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="mt-3 text-[13px] text-damber">
                No envelope opened with your key — you may not be a sealed recipient. Register your
                encryption key (medical responder) to receive new seals.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

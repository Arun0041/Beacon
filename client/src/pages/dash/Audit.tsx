import { useCallback, useEffect, useState } from "react";
import { ScrollText } from "lucide-react";
import { getAccessToken } from "../../lib/auth";

type AuditEntry = {
  id: number;
  actorType: string;
  actorId: string;
  action: string;
  target: string;
  meta: Record<string, unknown>;
  requestId: string | null;
  ts: number;
};

/** Audit trail — who changed what, when, under which request id (admin). */
export default function Audit() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/audit?limit=150", {
        headers: { Authorization: `Bearer ${getAccessToken() ?? ""}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { entries: AuditEntry[] };
      setEntries(body.entries);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load audit log");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 20000);
    return () => clearInterval(t);
  }, [refresh]);

  return (
    <div className="mx-auto max-w-[880px] p-6">
      <div className="flex items-center gap-2.5">
        <ScrollText size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Audit trail</h1>
      </div>
      <p className="mt-1 text-[12.5px] text-dink2">
        Logins, triage changes, incident actions, key registrations and sync anomalies.
      </p>

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {loading ? (
        <p className="mt-6 text-[13px] text-dink2">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="mt-6 text-[13px] text-dink2">No audit entries yet.</p>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-xl border border-dline">
          <table className="w-full min-w-[640px] text-left text-[12.5px]">
            <thead className="bg-dpanel2 text-dink2">
              <tr>
                <th className="px-3 py-2 font-medium">When</th>
                <th className="px-3 py-2 font-medium">Actor</th>
                <th className="px-3 py-2 font-medium">Action</th>
                <th className="px-3 py-2 font-medium">Target</th>
                <th className="px-3 py-2 font-medium">Request</th>
              </tr>
            </thead>
            <tbody className="bg-dpanel text-dink2">
              {entries.map((e) => (
                <tr key={e.id} className="border-t border-dline">
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11.5px]">
                    {new Date(e.ts).toLocaleTimeString([], { hour12: false })}
                  </td>
                  <td className="px-3 py-2">
                    <span className="text-dink3">
                      {e.actorType === "responder" ? "user" : e.actorType}
                    </span>{" "}
                    <span className="font-mono text-[11px]">{e.actorId.slice(0, 12)}</span>
                  </td>
                  <td className="px-3 py-2 font-medium text-dink">{e.action}</td>
                  <td className="px-3 py-2 font-mono text-[11px]">{e.target || "—"}</td>
                  <td className="px-3 py-2 font-mono text-[10.5px] text-dink3">
                    {e.requestId?.slice(0, 8) ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

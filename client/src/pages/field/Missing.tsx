import { useCallback, useEffect, useState } from "react";
import { Loader2, Search, ShieldAlert } from "lucide-react";
import { api } from "../../lib/api";
import { getDeviceId, useNet } from "../../lib/store";
import { toast } from "../../lib/toast";
import { getLocation } from "../../lib/geo";

type MissingCase = {
  caseId: string;
  personName: string;
  approximateAge: number | null;
  description: string;
  state: string;
  vulnerable: boolean;
  hasPhoto: boolean;
  reporterDeviceId: string;
};

const STATE_LABEL: Record<string, string> = {
  reported: "Reported",
  under_review: "Under review",
  verified: "Verified missing",
  potential_match: "Potential match",
  contacted: "Contacted",
  reunited: "Reunited",
  closed: "Closed",
  withdrawn: "Withdrawn",
};

/** Missing-person reporting for citizens; responder review lives in the console. */
export default function Missing() {
  const liveTick = useNet((s) => s.liveTick);
  const [cases, setCases] = useState<MissingCase[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    personName: "",
    approximateAge: "",
    description: "",
    requirements: "",
    vulnerable: false,
  });

  const refresh = useCallback(async () => {
    try {
      setCases((await api.missingCases()) as MissingCase[]);
    } catch {
      /* offline — keep last known list */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 20000);
    return () => clearInterval(t);
  }, [refresh, liveTick]);

  const submit = async () => {
    if (busy || !form.personName.trim()) return;
    setBusy(true);
    try {
      const loc = await getLocation(2500);
      await api.createMissingCase({
        personName: form.personName.trim(),
        approximateAge: form.approximateAge ? Number(form.approximateAge) : null,
        description: form.description.trim(),
        assistanceRequirements: form.requirements.trim(),
        vulnerable: form.vulnerable,
        lastSeenLat: loc?.lat ?? null,
        lastSeenLng: loc?.lng ?? null,
        lastSeenTime: loc ? Date.now() : null,
        reporterDeviceId: getDeviceId(),
      });
      toast("Case reported", "Responders will review. You can add sightings later.", "ok");
      setForm({
        personName: "",
        approximateAge: "",
        description: "",
        requirements: "",
        vulnerable: false,
      });
      setShowForm(false);
      await refresh();
    } catch {
      toast("Not saved", "Save failed — check your connection and try again.", "error");
    } finally {
      setBusy(false);
    }
  };

  const myCases = cases.filter((c) => c.reporterDeviceId === getDeviceId());

  return (
    <div className="flex-1 overflow-y-auto pb-24">
      <div className="mx-auto max-w-[520px] space-y-3 p-4">
        <div className="flex items-center gap-2">
          <ShieldAlert size={17} className="text-red" />
          <h1 className="text-[15px] font-semibold text-ink">Missing persons</h1>
          <button
            className="btn btn-primary ml-auto text-[12.5px]"
            onClick={() => setShowForm((v) => !v)}
          >
            Report case
          </button>
        </div>
        <p className="text-[12px] leading-relaxed text-ink2">
          Cases are reviewed by authorized responders. Details of vulnerable persons are restricted.
          No facial recognition — matching is human-verified.
        </p>

        {showForm && (
          <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
            <input
              className="input"
              placeholder="Person's name"
              value={form.personName}
              maxLength={80}
              onChange={(e) => setForm({ ...form, personName: e.target.value })}
            />
            <div className="flex gap-2">
              <input
                className="input w-24"
                placeholder="Age (approx.)"
                inputMode="numeric"
                value={form.approximateAge}
                onChange={(e) =>
                  setForm({ ...form, approximateAge: e.target.value.replace(/\D/g, "") })
                }
              />
              <label className="flex items-center gap-1.5 text-[12px] text-ink2">
                <input
                  type="checkbox"
                  checked={form.vulnerable}
                  onChange={(e) => setForm({ ...form, vulnerable: e.target.checked })}
                />
                Child / vulnerable
              </label>
            </div>
            <textarea
              className="input min-h-[60px] resize-none"
              placeholder="Appearance, clothing, circumstances (what responders should know)"
              value={form.description}
              maxLength={1000}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
            <input
              className="input"
              placeholder="Assistance requirements (medication, mobility…)"
              value={form.requirements}
              maxLength={200}
              onChange={(e) => setForm({ ...form, requirements: e.target.value })}
            />
            <button
              className="btn btn-primary w-full"
              disabled={busy || !form.personName.trim()}
              onClick={() => void submit()}
            >
              {busy ? <Loader2 size={14} className="mr-1.5 inline animate-spin" /> : null} Submit
              case for review
            </button>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 text-[13px] text-ink2">
            <Loader2 size={15} className="animate-spin" /> Loading cases…
          </div>
        ) : cases.length === 0 ? (
          <p className="text-[12.5px] text-ink3">No open cases.</p>
        ) : (
          <div className="space-y-2">
            {cases.map((c) => (
              <div key={c.caseId} className="rounded-xl border border-line bg-surface p-3">
                <div className="flex items-center gap-2">
                  <span className="text-[13.5px] font-medium text-ink">
                    {c.personName}
                    {c.approximateAge !== null ? `, ~${c.approximateAge}` : ""}
                  </span>
                  <span className="rounded-full border border-line bg-surface2 px-2 py-0.5 text-[10.5px] font-semibold text-ink2">
                    {STATE_LABEL[c.state] ?? c.state}
                  </span>
                  {c.vulnerable && (
                    <span className="rounded-full border border-redline bg-redbg px-2 py-0.5 text-[10.5px] font-semibold text-red">
                      restricted
                    </span>
                  )}
                  {myCases.some((m) => m.caseId === c.caseId) && (
                    <span className="ml-auto text-[10.5px] text-ink3">your report</span>
                  )}
                </div>
                {c.description && <p className="mt-1 text-[12px] text-ink2">{c.description}</p>}
                <SightingRow caseId={c.caseId} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function SightingRow({ caseId }: { caseId: string }) {
  const [busy, setBusy] = useState(false);
  // Sightings are geo-evidence: never recorded without a real GPS fix.
  const [loc, setLoc] = useState<{ lat: number; lng: number } | null>(null);
  const [fixFailed, setFixFailed] = useState(false);

  const acquireFix = useCallback(() => {
    setFixFailed(false);
    void getLocation(2500).then((fix) => {
      if (fix) {
        setLoc(fix);
      } else {
        setFixFailed(true);
        toast(
          "No GPS fix",
          "Sightings need a position — grant location access and retry.",
          "error",
        );
      }
    });
  }, []);

  useEffect(() => {
    acquireFix();
  }, [acquireFix]);

  const report = async () => {
    if (busy || !loc) return;
    setBusy(true);
    try {
      await api.reportSighting({
        caseId,
        lat: loc.lat,
        lng: loc.lng,
        seenAt: Date.now(),
        description: "",
        reportedBy: getDeviceId(),
      });
      toast("Sighting reported", "Responders will review the sighting.", "ok");
    } catch {
      toast("Not saved", "Save failed — check your connection and try again.", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      className="mt-1.5 text-[11.5px] font-medium text-blue disabled:opacity-50"
      disabled={busy || (!loc && !fixFailed)}
      onClick={() => (loc ? void report() : acquireFix())}
    >
      {busy ? (
        <Loader2 size={12} className="mr-1 inline animate-spin" />
      ) : (
        <Search size={12} className="mr-1 inline" />
      )}{" "}
      {loc
        ? "I saw this person — report sighting"
        : fixFailed
          ? "Retry GPS fix"
          : "Waiting for GPS fix…"}
    </button>
  );
}

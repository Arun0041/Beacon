import { useCallback, useEffect, useState } from "react";
import { MapPin, Plus, Users } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";
import { CENTRE } from "../../lib/config";
import { fmtCoord } from "../../lib/geo";
import { toast } from "../../lib/toast";

type ShelterOpsRow = {
  id: string;
  name: string;
  capacity: number;
  occupancy: number;
  available: number;
  operationalStatus: string;
  contact: string;
  incidentId: string | null;
  lat: number;
  lng: number;
  updatedAt: number | null;
  stale: boolean;
  capacityWarning: boolean;
};

const STATUS_STYLE: Record<string, string> = {
  open: "border-dgreen/40 bg-dgreenbg text-dgreen",
  full: "border-damber/40 bg-damber/10 text-damber",
  closing: "border-damber/40 bg-damber/10 text-damber",
  closed: "border-dred/40 bg-dredbg text-dred",
};

/** Shelter registry + operations: occupancy check-in/out, status, warnings. */
export default function Shelters() {
  const liveTick = useNet((s) => s.liveTick);
  const [rows, setRows] = useState<ShelterOpsRow[]>([]);
  const [form, setForm] = useState({
    name: "",
    capacity: "",
    lat: String(CENTRE[0]),
    lng: String(CENTRE[1]),
    contact: "",
  });
  const [busy, setBusy] = useState(false);
  const [txBusy, setTxBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      let opsRows: ShelterOpsRow[] = [];
      try {
        opsRows = (await api.shelterOps()) as ShelterOpsRow[];
      } catch {
        const plain = (await api.shelters()) as Array<Record<string, unknown>>;
        opsRows = plain.map((s) => ({
          id: String(s.id),
          name: String(s.name),
          capacity: Number(s.capacity),
          occupancy: 0,
          available: Number(s.capacity),
          operationalStatus: "open",
          contact: String(s.contact ?? ""),
          incidentId: null,
          lat: Number(s.lat),
          lng: Number(s.lng),
          updatedAt: null,
          stale: true,
          capacityWarning: false,
        }));
      }
      setRows(opsRows);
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

  async function add() {
    if (!form.name.trim() || !isFinite(Number(form.lat)) || !isFinite(Number(form.lng))) return;
    setBusy(true);
    try {
      await api.addShelter({
        name: form.name.trim(),
        capacity: Number(form.capacity) || 0,
        lat: Number(form.lat),
        lng: Number(form.lng),
        contact: form.contact.trim(),
      });
      toast("Shelter registered", "Reaches every phone at the next mule sync.", "ok");
      setForm({
        name: "",
        capacity: "",
        lat: String(CENTRE[0]),
        lng: String(CENTRE[1]),
        contact: "",
      });
      void refresh();
    } catch {
      toast("Could not register shelter", "Check the fields and try again.", "error");
    } finally {
      setBusy(false);
    }
  }

  const occupancyEvent = async (
    s: ShelterOpsRow,
    kind: "check_in" | "check_out" | "status_change",
    extra?: Record<string, unknown>,
  ) => {
    setTxBusy(s.id);
    try {
      const res = await api.shelterEvent(s.id, { kind, actor: getActorId(), ...extra });
      if (res.capacityWarning && !res.clamped) {
        toast(
          "Capacity warning",
          `${s.name} is at ≥90% occupancy (${res.occupancy}/${s.capacity}).`,
          "info",
        );
      }
      if (res.clamped) {
        toast(
          "Occupancy clamped",
          "Requested count exceeded capacity bounds — value clamped.",
          "error",
        );
      }
      await refresh();
    } catch {
      toast("Not saved", "Save failed — check your connection and try again.", "error");
    } finally {
      setTxBusy(null);
    }
  };

  const totalCapacity = rows.reduce((n, r) => n + r.capacity, 0);
  const totalOccupancy = rows.reduce((n, r) => n + r.occupancy, 0);

  return (
    <div className="mx-auto max-w-[1360px] px-4 py-5 sm:px-6">
      <div className="flex items-center gap-3">
        <h1 className="text-[18px] font-semibold tracking-tight text-dink">Shelters</h1>
        <span className="text-[12px] text-dink3">
          {rows.length} sites · {totalOccupancy}/{totalCapacity} occupied
        </span>
      </div>
      <p className="mt-1 text-[13px] text-dink2">
        Registered shelters propagate to every phone. Occupancy is counted, never named.
      </p>

      <div className="mt-4 grid gap-4 xl:grid-cols-[1fr_340px]">
        <div className="overflow-hidden rounded-xl border border-dline bg-dpanel">
          <div className="flex items-center gap-2 border-b border-dline px-4 py-2.5">
            <Users size={14} className="text-dgreen" />
            <span className="text-[13px] font-medium text-dink">Registered sites</span>
          </div>
          <div className="divide-y divide-dline">
            {rows.length === 0 ? (
              <div className="p-6 text-center text-[13px] text-dink2">
                No shelters yet — register the first site.
              </div>
            ) : (
              rows.map((s) => (
                <div key={s.id} className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <span className="mk-shelter flex-none">+</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-medium text-dink">
                          {s.name}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${STATUS_STYLE[s.operationalStatus] ?? "border-dline text-dink2"}`}
                        >
                          {s.operationalStatus}
                        </span>
                        {s.capacityWarning && (
                          <span className="rounded border border-damber/40 bg-damber/10 px-1.5 py-0.5 text-[10px] font-semibold text-damber">
                            ≥90% full
                          </span>
                        )}
                        {s.stale && (
                          <span
                            className="text-[10px] text-dink3"
                            title="No occupancy update in 30 minutes"
                          >
                            stale data
                          </span>
                        )}
                      </div>
                      <div className="num mt-0.5 text-[11px] text-dink3">
                        {fmtCoord(s.lat)}, {fmtCoord(s.lng)}
                        {s.contact ? ` · ${s.contact}` : ""}
                      </div>
                    </div>
                    <span className="num flex-none text-[13px] font-medium text-dink">
                      {s.occupancy}/{s.capacity}{" "}
                      <span className="text-[11px] font-normal text-dink3">occupied</span>
                    </span>
                  </div>
                  {canDo("shelter.write") && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dgreen disabled:opacity-50"
                        disabled={txBusy === s.id || s.occupancy >= s.capacity}
                        onClick={() => void occupancyEvent(s, "check_in")}
                      >
                        Check-in +1
                      </button>
                      <button
                        className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dink disabled:opacity-50"
                        disabled={txBusy === s.id || s.occupancy <= 0}
                        onClick={() => void occupancyEvent(s, "check_out")}
                      >
                        Check-out −1
                      </button>
                      {s.operationalStatus !== "closed" ? (
                        <button
                          className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dred disabled:opacity-50"
                          disabled={txBusy === s.id}
                          onClick={() =>
                            void occupancyEvent(s, "status_change", { operationalStatus: "closed" })
                          }
                        >
                          Close shelter
                        </button>
                      ) : (
                        <button
                          className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dgreen disabled:opacity-50"
                          disabled={txBusy === s.id}
                          onClick={() =>
                            void occupancyEvent(s, "status_change", { operationalStatus: "open" })
                          }
                        >
                          Reopen
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-dline bg-dpanel">
          <div className="flex items-center gap-2 border-b border-dline px-4 py-2.5">
            <Plus size={14} className="text-dgreen" />
            <span className="text-[13px] font-medium text-dink">Register a shelter</span>
          </div>
          <div className="space-y-3 p-4">
            <label className="block">
              <span className="mb-1.5 block text-[12px] text-dink2">Name</span>
              <input
                className="cmd-input w-full"
                placeholder="e.g. Government School, Model Town"
                value={form.name}
                maxLength={80}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1.5 block text-[12px] text-dink2">Capacity</span>
                <input
                  className="cmd-input num w-full"
                  placeholder="200"
                  inputMode="numeric"
                  value={form.capacity}
                  onChange={(e) =>
                    setForm({ ...form, capacity: e.target.value.replace(/\D/g, "") })
                  }
                />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12px] text-dink2">Contact</span>
                <input
                  className="cmd-input w-full"
                  placeholder="desk / phone"
                  value={form.contact}
                  maxLength={40}
                  onChange={(e) => setForm({ ...form, contact: e.target.value })}
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1.5 block text-[12px] text-dink2">Latitude</span>
                <input
                  className="cmd-input num w-full"
                  value={form.lat}
                  onChange={(e) => setForm({ ...form, lat: e.target.value })}
                />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12px] text-dink2">Longitude</span>
                <input
                  className="cmd-input num w-full"
                  value={form.lng}
                  onChange={(e) => setForm({ ...form, lng: e.target.value })}
                />
              </label>
            </div>
            <button
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-dgreen/50 bg-dgreenbg px-3 py-2 text-[12.5px] font-semibold text-dgreen transition-colors hover:brightness-125"
              disabled={busy || !form.name.trim() || !canDo("shelter.write")}
              onClick={() => void add()}
            >
              <MapPin size={13} />
              {busy ? "Registering…" : "Register shelter"}
            </button>
            <p className="text-center text-[11px] text-dink3">
              Appears on field maps at the next mule sync
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function getActorId(): string {
  // occupancy events attribute to the signed-in device id (never citizen names)
  return localStorage.getItem("ll.device") ?? "responder";
}

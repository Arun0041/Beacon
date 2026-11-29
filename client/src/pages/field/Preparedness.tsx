import { useState } from "react";
import { Link } from "react-router-dom";
import { ClipboardCheck, ShieldCheck } from "lucide-react";

const CHECKLIST = [
  { id: "water", label: "4 L water per person per day × 3 days stored" },
  { id: "food", label: "3-day ready-to-eat food supply" },
  { id: "meds", label: "7-day essential medicines + prescriptions" },
  { id: "torch", label: "Torch + spare batteries" },
  { id: "powerbank", label: "Charged power bank + cables" },
  { id: "firstaid", label: "First-aid kit stocked" },
  { id: "docs", label: "ID copies in waterproof bag + cash" },
  { id: "radio", label: "Battery/hand-crank radio" },
  { id: "whistle", label: "Whistle for signalling" },
  { id: "plan", label: "Family meeting point agreed (set it in Family)" },
];

const KEY = "beacon.preparedness";

/** Household preparedness checklist — device-local, private. */
export default function Preparedness() {
  const [done, setDone] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[];
    } catch {
      return [];
    }
  });

  const toggle = (id: string) => {
    const next = done.includes(id) ? done.filter((d) => d !== id) : [...done, id];
    setDone(next);
    localStorage.setItem(KEY, JSON.stringify(next));
  };

  const pct = Math.round((done.length / CHECKLIST.length) * 100);

  return (
    <div className="flex-1 overflow-y-auto pb-24">
      <div className="mx-auto max-w-[520px] space-y-3 p-4">
        <div className="flex items-center gap-2">
          <ClipboardCheck size={17} className="text-blue" />
          <h1 className="text-[15px] font-semibold text-ink">Preparedness checklist</h1>
          <span className="ml-auto text-[12px] font-semibold text-ink2">{pct}%</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full rounded-full bg-blue" style={{ width: `${pct}%` }} />
        </div>
        <div className="space-y-1.5">
          {CHECKLIST.map((item) => (
            <label
              key={item.id}
              className="flex items-center gap-2.5 rounded-lg border border-line bg-surface px-3 py-2 text-[12.5px] text-ink"
            >
              <input
                type="checkbox"
                checked={done.includes(item.id)}
                onChange={() => toggle(item.id)}
              />
              {item.label}
            </label>
          ))}
        </div>
        <div className="rounded-xl border border-line bg-surface2 p-3">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink2">
            <ShieldCheck size={13} /> Offline guides
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink2">
            Emergency guides are bundled with the app and work with zero connectivity. Each guide
            shows its source and last review date.
          </p>
          <Link to="/wiki" className="mt-2 inline-block text-[12px] font-medium text-blue">
            Open guides →
          </Link>
        </div>
        <p className="text-[10.5px] text-ink3">
          Checklist is stored on this device only — never uploaded.
        </p>
      </div>
    </div>
  );
}

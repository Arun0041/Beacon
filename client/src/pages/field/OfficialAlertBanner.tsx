import { Megaphone, X } from "lucide-react";
import { dismissAlert, useNet } from "../../lib/store";

const SEVERITY_STYLE: Record<string, string> = {
  extreme: "border-redline bg-redbg text-red",
  severe: "border-amberline bg-amberbg text-amber",
  moderate: "border-blueline bg-bluebg text-blue",
  minor: "border-line bg-surface2 text-ink2",
};

/** Official alert banner — portal-signed alerts only reach this component
 * (verified in the event pipeline). Dismissal is per (alertId, version),
 * persisted through the store so an updated alert re-alarms exactly once. */
export default function OfficialAlertBanner() {
  const alerts = useNet((s) => s.officialAlerts);
  const dismissed = useNet((s) => s.dismissedAlertKeys);

  const current = alerts
    .filter((a) => a.status === "published" && !dismissed.includes(`${a.alertId}-v${a.version}`))
    .sort((a, b) => {
      const order = { extreme: 0, severe: 1, moderate: 2, minor: 3 } as Record<string, number>;
      return (order[a.severity] ?? 9) - (order[b.severity] ?? 9);
    })[0];

  if (!current) return null;

  return (
    <div
      role="alert"
      aria-live="assertive"
      className={`mx-2 mt-2 flex items-start gap-2 rounded-xl border px-3 py-2.5 ${SEVERITY_STYLE[current.severity] ?? SEVERITY_STYLE.minor}`}
    >
      <Megaphone size={16} className="mt-0.5 flex-none" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12.5px] font-bold uppercase tracking-wide">
            {current.kind.replace(/_/g, " ")}
          </span>
          <span className="text-[10.5px] opacity-70">v{current.version}</span>
        </div>
        <p className="mt-0.5 text-[12.5px] font-semibold leading-snug">{current.title}</p>
        {current.instructions && (
          <p className="mt-0.5 whitespace-pre-line text-[11.5px] leading-snug opacity-90">
            {current.instructions}
          </p>
        )}
        <p className="mt-1 text-[10px] opacity-70">{current.authority}</p>
      </div>
      <button
        aria-label="Dismiss alert"
        onClick={() => dismissAlert(`${current.alertId}-v${current.version}`)}
        className="flex-none rounded p-1 opacity-70 hover:opacity-100"
      >
        <X size={14} />
      </button>
    </div>
  );
}

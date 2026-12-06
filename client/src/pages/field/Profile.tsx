import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import QRCode from "qrcode";
import {
  BatteryCharging,
  BatteryMedium,
  Bell,
  Gauge,
  HeartPulse,
  Languages,
  Power,
  QrCode,
  ScanLine,
  Signal,
  Smartphone,
  Vibrate,
  Wifi,
  WifiOff,
} from "lucide-react";
import { setIdentity } from "../../lib/net";
import { getDeviceId, setShakeSos, useNet } from "../../lib/store";
import { BLOOD_TYPES, getICE, saveICE, type ICE } from "../../lib/ice";
import { canInstall, promptInstall } from "../../lib/pwa";
import { toast } from "../../lib/toast";
import { POWER_PROFILE, type PowerMode } from "@beacon/shared";
import { currentMode, getManualMode, setManualMode } from "../../lib/power";
import { getLanguage, LANGUAGES, setLanguage } from "../../lib/i18n";
import { barcodeScannerSupported, buildQrPayload, importQrPayload } from "../../lib/qr";
import {
  isNotificationsEnabled,
  notificationPermission,
  requestNotificationPermission,
  setNotificationsEnabled,
} from "../../lib/notify";
import NearbyDevices from "../../components/NearbyDevices";
import { DELIVERY_LABELS } from "../../lib/types";

type BarcodeDetectorLike = {
  detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue: string }>>;
};

declare global {
  interface Window {
    BarcodeDetector?: new (options?: { formats?: string[] }) => BarcodeDetectorLike;
  }
}

/** One-line honest description per mode; cadence numbers come from the
 * shared POWER_PROFILE so the copy cannot drift from the behaviour. */
const POWER_OPTIONS: Array<{ id: PowerMode | "auto"; label: string; hint: string }> = [
  {
    id: "auto",
    label: "Auto",
    hint: "Battery-driven — switches to low power at 20% or less.",
  },
  {
    id: "normal",
    label: "Normal",
    hint: `Standard cadence — sync every ${POWER_PROFILE.normal.syncMs / 1000}s.`,
  },
  {
    id: "low_power",
    label: "Low power",
    hint: `Widens sync and healing intervals to ${POWER_PROFILE.low_power.syncMs / 1000}s to stretch battery.`,
  },
  {
    id: "emergency",
    label: "Emergency",
    hint: `Restores full cadence — sync every ${POWER_PROFILE.emergency.syncMs / 1000}s for critical traffic, regardless of battery.`,
  },
];

const MODE_LABELS: Record<PowerMode, string> = {
  normal: "Normal",
  low_power: "Low power",
  emergency: "Emergency",
};

function Toggle({
  on,
  onChange,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={`relative h-[26px] w-[46px] flex-none rounded-full transition-colors ${
        on ? "bg-green" : "bg-line2"
      }`}
    >
      <span
        className="absolute top-1/2 h-[20px] w-[20px] -translate-y-1/2 rounded-full bg-white shadow-sm transition-[left] duration-150 ease-out"
        style={{ left: on ? 23 : 3 }}
      />
    </button>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="mb-2 px-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-ink3">
      {children}
    </h2>
  );
}

export default function Profile() {
  const navigate = useNavigate();
  const me = useNet((s) => s.me);
  const shake = useNet((s) => s.shakeSos);
  const conn = useNet((s) => s.conn);
  const peers = useNet((s) => s.peers);
  const battery = useNet((s) => s.battery);
  const serverOnline = useNet((s) => s.serverOnline);
  const lastSync = useNet((s) => s.lastSync);
  const mySosId = useNet((s) => s.mySosId);
  const powerMode = useNet((s) => s.powerMode);
  const mine = useNet((s) =>
    s.mySosId ? s.sos.find((r) => r.id === s.mySosId && !r.cancelled) : undefined,
  );
  const myEventId = mine?.eventId;
  const deliveryState = useNet((s) => (myEventId ? s.delivery[myEventId] : undefined));

  const [callsign, setCallsign] = useState(me?.name ?? "");
  const [ice, setIce] = useState<ICE>(() => getICE());
  const [confirmReset, setConfirmReset] = useState(false);
  const [installable, setInstallable] = useState(canInstall());
  const [powerSel, setPowerSel] = useState<PowerMode | "auto">(getManualMode());
  const [lang, setLang] = useState(getLanguage());
  const [notifyOn, setNotifyOn] = useState(isNotificationsEnabled());
  const [notifyPerm, setNotifyPerm] = useState(notificationPermission());

  /* ---- Emergency QR: sign the active SOS into a portable payload ---- */
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrFailed, setQrFailed] = useState(false);

  useEffect(() => {
    const iv = setInterval(() => setInstallable(canInstall()), 2000);
    return () => clearInterval(iv);
  }, []);

  useEffect(() => {
    if (!mine) {
      setQrDataUrl(null);
      setQrFailed(false);
      return;
    }
    let cancelled = false;
    setQrBusy(true);
    setQrFailed(false);
    void (async () => {
      try {
        const { json } = await buildQrPayload({
          kind: mine.kind,
          lat: mine.lat,
          lng: mine.lng,
          severity: mine.severity,
          note: mine.note,
          category: mine.category,
          manualLocation: (mine as unknown as { manualLocation?: boolean }).manualLocation ?? false,
        });
        const url = await QRCode.toDataURL(json, { width: 512, margin: 1 });
        if (!cancelled) setQrDataUrl(url);
      } catch {
        if (!cancelled) setQrFailed(true);
      } finally {
        if (!cancelled) setQrBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // re-sign only when the SOS content changes (amendments bump revision)
  }, [mine?.id, mine?.revision]);

  /* ---- Import SOS via QR: paste payload, or camera scan when supported ---- */
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const [scannerSupported] = useState(() => barcodeScannerSupported());
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanLoop = useRef(0);

  function stopScan() {
    window.clearInterval(scanLoop.current);
    scanLoop.current = 0;
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    setScanning(false);
  }

  useEffect(() => stopScan, []);

  async function startScan() {
    if (scanning || !scannerSupported) return;
    const Detector = window.BarcodeDetector;
    if (!Detector) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
    } catch {
      toast(
        "Camera unavailable",
        "Permission denied or no camera — paste the QR payload below instead.",
        "error",
      );
      return;
    }
    streamRef.current = stream;
    setScanning(true);
    requestAnimationFrame(() => {
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      void video.play();
    });
    const detector = new Detector({ formats: ["qr_code"] });
    scanLoop.current = window.setInterval(async () => {
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length > 0) {
          setImportText(codes[0].rawValue);
          stopScan();
          toast("QR captured", "Payload pasted below — review it, then relay.", "ok");
        }
      } catch {
        /* frame not ready — next tick */
      }
    }, 400);
  }

  async function relayImport() {
    const raw = importText.trim();
    if (!raw || importing) return;
    setImporting(true);
    try {
      const res = await importQrPayload(raw);
      if (res.ok) {
        toast(
          res.queuedOffline ? "SOS saved offline" : "SOS relayed",
          res.queuedOffline
            ? "Signature verified — added to local mesh and queued for portal sync."
            : res.duplicate
              ? "The portal already had this SOS — no duplicate created."
              : "Signature verified and forwarded to responders.",
          "ok",
        );
        setImportText("");
      } else {
        toast("Import failed", res.reason ?? "Payload rejected.", "error");
      }
    } finally {
      setImporting(false);
    }
  }

  async function enableShake(next: boolean) {
    if (next) {
      const dme = (window as any).DeviceMotionEvent;
      if (dme?.requestPermission) {
        try {
          const res = await dme.requestPermission();
          if (res !== "granted") {
            toast("Motion permission denied", "Shake-to-SOS needs motion access.", "error");
            return;
          }
        } catch {
          /* non-blocking */
        }
      }
    }
    setShakeSos(next);
    toast(
      next ? "Shake-to-SOS armed" : "Shake-to-SOS off",
      next ? "Three firm shakes broadcast an emergency SOS." : "SOS only from the button.",
      next ? "ok" : "info",
    );
  }

  function pickPower(id: PowerMode | "auto") {
    setPowerSel(id);
    setManualMode(id); // persists and re-derives the resolved mode in the store
  }

  return (
    <div className="mx-auto h-full max-w-[520px] overflow-y-auto px-4 pb-24">
      <div className="pt-5">
        <h1 className="text-[22px] font-semibold tracking-tight text-ink">Profile</h1>
      </div>

      {/* identity */}
      <section className="mt-4">
        <SectionTitle>Callsign</SectionTitle>
        <div className="card flex items-center gap-3 p-4">
          <span className="flex h-11 w-11 flex-none items-center justify-center rounded-full bg-bluebg text-[16px] font-semibold text-blue ring-1 ring-blueline">
            {(me?.name ?? "?").slice(0, 1).toUpperCase()}
          </span>
          <input
            className="input flex-1"
            value={callsign}
            maxLength={20}
            placeholder="Your name on the mesh"
            onChange={(e) => setCallsign(e.target.value)}
          />
          <button
            className="btn btn-primary btn-sm flex-none"
            disabled={!callsign.trim() || callsign.trim() === me?.name}
            onClick={() => {
              setIdentity(callsign.trim());
              toast("Callsign updated", "Announced to every linked peer.", "ok");
            }}
          >
            Save
          </button>
        </div>
      </section>

      {/* medical ID */}
      <section className="mt-6">
        <SectionTitle>Medical ID</SectionTitle>
        <div className="card p-4">
          <div className="flex items-start gap-2.5">
            <HeartPulse size={16} className="mt-0.5 flex-none text-red" />
            <p className="text-[12.5px] leading-relaxed text-ink2">
              Attached to every emergency SOS so responders can help even if you cannot speak.
              Stored only on this device.
            </p>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-medium text-ink2">Blood type</span>
              <select
                className="input"
                value={ice.blood || "—"}
                onChange={(e) => setIce({ ...ice, blood: e.target.value })}
              >
                {BLOOD_TYPES.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-medium text-ink2">
                Emergency contact
              </span>
              <input
                className="input"
                placeholder="Name"
                value={ice.contact}
                maxLength={40}
                onChange={(e) => setIce({ ...ice, contact: e.target.value })}
              />
            </label>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-medium text-ink2">
                Contact phone
              </span>
              <input
                className="input num"
                placeholder="10-digit number"
                inputMode="tel"
                value={ice.phone}
                maxLength={15}
                onChange={(e) => setIce({ ...ice, phone: e.target.value.replace(/[^\d+ ]/g, "") })}
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-medium text-ink2">Allergies</span>
              <input
                className="input"
                placeholder="e.g. penicillin"
                value={ice.allergies}
                maxLength={80}
                onChange={(e) => setIce({ ...ice, allergies: e.target.value })}
              />
            </label>
          </div>
          <label className="mt-3 block">
            <span className="mb-1.5 block text-[12.5px] font-medium text-ink2">
              Medical conditions
            </span>
            <input
              className="input"
              placeholder="e.g. diabetic, asthmatic"
              value={ice.conditions}
              maxLength={80}
              onChange={(e) => setIce({ ...ice, conditions: e.target.value })}
            />
          </label>
          <button
            className="btn btn-primary mt-4 w-full"
            onClick={() => {
              saveICE(ice);
              toast("Medical card saved", "It rides along with every SOS.", "ok");
            }}
          >
            Save medical card
          </button>
        </div>
      </section>

      {/* emergency behaviour */}
      <section className="mt-6">
        <SectionTitle>Emergency behaviour</SectionTitle>
        <div className="card flex items-center gap-3 p-4">
          <span className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-surface2">
            <Vibrate size={18} className="text-ink2" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-ink">Shake-to-SOS</div>
            <p className="mt-0.5 text-[12.5px] leading-snug text-ink2">
              Three firm shakes broadcast an emergency SOS, hands-free.
            </p>
          </div>
          <Toggle on={shake} onChange={(v) => void enableShake(v)} label="Shake to SOS" />
        </div>
        <div className="card mt-3 flex items-center gap-3 p-4">
          <span className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-surface2">
            <Bell size={18} className="text-ink2" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-ink">Offline alerts & notifications</div>
            <p className="mt-0.5 text-[12.5px] leading-snug text-ink2">
              {notifyPerm === "granted"
                ? "Alerts active for incoming mesh SOS, hazards, and messages."
                : "Enable local alerts for incoming mesh SOS, hazards, and chat."}
            </p>
          </div>
          <Toggle
            on={notifyOn}
            onChange={(v) => {
              setNotificationsEnabled(v);
              setNotifyOn(v);
              if (v && notifyPerm === "default") {
                void requestNotificationPermission().then((p) => setNotifyPerm(p));
              }
            }}
            label="Offline alerts and notifications"
          />
        </div>
      </section>

      {/* nearby devices */}
      <section className="mt-6">
        <SectionTitle>Nearby devices</SectionTitle>
        <NearbyDevices />
      </section>

      {/* device status — battery/signal live here now, not on the SOS page */}
      <section className="mt-6">
        <SectionTitle>Device status</SectionTitle>
        <div className="card divide-y divide-line">
          <div className="flex items-center gap-3 px-4 py-3">
            <Signal size={16} className="text-ink2" />
            <span className="text-[13.5px] text-ink">Mesh link</span>
            <span className="ml-auto flex items-center gap-1.5 text-[13px] font-medium text-ink2">
              <span className={`dot ${conn === "online" ? "dot-ok" : "dot-bad"}`} />
              {conn === "online"
                ? `${peers.length} peer${peers.length === 1 ? "" : "s"}`
                : "Scanning"}
            </span>
          </div>
          <div className="flex items-center gap-3 px-4 py-3">
            {serverOnline ? (
              <Wifi size={16} className="text-green" />
            ) : (
              <WifiOff size={16} className="text-ink3" />
            )}
            <span className="text-[13.5px] text-ink">Server sync (data mule)</span>
            <span className="ml-auto text-[13px] font-medium text-ink2">
              {serverOnline && lastSync
                ? new Date(lastSync).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })
                : "Offline"}
            </span>
          </div>
          <div className="flex items-center gap-3 px-4 py-3">
            <BatteryMedium size={16} className="text-ink2" />
            <span className="text-[13.5px] text-ink">Battery</span>
            <span
              className={`num ml-auto text-[13px] font-medium ${battery !== null && battery < 20 ? "text-red" : "text-ink2"}`}
            >
              {battery !== null ? `${battery}%` : "—"}
            </span>
          </div>
        </div>
      </section>

      {/* power mode — manual override + battery-driven auto */}
      <section className="mt-6">
        <SectionTitle>Power mode</SectionTitle>
        <div className="card p-4">
          <div className="flex items-start gap-2.5">
            <Power size={16} className="mt-0.5 flex-none text-ink2" />
            <p className="text-[12.5px] leading-relaxed text-ink2">
              Power mode adjusts how often Beacon syncs and heals the mesh — never SOS priority.
            </p>
          </div>
          <div className="mt-3 space-y-1.5">
            {POWER_OPTIONS.map((opt) => {
              const on = powerSel === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => pickPower(opt.id)}
                  className={`block w-full rounded-xl border px-3 py-2.5 text-left transition-colors ${
                    on
                      ? "border-blueline bg-bluebg"
                      : "border-line bg-surface hover:border-line2 hover:bg-surface2"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className={`text-[13.5px] font-semibold ${on ? "text-blue" : "text-ink"}`}
                    >
                      {opt.label}
                    </span>
                    {opt.id === "auto" && powerSel === "auto" && (
                      <span className="rounded-full bg-surface2 px-2 py-0.5 text-[10.5px] font-medium text-ink2">
                        now: {MODE_LABELS[currentMode()]}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-[12px] leading-snug text-ink2">
                    {opt.hint}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex items-center gap-2 border-t border-line pt-3 text-[12.5px] text-ink2">
            <BatteryCharging size={14} className="flex-none text-ink3" />
            <span>
              Active: <span className="font-semibold text-ink">{MODE_LABELS[powerMode]}</span>
              {battery !== null ? ` · battery ${battery}%` : " · battery unknown"}
            </span>
          </div>
        </div>
      </section>

      {/* responders */}
      <section className="mt-6">
        <SectionTitle>Responders</SectionTitle>
        <div className="card flex items-center gap-3 p-4">
          <span className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-ink">
            <Gauge size={18} className="text-white" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-ink">Command console</div>
            <p className="mt-0.5 text-[12.5px] leading-snug text-ink2">
              Live incident map, dispatch queue, shelter registry — for rescue teams.
            </p>
          </div>
          <button
            className="btn btn-primary btn-sm flex-none"
            onClick={() => navigate("/dashboard")}
          >
            Open
          </button>
        </div>
      </section>

      {/* emergency QR — relay an active SOS through another device */}
      <section className="mt-6">
        <SectionTitle>Emergency QR</SectionTitle>
        <div className="card p-4">
          {mine && mySosId ? (
            <>
              <div className="flex items-start gap-2.5">
                <QrCode size={16} className="mt-0.5 flex-none text-red" />
                <p className="text-[12.5px] leading-relaxed text-ink2">
                  A signed copy of your live SOS (
                  {mine.kind === "help" ? "help request" : "emergency SOS"} at{" "}
                  <span className="num">
                    {mine.lat.toFixed(4)}, {mine.lng.toFixed(4)}
                  </span>
                  ). Another device can scan or paste this and relay it to responders through its
                  own connection.
                </p>
              </div>
              {qrBusy && (
                <p className="mt-3 text-center text-[12.5px] text-ink3">Signing QR payload…</p>
              )}
              {qrFailed && !qrBusy && (
                <p className="mt-3 text-center text-[12.5px] text-red">
                  QR could not be generated — the signing key is unavailable.
                </p>
              )}
              {qrDataUrl && !qrBusy && (
                <div className="mt-3 flex flex-col items-center gap-2.5">
                  <img
                    src={qrDataUrl}
                    alt="Emergency SOS QR code"
                    className="h-56 w-56 rounded-xl border border-line bg-white p-2"
                  />
                  <a
                    href={qrDataUrl}
                    download="beacon-sos.png"
                    className="btn btn-secondary btn-sm"
                  >
                    Download PNG
                  </a>
                  <p className="text-center text-[11px] leading-snug text-ink3">
                    Valid for 72 h from signing. The portal re-verifies the signature on import — it
                    cannot be edited in between.
                  </p>
                  <p className="text-center text-[11px] text-ink3">
                    Portal receipt:{" "}
                    {deliveryState ? DELIVERY_LABELS[deliveryState] : "not yet received"}
                  </p>
                </div>
              )}
            </>
          ) : (
            <div className="flex items-start gap-2.5">
              <QrCode size={16} className="mt-0.5 flex-none text-ink3" />
              <p className="text-[12.5px] leading-relaxed text-ink2">
                No active emergency to share. While your SOS is live, a signed QR appears here so
                another device can carry it to responders.
              </p>
            </div>
          )}
        </div>

        {/* import — relay someone else's signed SOS */}
        <div className="card mt-3 p-4">
          <div className="flex items-start gap-2.5">
            <ScanLine size={16} className="mt-0.5 flex-none text-blue" />
            <p className="text-[12.5px] leading-relaxed text-ink2">
              Received someone&apos;s emergency QR? Relay it here — the portal verifies the
              signature before forwarding to responders. Photos and medical data are never part of
              the QR.
            </p>
          </div>
          {scanning && (
            <video
              ref={videoRef}
              className="mt-3 aspect-video w-full rounded-xl border border-line bg-ink object-cover"
              muted
              playsInline
            />
          )}
          <textarea
            className="input num mt-3 min-h-[72px] resize-none text-[11px]"
            placeholder="Paste the QR payload (compact JSON)…"
            value={importText}
            maxLength={3000}
            onChange={(e) => setImportText(e.target.value)}
          />
          <div className="mt-3 flex gap-2">
            {scannerSupported && (
              <button
                className="btn btn-secondary btn-sm flex-none"
                onClick={() => (scanning ? stopScan() : void startScan())}
              >
                {scanning ? "Stop camera" : "Scan with camera"}
              </button>
            )}
            <button
              className="btn btn-primary btn-sm flex-1"
              disabled={!importText.trim() || importing}
              onClick={() => void relayImport()}
            >
              {importing ? "Relaying…" : "Relay SOS"}
            </button>
          </div>
        </div>
      </section>

      {/* app */}
      <section className="mt-6">
        <SectionTitle>App</SectionTitle>
        <div className="card flex items-center gap-3 p-4">
          <span className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-surface2">
            <Smartphone size={18} className="text-ink2" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-ink">Install Beacon</div>
            <p className="mt-0.5 text-[12.5px] leading-snug text-ink2">
              Home-screen app that opens full-screen and works offline.
            </p>
          </div>
          <button
            className="btn btn-secondary btn-sm flex-none"
            disabled={!installable}
            onClick={async () => {
              const done = await promptInstall();
              if (done) toast("Beacon installed", "Launch it from your home screen.", "ok");
            }}
          >
            Install
          </button>
        </div>
      </section>

      {/* language — UI labels only */}
      <section className="mt-6">
        <SectionTitle>Language</SectionTitle>
        <div className="card p-4">
          <div className="flex items-start gap-2.5">
            <Languages size={16} className="mt-0.5 flex-none text-ink2" />
            <p className="text-[12.5px] leading-relaxed text-ink2">
              Applies to static UI labels only. Messages and reports keep the language they were
              written in.
            </p>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2">
            {LANGUAGES.map((l) => {
              const on = lang === l.id;
              return (
                <button
                  key={l.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    setLanguage(l.id);
                    setLang(l.id);
                  }}
                  className={`rounded-xl border px-2 py-2 text-[13px] font-medium transition-colors ${
                    on
                      ? "border-blueline bg-bluebg text-blue"
                      : "border-line bg-surface text-ink2 hover:border-line2 hover:bg-surface2"
                  }`}
                >
                  {l.nativeLabel}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="mt-6 flex items-center justify-between rounded-xl border border-line px-4 py-3">
        <span className="num text-[12px] text-ink3">
          Device {getDeviceId().slice(0, 8)} · Beacon v0.5
        </span>
        <button
          className={`btn btn-sm ${confirmReset ? "btn-danger" : "btn-secondary"}`}
          onClick={() => {
            if (!confirmReset) {
              setConfirmReset(true);
              setTimeout(() => setConfirmReset(false), 3000);
              return;
            }
            localStorage.clear();
            indexedDB.deleteDatabase("lifeline-mesh");
            location.reload();
          }}
        >
          {confirmReset ? "Tap again to wipe" : "Reset device"}
        </button>
      </section>
    </div>
  );
}

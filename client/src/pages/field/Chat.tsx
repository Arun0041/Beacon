import { useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { Check, Copy, MapPin, Nfc, QrCode, ScanLine, Send, Wifi, WifiOff } from "lucide-react";
import { blockedDevices } from "../../lib/community";
import { displayName, mesh } from "../../lib/net";
import { ensureIdentity } from "../../lib/identity";
import { useNet } from "../../lib/store";
import { fmtTime, getLocation } from "../../lib/geo";
import { CENTRE } from "../../lib/config";
import { useT } from "../../lib/i18n";
import { barcodeScannerSupported } from "../../lib/qr";
import { startNfcScan, webNfcSupported, writeNfcText } from "../../lib/webNfc";
import { toast } from "../../lib/toast";
import Sheet from "../../components/Sheet";
import type { Channel } from "../../lib/types";

const CHANNELS: { id: Channel; label: string; hint: string }[] = [
  { id: "general", label: "Neighbourhood", hint: "Everyone on the mesh" },
  { id: "rescue", label: "Rescue", hint: "Volunteers and responders" },
  { id: "announcements", label: "Alerts", hint: "Verified community notices" },
];

export default function Chat() {
  const messages = useNet((s) => s.messages);
  const serverOnline = useNet((s) => s.serverOnline);
  const conn = useNet((s) => s.conn);
  const meshHealth = useNet((s) => s.meshHealth);

  const [ch, setCh] = useState<Channel>("general");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const t = useT();

  // Own messages are recognised by our signed-event author deviceId (the
  // callsign is a display name, never an identity).
  const [myDeviceId, setMyDeviceId] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void ensureIdentity().then((id) => {
      if (alive) setMyDeviceId(id.deviceId);
    });
    return () => {
      alive = false;
    };
  }, []);

  /* ---- Offline serverless WebRTC QR / code / NFC pairing + Zero-Wi-Fi message relay ---- */
  const [pairOpen, setPairOpen] = useState(false);
  const [pairTab, setPairTab] = useState<"host" | "join" | "beam">("host");
  const [pairBusy, setPairBusy] = useState(false);
  const [offerSessionId, setOfferSessionId] = useState<string | null>(null);
  const [offerCode, setOfferCode] = useState("");
  const [offerQr, setOfferQr] = useState<string | null>(null);
  const [answerInput, setAnswerInput] = useState("");
  const [joinInput, setJoinInput] = useState("");
  const [answerCode, setAnswerCode] = useState("");
  const [answerQr, setAnswerQr] = useState<string | null>(null);
  const [copied, setCopied] = useState<"offer" | "answer" | "beam" | null>(null);

  const [beamMsg, setBeamMsg] = useState("");
  const [beamCode, setBeamCode] = useState("");
  const [beamQr, setBeamQr] = useState<string | null>(null);
  const [beamImport, setBeamImport] = useState("");
  const [nfcSupported] = useState(() => webNfcSupported());
  const [nfcListening, setNfcListening] = useState(false);
  const nfcAbortRef = useRef<AbortController | null>(null);

  const [scannerSupported] = useState(() => barcodeScannerSupported());
  const [scanTarget, setScanTarget] = useState<"answer" | "offer" | "beam" | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanLoop = useRef(0);

  function stopScan() {
    window.clearInterval(scanLoop.current);
    scanLoop.current = 0;
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    setScanTarget(null);
  }

  function stopNfc() {
    nfcAbortRef.current?.abort();
    nfcAbortRef.current = null;
    setNfcListening(false);
  }

  useEffect(() => {
    return () => {
      stopScan();
      stopNfc();
    };
  }, []);

  async function startScan(target: "answer" | "offer" | "beam") {
    if (scanTarget || !scannerSupported) return;
    const Detector = window.BarcodeDetector;
    if (!Detector) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
    } catch {
      toast("Camera unavailable", "Paste the pairing code below instead.", "error");
      return;
    }
    streamRef.current = stream;
    setScanTarget(target);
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
          const val = codes[0].rawValue;
          if (target === "offer") setJoinInput(val);
          else if (target === "answer") setAnswerInput(val);
          else setBeamImport(val);
          stopScan();
          toast("QR scanned", "Code filled in below.", "ok");
        }
      } catch {
        /* next frame */
      }
    }, 400);
  }

  async function beamViaNfc(code: string) {
    if (!code || !nfcSupported) return;
    try {
      await writeNfcText(code);
      toast("Ready on NFC", "Tap phones back-to-back to send.", "ok");
    } catch (err) {
      toast("NFC write failed", err instanceof Error ? err.message : "Tap again", "error");
    }
  }

  async function listenNfc(target: "offer" | "answer" | "beam") {
    if (!nfcSupported) return;
    stopNfc();
    const ctrl = new AbortController();
    nfcAbortRef.current = ctrl;
    setNfcListening(true);
    try {
      await startNfcScan((val) => {
        if (val.startsWith("BCE1:") || target === "beam") {
          setBeamImport(val);
          toast("NFC received", "Tap 'Import' below to save.", "ok");
        } else if (target === "offer") {
          setJoinInput(val);
          toast("NFC invite received", "Tap 'Generate answer'.", "ok");
        } else {
          setAnswerInput(val);
          toast("NFC answer received", "Tap 'Connect peer'.", "ok");
        }
        stopNfc();
      }, ctrl.signal);
      toast("NFC listening", "Hold phones back-to-back to receive.", "info");
    } catch (err) {
      stopNfc();
      if ((err as { name?: string })?.name !== "AbortError") {
        toast(
          "NFC unavailable",
          err instanceof Error ? err.message : "Check NFC settings",
          "error",
        );
      }
    }
  }

  async function createBeamMessage() {
    const trimmed = beamMsg.trim();
    if (!trimmed || pairBusy) return;
    setPairBusy(true);
    try {
      const msg = await mesh.sendMessage(ch, trimmed);
      const code = mesh.exportEventCode(msg.id);
      if (code) {
        setBeamCode(code);
        setBeamQr(await QRCode.toDataURL(code, { width: 320, margin: 1 }).catch(() => null));
      }
      setBeamMsg("");
    } finally {
      setPairBusy(false);
    }
  }

  async function createBeamLocation() {
    if (pairBusy) return;
    setPairBusy(true);
    try {
      const gps = await getLocation(3000);
      await mesh.createCheckin(gps?.lat ?? CENTRE[0], gps?.lng ?? CENTRE[1]);
      const id = useNet.getState().me?.id ?? "";
      const code = id ? mesh.exportEventCode(id) : null;
      if (code) {
        setBeamCode(code);
        setBeamQr(await QRCode.toDataURL(code, { width: 320, margin: 1 }).catch(() => null));
        toast("Location QR ready", "Another phone can scan or tap NFC to receive your pin.", "ok");
      }
    } finally {
      setPairBusy(false);
    }
  }

  async function importBeam() {
    const raw = beamImport.trim();
    if (!raw || pairBusy) return;
    setPairBusy(true);
    try {
      const res = await mesh.importEventCode(raw);
      if (res.ok) {
        setBeamImport("");
        toast("Received offline", `Verified ${res.type} added to your mesh.`, "ok");
      } else {
        toast("Rejected", res.reason ?? "Invalid transfer code", "error");
      }
    } finally {
      setPairBusy(false);
    }
  }

  async function createInvite() {
    if (pairBusy) return;
    setPairBusy(true);
    try {
      if (offerSessionId) mesh.cancelOfflineOffer(offerSessionId);
      const { sessionId, code } = await mesh.createOfflineOffer();
      setOfferSessionId(sessionId);
      setOfferCode(code);
      const qr = await QRCode.toDataURL(code, { width: 320, margin: 1 }).catch(() => null);
      setOfferQr(qr);
    } catch (err) {
      toast("Could not create invite", err instanceof Error ? err.message : "Try again", "error");
    } finally {
      setPairBusy(false);
    }
  }

  async function finishHostPairing() {
    if (!offerSessionId || !answerInput.trim() || pairBusy) return;
    setPairBusy(true);
    try {
      const res = await mesh.completeOfflineAnswer(offerSessionId, answerInput.trim());
      setOfferSessionId(null);
      setOfferCode("");
      setOfferQr(null);
      setAnswerInput("");
      setPairOpen(false);
      toast("Peer paired offline", `Connected to ${res.peerName} directly.`, "ok");
    } catch (err) {
      toast("Invalid answer", err instanceof Error ? err.message : "Check the code", "error");
    } finally {
      setPairBusy(false);
    }
  }

  async function acceptInvite() {
    if (!joinInput.trim() || pairBusy) return;
    setPairBusy(true);
    try {
      const res = await mesh.acceptOfflineOffer(joinInput.trim());
      setAnswerCode(res.answerCode);
      const qr = await QRCode.toDataURL(res.answerCode, { width: 320, margin: 1 }).catch(
        () => null,
      );
      setAnswerQr(qr);
      toast("Answer ready", `Have ${res.peerName} scan or paste this answer.`, "ok");
    } catch (err) {
      toast("Invalid invite", err instanceof Error ? err.message : "Check the code", "error");
    } finally {
      setPairBusy(false);
    }
  }

  function copyCode(which: "offer" | "answer" | "beam", value: string) {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(which);
      window.setTimeout(() => setCopied(null), 1500);
    });
  }

  const list = useMemo(
    () =>
      messages
        .filter((m) => m.ch === ch && !blockedDevices().includes(m.from))
        .sort((a, b) => a.ts - b.ts),
    [messages, ch],
  );

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [list.length]);

  async function send() {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setText("");
    try {
      await mesh.sendMessage(ch, trimmed);
    } catch (err) {
      setText(trimmed);
      toast(
        "Failed to send",
        err instanceof Error ? err.message : "Could not sign message",
        "error",
      );
    } finally {
      setSending(false);
    }
  }

  const statusText = (() => {
    if (serverOnline && meshHealth.peerCount > 0) {
      return `Online · Server + ${meshHealth.peerCount} P2P`;
    }
    if (serverOnline) return "Online · Server relay active";
    if (conn === "online") return `LAN · ${meshHealth.peerCount} P2P`;
    if (meshHealth.peerCount > 0) return `Offline P2P · ${meshHealth.peerCount} direct`;
    return "Offline · Same-tab + QR pairing";
  })();

  return (
    <div className="mx-auto flex h-full max-w-[520px] flex-col pb-[64px]">
      {/* channel switch */}
      <div className="flex gap-1.5 border-b border-line px-4 py-2.5">
        {CHANNELS.map((c) => (
          <button
            key={c.id}
            onClick={() => setCh(c.id)}
            className={`rounded-full px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
              ch === c.id ? "bg-ink text-white" : "bg-surface2 text-ink2 hover:text-ink"
            }`}
          >
            {c.label}
          </button>
        ))}
        <span className="ml-auto self-center text-[11.5px] text-ink3">{list.length}</span>
      </div>

      {/* hybrid transport status + serverless offline pairing trigger */}
      <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-1.5">
        <span className="flex items-center gap-1.5 text-[11.5px] text-ink2">
          {serverOnline || meshHealth.peerCount > 0 || conn === "online" ? (
            <Wifi size={12} className="text-green" />
          ) : (
            <WifiOff size={12} className="text-amber" />
          )}
          {statusText}
        </span>
        <button
          onClick={() => {
            setPairOpen(true);
            if (!offerCode && pairTab === "host") void createInvite();
          }}
          className="flex items-center gap-1 rounded-full border border-line bg-surface2 px-2.5 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-line"
        >
          <QrCode size={12} />
          Pair offline
        </button>
      </div>

      {/* messages */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {list.length === 0 ? (
          <div className="card mt-6 p-5 text-center text-[13px] text-ink2">
            No messages yet. Send a message to sync online via the portal, across browser tabs, or
            directly phone-to-phone over the P2P mesh.
          </div>
        ) : (
          list.map((m) => {
            const mine = myDeviceId !== null && m.from === myDeviceId;
            return (
              <div key={m.id} className={`flex flex-col ${mine ? "items-end" : "items-start"}`}>
                <div className="mb-1 text-[11px] text-ink3">
                  {mine ? "You" : displayName(m.from, m.senderName)} · {fmtTime(m.ts)}
                </div>
                <div
                  className={`max-w-[82%] rounded-2xl px-3.5 py-2 text-[14px] leading-relaxed ${
                    mine
                      ? "rounded-br-md bg-blue text-white"
                      : "rounded-bl-md border border-line bg-surface text-ink"
                  }`}
                >
                  {m.text}
                </div>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {/* composer */}
      <div className="border-t border-line bg-surface p-3">
        <div className="mx-auto flex max-w-[520px] gap-2">
          <input
            className="input flex-1 rounded-full"
            placeholder={t("chat.placeholder")}
            value={text}
            maxLength={500}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button
            className="btn btn-primary !rounded-full px-4"
            onClick={() => void send()}
            disabled={!text.trim() || sending}
            aria-label={t("chat.send")}
          >
            <Send size={16} />
          </button>
        </div>
      </div>

      {/* Serverless offline pairing & zero-Wi-Fi QR/NFC sheet */}
      <Sheet
        open={pairOpen}
        onClose={() => {
          stopScan();
          stopNfc();
          setPairOpen(false);
        }}
        title="Offline P2P & Zero-Wi-Fi Share"
        subtitle="Connect over a phone hotspot (no internet) OR transfer chat & location via QR / NFC with zero Wi-Fi."
      >
        <div className="mb-4 flex gap-1.5">
          <button
            onClick={() => {
              stopScan();
              stopNfc();
              setPairTab("host");
              if (!offerCode) void createInvite();
            }}
            className={`flex-1 rounded-full py-2 text-[12px] font-medium ${
              pairTab === "host" ? "bg-ink text-white" : "bg-surface2 text-ink2"
            }`}
          >
            1. Host Pair
          </button>
          <button
            onClick={() => {
              stopScan();
              stopNfc();
              setPairTab("join");
            }}
            className={`flex-1 rounded-full py-2 text-[12px] font-medium ${
              pairTab === "join" ? "bg-ink text-white" : "bg-surface2 text-ink2"
            }`}
          >
            2. Join Pair
          </button>
          <button
            onClick={() => {
              stopScan();
              stopNfc();
              setPairTab("beam");
            }}
            className={`flex-1 rounded-full py-2 text-[12px] font-medium ${
              pairTab === "beam" ? "bg-ink text-white" : "bg-surface2 text-ink2"
            }`}
          >
            3. QR / NFC Msg
          </button>
        </div>

        {scanTarget && (
          <div className="mb-3 overflow-hidden rounded-xl border border-line bg-black">
            <video ref={videoRef} className="max-h-56 w-full object-cover" muted playsInline />
            <button onClick={stopScan} className="w-full bg-surface2 py-2 text-[12px] font-medium">
              Cancel camera scan
            </button>
          </div>
        )}

        {pairTab === "host" ? (
          <div className="space-y-3">
            {offerQr && (
              <div className="flex flex-col items-center rounded-xl border border-line bg-white p-3">
                <img src={offerQr} alt="Offline pairing invite QR" className="h-44 w-44" />
                <span className="mt-1 text-[11px] text-ink3">
                  Have the other device scan or paste this invite
                </span>
              </div>
            )}
            <div className="flex gap-2">
              <input
                className="input flex-1 font-mono text-[11px]"
                readOnly
                value={offerCode}
                placeholder="Generating invite…"
              />
              <button
                className="btn btn-secondary px-3"
                disabled={!offerCode}
                onClick={() => copyCode("offer", offerCode)}
                aria-label="Copy invite code"
              >
                {copied === "offer" ? <Check size={14} /> : <Copy size={14} />}
              </button>
              {nfcSupported && (
                <button
                  className="btn btn-secondary px-3"
                  disabled={!offerCode}
                  onClick={() => void beamViaNfc(offerCode)}
                  aria-label="Send invite via NFC"
                >
                  <Nfc size={14} />
                </button>
              )}
            </div>
            <div className="border-t border-line pt-3">
              <p className="mb-1.5 text-[12px] font-medium text-ink2">
                Then scan, NFC-tap, or paste their Answer code:
              </p>
              <div className="flex gap-2">
                <input
                  className="input flex-1 font-mono text-[11px]"
                  placeholder="Paste BCN1:… answer code"
                  value={answerInput}
                  onChange={(e) => setAnswerInput(e.target.value)}
                />
                {scannerSupported && (
                  <button
                    className="btn btn-secondary px-3"
                    onClick={() => void startScan("answer")}
                    aria-label="Scan answer QR"
                  >
                    <ScanLine size={15} />
                  </button>
                )}
                {nfcSupported && (
                  <button
                    className="btn btn-secondary px-3"
                    onClick={() => void listenNfc("answer")}
                    aria-label="Read answer via NFC"
                  >
                    <Nfc size={15} className={nfcListening ? "text-blue" : ""} />
                  </button>
                )}
              </div>
              <button
                className="btn btn-primary mt-2 w-full"
                disabled={!answerInput.trim() || pairBusy}
                onClick={() => void finishHostPairing()}
              >
                Connect peer
              </button>
            </div>
          </div>
        ) : pairTab === "join" ? (
          <div className="space-y-3">
            <p className="text-[12px] font-medium text-ink2">
              Scan, NFC-tap, or paste the host&apos;s Invite code:
            </p>
            <div className="flex gap-2">
              <input
                className="input flex-1 font-mono text-[11px]"
                placeholder="Paste BCN1:… invite code"
                value={joinInput}
                onChange={(e) => setJoinInput(e.target.value)}
              />
              {scannerSupported && (
                <button
                  className="btn btn-secondary px-3"
                  onClick={() => void startScan("offer")}
                  aria-label="Scan invite QR"
                >
                  <ScanLine size={15} />
                </button>
              )}
              {nfcSupported && (
                <button
                  className="btn btn-secondary px-3"
                  onClick={() => void listenNfc("offer")}
                  aria-label="Read invite via NFC"
                >
                  <Nfc size={15} className={nfcListening ? "text-blue" : ""} />
                </button>
              )}
            </div>
            <button
              className="btn btn-primary w-full"
              disabled={!joinInput.trim() || pairBusy}
              onClick={() => void acceptInvite()}
            >
              Generate answer
            </button>
            {answerCode && (
              <div className="space-y-2 border-t border-line pt-3">
                {answerQr && (
                  <div className="flex flex-col items-center rounded-xl border border-line bg-white p-3">
                    <img src={answerQr} alt="Offline pairing answer QR" className="h-44 w-44" />
                    <span className="mt-1 text-[11px] text-ink3">
                      Show this QR (or tap NFC / send code) back to the host
                    </span>
                  </div>
                )}
                <div className="flex gap-2">
                  <input
                    className="input flex-1 font-mono text-[11px]"
                    readOnly
                    value={answerCode}
                  />
                  <button
                    className="btn btn-secondary px-3"
                    onClick={() => copyCode("answer", answerCode)}
                    aria-label="Copy answer code"
                  >
                    {copied === "answer" ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                  {nfcSupported && (
                    <button
                      className="btn btn-secondary px-3"
                      onClick={() => void beamViaNfc(answerCode)}
                      aria-label="Send answer via NFC"
                    >
                      <Nfc size={14} />
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-[12px] leading-snug text-ink2">
              Works with <b>zero Wi-Fi, zero hotspot, and zero APK</b>: sign a chat message or your
              GPS pin as a QR / NFC packet.
            </p>
            <div className="flex gap-2">
              <input
                className="input flex-1"
                placeholder="Short offline message…"
                value={beamMsg}
                maxLength={300}
                onChange={(e) => setBeamMsg(e.target.value)}
              />
              <button
                className="btn btn-primary btn-sm"
                disabled={!beamMsg.trim() || pairBusy}
                onClick={() => void createBeamMessage()}
              >
                Create QR
              </button>
            </div>
            <button
              className="btn btn-secondary btn-sm w-full"
              disabled={pairBusy}
              onClick={() => void createBeamLocation()}
            >
              <MapPin size={14} className="text-green" />
              Share my GPS location as QR / NFC
            </button>
            {beamCode && (
              <div className="space-y-2 border-t border-line pt-3">
                {beamQr && (
                  <div className="flex flex-col items-center rounded-xl border border-line bg-white p-3">
                    <img src={beamQr} alt="Offline signed event QR" className="h-44 w-44" />
                  </div>
                )}
                <div className="flex gap-2">
                  <input className="input flex-1 font-mono text-[11px]" readOnly value={beamCode} />
                  <button
                    className="btn btn-secondary px-3"
                    onClick={() => copyCode("beam", beamCode)}
                    aria-label="Copy message code"
                  >
                    {copied === "beam" ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                  {nfcSupported && (
                    <button
                      className="btn btn-secondary px-3"
                      onClick={() => void beamViaNfc(beamCode)}
                      aria-label="Send via NFC"
                    >
                      <Nfc size={14} />
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className="border-t border-line pt-3">
              <p className="mb-1.5 text-[12px] font-medium text-ink2">
                Receive someone&apos;s message / location QR or NFC:
              </p>
              <div className="flex gap-2">
                <input
                  className="input flex-1 font-mono text-[11px]"
                  placeholder="Paste BCE1:… code"
                  value={beamImport}
                  onChange={(e) => setBeamImport(e.target.value)}
                />
                {scannerSupported && (
                  <button
                    className="btn btn-secondary px-3"
                    onClick={() => void startScan("beam")}
                    aria-label="Scan message QR"
                  >
                    <ScanLine size={15} />
                  </button>
                )}
                {nfcSupported && (
                  <button
                    className="btn btn-secondary px-3"
                    onClick={() => void listenNfc("beam")}
                    aria-label="Read message via NFC"
                  >
                    <Nfc size={15} className={nfcListening ? "text-blue" : ""} />
                  </button>
                )}
              </div>
              <button
                className="btn btn-primary mt-2 w-full"
                disabled={!beamImport.trim() || pairBusy}
                onClick={() => void importBeam()}
              >
                Import verified message
              </button>
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );
}

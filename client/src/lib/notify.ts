import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { toast } from "./toast";

/**
 * Offline-capable notification dispatcher.
 *
 * Works with zero internet:
 *  - Always fires an in-app toast for high-signal mesh events.
 *  - Triggers browser/PWA Notifications (via ServiceWorkerRegistration when
 *    available, falling back to `new Notification`) if permission is granted.
 *  - Vibrates and plays a gentle synthesized Web Audio chime for SOS / alerts
 *    without requiring any external audio files.
 */

const NOTIFY_KEY = "beacon.notify";

export function isNotificationsEnabled(): boolean {
  try {
    return localStorage.getItem(NOTIFY_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setNotificationsEnabled(on: boolean): void {
  try {
    localStorage.setItem(NOTIFY_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function notificationPermission(): NotificationPermission | "unsupported" {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (Capacitor.isNativePlatform()) {
    try {
      const res = await LocalNotifications.requestPermissions();
      return res.display === "granted" ? "granted" : "denied";
    } catch {
      return "denied";
    }
  }
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "granted") return "granted";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

function playAlertTone(urgent: boolean): void {
  if (typeof window === "undefined") return;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  try {
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = urgent ? "triangle" : "sine";
    osc.frequency.setValueAtTime(urgent ? 880 : 660, ctx.currentTime);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (urgent ? 0.28 : 0.16));
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (urgent ? 0.3 : 0.18));
    window.setTimeout(() => void ctx.close().catch(() => {}), 500);
  } catch {
    /* audio blocked before user gesture */
  }
}

async function showSystemNotification(title: string, body: string, tag: string): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    try {
      const perm = await LocalNotifications.checkPermissions();
      if (perm.display === "granted") {
        await LocalNotifications.schedule({
          notifications: [
            {
              id: Math.floor(Date.now() % 2_000_000_000),
              title,
              body,
              extra: { tag },
            },
          ],
        });
      }
      return;
    } catch {
      /* fallback to web Notification below if available */
    }
  }
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.showNotification) {
        await reg.showNotification(title, { body, tag, icon: "/icon.svg" });
        return;
      }
    }
    new Notification(title, { body, tag, icon: "/icon.svg" });
  } catch {
    /* system notification unavailable */
  }
}

export function notifyInboundEvent(params: {
  kind: "sos" | "help" | "hazard" | "checkin" | "chat" | "alert";
  title: string;
  body: string;
  tag: string;
  urgent?: boolean;
}): void {
  if (!isNotificationsEnabled()) return;

  const variant = params.urgent ? "error" : params.kind === "checkin" ? "ok" : "info";
  const onChatPage = typeof window !== "undefined" && window.location.pathname.startsWith("/chat");

  // Avoid duplicate toast spam when actively looking at Chat for regular chat messages
  if (!(params.kind === "chat" && onChatPage && !document.hidden)) {
    toast(params.title, params.body, variant);
  }

  if (params.urgent && typeof navigator !== "undefined") {
    navigator.vibrate?.([180, 70, 180]);
    playAlertTone(true);
  } else if (params.kind === "chat" && typeof document !== "undefined" && document.hidden) {
    playAlertTone(false);
  }

  if (
    params.urgent ||
    (typeof document !== "undefined" && document.hidden) ||
    params.kind === "alert"
  ) {
    void showSystemNotification(params.title, params.body, params.tag);
  }
}

# Physical-device validation procedures

Beacon's mesh and native behaviours are validated in the browser/vitest
simulator and integration suites. The procedures below are the reproducible
protocol for validating on **real hardware**. Where hardware was unavailable,
the result is recorded as PENDING — simulator results are never a substitute
and are never presented as physical measurements.

## Status summary (2026-11-29)

| Scenario                                   | Status              | Notes                                                                                                                   |
| ------------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| WebRTC mesh over LAN (two laptops)         | PENDING             | no second device available in the dev environment                                                                       |
| Android nearby discovery (Wi-Fi Direct)    | PENDING             | no Android device + the native NearbyDiscovery plugin is scaffolded but unbuilt (no APK: no Android SDK in environment) |
| Foreground service / background networking | PENDING             | requires the APK                                                                                                        |
| Deep links (`beacon://…`)                  | PENDING             | requires the APK                                                                                                        |
| QR camera scan                             | PENDING             | requires two devices or printed QR                                                                                      |
| GPS accuracy vs manual pin                 | PENDING             | requires a device with real GPS                                                                                         |
| Offline sync end-to-end on device          | PARTIALLY VALIDATED | browser DevTools offline mode validates the same code paths on desktop                                                  |
| Battery impact                             | PENDING             | simulator battery figures are model estimates only                                                                      |

## Procedure 1 — WebRTC mesh over LAN (two laptops / laptop + phone browser)

1. Same Wi-Fi network, no internet needed. Start the portal: `npm run dev`.
2. Open the field app on device A (`http://<lan-ip>:5173`) and device B.
   Complete onboarding on both — each generates its own Ed25519 identity.
3. Verify: TopBar peer counts rise on both; send a chat message A→B.
4. Create an SOS on A **with B's network offline** (disable Wi-Fi on B):
   B must still receive it when reconnected (store-and-forward), delivery
   states advancing per the DeliveryStrip.
5. Record: mesh connection time (s), message propagation latency (stopwatch),
   SOS latency to server receipt (from the DeliveryStrip timestamps).

## Procedure 2 — Android nearby discovery + native transport (APK required)

1. Build the APK per `docs/MOBILE.md` (JDK 17, Android SDK 34).
2. Install on two Android 8+ devices; grant Nearby/Bluetooth permissions.
3. Enable emergency networking in Profile; confirm the foreground-service
   notification appears with pause/stop actions.
4. Verify device-to-device event propagation with Wi-Fi off entirely.
5. Force-stop the app and confirm networking stops (no OS bypass is claimed
   or implemented — the service must die with the process).
6. Record: discovery time, latency, CPU% (Android Profiler), battery %
   drop over 30 minutes idle vs active.

## Procedure 3 — QR emergency transfer

1. Device A: create an SOS offline → Profile → Emergency QR → show PNG.
2. Device B: Import SOS via QR (scan or paste the payload).
3. Verify: B's ingest triggers server verification; tampering the payload
   text before pasting must be rejected (signature mismatch).
4. Print a QR and scan it with the camera to validate optical scanning.

## Procedure 4 — GPS behaviour

1. Compare GPS fix vs manual pin placement on the map (accuracy readout).
2. Airplane mode: SOS creation must still pin via last-known GPS.
3. Record: time-to-first-fix (cold/warm), accuracy radius.

## Procedure 5 — Offline sync + storage

1. Load the app, create 3 SOS + 2 chat messages fully offline (DevTools or
   airplane mode).
2. Reload the browser (application restart) — outbox must persist (IndexedDB).
3. Reconnect — all five items flush, delivery states advance in order.
4. Fill storage: verify quota errors surface honestly (no silent loss).
5. Corrupt a map pack (edit bytes in the pack file) — integrity check must
   reject it; an interrupted download must resume or fail loudly.

## Reporting rule

Every result line in the status table must cite the device, OS version, app
version and date, or stay PENDING. Simulator numbers live only under
`research/simulation/` with their explicit scope notice.

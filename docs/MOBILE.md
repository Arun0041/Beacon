# Beacon Mobile — Capacitor Android build

The React PWA remains the primary target. The Android app wraps the same
bundle through Capacitor so all signed-event, mesh and sync logic is reused
unchanged — no duplicate business logic.

## Prerequisites

- JDK 17
- Android Studio (or CLI tools) with SDK Platform 34 + Build-Tools 34
- `ANDROID_HOME` set and platform-tools on PATH

## Build

```bash
npm install
npm run build
npm run cap:sync          # copies dist/ + plugins into android/
npx cap open android      # Android Studio: Build → Build APK(s)
# or CLI:
cd android && ./gradlew assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

The first `npx cap add android` generates the native project from
`client/capacitor.config.ts` (appId `in.beacon.app`, deep links via
`beacon://sos|map|family|missing`).

## Native capabilities

| Capability            | Mechanism                                                               | Notes                                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Notifications         | Capacitor LocalNotifications                                            | official-alert banners + SOS receipt confirmations                                                                                                                                     |
| Location              | Capacitor Geolocation                                                   | same permission model as the web app; manual pin fallback kept                                                                                                                         |
| Secure storage        | Android Keystore + EncryptedSharedPreferences                           | device identity seed and citizen encryption key migrated on first native run (see migration below)                                                                                     |
| Background networking | Capacitor community ForegroundService                                   | user-enabled emergency networking only; persistent visible notification with pause/resume/stop actions; stops on force-stop or OS termination (never bypasses OS restrictions)         |
| Nearby devices        | Wi-Fi Direct / Nearby discovery via the `NearbyDiscovery` native plugin | Android 8+, BLUETOOTH/NEARBY_WIFI_DEVICES permissions, radio availability required; integrated through the `MeshTransport` interface (`client/src/lib/native.ts`) with WebRTC fallback |

## Storage migration (browser → native)

On first native launch the app checks for an existing IndexedDB identity and
offers a one-time **identity backup export** (passphrase-encrypted seed
export from Profile → Device → Export identity). Restore imports the same
file. Pending outbox events ride the same signed-event pipeline after
restore — no emergency report is lost.

## Status

- **APK build: pending** — this environment has no Android SDK; build verified
  by instructions review only. Physical-device testing (nearby radios,
  background service, deep links) reported as pending.
- Web PWA compatibility: unaffected (all Phase-1/2/3 tests pass).

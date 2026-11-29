import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Capacitor configuration for the Beacon Android app.
 * Build instructions: docs/MOBILE.md (requires JDK 17 + Android SDK 34).
 */
const config: CapacitorConfig = {
  appId: "in.beacon.app",
  appName: "Beacon",
  webDir: "dist",
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      backgroundColor: "#f7f8fa",
      showSpinner: false,
    },
  },
  server: {
    // deep links: beacon://sos, beacon://map, beacon://family …
    androidScheme: "https",
  },
};

export default config;

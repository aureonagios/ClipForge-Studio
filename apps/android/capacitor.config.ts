import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Capacitor configuration for the Android build of ClipForge Studio.
 *
 * The Android app is a thin shell around the dashboard: the same React UI that
 * the browser and the desktop client use, bundled into the APK by
 * `npx cap copy`.
 */
const config: CapacitorConfig = {
  appId: 'app.clipforge.studio',
  appName: 'ClipForge Studio',
  webDir: '../dashboard/dist',

  server: {
    androidScheme: 'https',
    // The app talks to a ClipForge API running on the same network.
    // Point this at the machine that runs the API — for example
    //   http://192.168.1.20:4318
    // Leave it unset to use the emulator's own loopback (10.0.2.2).
    hostname: process.env.CLIPFORGE_ANDROID_API_HOST ?? 'http://127.0.0.1:4318',
    // The API serves plain HTTP on the LAN; the network-security config only
    // allows cleartext for loopback and private ranges.
    cleartext: true,
  },

  android: {
    allowMixedContent: true,
    backgroundColor: '#111823',
    webContentsDebuggingEnabled: false,
    // The app never reaches the public internet on its own — everything goes
    // through the API, which decides what gets published where.
    captureInput: true,
  },

  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      backgroundColor: '#111823',
      androidScaleType: 'CENTER_CROP',
      showSpinner: false,
      androidSpinnerStyle: 'small',
    },
  },
};

export default config;

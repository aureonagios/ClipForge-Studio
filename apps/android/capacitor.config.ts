import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.clipforge.studio',
  appName: 'ClipForge Studio',
  webDir: '../dashboard/dist',
  server: {
    // Point this at wherever the ClipForge API runs on your network.
    androidScheme: 'https',
  },
  android: {
    allowMixedContent: true,
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      backgroundColor: '#111823',
    },
  },
};

export default config;

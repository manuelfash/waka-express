# Android app setup

The Android project wraps the Waka Express app with Capacitor. For an emulator-only development APK, it can load the app from the local server over USB port forwarding. For an APK that works independently or on other devices, deploy the web app and API together over HTTPS.

## Prerequisites

- Node.js and npm
- Android Studio with the Android SDK installed
- For emulator development: Android Studio, its Android SDK, and the local Waka Express server
- For a shareable build: a deployed HTTPS Waka Express URL

## Sync and open Android Studio

In PowerShell, from the project folder, the checked-in Capacitor config points to the local server for an emulator-only APK:

```powershell
npm install
npm run android:sync
npm run android:open
```

Start the local app server and database, connect an Android emulator over ADB, then forward the port:

```powershell
adb reverse tcp:4173 tcp:4173
```

The emulator APK will use the app running on this computer and needs that server and port forward to remain available. It is for development and won’t work as a standalone installation on other devices. For a shareable APK, change `server.url` in `capacitor.config.json` to the deployed HTTPS address and set `cleartext` to `false` before syncing. The checked-in local URL and cleartext setting are for emulator development only. Android includes Internet and location permissions; rider location sharing remains opt-in.

Android Studio can build and install a debug app on an emulator or connected Android device. A Play Store release still needs a production signing key and release build configuration.

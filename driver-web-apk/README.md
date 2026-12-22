# Shishu Mandir Driver – Android app (web APK)

The driver web app (https://shishu-mandir-app.web.app) as an Android app. It is a **Trusted Web Activity**:
the app opens the website in Chrome, full screen, with the app's own icon and splash screen.

- Every deploy of the web app reaches the app at once; a new APK is only needed to change the app itself
- Push notifications from the web app (notices, messages, the 7 PM reminder) arrive as this app's
  notifications, even when the app is closed
- The camera, sign-in and everything else work exactly as in Chrome
- Phones without Chrome open the app in a built-in WebView instead (no push there)
- Package: `com.shishumandir.driverweb` (installs next to the older React Native app, `com.shishumandir.driver`).
  Version 2.0 replaces the WebView version 1.0 in place (same package and signing key)

## Full screen (no address bar)

Android shows the app without an address bar only when the website names this app and its signing key in
`public/.well-known/assetlinks.json` (deployed with Firebase Hosting). If the signing key ever changes, put the
new SHA-256 there (`.\gradlew.bat :app:signingReport`).

## Build (Windows)

```powershell
cd driver-web-apk
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr"
.\gradlew.bat assembleRelease
```

The APK: `app\build\outputs\apk\release\app-release.apk`

For the Play Store, build an App Bundle instead:

```powershell
.\gradlew.bat bundleRelease
```

The AAB: `app\build\outputs\bundle\release\app-release.aab`. It is signed with the key below (the upload key).

### Play Store notes

- Play App Signing: Google signs the app it sends to phones with its own key. Copy that key's SHA-256 from
  Play Console → Test and release → App integrity → App signing key certificate, and add it to
  `sha256_cert_fingerprints` in `public/.well-known/assetlinks.json` (keep the current one too), then deploy
  hosting. Without it, the app from Play shows an address bar at the top.
- Play only accepts apps that target a recent Android version (API 36 since 31 August 2026). Raise
  `targetSdk` when Google raises the requirement.

## Signing key – keep it safe

`shishu-mandir-driver.keystore` and `keystore.properties` (its password) are on the build computer only and are
not in Git. Keep a copy somewhere safe: phones only accept an update signed with the same key.
For each update, raise `versionCode` in `app/build.gradle`.

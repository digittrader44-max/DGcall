#!/usr/bin/env bash
# Builds the DG CALL Android APK (run by .github/workflows/android.yml; needs Node, JDK 21 and the Android SDK)
set -euo pipefail
cd "$(dirname "$0")"
npm install --no-audit --no-fund
rm -rf android
npx cap add android
python3 native/patch.py
npx cap sync android
cd android
chmod +x gradlew
./gradlew assembleDebug --no-daemon --stacktrace
ls -l app/build/outputs/apk/debug/

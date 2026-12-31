#!/usr/bin/env bash
# CallProof BD pilot — manual APK build (no Gradle).
# Needs: JDK 17 + Android SDK platform 34 + build-tools 34.0.0.
# Defaults point at ~/workspace/tools (this VM); override with env vars.
set -euo pipefail
cd "$(dirname "$0")"

JAVA_HOME="${JAVA_HOME:-$HOME/workspace/tools/jdk17}"
ANDROID_HOME="${ANDROID_HOME:-$HOME/workspace/tools/android-sdk}"
# GitHub runner: workflow may pass empty ANDROID_HOME, so fall back to runner SDK
[ -d "$ANDROID_HOME/build-tools" ] || ANDROID_HOME="/usr/local/lib/android/sdk"
BT="$ANDROID_HOME/build-tools/34.0.0"
ANDROID_JAR="$ANDROID_HOME/platforms/android-34/android.jar"
export JAVA_HOME ANDROID_HOME
export PATH="$JAVA_HOME/bin:$PATH"

OUT=build
rm -rf "$OUT"
mkdir -p "$OUT/res" "$OUT/classes" "$OUT/dex"

echo "== aapt2 compile + link =="
"$BT/aapt2" compile --dir app/res -o "$OUT/res.zip"
"$BT/aapt2" link -o "$OUT/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest app/AndroidManifest.xml \
  --min-sdk-version 26 --target-sdk-version 34 \
  --version-code 5 --version-name "0.4.0" \
  "$OUT/res.zip"

echo "== javac =="
find app/src -name '*.java' > "$OUT/sources.txt"
javac -encoding UTF-8 -source 8 -target 8 -bootclasspath "$ANDROID_JAR" \
  -d "$OUT/classes" @"$OUT/sources.txt" 2>/dev/null || \
javac -encoding UTF-8 --release 8 -cp "$ANDROID_JAR" -d "$OUT/classes" @"$OUT/sources.txt"

echo "== d8 =="
"$BT/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class')

echo "== package =="
cp "$OUT/unsigned.apk" "$OUT/with-dex.apk"
(cd "$OUT/dex" && zip -q ../with-dex.apk classes.dex)
"$BT/zipalign" -f 4 "$OUT/with-dex.apk" "$OUT/aligned.apk"

# Signing key: use $KEYSTORE if set, else the existing local debug keystore
# outside this repo (keeps the same signature as v0 so pilot phones upgrade
# in place). The keystore is never copied into the repo. CI has neither, so
# it generates a throwaway debug keystore there.
KEYSTORE="${KEYSTORE:-}"
if [ -z "$KEYSTORE" ] && [ -f "$HOME/workspace/your_files/callproof-v0/debug.keystore" ]; then
  KEYSTORE="$HOME/workspace/your_files/callproof-v0/debug.keystore"
fi
if [ -z "$KEYSTORE" ]; then
  KEYSTORE=debug.keystore
  if [ ! -f "$KEYSTORE" ]; then
    keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
      -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
      -dname "CN=CallProof BD Debug,O=CallProof,C=BD" >/dev/null 2>&1
  fi
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android \
  --key-pass pass:android --out callproof-pilot.apk "$OUT/aligned.apk"

echo "== verify =="
"$BT/apksigner" verify --verbose callproof-pilot.apk | sed -n "1,5p"
"$BT/aapt2" dump badging callproof-pilot.apk | sed -n "1,8p"
ls -lh callproof-pilot.apk
echo "OK: callproof-pilot.apk"

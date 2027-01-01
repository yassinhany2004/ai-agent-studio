#!/usr/bin/env bash
# AI Agent Studio — build the signed Android WebView wrapper APK.
#
# No Android SDK / Gradle is required: this script uses aapt2 (system package
# plus framework-res.apk), ECJ, android-31 stubs, R8/D8 and apksig. The jars
# are read from AIAS_APK_DEPS (default /tmp/android-deps) and downloaded with
# pinned SHA-256 checksums into android/build/deps if missing.
#
# Requirements: python3 (with Pillow), java 17, keytool, aapt2, unzip/zip
# info via python, and /usr/share/android-framework-res/framework-res.apk
# (override with AIAS_FRAMEWORK_RES).
#
# Environment overrides:
#   AIAS_APK_DEPS       dependency cache directory (default /tmp/android-deps)
#   AIAS_APP_URL        optional hosted server URL embedded in the wrapper
#                       (default http://127.0.0.1:8787/)
#   AIAS_FRAMEWORK_RES  framework resource APK for aapt2 -I
#   AIAS_KEYSTORE / AIAS_KEYSTORE_PASS / AIAS_KEY_ALIAS
#                       signing identity (default: generated once in
#                       android/build/signing/aias-dev.p12, ignored by git)
#   AIAS_APP_ID         application id written into the manifest (default
#                       com.aiagentstudio.app). A test build sets a different one
#                       so it installs next to the release app instead of trying
#                       to overwrite an app signed with another key.
#   AIAS_APP_LABEL      launcher label for that test build
#   AIAS_VERSION_CODE / AIAS_VERSION_NAME
#                       version stamped into the APK
#   AIAS_APK_SUFFIX     suffix on the output file name (e.g. "test")
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${AIAS_VERSION_NAME:-1.3.0}"
VERSION_CODE="${AIAS_VERSION_CODE:-5}"
PKG="com.aiagentstudio.app"
APP_ID="${AIAS_APP_ID:-$PKG}"
APP_LABEL="${AIAS_APP_LABEL:-}"
APK_SUFFIX="${AIAS_APK_SUFFIX:-}"
DEPS_DIR="${AIAS_APK_DEPS:-/tmp/android-deps}"
FRAMEWORK_RES="${AIAS_FRAMEWORK_RES:-/usr/share/android-framework-res/framework-res.apk}"
KEYSTORE="${AIAS_KEYSTORE:-$ROOT/android/build/signing/aias-dev.p12}"
KEYSTORE_PASS="${AIAS_KEYSTORE_PASS:-aias-dev}"
KEY_ALIAS="${AIAS_KEY_ALIAS:-aias-dev}"
SIGNER_NAME="${AIAS_SIGNER_NAME:-AIAS}"

for tool in python3 java keytool aapt2 sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: '$tool' was not found on PATH." >&2
    exit 1
  fi
done
if [ ! -f "$FRAMEWORK_RES" ]; then
  echo "error: framework-res.apk not found at $FRAMEWORK_RES" >&2
  exit 1
fi
mkdir -p "$DEPS_DIR" "$ROOT/android/build"

# ---------------------------------------------------------------------------
# 1. Pinned build dependencies
# ---------------------------------------------------------------------------
ensure_dep() {
  local name="$1" url="$2" want="$3"
  local dest="$DEPS_DIR/$name"
  if [ -f "$dest" ] && [ "$(sha256sum "$dest" | awk '{print $1}')" = "$want" ]; then
    return 0
  fi
  echo "Downloading $name ..."
  local tmp="$dest.part"
  if ! curl -fsSL --retry 3 --connect-timeout 20 -o "$tmp" "$url"; then
    rm -f "$tmp"
    echo "error: failed to download $url" >&2
    exit 1
  fi
  local got
  got="$(sha256sum "$tmp" | awk '{print $1}')"
  if [ "$got" != "$want" ]; then
    rm -f "$tmp"
    echo "error: checksum mismatch for $name: $got != $want" >&2
    exit 1
  fi
  mv "$tmp" "$dest"
}

ensure_dep ecj.jar \
  "https://repo1.maven.org/maven2/org/eclipse/jdt/ecj/3.33.0/ecj-3.33.0.jar" \
  "f7686c4960cf70c2ebc5c500a73a8cfc04541b730c18f1c5c21329889b137f45"
ensure_dep android.jar \
  "https://raw.githubusercontent.com/Sable/android-platforms/master/android-31/android.jar" \
  "d53c940da56e816deb259c3b43b667b43d82d8615029ee10fa5bff641ef0123d"
ensure_dep r8.jar \
  "https://dl.google.com/dl/android/maven2/com/android/tools/r8/8.3.37/r8-8.3.37.jar" \
  "59753e70a74f918389cc87f1b7d66b5c0862932559167425708ded159e3de439"
ensure_dep apksig.jar \
  "https://dl.google.com/dl/android/maven2/com/android/tools/build/apksig/8.5.2/apksig-8.5.2.jar" \
  "c4f6fdf2148490296f422a7eb37647ea11d1c3b02f1f2349c33ce257f3c29b1f"

ECJ_JAR="$DEPS_DIR/ecj.jar"
ANDROID_JAR="$DEPS_DIR/android.jar"
R8_JAR="$DEPS_DIR/r8.jar"
APKSIG_JAR="$DEPS_DIR/apksig.jar"

# ---------------------------------------------------------------------------
# 2. Signing identity (local development key, generated once)
# ---------------------------------------------------------------------------
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  echo "Generating development signing key at $KEYSTORE ..."
  keytool -genkeypair -keystore "$KEYSTORE" -storetype PKCS12 \
    -storepass "$KEYSTORE_PASS" -keypass "$KEYSTORE_PASS" \
    -alias "$KEY_ALIAS" -keyalg RSA -keysize 3072 -validity 10000 \
    -dname "CN=AI Agent Studio (Development), OU=Local, O=AI Agent Studio, L=Local, C=EG" >/dev/null 2>&1
fi

STAGE="$ROOT/android/build/stage"
rm -rf "$STAGE"
mkdir -p "$STAGE/assets" "$STAGE/res" "$STAGE/classes" "$STAGE/dex" "$STAGE/signer" "$ROOT/android/build/output"
trap 'rm -rf "$STAGE"' EXIT

# ---------------------------------------------------------------------------
# 3. Assets, launcher icons and resources
# ---------------------------------------------------------------------------
cp -R "$ROOT/android/assets/." "$STAGE/assets/"
cp -R "$ROOT/android/res/." "$STAGE/res/"

# A test build carries its own name and application id so it can sit next to the
# released app on the same phone. Component names in the manifest are fully
# qualified, so only the package attribute and the label move.
MANIFEST="$STAGE/AndroidManifest.xml"
cp "$ROOT/android/AndroidManifest.xml" "$MANIFEST"
python3 "$ROOT/android/tools/relabel.py" version "$MANIFEST" "$VERSION_CODE" "$VERSION"
if [ "$APP_ID" != "$PKG" ]; then
  python3 "$ROOT/android/tools/relabel.py" manifest "$MANIFEST" "$PKG" "$APP_ID"
  echo "application id: $APP_ID (release id stays $PKG)"
fi
if [ -n "$APP_LABEL" ]; then
  python3 "$ROOT/android/tools/relabel.py" label "$STAGE/res/values/strings.xml" "$APP_LABEL"
  echo "application label: $APP_LABEL"
fi

python3 - "$ROOT/public/icons/icon-512.png" "$STAGE/res" <<'PY'
import sys, os
from PIL import Image

src, res = sys.argv[1:3]
icon = Image.open(src).convert('RGBA')
legacy = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}
foreground = {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}
for density, size in legacy.items():
    d = os.path.join(res, 'mipmap-' + density)
    os.makedirs(d, exist_ok=True)
    icon.resize((size, size), Image.LANCZOS).save(os.path.join(d, 'ic_launcher.png'), optimize=True)
for density, canvas in foreground.items():
    d = os.path.join(res, 'mipmap-' + density)
    os.makedirs(d, exist_ok=True)
    fg = Image.new('RGBA', (canvas, canvas), (0, 0, 0, 0))
    side = int(round(canvas * 0.68))
    art = icon.resize((side, side), Image.LANCZOS)
    off = (canvas - side) // 2
    fg.alpha_composite(art, (off, off))
    fg.save(os.path.join(d, 'ic_launcher_foreground.png'), optimize=True)
print('icons generated from', src)
PY

echo "Compiling resources and linking APK shell..."
aapt2 compile --dir "$STAGE/res" -o "$STAGE/res.zip"
aapt2 link -o "$STAGE/base.apk" \
  -I "$FRAMEWORK_RES" \
  --manifest "$MANIFEST" \
  -A "$STAGE/assets" \
  "$STAGE/res.zip" \
  --min-sdk-version 24 \
  --target-sdk-version 31 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION"

# ---------------------------------------------------------------------------
# 4. Java shell -> DEX
# ---------------------------------------------------------------------------
echo "Compiling Java shell..."
mkdir -p "$STAGE/gen/com/aiagentstudio/app"
AIAS_APP_URL="${AIAS_APP_URL:-http://127.0.0.1:8787/}" python3 - "$STAGE/gen/com/aiagentstudio/app/AppConfig.java" <<'PY'
import os, sys
from urllib.parse import urlparse

url = os.environ["AIAS_APP_URL"].strip()
if not url:
    url = "http://127.0.0.1:8787/"
if not url.endswith("/"):
    url += "/"
parsed = urlparse(url)
origin = "%s://%s" % (parsed.scheme, parsed.netloc)

# A second address, tried only when the first cannot be reached at all (a
# blocked hostname, a dead domain). One build can then survive a hostname
# change instead of forcing a new APK on the phone.
fallback = os.environ.get("AIAS_FALLBACK_URL", "https://ai-agent-studio-fbws.onrender.com/").strip()
fallback_origin = ""
if fallback:
    if not fallback.endswith("/"):
        fallback += "/"
    fb = urlparse(fallback)
    fallback_origin = "%s://%s" % (fb.scheme, fb.netloc)

def java_str(value):
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")

out = (
    "package com.aiagentstudio.app;\n\n"
    "/** Build-time configuration injected by scripts/build_apk.sh. */\n"
    "public final class AppConfig {\n"
    '    public static final String START_URL = "%s";\n'
    '    public static final String APP_ORIGIN = "%s";\n'
    '    /** Tried only when the first address cannot be reached at all. */\n'
    '    public static final String FALLBACK_URL = "%s";\n'
    '    public static final String FALLBACK_ORIGIN = "%s";\n'
    "}\n"
) % (java_str(url), java_str(origin), java_str(fallback), java_str(fallback_origin))
with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.write(out)
PY
java -jar "$ECJ_JAR" -source 8 -target 8 -nowarn \
  -bootclasspath "$ANDROID_JAR" -cp "$ANDROID_JAR" \
  -d "$STAGE/classes" "$ROOT"/android/java/com/aiagentstudio/app/*.java \
  "$STAGE/gen/com/aiagentstudio/app/AppConfig.java"

echo "Converting bytecode to classes.dex..."
mapfile -t CLASS_FILES < <(find "$STAGE/classes" -name '*.class' | sort)
java -cp "$R8_JAR" com.android.tools.r8.D8 --release \
  --lib "$ANDROID_JAR" --min-api 24 \
  --output "$STAGE/dex" "${CLASS_FILES[@]}"
if [ ! -f "$STAGE/dex/classes.dex" ]; then
  echo "error: D8 did not produce classes.dex" >&2
  exit 1
fi

python3 - "$STAGE/base.apk" "$STAGE/dex/classes.dex" "$STAGE/unsigned.apk" <<'PY'
import shutil, sys, zipfile
base, dex, out = sys.argv[1:4]
shutil.copyfile(base, out)
with zipfile.ZipFile(out, "a", zipfile.ZIP_DEFLATED) as zf:
    info = zipfile.ZipInfo("classes.dex", date_time=(2020, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    with open(dex, "rb") as fh:
        zf.writestr(info, fh.read())
PY

# ---------------------------------------------------------------------------
# 5. Sign (v1 + v2) and verify
# ---------------------------------------------------------------------------
echo "Compiling apksig helper..."
java -jar "$ECJ_JAR" -source 8 -target 8 -nowarn -cp "$APKSIG_JAR" \
  -d "$STAGE/signer" "$ROOT/android/tools/ApkSign.java"

OUT="$ROOT/android/build/output/ai-agent-studio${APK_SUFFIX:+-$APK_SUFFIX}-$VERSION.apk"
java -cp "$STAGE/signer:$APKSIG_JAR" ApkSign sign \
  "$STAGE/unsigned.apk" "$OUT" "$KEYSTORE" "$KEYSTORE_PASS" "$KEY_ALIAS" "$SIGNER_NAME"

echo "Verifying signature and manifest..."
java -cp "$STAGE/signer:$APKSIG_JAR" ApkSign verify "$OUT" --print-certs
aapt2 dump badging "$OUT" | grep -E "^(package|sdkVersion|targetSdkVersion|application-label:|launchable-activity:)" || true

python3 - "$OUT" <<'PY'
import hashlib, os, sys, zipfile
apk = sys.argv[1]
with open(apk, 'rb') as f:
    digest = hashlib.sha256(f.read()).hexdigest()
with zipfile.ZipFile(apk) as z:
    names = sorted(z.namelist())
    required = ['AndroidManifest.xml', 'classes.dex', 'resources.arsc', 'assets/offline.html']
    missing = [n for n in required if n not in names]
    if missing:
        raise SystemExit('missing APK entries: ' + ', '.join(missing))
    print('apk=%s size=%d sha256=%s entries=%d' % (apk, os.path.getsize(apk), digest, len(names)))
with open(apk + '.sha256', 'w') as f:
    f.write(digest + '  ' + os.path.basename(apk) + '\n')
PY
echo "APK ready: $OUT"

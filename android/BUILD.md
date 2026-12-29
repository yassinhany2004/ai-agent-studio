# Building the companion APK

`scripts/build_apk.sh` builds a signed release APK without Gradle. What it needs
on the machine:

| Piece | Where to get it |
| --- | --- |
| `aapt2` | Android build-tools (`build-tools_r34-linux.zip` from dl.google.com), or the Debian `aapt` package |
| `android.jar` | SDK platform, or the pinned copy the script downloads |
| `ecj`, `r8`, `apksig` jars | downloaded and checksum-verified by the script |
| `java` (11+) | any JDK |
| `python3` + Pillow | for the launcher icons |

Point the script at the tools:

```bash
export PATH="$PWD/../android-tools/android-14:$PATH"   # aapt2, apksigner, zipalign
export AIAS_FRAMEWORK_RES="$PWD/../android-tools/android.jar"
export AIAS_APK_DEPS="$PWD/../android-tools/deps"
export AIAS_APP_URL="https://ai-agent-studio-fbws.onrender.com/"
export AIAS_KEYSTORE="$HOME/keys/aias-release.p12"
export AIAS_KEYSTORE_PASS="$(cat "$HOME/keys/keystore-pass.txt")"
export AIAS_KEY_ALIAS=aias-release
bash scripts/build_apk.sh
```

Output: `android/build/output/ai-agent-studio-<version>.apk` plus its `.sha256`.

Notes that matter:

- `aapt2 link -I` accepts a platform `android.jar` (it carries `resources.arsc`),
  so no `framework-res.apk` is needed.
- The signing key is **not** in the repo. Lose it and the next build is a
  different app to Android: an update will refuse to install over this one.
- The application id is `com.aiagentstudio.app`. The older TWA wrapper is
  `com.aiagentstudio.twa`, a separate app; installing both is fine.

#!/usr/bin/env bash
# Ставит JDK и Android cmdline-tools внутрь репозитория. Без root и sudo.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TC="$ROOT/.toolchain"
SDK="$TC/android-sdk"
mkdir -p "$TC" "$SDK/cmdline-tools"

if [ ! -x "$TC/jdk21/bin/javac" ]; then
  echo "== JDK"
  curl -fL --retry 3 -o "$TC/jdk.tar.gz" \
    "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jdk/hotspot/normal/eclipse?project=jdk"
  mkdir -p "$TC/jdk21"
  tar -xzf "$TC/jdk.tar.gz" -C "$TC/jdk21" --strip-components=1
  rm -f "$TC/jdk.tar.gz"
fi

if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
  echo "== cmdline-tools"
  curl -fL --retry 3 -o "$TC/cmdline.zip" \
    "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
  rm -rf "$SDK/cmdline-tools/latest"
  unzip -q -o "$TC/cmdline.zip" -d "$TC/tmp-cmdline"
  mv "$TC/tmp-cmdline/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -rf "$TC/tmp-cmdline" "$TC/cmdline.zip"
fi

export JAVA_HOME="$TC/jdk21"
export ANDROID_HOME="$SDK"
export ANDROID_SDK_ROOT="$SDK"
export PATH="$JAVA_HOME/bin:$SDK/cmdline-tools/latest/bin:$SDK/platform-tools:$PATH"

yes | sdkmanager --sdk_root="$SDK" --licenses >/dev/null 2>&1 || true
yes | sdkmanager --sdk_root="$SDK" "platform-tools" "platforms;android-35" "build-tools;35.0.0"

"$JAVA_HOME/bin/javac" -version
sdkmanager --sdk_root="$SDK" --list_installed

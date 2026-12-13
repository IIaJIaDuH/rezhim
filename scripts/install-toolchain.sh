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

# Same revision as the CI runner. Keep any existing local "latest" untouched.
CLI="$SDK/cmdline-tools/22.0"
if [ ! -x "$CLI/bin/sdkmanager" ]; then
  echo "== cmdline-tools"
  tmp="$(mktemp -d "$TC/cmdline.XXXXXXXX")"
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fL --retry 3 -o "$tmp/cmdline.zip" \
    "https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip"
  printf '%s  %s\n' 4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583 "$tmp/cmdline.zip" | sha256sum --check -
  unzip -q "$tmp/cmdline.zip" -d "$tmp"
  mv -T "$tmp/cmdline-tools" "$CLI"
fi

export JAVA_HOME="$TC/jdk21"
export ANDROID_HOME="$SDK"
export ANDROID_SDK_ROOT="$SDK"
export PATH="$JAVA_HOME/bin:$CLI/bin:$SDK/platform-tools:$PATH"

sdkmanager --sdk_root="$SDK" --licenses
sdkmanager --sdk_root="$SDK" "platform-tools" "platforms;android-37.0" "build-tools;37.0.0"

"$JAVA_HOME/bin/javac" -version
sdkmanager --sdk_root="$SDK" --list_installed

#!/usr/bin/env bash
# Собирает debug APK целиком: веб-сборка, синк в Android, Gradle.
# Всё состояние (JDK, SDK, Gradle, npm) — внутри репозитория, потому что $HOME здесь read-only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

source scripts/env-android.sh
export GRADLE_USER_HOME="$ROOT/.gradle-home"
export ANDROID_USER_HOME="$ROOT/.android"
export XDG_CONFIG_HOME="$ROOT/.config"
export XDG_CACHE_HOME="$ROOT/.cache"
export XDG_STATE_HOME="$ROOT/.state"
export GRADLE_OPTS="-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=10808 -Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=10808"
mkdir -p "$ANDROID_USER_HOME" "$XDG_CONFIG_HOME"

printf 'store-dir=.pnpm-store\ncache-dir=.cache/pnpm\nstate-dir=.state/pnpm\n' > .npmrc

pnpm exec vite build
node_modules/.bin/cap sync android

printf 'sdk.dir=%s\n' "$ANDROID_HOME" > android/local.properties
( cd android && ./gradlew assembleDebug --no-daemon )

ls -lh android/app/build/outputs/apk/debug/app-debug.apk

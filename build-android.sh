#!/usr/bin/env bash
# Воспроизводимая сборка APK «Режима» без установки чего-либо.
#
# Тулчейн ищется в репозитории: JDK и Android SDK в .toolchain/, Gradle —
# обёртка проекта (android/gradlew) и кэш в .gradle-home/. Ничего не
# скачивается и не ставится: если тулчейна нет, скрипт честно сообщает, чего
# не хватает, и выходит с кодом 1.
#
#   ./build-android.sh              debug APK (свой debug-ключ, ставится на телефон)
#   ./build-android.sh release      release APK, подписанный своим ключом
#   ./build-android.sh genkey       создать только свой разработческий ключ
#
# SKIP_WEB=1 — не пересобирать веб (взять то, что уже лежит в
# android/app/src/main/assets/public). Полезно, пока чужие правки в App.tsx
# ссылаются на ещё не написанные модули: нативную часть это не меняет.
#
# Ключ подписи находится в исключённом из Git каталоге .rezhim-signing/
# или доверенном REZHIM_SIGN_DIR. Пароли не попадают в командную строку и вывод.
#
# Существующие scripts/ не трогаются.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

MODE="${1:-debug}"
# Ключ вне отслеживаемых исходников. Родительский каталог здесь только для
# чтения, поэтому берём каталог внутри репозитория, который .gitignore
# исключает целиком (.rezhim-signing/, *.keystore, signing.env). Переопределяется
# через REZHIM_SIGN_DIR — например на съёмный носитель.
SIGN_DIR="${REZHIM_SIGN_DIR:-$ROOT/.rezhim-signing}"
SIGN_ENV="${REZHIM_SIGN_ENV:-$SIGN_DIR/signing.env}"
KEYSTORE="$SIGN_DIR/rezhim-dev.keystore"
KEY_ALIAS="rezhim"
OUT_DIR="$ROOT/artifacts"

# ------------------------------------------------------------------ окружение
JDK="$ROOT/.toolchain/jdk21"
SDK="$ROOT/.toolchain/android-sdk"

missing=()
need() { [ -e "$1" ] || missing+=("$2"); }
need "$JDK/bin/javac"            "JDK 21: $JDK/bin/javac (установку здесь не делаем)"
need "$SDK/platforms"            "Android SDK platforms: $SDK/platforms"
need "$SDK/build-tools"          "Android SDK build-tools: $SDK/build-tools"
need "$SDK/platform-tools/adb"   "Android platform-tools: $SDK/platform-tools/adb"
need "$ROOT/android/gradlew"     "Gradle wrapper проекта: $ROOT/android/gradlew"
if [ "${SKIP_WEB:-0}" != "1" ]; then
  need "$ROOT/node_modules/.bin/tsc"  "node_modules/.bin/tsc (нужен pnpm install)"
  need "$ROOT/node_modules/.bin/vite" "node_modules/.bin/vite (нужен pnpm install)"
  need "$ROOT/node_modules/.bin/cap"  "node_modules/.bin/cap (нужен pnpm install)"
fi

if [ "${#missing[@]}" -gt 0 ]; then
  echo "Блокировка: нет инструментов сборки. Ничего не устанавливаем." >&2
  for m in "${missing[@]}"; do echo "  - $m" >&2; done
  exit 1
fi

# HOME на этой машине только для чтения — уводим состояние в репозиторий.
mkdir -p "$ROOT/.home" "$ROOT/.config" "$ROOT/.cache" "$ROOT/.state" "$ROOT/.android" "$OUT_DIR"
export HOME="$ROOT/.home"
export JAVA_HOME="$JDK"
export ANDROID_HOME="$SDK"
export ANDROID_SDK_ROOT="$SDK"
export ANDROID_USER_HOME="$ROOT/.android"
export GRADLE_USER_HOME="$ROOT/.gradle-home"
export XDG_CONFIG_HOME="$ROOT/.config"
export XDG_CACHE_HOME="$ROOT/.cache"
export XDG_STATE_HOME="$ROOT/.state"
export PATH="$JAVA_HOME/bin:$SDK/platform-tools:$PATH"

BUILD_TOOLS="$(ls -1 "$SDK/build-tools" | sort -V | tail -1)"
AAPT="$SDK/build-tools/$BUILD_TOOLS/aapt"
APKSIGNER="$SDK/build-tools/$BUILD_TOOLS/apksigner"
ZIPALIGN="$SDK/build-tools/$BUILD_TOOLS/zipalign"

# ------------------------------------------------------------- секреты подписи
# Файл секретов: KEYSTORE_PASSWORD=... KEY_PASSWORD=... (права 600).
load_sign_env() {
  if [ ! -f "$SIGN_ENV" ]; then
    echo "Нет файла секретов: $SIGN_ENV" >&2
    echo "Создайте свой ключ: ./build-android.sh genkey" >&2
    exit 1
  fi
  local perms
  perms="$(stat -c '%a' "$SIGN_ENV")"
  if [ "$perms" != "600" ] && [ "$perms" != "400" ]; then
    echo "Файл секретов $SIGN_ENV имеет права $perms, нужно 600." >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  set -a; . "$SIGN_ENV"; set +a
  : "${KEYSTORE_PASSWORD:?в $SIGN_ENV нет KEYSTORE_PASSWORD}"
  : "${KEY_PASSWORD:?в $SIGN_ENV нет KEY_PASSWORD}"
}

genkey() {
  mkdir -p "$SIGN_DIR"
  chmod 700 "$SIGN_DIR"
  if [ -f "$KEYSTORE" ]; then
    echo "Ключ уже есть: $KEYSTORE"
    return
  fi
  # Пароль генерируется и не печатается: попадает только в файл 600.
  # PKCS12 не поддерживает разные пароли хранилища и ключа — берём один на оба,
  # иначе apksigner не сможет достать ключ (BadPaddingException).
  local storepass
  storepass="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-24)"
  umask 077
  printf 'KEYSTORE_PASSWORD=%s\nKEY_PASSWORD=%s\n' "$storepass" "$storepass" > "$SIGN_ENV"
  chmod 600 "$SIGN_ENV"
  # keytool читает пароль из переменной окружения: в argv его нет.
  export REZHIM_STOREPASS="$storepass"
  "$JDK/bin/keytool" -genkeypair \
    -keystore "$KEYSTORE" -alias "$KEY_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 -storetype PKCS12 \
    -storepass:env REZHIM_STOREPASS -keypass:env REZHIM_STOREPASS \
    -dname "CN=Rezhim dev, OU=local, O=rezhim, C=RU" >/dev/null
  unset REZHIM_STOREPASS
  chmod 600 "$KEYSTORE"
  echo "Создан разработческий ключ: $KEYSTORE (права 600)"
  echo "Секреты: $SIGN_ENV (права 600), в вывод не печатались"
  echo "Это НЕ продакшн-ключ: происхождение подписи ничем не подтверждено."
}

# ------------------------------------------------------------------- веб-сборка
# Проверяем TypeScript так же, как CI. SKIP_WEB предназначен для локальной
# итерации, а не для подписанного релиза.
# genkey веб не трогает вообще.
if [[ "$MODE" == release && "${SKIP_WEB:-0}" == 1 ]]; then
  echo "Подписанный релиз нельзя собирать со старыми веб-ресурсами (SKIP_WEB=1)." >&2
  exit 1
fi
if [ "$MODE" = "genkey" ]; then
  :
elif [ "${SKIP_WEB:-0}" = "1" ]; then
  # Веб не пересобираем (чужие незавершённые импорты в App.tsx), но cap sync
  # всё равно нужен: он переносит capacitor.config.ts и манифест в Android.
  if [ -f "$ROOT/dist/index.html" ] && [ -x "$ROOT/node_modules/.bin/cap" ]; then
    echo "== веб: vite build пропущен (SKIP_WEB=1), cap sync по существующему dist/"
    "$ROOT/node_modules/.bin/cap" sync android
  else
    echo "== веб: пропущен (SKIP_WEB=1), используются уже синхронизированные ассеты"
  fi
else
  echo "== веб (vite build)"
  "$ROOT/node_modules/.bin/vite build"
  echo "== синхронизация в Android"
  "$ROOT/node_modules/.bin/cap" sync android
fi

printf 'sdk.dir=%s\n' "$SDK" > android/local.properties

# --------------------------------------------------------------------- gradle
case "$MODE" in
  debug|release|genkey) ;;
  *) echo "Неизвестный режим: $MODE (ожидается debug | release | genkey)" >&2; exit 1 ;;
esac

if [ "$MODE" != "genkey" ]; then
  ( cd android && ./gradlew --no-daemon "assemble$(echo "${MODE^}")" )
else
  genkey
  exit 0
fi

# ------------------------------------------------------------------- подпись
case "$MODE" in
  debug)
    SRC="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
    OUT="$OUT_DIR/rezhim-debug.apk"
    [ -f "$SRC" ] || { echo "Нет $SRC" >&2; exit 1; }
    cp -f "$SRC" "$OUT"
    ;;
  release)
    UNSIGNED="$ROOT/android/app/build/outputs/apk/release/app-release-unsigned.apk"
    [ -f "$UNSIGNED" ] || { echo "Нет $UNSIGNED" >&2; exit 1; }
    load_sign_env
    [ -f "$KEYSTORE" ] || { echo "Нет ключа: $KEYSTORE (./build-android.sh genkey)" >&2; exit 1; }
    ALIGNED="$OUT_DIR/.rezhim-release-aligned.apk"
    OUT="$OUT_DIR/rezhim-release.apk"
    "$ZIPALIGN" -f -p 4 "$UNSIGNED" "$ALIGNED"
    # Пароли передаются через env:, а не аргументами командной строки.
    "$APKSIGNER" sign \
      --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
      --ks-pass env:KEYSTORE_PASSWORD --key-pass env:KEY_PASSWORD \
      --out "$OUT" "$ALIGNED"
    rm -f "$ALIGNED"
    ;;
esac

# ------------------------------------------------------------------- отчёт
echo
echo "== артефакт"
ls -l "$OUT"
SIZE="$(stat -c '%s' "$OUT")"
echo "размер: $SIZE байт ($(( SIZE / 1024 / 1024 )) МиБ, лимит ТЗ — 12 МиБ)"
sha256sum "$OUT"

echo
echo "== подпись"
"$APKSIGNER" verify --print-certs "$OUT" 2>&1 | sed -e 's/^/  /'

echo
echo "== разрешения и метки из собранного APK"
"$AAPT" dump permissions "$OUT" 2>/dev/null | sed -e 's/^/  /'
"$AAPT" dump badging "$OUT" 2>/dev/null | grep -E "^package:|^application-label:" | sed -e 's/^/  /'

echo
echo "== состояние git: сборочное состояние и секреты не должны попадать в индекс"
for p in .android .config .gradle-home .home .toolchain artifacts .npmrc android/local.properties; do
  if git check-ignore -q "$p" 2>/dev/null; then echo "  ignored: $p"; else echo "  ВНИМАНИЕ, не в .gitignore: $p"; fi
done

echo
echo "Готово: $OUT"
echo "На реальном телефоне (S23 Ultra) не проверено: установка, перезагрузка, срабатывание будильника."

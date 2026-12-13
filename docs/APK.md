# Сборка и установка APK

Сборка идёт целиком внутри репозитория: JDK 21, Android SDK 37.0 и Gradle живут в `.toolchain/`,
`.gradle-home/`, `.android/`. Ни root, ни sudo, ни Android Studio не нужны — `$HOME` на этой машине
только для чтения, поэтому HOME подменяется на `.home/`.

```bash
bash scripts/install-toolchain.sh   # один раз: JDK + cmdline-tools + platform 37.0
HOME=$PWD/.home bash scripts/build-apk.sh
```

Результат: `android/app/build/outputs/apk/debug/app-debug.apk` (~4,7 МБ, debug-подпись).

## Установка на телефон

1. Включить «Для разработчиков» → «Отладка по USB» (или просто скачать APK на телефон).
2. `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`, либо открыть файл в проводнике
   телефона и подтвердить установку из неизвестного источника.
3. Play Protect один раз предупредит — «Всё равно установить».

Debug-подпись годится только для своего телефона. Для раздачи обновлений нужен release-ключ:
`keytool -genkeypair`, затем `assembleRelease` с `signingConfigs`. Не делаем, пока не попросят.

## Обновления

Файл раздаётся с своего сервера; [Obtainium](https://github.com/ImranR98/Obtainium) на телефоне
проверяет URL и ставит новую версию. Версия поднимается в `android/app/build.gradle`
(`versionCode`/`versionName`).

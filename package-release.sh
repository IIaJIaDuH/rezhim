#!/usr/bin/env bash
# Только локальная упаковка уже собранного приложения. Ничего не устанавливает.
set -euo pipefail
ROOT="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' 'Не найден python3: установку инструментов выполняет владелец окружения, не упаковщик.' >&2
  exit 2
fi
exec python3 "$ROOT/deploy/package_release.py" --root "$ROOT" "$@"

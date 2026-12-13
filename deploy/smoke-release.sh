#!/usr/bin/env bash
# Cold-start an archive built by package-release.sh on a loopback port.
set -euo pipefail
if [[ "$#" != 1 || ! -f "$1" ]]; then
  echo "Usage: bash deploy/smoke-release.sh artifacts/rezhim-web-server-<version>-<hash>.tar.gz" >&2
  exit 2
fi
archive="$(realpath -- "$1")"
tmp="$(mktemp -d)"
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
tar -xzf "$archive" -C "$tmp" --no-same-owner --no-same-permissions
roots=("$tmp"/rezhim-web-server-*)
[[ "${#roots[@]}" == 1 && -f "${roots[0]}/release-manifest.json" ]]
ln -s "${roots[0]}" "$tmp/current"
cd -- "$tmp/current/apps/server"
npm ci --omit=dev --ignore-scripts=false
REZHIM_DB="$tmp/smoke.sqlite" REZHIM_HOST=127.0.0.1 REZHIM_PORT=0 \
  REZHIM_LOG_LEVEL=info REZHIM_PUSH_ENABLED=0 REZHIM_PUSH_WORKER=0 \
  node "$tmp/current/apps/server/dist/index.js" >"$tmp/server.log" 2>&1 &
pid=$!
url=
for ((i=0; i<100; ++i)); do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  url="$(grep -Eo 'http://127\.0\.0\.1:[0-9]+' "$tmp/server.log" | tail -n 1 || true)"
  if [[ -n "$url" ]]; then break; fi
  sleep .1
done
if [[ -z "$url" ]] || ! curl --noproxy '*' --fail --silent --show-error --max-time 5 "$url/health" |
  node --input-type=module -e 'import { readFileSync } from "node:fs"; if (JSON.parse(readFileSync(0, "utf8")).ok !== true) process.exit(1)'; then
  cat "$tmp/server.log" >&2
  exit 1
fi
echo "Unpacked release started with production dependencies and fresh SQLite; /health OK."

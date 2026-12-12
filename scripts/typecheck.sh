#!/usr/bin/env bash
# tsc --noEmit, failing only on errors in our own src/ (a dependency ships .ts sources with a strictness error we can't fix).
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=$(npx tsc --noEmit -p . 2>&1)
if printf '%s\n' "$OUT" | grep -q '^src/'; then printf '%s\n' "$OUT" | grep -A2 '^src/' | head -80; echo "typecheck failed" >&2; exit 4; fi
echo "typecheck ok (src/)"

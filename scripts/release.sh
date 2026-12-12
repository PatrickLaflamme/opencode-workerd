#!/usr/bin/env bash
# Build and ship opencode-workerd from /projects/opencode-workerd. Run by the release tools (src/release.ts) inside the
# opencode-workerd project container; CLOUDFLARE_API_TOKEN is passed only to this process and is scoped to ONE Worker.
#   release.sh fingerprint     prints "fingerprint tree=<git tree of the working files> head=<HEAD> dirty=<changed files>"
#   release.sh deploy-test     wrangler deploy --env test           (opencode-workerd-test; token: Editor on that Worker only)
#   release.sh upload-primary  wrangler versions upload (top level) (new opencode-workerd version, NOT deployed; backup deploys it)
# Builds run on local disk under /tmp (the project directory is an R2 mount: slow and not POSIX). The container image is
# pinned by digest in wrangler.jsonc and --containers-rollout=none keeps it, so no Docker is needed.
set -euo pipefail
MODE=${1:?usage: release.sh fingerprint|deploy-test|upload-primary}
SRC=${RELEASE_SRC:-/projects/opencode-workerd}
WORK=/tmp/oc-release
B=$WORK/build
mkdir -p "$B"
[ -d "$SRC/.git" ] || { echo "no git checkout at $SRC: run release_seed first" >&2; exit 3; }
HEAD=$(git -C "$SRC" rev-parse HEAD 2>/dev/null || echo none)
DIRTY=$(git -C "$SRC" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
# Fresh copy of tracked + untracked (not ignored) files; node_modules is kept between runs while the container lives.
find "$B" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
(cd "$SRC" && git ls-files -z -co --exclude-standard | tar --null -T - -cf -) | tar -xf - -C "$B"
cd "$B"
TREE=$(git init -q . && git add -A && git write-tree)
rm -rf .git
echo "fingerprint tree=$TREE head=$HEAD dirty=$DIRTY"
[ "$MODE" = fingerprint ] && exit 0

LOCK=$(sha256sum package-lock.json | cut -c1-16)
if [ ! -f "node_modules/.oc-lock-$LOCK" ]; then
  echo "npm ci (lock $LOCK)..."
  rm -rf node_modules
  npm ci --no-audit --no-fund --loglevel=error
  touch "node_modules/.oc-lock-$LOCK"
fi
echo "typecheck..."
TSC=$(npx tsc --noEmit -p . 2>&1 || true)
if printf '%s\n' "$TSC" | grep -q '^src/'; then printf '%s\n' "$TSC" | grep -A2 '^src/' | head -60; echo "typecheck failed" >&2; exit 4; fi
MSG="oc-release tree=$TREE head=${HEAD:0:12} dirty=$DIRTY"
case "$MODE" in
  deploy-test)
    npx wrangler deploy --env test --containers-rollout=none --message "$MSG" 2>&1 ;;
  upload-primary)
    npx wrangler versions upload --env="" --message "$MSG" --tag "t-${TREE:0:12}" 2>&1 ;;
  *) echo "unknown mode $MODE" >&2; exit 2 ;;
esac

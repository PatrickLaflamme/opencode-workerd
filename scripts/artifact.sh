#!/usr/bin/env bash
# Build once on main, reuse the exact bundle for backup.
#
#   artifact.sh build [--no-upload]
#       wrangler deploy --dry-run --outdir dist-artifact (bundle is identical for primary/test/backup: env differences are
#       bindings and vars, not code), writes dist-artifact/manifest.json {commit, sha256, wrangler_config_sha256, ...} and
#       uploads index.js + manifest.json to R2 $ARTIFACT_BUCKET/$ARTIFACT_PREFIX/<commit>/ (R2 S3 keys or a token with R2 write).
#   artifact.sh fetch <commit>|live
#       <commit>: download that artifact from R2 into dist-backup/<commit>/ and verify its sha256 against the manifest
#       (and against $EXPECTED_SHA256 when set). live: fallback, take the bundle the live opencode-workerd (primary) runs,
#       from GET /workers/scripts/opencode-workerd/content/v2 (needs Workers Scripts Read).
#   artifact.sh deploy-backup <commit>|live [--dry-run]
#       fetch + verify, then: wrangler deploy <dir>/index.js --no-bundle --env backup --containers-rollout=none.
#       Refuses when wrangler.jsonc differs from the one the artifact was built with (bindings must match the code) unless
#       FORCE_CONFIG=1. Backup is deployed only by Cloudflare Manager: no Worker or build holds a credential for it.
#
# Credentials come from the environment (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID); nothing is printed.
set -euo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
ARTIFACT_BUCKET=${ARTIFACT_BUCKET:-opencode-workerd-projects}
ARTIFACT_PREFIX=${ARTIFACT_PREFIX:-release-artifacts}
OUT=dist-artifact
WR=(npx wrangler)
export WRANGLER_SEND_METRICS=false
# R2 access: S3 keys for the bucket (R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY, via scripts/r2-s3.mjs) when set, else wrangler r2
# (needs a token with R2 write/read on the bucket).
r2_put() { if [ -n "${R2_ACCESS_KEY_ID:-}" ]; then node scripts/r2-s3.mjs put "$ARTIFACT_BUCKET" "$1" "$2" "$3" >/dev/null; else "${WR[@]}" r2 object put "$ARTIFACT_BUCKET/$1" --file "$2" --content-type "$3" --remote >/dev/null; fi; }
r2_get() { if [ -n "${R2_ACCESS_KEY_ID:-}" ]; then node scripts/r2-s3.mjs get "$ARTIFACT_BUCKET" "$1" "$2" >/dev/null; else "${WR[@]}" r2 object get "$ARTIFACT_BUCKET/$1" --file "$2" --remote >/dev/null; fi; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
is_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
# Full 40-hex commit of the source: Workers Builds sets WORKERS_CI_COMMIT_SHA (a branch name like "main" for manual builds,
# so only a real sha counts), else the checkout's HEAD. Never fall back to a non-unique key.
commit_sha() {
  local c=${WORKERS_CI_COMMIT_SHA:-}
  if is_sha "$c"; then echo "$c"; return; fi
  c=$(git rev-parse HEAD 2>/dev/null || true)
  if is_sha "$c"; then echo "$c"; return; fi
  die "cannot determine the commit sha (WORKERS_CI_COMMIT_SHA='${WORKERS_CI_COMMIT_SHA:-}', git HEAD='$c')"
}
die() { echo "artifact: $*" >&2; exit 1; }

build() {
  local upload=1
  [ "${1:-}" = --no-upload ] && upload=0
  local commit; commit=$(commit_sha)
  local dirty; dirty=$(git status --porcelain --untracked-files=no | wc -l | tr -d ' ')
  rm -rf "$OUT"
  "${WR[@]}" deploy --dry-run --outdir "$OUT" --containers-rollout=none >"$OUT.log" 2>&1 || { tail -40 "$OUT.log" >&2; die "bundle failed"; }
  [ -f "$OUT/index.js" ] || die "no $OUT/index.js"
  local extra; extra=$(find "$OUT" -type f ! -name index.js ! -name index.js.map ! -name README.md | head -1)
  [ -z "$extra" ] || die "bundle has extra modules ($extra): artifact.sh only ships single-module bundles"
  local s; s=$(sha "$OUT/index.js")
  python3 - "$OUT/manifest.json" "$commit" "$s" "$(stat -c %s "$OUT/index.js")" "$(sha wrangler.jsonc)" "$dirty" "$("${WR[@]}" --version 2>/dev/null | tail -1)" <<'PY'
import json, sys, datetime
p, commit, s, size, cfg, dirty, wv = sys.argv[1:]
json.dump({"commit": commit, "sha256": s, "size": int(size), "wrangler_config_sha256": cfg, "dirty_files": int(dirty),
           "wrangler": wv, "built_at": datetime.datetime.now(datetime.timezone.utc).isoformat()}, open(p, "w"), indent=2)
PY
  echo "artifact built: commit=${commit:0:12} sha256=$s size=$(stat -c %s "$OUT/index.js")"
  [ "$dirty" = 0 ] || echo "artifact: warning: $dirty modified tracked file(s); the artifact is not exactly commit ${commit:0:12}" >&2
  if [ "$upload" = 1 ]; then
    [ "$dirty" = 0 ] || [ "${ALLOW_DIRTY:-0}" = 1 ] || die "refusing to upload a dirty tree as commit ${commit:0:12} (commit first, or ALLOW_DIRTY=1)"
    local key="$ARTIFACT_PREFIX/$commit"
    r2_put "$key/index.js" "$OUT/index.js" application/javascript
    r2_put "$key/manifest.json" "$OUT/manifest.json" application/json
    echo "artifact uploaded: r2://$ARTIFACT_BUCKET/$key/{index.js,manifest.json}"
  fi
}

fetch() {
  local ref=${1:?usage: artifact.sh fetch <commit>|live}
  if [ "$ref" = live ]; then fetch_live; return; fi
  [[ "$ref" =~ ^[0-9a-f]{40}$ ]] || ref=$(git rev-parse "$ref^{commit}") || die "unknown commit $1"
  local dir=dist-backup/$ref key="$ARTIFACT_PREFIX/$ref"
  rm -rf "$dir"; mkdir -p "$dir"
  r2_get "$key/manifest.json" "$dir/manifest.json" || die "no artifact manifest at r2://$ARTIFACT_BUCKET/$key"
  r2_get "$key/index.js" "$dir/index.js" || die "no artifact bundle at r2://$ARTIFACT_BUCKET/$key"
  verify "$dir" "$ref"
  ARTIFACT_DIR=$dir
}

fetch_live() {
  : "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
  local dir=dist-backup/live
  rm -rf "$dir"; mkdir -p "$dir"
  python3 - "$dir" <<'PY'
import email.parser, email.policy, hashlib, json, os, sys, urllib.request
d = sys.argv[1]
acct, tok = os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["CLOUDFLARE_API_TOKEN"]
base = f"https://api.cloudflare.com/client/v4/accounts/{acct}/workers/scripts/opencode-workerd"
def get(path):
    req = urllib.request.Request(base + path, headers={"Authorization": f"Bearer {tok}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.headers, r.read()
_, dep = get("/deployments")
deps = json.loads(dep)["result"]["deployments"]
version = max(deps[0]["versions"], key=lambda v: v["percentage"])["version_id"]
h, body = get("/content/v2")
msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(b"Content-Type: " + h["Content-Type"].encode() + b"\r\n\r\n" + body)
main = h.get("cf-entrypoint") or "index.js"
parts = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True) for p in msg.iter_parts()}
code = parts.get(main)
if code is None:
    sys.exit(f"artifact: entrypoint {main} not in live content (parts: {sorted(parts)})")
extra = [n for n in parts if n != main and not n.endswith(".map")]
if extra:
    sys.exit(f"artifact: live primary has extra modules {extra}; refusing")
open(os.path.join(d, "index.js"), "wb").write(code)
s = hashlib.sha256(code).hexdigest()
json.dump({"commit": None, "source": "live primary", "version_id": version, "sha256": s, "size": len(code)}, open(os.path.join(d, "manifest.json"), "w"), indent=2)
print(f"artifact fetched from live primary version {version}: sha256={s}")
PY
  verify "$dir" ""
  ARTIFACT_DIR=$dir
}

verify() {
  local dir=$1 ref=$2
  python3 - "$dir" "$ref" "${EXPECTED_SHA256:-}" <<'PY'
import hashlib, json, sys
d, ref, expected = sys.argv[1:]
m = json.load(open(f"{d}/manifest.json"))
s = hashlib.sha256(open(f"{d}/index.js", "rb").read()).hexdigest()
if s != m["sha256"]:
    sys.exit(f"artifact: sha256 mismatch: file {s} != manifest {m['sha256']}")
if expected and s != expected:
    sys.exit(f"artifact: sha256 {s} != EXPECTED_SHA256 {expected}")
if ref and m.get("commit") != ref:
    sys.exit(f"artifact: manifest commit {m.get('commit')} != requested {ref}")
print(f"artifact verified: sha256={s}" + (f" commit={ref[:12]}" if ref else ""))
PY
}

deploy_backup() {
  local ref=${1:?usage: artifact.sh deploy-backup <commit>|live [--dry-run]} dry=()
  [ "${2:-}" = --dry-run ] && dry=(--dry-run)
  fetch "$ref"
  local dir=$ARTIFACT_DIR cfg; cfg=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("wrangler_config_sha256") or "")' "$dir/manifest.json")
  if [ -n "$cfg" ] && [ "$cfg" != "$(sha wrangler.jsonc)" ] && [ "${FORCE_CONFIG:-0}" != 1 ]; then
    die "wrangler.jsonc here differs from the artifact's (check out the artifact's commit, or FORCE_CONFIG=1)"
  fi
  local s; s=$(sha "$dir/index.js")
  "${WR[@]}" deploy "$dir/index.js" --no-bundle --env backup --containers-rollout=none ${dry[@]+"${dry[@]}"} \
    --message "backup from artifact ${ref:0:12} sha256=${s:0:16}" 2>&1 | grep -v '^\s*$' | tail -20
}

case "${1:-}" in
  build) shift; build "$@" ;;
  fetch) shift; fetch "$@" ;;
  deploy-backup) shift; deploy_backup "$@" ;;
  *) echo "usage: $0 build [--no-upload] | fetch <commit>|live | deploy-backup <commit>|live [--dry-run]" >&2; exit 2 ;;
esac

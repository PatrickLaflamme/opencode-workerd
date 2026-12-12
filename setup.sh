#!/usr/bin/env bash
# =============================================================================
# setup.sh - guided Cloudflare setup for opencode-workerd
#
# Installs one complete instance in your own Cloudflare account:
#   R2 bucket, Vectorize index, AI Gateway, Access application + policy,
#   container workspace image, Worker secrets, and the Worker itself.
#
# Usage:
#   ./setup.sh                 interactive wizard
#   ./setup.sh --dry-run       print the plan, change nothing
#   ./setup.sh -y              accept confirmation prompts
#   ./setup.sh --hostname opencode.example.com --email you@example.com
#
# Environment:
#   CLOUDFLARE_API_TOKEN   API token (see the permission list below)
#   CLOUDFLARE_ACCOUNT_ID  optional, skips the account picker
#
# Token permissions
#   Account  Workers Scripts:Edit, Workers Containers:Edit, Workers R2 Storage:Edit,
#            Vectorize:Edit, Access: Apps and Policies:Edit, AI Gateway:Edit,
#            Account Settings:Read
#   Zone     Zone:Read, Workers Routes:Edit, DNS:Edit
#
# Also required: Node.js 20+, npm, python3, curl, Docker, and a domain on
# Cloudflare (Access needs a hostname in a zone you control).
# =============================================================================
set -euo pipefail

API="https://api.cloudflare.com/client/v4"
DEFAULT_WORKER="opencode-workerd"
YES=0
DRY=0
HOST=""
EMAILS=""
ACCOUNT=""
WORKER=""
SKIP_DOCKER=0

if [ -t 1 ] && [ -z "$(printenv NO_COLOR || true)" ]; then
  B=$'\033[1m'; D=$'\033[2m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'
else
  B=""; D=""; G=""; Y=""; R=""; N=""
fi
step() { printf '\n%s==> %s%s\n' "$B" "$*" "$N"; }
info() { printf '    %s\n' "$*"; }
ok()   { printf '    %sok%s %s\n' "$G" "$N" "$*"; }
warn() { printf '    %swarn%s %s\n' "$Y" "$N" "$*" >&2; }
die()  { printf '\n%sERROR%s %s\n' "$R" "$N" "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'USAGE'
setup.sh - guided Cloudflare setup for opencode-workerd

Usage:
  ./setup.sh                 interactive wizard
  ./setup.sh --dry-run       print the plan, change nothing
  ./setup.sh -y              accept confirmation prompts
  ./setup.sh --hostname opencode.example.com --email you@example.com

Options:
  --hostname HOST      hostname to serve (must be in a zone on the account)
  --email EMAILS       comma-separated admin emails for the Access policy
  --account ID         Cloudflare account ID (skips the picker)
  --worker NAME        Worker name (default: opencode-workerd)
  --skip-docker-check  do not require a running Docker daemon
  -y, --yes            accept confirmation prompts
  -h, --help           show this help

Environment:
  CLOUDFLARE_API_TOKEN   API token with the permissions listed in the header
  CLOUDFLARE_ACCOUNT_ID  optional account ID
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) YES=1 ;;
    --dry-run) DRY=1 ;;
    --skip-docker-check) SKIP_DOCKER=1 ;;
    --hostname) [ $# -ge 2 ] || die "--hostname needs a value"; HOST=$2; shift ;;
    --email) [ $# -ge 2 ] || die "--email needs a value"; EMAILS=$2; shift ;;
    --account) [ $# -ge 2 ] || die "--account needs a value"; ACCOUNT=$2; shift ;;
    --worker) [ $# -ge 2 ] || die "--worker needs a value"; WORKER=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
  shift
done

pause() {
  [ "$YES" = 1 ] && return 0
  printf '\n    %sPress Enter when ready (Ctrl-C to stop)%s ' "$D" "$N"
  read -r _ || true
}

confirm() {
  local prompt=$1 default=y answer
  [ $# -ge 2 ] && default=$2
  [ "$YES" = 1 ] && return 0
  local hint="y/N"
  [ "$default" = y ] && hint="Y/n"
  printf '    %s [%s] ' "$prompt" "$hint"
  read -r answer || true
  answer=$([ -n "$answer" ] && printf '%s' "$answer" || printf '%s' "$default")
  case "$answer" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

ask() {
  local var=$1 prompt=$2 default="" answer
  [ $# -ge 3 ] && default=$3
  if [ -n "$default" ]; then printf '    %s [%s]: ' "$prompt" "$default"; else printf '    %s: ' "$prompt"; fi
  read -r answer || true
  answer=$([ -n "$answer" ] && printf '%s' "$answer" || printf '%s' "$default")
  printf -v "$var" '%s' "$answer"
}

ask_secret() {
  local var=$1 prompt=$2 answer
  printf '    %s: ' "$prompt"
  read -rs answer || true
  printf '\n'
  printf -v "$var" '%s' "$answer"
}

open_url() {
  local url=$1
  info "$url"
  [ "$YES" = 1 ] && return 0
  if [ "$(uname -s)" = Darwin ] && have open; then open "$url" >/dev/null 2>&1 || true
  elif have xdg-open; then xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

if [ "$DRY" = 1 ]; then
  cat <<'PLAN'
This installer will:
  1. Check Node.js, npm, python3, curl, Docker, and npm dependencies.
  2. Verify a Cloudflare API token and pick an account.
  3. Create an R2 bucket and a Vectorize index (bge-base-en-v1.5, 768 dims, cosine).
  4. Create (or reuse) the "default" AI Gateway.
  5. Create (or reuse) a Cloudflare Access application for your hostname,
     plus an allow policy for the admin email(s) you choose.
  6. Ask you for an R2 API token (S3 access keys) and verify it.
  7. Write wrangler.jsonc for a primary-only install.
  8. Deploy the Worker and build/push the container image with Docker.
  9. Set Worker secrets (Access AUD, MCP key, R2 keys, optional model keys).
 10. Check that the hostname answers and that Access rejects unauthenticated requests.

It does not create the optional test/backup release environments.
PLAN
  exit 0
fi

cat <<EOF
$B opencode-workerd installer$N

This sets up one instance in $B your$N Cloudflare account. Before starting, make sure you have:

  $B 1. A Cloudflare account$N
     https://dash.cloudflare.com/sign-up

  $B 2. A domain added to Cloudflare (active zone)$N
     Access needs a hostname you control, e.g. opencode.example.com
     https://dash.cloudflare.com/?to=/:account/add-site

  $B 3. Workers Paid$N - Containers are not on the free plan
     https://dash.cloudflare.com/?to=/:account/workers/plans

  $B 4. R2 enabled$N (the free tier is fine)
     https://dash.cloudflare.com/?to=/:account/r2/overview

  $B 5. Cloudflare Zero Trust (free) with a team domain$N
     https://one.dash.cloudflare.com

  $B 6. Docker Desktop or another Docker daemon$N (builds the workspace image)
     https://docs.docker.com/get-docker/

  $B 7. A Cloudflare API token$N
     https://dash.cloudflare.com/profile/api-tokens
     Account: Workers Scripts:Edit, Workers Containers:Edit, Workers R2 Storage:Edit,
              Vectorize:Edit, Access: Apps and Policies:Edit, AI Gateway:Edit,
              Account Settings:Read
     Zone:    Workers Routes:Edit, DNS:Edit

  $B Optional$N model providers:
     Isoquant  https://console.isoquant.ai   (default model; without a key, set another model in src/providers.ts)
     Composio  https://app.composio.dev     (hosted MCP)

You can create these in another tab; this script waits for you.
EOF
pause

step "Checking local tools"
for c in node npm python3 curl git; do
  have "$c" || die "$c is required but was not found on PATH."
done
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js 20+ is required (found $(node -v))."
ok "Node $(node -v), npm $(npm -v), python3"

if [ "$SKIP_DOCKER" = 1 ]; then
  warn "skipping Docker check; deploy will fail unless Docker is available"
else
  have docker || die "Docker is required to build the workspace image. Install it and re-run (or pass --skip-docker-check)."
  if ! docker info >/dev/null 2>&1; then
    die "Docker is installed but not running. Start Docker Desktop and re-run."
  fi
  ok "Docker is running"
fi

[ -f package.json ] && [ -f src/index.ts ] || die "Run this script from the repository root."
if [ ! -d node_modules ]; then
  step "Installing npm dependencies"
  npm ci --no-audit --no-fund
fi

step "Cloudflare API token"
TOKEN=$(printenv CLOUDFLARE_API_TOKEN || true)
if [ -z "$TOKEN" ]; then
  info "Paste a token with the permissions listed above. Input is hidden."
  ask_secret TOKEN "CLOUDFLARE_API_TOKEN"
fi
[ -n "$TOKEN" ] || die "No API token provided."
export CLOUDFLARE_API_TOKEN="$TOKEN"

umask 077
TMPBASE=$(printenv TMPDIR || true)
[ -n "$TMPBASE" ] || TMPBASE=/tmp
TMP=$(mktemp -d "$TMPBASE/oc-setup.XXXXXX")
CURL_CONF="$TMP/curl.conf"
printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > "$CURL_CONF"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT INT TERM

HTTP=""
BODY_FILE="$TMP/body"
cf() {
  local method=$1 path=$2 data=""
  [ $# -ge 3 ] && data=$3
  if [ -n "$data" ]; then
    HTTP=$(curl -sS -K "$CURL_CONF" -X "$method" -H "content-type: application/json" -o "$BODY_FILE" -w '%{http_code}' --data "$data" "$API$path") || die "network error calling $method $path"
  else
    HTTP=$(curl -sS -K "$CURL_CONF" -X "$method" -H "content-type: application/json" -o "$BODY_FILE" -w '%{http_code}' "$API$path") || die "network error calling $method $path"
  fi
}

jget() {
  python3 - "$BODY_FILE" "$1" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print(""); raise SystemExit(0)
for k in sys.argv[2].split("."):
    if isinstance(d, dict):
        d = d.get(k)
    else:
        d = None
        break
if d is None: print("")
elif isinstance(d, (dict, list)): print(json.dumps(d))
else: print(d)
PY
}

cf_error() {
  python3 - "$BODY_FILE" <<'PY' 2>/dev/null || true
import json, sys
try: d = json.load(open(sys.argv[1]))
except Exception: raise SystemExit(0)
for e in d.get("errors") or []:
    print("  - " + str(e.get("message") or e))
PY
}

cf GET "/user/tokens/verify"
if [ "$HTTP" != "200" ] || [ "$(jget result.status)" != "active" ]; then
  cf_error
  die "The API token is not valid or not active (HTTP $HTTP)."
fi
ok "token is active"

if [ -z "$ACCOUNT" ]; then
  cf GET "/accounts?per_page=50"
  [ "$HTTP" = "200" ] || { cf_error; die "Could not list accounts (HTTP $HTTP). The token may lack Account Settings:Read."; }
  LIST=$(python3 - "$BODY_FILE" <<'PY'
import json, sys
for a in json.load(open(sys.argv[1])).get("result") or []:
    print(a["id"] + "\t" + a["name"])
PY
)
  COUNT=$(printf '%s\n' "$LIST" | grep -c . || true)
  [ "$COUNT" -ge 1 ] || die "This token cannot see any Cloudflare account."
  if [ "$COUNT" = 1 ]; then
    ACCOUNT=$(printf '%s\n' "$LIST" | cut -f1)
    info "Using account: $(printf '%s\n' "$LIST" | cut -f2)"
  else
    info "Available accounts:"
    printf '%s\n' "$LIST" | awk -F'\t' '{print "      " NR ") " $2 "  (" $1 ")"}'
    ask PICK "Choose an account number" "1"
    ACCOUNT=$(printf '%s\n' "$LIST" | sed -n "$PICK"p | cut -f1)
  fi
fi
[ -n "$ACCOUNT" ] || die "No account selected."
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT"
ok "account $ACCOUNT"

step "Installation details"
cf GET "/zones?per_page=50"
[ "$HTTP" = "200" ] || { cf_error; die "Could not list zones (HTTP $HTTP). The token needs Zone:Read plus Workers Routes:Edit and DNS:Edit."; }
ZONES=$(python3 - "$BODY_FILE" <<'PY'
import json, sys
for z in json.load(open(sys.argv[1])).get("result") or []:
    print(z["name"] + "\t" + z["id"])
PY
)
[ -n "$ZONES" ] || die "No zones found. Add your domain to Cloudflare first: https://dash.cloudflare.com/?to=/:account/add-site"

match_zone() {
  printf '%s\n' "$ZONES" | awk -F'\t' -v h="$1" '
    { n=$1; if (h==n || substr(h, length(h)-length(n)+1) == "." n) {
        if (length(n) > best) { best=length(n); name=n }
      } }
    END { print name }'
}

if [ -z "$HOST" ]; then
  info "Your zones: $(printf '%s\n' "$ZONES" | cut -f1 | paste -sd, - | sed 's/,/, /g')"
  ask HOST "Full hostname for the app (e.g. opencode.example.com)"
fi
[ -n "$HOST" ] || die "A hostname is required."
HOST=$(printf '%s' "$HOST" | tr '[:upper:]' '[:lower:]')
printf '%s' "$HOST" | grep -qE '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' || die "Invalid hostname: $HOST"
ZONE_NAME=$(match_zone "$HOST")
[ -n "$ZONE_NAME" ] || die "$HOST is not inside any zone on this account. Add the domain to Cloudflare, then re-run."
ok "hostname $HOST (zone $ZONE_NAME)"

if [ -z "$EMAILS" ]; then
  DEFAULT_EMAIL=""
  if have git; then DEFAULT_EMAIL=$(git config user.email 2>/dev/null || true); fi
  ask EMAILS "Admin email(s) allowed through Access, comma separated" "$DEFAULT_EMAIL"
fi
[ -n "$EMAILS" ] || die "At least one email is required for the Access policy."
printf '%s' "$EMAILS" | tr ',' '\n' | sed 's/^ *//;s/ *$//' | grep -qE '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' || die "Invalid email list: $EMAILS"

if [ -z "$WORKER" ]; then
  ask WORKER "Worker name" "$DEFAULT_WORKER"
fi
printf '%s' "$WORKER" | grep -qE '^[a-z0-9]([a-z0-9-]{0,60})$' || die "Worker names use lowercase letters, digits and dashes."
SLUG=$(printf '%s' "$WORKER" | sed 's/-workerd$//')
BUCKET="$WORKER-projects"
INDEX="$SLUG-memory"
CONTAINER="$WORKER-projects"

info "Worker:    $WORKER"
info "Bucket:    $BUCKET"
info "Index:     $INDEX (768 dims, cosine)"
info "Container: $CONTAINER (image ./container/Dockerfile)"
info "Access:    $HOST for $EMAILS"
confirm "Create these resources?" y || die "Cancelled."

step "R2 bucket"
if OUT=$(npx wrangler r2 bucket create "$BUCKET" 2>&1); then
  ok "created $BUCKET"
elif printf '%s' "$OUT" | grep -qiE 'already exists|already owned|10004'; then
  ok "$BUCKET already exists"
else
  printf '%s\n' "$OUT" >&2
  die "Could not create the R2 bucket. Enable R2 and check Workers R2 Storage:Edit."
fi

step "Vectorize index"
if OUT=$(npx wrangler vectorize create "$INDEX" --dimensions=768 --metric=cosine 2>&1); then
  ok "created $INDEX"
elif printf '%s' "$OUT" | grep -qiE 'already exists|already has|duplicate'; then
  ok "$INDEX already exists"
  warn "If it was created with different dimensions or metric, delete it and re-run."
else
  printf '%s\n' "$OUT" >&2
  die "Could not create the Vectorize index. Check Vectorize:Edit on the token."
fi

step "AI Gateway"
GW_BODY=$(python3 -c 'import json; print(json.dumps({"id":"default","cache_ttl":0,"collect_logs":True}))')
cf POST "/accounts/$ACCOUNT/ai-gateway/gateways" "$GW_BODY"
if [ "$HTTP" = "200" ] || [ "$HTTP" = "201" ]; then
  ok "created gateway default"
elif [ "$HTTP" = "409" ] || grep -qiE 'already exists|duplicate' "$BODY_FILE"; then
  ok "gateway default already exists"
else
  cf_error
  die "Could not create the AI Gateway (HTTP $HTTP). Check AI Gateway:Edit."
fi

step "Cloudflare Access organization"
TEAM=""
for i in 1 2 3 4 5; do
  cf GET "/accounts/$ACCOUNT/access/organizations"
  TEAM=$(jget result.auth_domain)
  [ -n "$TEAM" ] && break
  warn "Zero Trust is not initialized yet (HTTP $HTTP)."
  info "Open https://one.dash.cloudflare.com, finish setup and choose a team domain."
  pause
done
[ -n "$TEAM" ] || die "No Access organization found. Finish Zero Trust setup and re-run."
TEAM=$(printf '%s' "$TEAM" | sed -e 's#^https://##' -e 's#^http://##' -e 's#/$##')
TEAM_URL="https://$TEAM"
ok "team domain $TEAM_URL"

step "Access application"
cf GET "/accounts/$ACCOUNT/access/apps?per_page=100"
[ "$HTTP" = "200" ] || { cf_error; die "Could not list Access apps (HTTP $HTTP). Check Access: Apps and Policies:Edit."; }
APP_JSON=$(python3 - "$BODY_FILE" "$HOST" <<'PY'
import json, sys
host = sys.argv[2]
for a in json.load(open(sys.argv[1])).get("result") or []:
    if a.get("domain") == host:
        print(json.dumps(a)); break
PY
)
if [ -n "$APP_JSON" ]; then
  APP_ID=$(printf '%s' "$APP_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')
  APP_AUD=$(printf '%s' "$APP_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("aud",""))')
  ok "reusing Access app $APP_ID"
else
  APP_BODY=$(python3 - "$HOST" "$WORKER" <<'PY'
import json, sys
host, name = sys.argv[1], sys.argv[2]
print(json.dumps({
    "name": name,
    "domain": host,
    "type": "self_hosted",
    "session_duration": "24h",
    "app_launcher_visible": True,
    "auto_redirect_to_identity": False,
}))
PY
)
  cf POST "/accounts/$ACCOUNT/access/apps" "$APP_BODY"
  [ "$HTTP" = "200" ] || [ "$HTTP" = "201" ] || { cf_error; die "Could not create the Access app (HTTP $HTTP)."; }
  APP_ID=$(jget result.id)
  APP_AUD=$(jget result.aud)
  ok "created Access app $APP_ID"
fi
[ -n "$APP_AUD" ] || die "The Access app has no AUD tag; create it in the dashboard and re-run."

step "Access policy"
cf GET "/accounts/$ACCOUNT/access/apps/$APP_ID/policies"
POLICY_COUNT=$(python3 - "$BODY_FILE" <<'PY'
import json, sys
print(len(json.load(open(sys.argv[1])).get("result") or []))
PY
)
if [ "$POLICY_COUNT" = "0" ]; then
  POL_BODY=$(python3 - "$EMAILS" <<'PY'
import json, sys
emails = [e.strip() for e in sys.argv[1].split(",") if e.strip()]
print(json.dumps({
    "name": "Allow listed users",
    "decision": "allow",
    "include": [{"email": {"email": e}} for e in emails],
    "precedence": 1,
}))
PY
)
  cf POST "/accounts/$ACCOUNT/access/apps/$APP_ID/policies" "$POL_BODY"
  [ "$HTTP" = "200" ] || [ "$HTTP" = "201" ] || { cf_error; die "Could not create the Access policy (HTTP $HTTP)."; }
  ok "allowed $EMAILS"
else
  ok "$POLICY_COUNT existing policy/policies left untouched"
  warn "Make sure $EMAILS is included in the policy in the dashboard."
fi

step "R2 S3 credentials"
cat <<EOF
    The container mounts the bucket over S3, so it needs an R2 API token
    (Access Key ID + Secret Access Key), not the Cloudflare API token.

      1. Open the R2 API token page.
      2. Create an API token with $B Object Read & Write$N, scoped to $B $BUCKET$N.
      3. Copy the Access Key ID and Secret Access Key.
EOF
open_url "https://dash.cloudflare.com/$ACCOUNT/r2/api-tokens"
pause

R2_ACCESS_KEY_ID=""
R2_SECRET_ACCESS_KEY=""
for i in 1 2 3; do
  ask R2_ACCESS_KEY_ID "R2 Access Key ID"
  ask_secret R2_SECRET_ACCESS_KEY "R2 Secret Access Key"
  if [ -n "$R2_ACCESS_KEY_ID" ] && [ -n "$R2_SECRET_ACCESS_KEY" ]; then break; fi
  warn "Both values are required."
done
[ -n "$R2_ACCESS_KEY_ID" ] && [ -n "$R2_SECRET_ACCESS_KEY" ] || die "R2 credentials are required."

printf 'ok\n' > "$TMP/r2check"
if R2_ACCOUNT_ID="$ACCOUNT" R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
   node scripts/r2-s3.mjs put "$BUCKET" "_setup-check" "$TMP/r2check" text/plain >/dev/null 2>&1; then
  ok "R2 credentials work"
  npx wrangler r2 object delete "$BUCKET/_setup-check" --remote < /dev/null >/dev/null 2>&1 || true
else
  warn "Could not write a test object with these keys."
  confirm "Continue anyway?" n || die "Fix the R2 token and re-run."
fi

step "Optional model providers"
info "The default model is isoquant/deepseek-v4.1-flash-1017-fast."
info "Leave blank to skip; add later with 'npx wrangler secret put NAME'."
ISOQUANT_API_KEY=""
CF_AIG_TOKEN=""
COMPOSIO_API_KEY=""
ask ISOQUANT_API_KEY "Isoquant API key" ""
ask_secret CF_AIG_TOKEN "Cloudflare AI Gateway token (AI Gateway Run)"
ask_secret COMPOSIO_API_KEY "Composio API key (remote MCP)"

step "Writing wrangler.jsonc"
mkdir -p .setup-backup
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
if [ -f wrangler.jsonc ]; then
  cp wrangler.jsonc ".setup-backup/wrangler.jsonc.$STAMP"
  info "previous config saved to .setup-backup/wrangler.jsonc.$STAMP"
fi
if ! grep -qxF '.setup-backup/' .gitignore 2>/dev/null; then
  printf '\n# setup.sh backups\n.setup-backup/\n' >> .gitignore
fi

cat > wrangler.jsonc <<EOF
// Generated by setup.sh on $STAMP for https://$HOST
// Single-environment install. Test/backup release environments are optional.
{
  "\$schema": "node_modules/wrangler/config-schema.json",
  "name": "$WORKER",
  "main": "src/index.ts",
  "compatibility_date": "2026-11-20",
  "compatibility_flags": [
    "nodejs_compat",
    "fetch_redirect_error"
  ],
  "workers_dev": false,
  "preview_urls": false,
  "routes": [
    {
      "pattern": "$HOST",
      "custom_domain": true
    }
  ],
  "vars": {
    "ROLE": "primary",
    "PUBLIC_ORIGIN": "https://$HOST",
    "PRIMARY_ORIGIN": "https://$HOST",
    "TEST_ORIGIN": "https://$HOST",
    "BACKUP_ORIGIN": "https://$HOST",
    "ACCESS_TEAM_DOMAIN": "$TEAM_URL",
    "R2_ACCOUNT_ID": "$ACCOUNT",
    "R2_BUCKET": "$BUCKET"
  },
  "durable_objects": {
    "bindings": [
      { "name": "OPENCODE", "class_name": "OpenCodeDO" },
      { "name": "PROJECT_SANDBOX", "class_name": "ProjectSandbox" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["OpenCodeDO"] },
    { "tag": "v2", "new_sqlite_classes": ["ProjectSandbox"] }
  ],
  "containers": [
    {
      "name": "$CONTAINER",
      "class_name": "ProjectSandbox",
      "scheduling_policy": "durable_object",
      "images": {
        "workspace": {
          "dockerfile": "./container/Dockerfile",
          "build_context": "."
        }
      }
    }
  ],
  "ai": { "binding": "AI" },
  "vectorize": [
    { "binding": "MEMORY", "index_name": "$INDEX" }
  ],
  "r2_buckets": [
    { "binding": "DREAMS", "bucket_name": "$BUCKET" }
  ],
  "triggers": { "crons": ["0 8 * * *"] },
  "artifacts": [
    { "binding": "ARTIFACTS", "namespace": "default" }
  ],
  "version_metadata": { "binding": "CF_VERSION" },
  "observability": { "enabled": true }
}
EOF
ok "wrote wrangler.jsonc"

step "Checking Artifacts availability"
if OUT=$(npx wrangler artifacts namespaces list --json 2>&1); then
  if printf '%s' "$OUT" | grep -q '"default"'; then
    ok "Artifacts namespace default found"
  else
    warn "No 'default' Artifacts namespace is visible; the ARTIFACTS binding may fail."
    warn "Enable Artifacts in the dashboard or remove the binding if you do not need it."
  fi
else
  warn "Could not list Artifacts namespaces. If deploy fails on the ARTIFACTS binding, enable Artifacts."
fi

step "Deploying the Worker (builds and pushes the container image)"
info "The first build downloads node:24-trixie-slim and can take 5-15 minutes."
set +e
npx wrangler deploy 2>&1 | tee "$TMP/deploy.log"
RC=$?
set -e
[ "$RC" -eq 0 ] || { tail -40 "$TMP/deploy.log" >&2; die "wrangler deploy failed. Fix the error above and re-run."; }
ok "deployed $WORKER"

step "Setting Worker secrets"
MCP_KEY=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))')
put_secret() {
  local name=$1 value=$2
  [ -n "$value" ] || return 0
  if printf '%s' "$value" | npx wrangler secret put "$name" >/dev/null 2>"$TMP/secret.err"; then
    ok "$name"
  else
    cat "$TMP/secret.err" >&2
    die "Failed to set secret $name."
  fi
}
put_secret CF_ACCESS_AUD "$APP_AUD"
put_secret MCP_SECRETS_KEY "$MCP_KEY"
put_secret R2_ACCESS_KEY_ID "$R2_ACCESS_KEY_ID"
put_secret R2_SECRET_ACCESS_KEY "$R2_SECRET_ACCESS_KEY"
put_secret ISOQUANT_API_KEY "$ISOQUANT_API_KEY"
put_secret CLOUDFLARE_AI_GATEWAY_TOKEN "$CF_AIG_TOKEN"
put_secret COMPOSIO_API_KEY "$COMPOSIO_API_KEY"

step "Verifying"
CODE=""
for i in 1 2 3 4 5 6; do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$HOST/health" || true)
  [ "$CODE" = "403" ] && break
  [ "$CODE" = "401" ] && break
  [ "$CODE" = "302" ] && break
  [ "$CODE" = "301" ] && break
  [ "$CODE" = "200" ] && break
  sleep 5
done
CODE_SHOW=$CODE
[ -n "$CODE_SHOW" ] || CODE_SHOW=none
case "$CODE" in
  301|302) ok "Access is protecting $HOST (redirects to the login page)" ;;
  401|403) ok "Access is protecting $HOST (unauthenticated request rejected)" ;;
  200) warn "https://$HOST/health returned 200 without a login. Check that the Access app covers this hostname." ;;
  *)   warn "https://$HOST/health returned HTTP $CODE_SHOW. DNS or the certificate may still be provisioning." ;;
esac

cat <<EOF

$B Done$N

  URL:      https://$HOST
  Worker:   $WORKER
  Bucket:   $BUCKET
  Index:    $INDEX
  Access:   $TEAM_URL (app "$WORKER")

  Next:
    - Sign in at https://$HOST with $EMAILS.
    - Add friends: Zero Trust > Access controls > Applications > $WORKER > Policies.
    - Set model keys later: npx wrangler secret put ISOQUANT_API_KEY
    - Add another model in src/providers.ts if you do not use Isoquant.
    - Local checks: npm run typecheck && npm test

  Notes:
    - wrangler.jsonc now describes a single primary environment; the original
      file is in .setup-backup/.
    - The optional test/backup release environments were not created.
    - Rerunning this script is safe: existing bucket, index, gateway, Access
      app and Worker are reused.
EOF

#!/bin/bash
# Workers Logs for opencode-workerd containing $1 since $2 minutes ago. Token read from file, never printed.
set -a; . /path/to/secrets/opencode-workerd-deploy-containers.env; set +a
T=${CLOUDFLARE_API_TOKEN:-$CF_API_TOKEN}
now=$(date +%s000); from=$(( $(date +%s) - ${2:-15}*60 ))000
curl -s -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/observability/telemetry/query" \
 -d "{\"queryId\":\"cm\",\"view\":\"events\",\"limit\":100,\"timeframe\":{\"from\":$from,\"to\":$now},\"parameters\":{\"filters\":[{\"key\":\"\$metadata.service\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"opencode-workerd\"}],\"needle\":{\"value\":\"$1\",\"isRegex\":false,\"matchCase\":false}}}" | python3 -c '
import json,sys,datetime
d=json.load(sys.stdin)
if not d.get("success"): print(d.get("errors")); sys.exit()
ev=d["result"]["events"]["events"]
for e in sorted(ev,key=lambda e:e.get("timestamp",0)):
  t=datetime.datetime.fromtimestamp(e["timestamp"]/1000).strftime("%H:%M:%S")
  m=e.get("$metadata",{})
  print(t, (m.get("message") or "")[:500], ("ERR "+m["error"][:300]) if m.get("error") else "")
'

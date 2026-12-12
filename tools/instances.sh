#!/bin/bash
# Requires CLOUDFLARE_API_TOKEN and CONTAINER_APPLICATION_ID (container app id from the dashboard).
# Prints container instances (name, state, started/updated in EST). Read-only; token read from file, never printed.
set -a; . /path/to/secrets/opencode-workerd-deploy-containers.env; set +a
curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/containers/applications/$CONTAINER_APPLICATION_ID/instances" | python3 -c "
import sys,json,datetime as D,zoneinfo
z=zoneinfo.ZoneInfo('America/New_York')
f=lambda s:D.datetime.fromisoformat(s.replace('Z','+00:00')).astimezone(z).strftime('%H:%M:%S')
now=D.datetime.now(z).strftime('%H:%M:%S')
for i in sorted(json.load(sys.stdin)['result']['instances'],key=lambda i:i['started_at']):
    if len(sys.argv)>1 and i['name'] not in sys.argv[1:]: continue
    print(now,'EST',i['name'],i['status']['state'],'started',f(i['started_at']),'updated',f(i['status']['updated_at']))
" "$@"

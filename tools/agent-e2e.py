# Usage: (source mobile env) python3 tools/agent-e2e.py <directory> "<prompt>"  -> prints session id, tool calls and final text
import json, os, sys, time, urllib.request
B="https://opencode.example.com"
H={"CF-Access-Client-Id":os.environ["CF_ACCESS_CLIENT_ID"],"CF-Access-Client-Secret":os.environ["CF_ACCESS_CLIENT_SECRET"],"Content-Type":"application/json","User-Agent":"cm-e2e"}
def call(method,path,body=None):
    r=urllib.request.Request(B+path,method=method,headers=H,data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r,timeout=90) as f:
        t=f.read(); return json.loads(t) if t else None
d,prompt=sys.argv[1],sys.argv[2]
sid=call("POST","/api/session",{"title":"cm-sandbox-e2e","location":{"directory":d}})["data"]["id"]; print("SID",sid)
call("POST",f"/api/session/{sid}/prompt",{"text":prompt})
seen=set(); end=time.time()+300; t0=time.time()
while time.time()<end:
    time.sleep(4)
    for p in call("GET",f"/api/session/{sid}/permission")["data"]:
        if p["id"] in seen: continue
        seen.add(p["id"]); print("PERMISSION",p["action"],p["resources"]); call("POST",f"/api/session/{sid}/permission/{p['id']}/reply",{"decision":"once"})
    act=call("GET","/api/session/active")["data"]
    if sid not in json.dumps(act) and time.time()-t0>12: break
msgs=call("GET",f"/api/session/{sid}/message")["data"]
open(f"/tmp/e2e-{sid}.json","w").write(json.dumps(msgs))
for m in msgs:
    s=json.dumps(m)
    print(m.get("type"), s[:2500]); print("---")

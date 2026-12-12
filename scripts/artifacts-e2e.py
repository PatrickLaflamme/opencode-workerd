import json, os, sys, time, urllib.request
B="https://opencode.example.com"
H={"CF-Access-Client-Id":os.environ["CF_ACCESS_CLIENT_ID"],"CF-Access-Client-Secret":os.environ["CF_ACCESS_CLIENT_SECRET"],"Content-Type":"application/json","User-Agent":"cm-e2e"}
def call(method,path,body=None):
    r=urllib.request.Request(B+path,method=method,headers=H,data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r,timeout=60) as f:
        t=f.read(); return json.loads(t) if t else None
prompt=sys.argv[1]
s=call("POST","/api/session",{"title":"artifacts-tool-test"})["data"]; sid=s["id"]; print("session",sid)
call("POST",f"/api/session/{sid}/prompt",{"text":prompt})
seen=set(); end=time.time()+240
while time.time()<end:
    time.sleep(3)
    for p in call("GET",f"/api/session/{sid}/permission")["data"]:
        if p["id"] in seen: continue
        seen.add(p["id"]); print("PERMISSION",p["action"],p["resources"]); call("POST",f"/api/session/{sid}/permission/{p['id']}/reply",{"decision":"once"})
    msgs=call("GET",f"/api/session/{sid}/message")["data"]
    act=call("GET","/api/session/active")["data"]
    if sid not in json.dumps(act) and len(msgs)>1 and time.time()>end-230: break
msgs=call("GET",f"/api/session/{sid}/message")["data"]
for m in msgs:
    print(json.dumps(m)[:1800]); print("---")

import json, os, sys, time, urllib.request
B=os.environ.get("B","http://localhost:8799")
H={"Content-Type":"application/json","User-Agent":"cm-e2e"}
if os.environ.get("CF_ACCESS_CLIENT_ID"):
    H.update({"CF-Access-Client-Id":os.environ["CF_ACCESS_CLIENT_ID"],"CF-Access-Client-Secret":os.environ["CF_ACCESS_CLIENT_SECRET"]})
def call(method,path,body=None):
    r=urllib.request.Request(B+path,method=method,headers=H,data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(r,timeout=180) as f:
            t=f.read(); return f.status, (json.loads(t) if t else None)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:800]
d=sys.argv[1]; cmds=sys.argv[2:]
st,s=call("POST","/api/session",{"title":"cm-sandbox-test","location":{"directory":d}}); print("create",st,json.dumps(s)[:400])
sid=s["data"]["id"]
for c in cmds:
    t=time.time(); st,r=call("POST",f"/api/session/{sid}/shell",{"command":c}); print("shell",st,r, round(time.time()-t,1),"s")
time.sleep(2)
st,m=call("GET",f"/api/session/{sid}/message"); 
for x in (m or {}).get("data",[]) if isinstance(m,dict) else []: print(json.dumps(x)[:900])
print("SID",sid)

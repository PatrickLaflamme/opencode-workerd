# Usage: (source mobile env) python3 tools/memory-e2e.py <cmd> ...
#   new <dir> [title]           -> session id
#   prompt <sid> "<text>" [fault] -> waits for idle, prints prompt POST ms, turn seconds, last assistant text
#   compact <sid>               -> compacts and waits
#   raw <sid>                   -> prints raw context parts mentioning Recalled memory
#   delete <sid>
import json, os, sys, time, urllib.request
B="https://opencode.example.com"
H={"CF-Access-Client-Id":os.environ["CF_ACCESS_CLIENT_ID"],"CF-Access-Client-Secret":os.environ["CF_ACCESS_CLIENT_SECRET"],"Content-Type":"application/json","User-Agent":"cm-memory-e2e"}
def call(method,path,body=None):
    r=urllib.request.Request(B+path,method=method,headers=H,data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r,timeout=120) as f:
        t=f.read(); return json.loads(t) if t else None
def wait(sid,limit=240):
    t0=time.time()
    while time.time()-t0<limit:
        time.sleep(2)
        for p in call("GET",f"/api/session/{sid}/permission")["data"]:
            call("POST",f"/api/session/{sid}/permission/{p['id']}/reply",{"decision":"once"})
        if sid not in json.dumps(call("GET","/api/session/active")["data"]) and time.time()-t0>4: return time.time()-t0
    return None
c=sys.argv[1]
if c=="new":
    print(call("POST","/api/session",{"title":sys.argv[3] if len(sys.argv)>3 else "cm-memory-e2e","location":{"directory":sys.argv[2]}})["data"]["id"])
elif c=="prompt":
    sid,text=sys.argv[2],sys.argv[3]
    body={"text":text}
    if len(sys.argv)>4: body["metadata"]={"memoryFault":sys.argv[4]}
    t0=time.time(); call("POST",f"/api/session/{sid}/prompt",body); post=(time.time()-t0)*1000
    turn=wait(sid)
    msgs=call("GET",f"/api/session/{sid}/message")["data"]
    open(f"/tmp/mem-{sid}.json","w").write(json.dumps(msgs))
    last=[m for m in msgs if m.get("type")=="assistant"]
    print(json.dumps({"promptPostMs":round(post),"turnSeconds":turn and round(turn,1),"types":[m.get("type") for m in msgs],"lastAssistant":json.dumps(last[-1])[:1200] if last else None}))
elif c=="compact":
    sid=sys.argv[2]; call("POST",f"/api/session/{sid}/compact",{}); print("compact turn s",wait(sid))
elif c=="raw":
    sid=sys.argv[2]
    d=call("GET",f"/api/experimental/session/{sid}/context/raw?includePrompt=true")
    d=d.get("data",d)
    open(f"/tmp/raw-{sid}.json","w").write(json.dumps(d))
    for p in d["parts"]:
        if p.get("slot") in ("system","tools"): continue
        print(json.dumps({k:p.get(k) for k in ("index","slot","role","category","title","wire")}), "|", (p.get("text") or "")[:900].replace("\n","\\n"))
elif c=="delete":
    r=urllib.request.Request(B+f"/api/session/{sys.argv[2]}",method="DELETE",headers=H)
    with urllib.request.urlopen(r,timeout=60) as f: print(f.status)

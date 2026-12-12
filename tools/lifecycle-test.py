# Usage: (source mobile env) python3 tools/lifecycle-test.py <step> [project]
import json,os,sys,time,subprocess,urllib.request,datetime as D,zoneinfo
B="https://opencode.example.com"; P=sys.argv[2] if len(sys.argv)>2 else "cm-test-c"; DIR="/projects/"+P
H={"CF-Access-Client-Id":os.environ["CF_ACCESS_CLIENT_ID"],"CF-Access-Client-Secret":os.environ["CF_ACCESS_CLIENT_SECRET"],"Content-Type":"application/json","User-Agent":"cm-e2e"}
def call(m,p,b=None):
    r=urllib.request.Request(B+p,method=m,headers=H,data=json.dumps(b).encode() if b is not None else None)
    with urllib.request.urlopen(r,timeout=180) as f:
        t=f.read(); return json.loads(t) if t else None
now=lambda:D.datetime.now(zoneinfo.ZoneInfo("America/New_York")).strftime("%H:%M:%S EST")
def state():
    print(subprocess.run(["/workspace/opencode-workerd/tools/instances.sh",P],capture_output=True,text=True).stdout.strip() or "(no instance yet)")
def sh(sid,cmd):
    call("POST",f"/api/session/{sid}/shell",{"command":cmd}); time.sleep(2)
    m=[x for x in call("GET",f"/api/session/{sid}/message")["data"] if x["type"]=="shell"]
    x=m[0]; print(now(),"shell exit",x.get("exit"),"|",x["output"]["output"].strip()[:600])
step=sys.argv[1]
if step=="open":
    sid=call("POST","/api/session",{"title":"cm-lazy-test","location":{"directory":DIR}})["data"]["id"]
    print(now(),"created",sid); open("/tmp/lc-sid","w").write(sid)
    call("GET","/api/session?limit=50"); call("GET",f"/api/session/{sid}"); call("GET",f"/api/session/{sid}/message")
    call("POST",f"/api/session/{sid}/prompt",{"text":"Reply with just the word hi. Do not use any tools."}); time.sleep(25)
    print(now(),"listed sessions, read session + history, ran a no-tool prompt"); state()
else:
    sid=open("/tmp/lc-sid").read().strip()
    print(now(),"session",sid); sh(sid,sys.argv[3]); state()

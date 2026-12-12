# Self-managed MCP e2e (through Access). Secret values are generated/read here and never printed.
import json, os, sys, time, urllib.request, urllib.error
B = "https://opencode.example.com"
H = {"CF-Access-Client-Id": os.environ["CF_ACCESS_CLIENT_ID"], "CF-Access-Client-Secret": os.environ["CF_ACCESS_CLIENT_SECRET"], "Content-Type": "application/json", "User-Agent": "cm-mcp-e2e"}

def call(method, path, body=None, raw=False):
    r = urllib.request.Request(B + path, method=method, headers=H, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(r, timeout=90) as f:
            t = f.read().decode()
            return t if raw else (json.loads(t) if t else None)
    except urllib.error.HTTPError as e:
        t = e.read().decode()
        return t if raw else {"http_error": e.code, "body": t[:500]}

def agent(prompt, approve=True, wait=240):
    sid = call("POST", "/api/session", {"title": "mcp-e2e"})["data"]["id"]
    call("POST", f"/api/session/{sid}/prompt", {"text": prompt})
    seen, perms, end = set(), [], time.time() + wait
    while time.time() < end:
        time.sleep(3)
        for p in call("GET", f"/api/session/{sid}/permission")["data"]:
            if p["id"] in seen: continue
            seen.add(p["id"]); perms.append((p["action"], p["resources"]))
            print("PERMISSION ASKED:", p["action"], p["resources"])
            call("POST", f"/api/session/{sid}/permission/{p['id']}/reply", {"decision": "once" if approve else "reject"})
        act = json.dumps(call("GET", "/api/session/active")["data"])
        if sid not in act and len(call("GET", f"/api/session/{sid}/message")["data"]) > 1: break
    msgs = call("GET", f"/api/session/{sid}/message")["data"]
    return sid, perms, json.dumps(msgs)

phase = sys.argv[1]
if phase == "secret":
    val = os.urandom(24).hex()
    open("/path/to/secrets/cm-mcp-e2e-test.env", "w").write(f"CM_TEST_TOKEN={val}\n"); os.chmod("/path/to/secrets/cm-mcp-e2e-test.env", 0o600)
    print(call("POST", "/admin/secrets", {"op": "set", "scope": "default", "name": "CM_TEST_TOKEN", "value": val, "hosts": ["docs.mcp.cloudflare.com"]}))
    print(call("POST", "/admin/secrets", {"op": "list"}))
elif phase == "agent":
    sid, perms, out = agent(sys.argv[2], approve=(len(sys.argv) < 4 or sys.argv[3] != "reject"))
    val = open("/path/to/secrets/cm-mcp-e2e-test.env").read().split("=", 1)[1].strip()
    print("session", sid, "perms", perms, "secret_in_transcript", val in out)
    # tool results only
    for m in json.loads(out):
        s = json.dumps(m)
        if '"tool' in s or m.get("role") == "assistant" or m.get("type") == "assistant":
            print(s.replace(val, "<SECRET>")[:3000]); print("---")
elif phase == "config":
    val = open("/path/to/secrets/cm-mcp-e2e-test.env").read().split("=", 1)[1].strip()
    for path in ["/api/config", "/api/mcp"]:
        t = call("GET", path, raw=True)
        print(path, "len", len(t), "secret_present", val in t, "redacted_markers", t.count("[redacted]"), "cftest" in t)
    a = call("POST", "/admin/mcp", {"op": "list"})
    print("admin/mcp secret_present", val in json.dumps(a)); print(json.dumps(a)[:3000])
elif phase == "list":
    print(json.dumps(call("POST", "/admin/mcp", {"op": "list"}))[:4000])
elif phase == "admin":
    print(call("POST", sys.argv[2], json.loads(sys.argv[3])))

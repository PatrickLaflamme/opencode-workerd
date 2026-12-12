# Prints console lines from a wrangler tail --format json capture (filter substring argv[2]).
import json, sys, datetime
t = open(sys.argv[1]).read(); dec = json.JSONDecoder(); i = 0
flt = sys.argv[2] if len(sys.argv) > 2 else ""
while i < len(t):
    j = t.find("{", i)
    if j < 0: break
    try: o, e = dec.raw_decode(t, j)
    except Exception: i = j + 1; continue
    i = e
    for l in o.get("logs", []):
        m = " ".join(str(x) for x in l.get("message", []))
        if flt in m: print(datetime.datetime.fromtimestamp(l["timestamp"]/1000).strftime("%H:%M:%S"), m[:600])
    for x in o.get("exceptions", []): print("EXC", str(x)[:600])

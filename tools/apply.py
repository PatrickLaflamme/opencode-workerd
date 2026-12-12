# Applies the container-workspace wiring to a checkout's src/index.ts and wrangler.jsonc, keeping everything else.
import json, re, sys
root = sys.argv[1]
p = f"{root}/src/index.ts"; s = open(p).read()
if "./opencode-host" not in s:
    assert s.count('import("@opencode/sdk/workerd")') == 1, "expected one lazy SDK import"
    s = s.replace('import("@opencode/sdk/workerd")', 'import("./opencode-host")')
if "PROJECT_SANDBOX" not in s:
    s = s.replace("  ARTIFACTS: Artifacts\n}", "  ARTIFACTS: Artifacts\n  PROJECT_SANDBOX: DurableObjectNamespace<ProjectSandbox>\n  R2_ACCOUNT_ID: string\n  R2_BUCKET: string\n  R2_ACCESS_KEY_ID?: string\n  R2_SECRET_ACCESS_KEY?: string\n}", 1)
    assert "PROJECT_SANDBOX" in s
if 'from "./sandbox"' not in s:
    s = s.replace('import { createRemoteJWKSet, jwtVerify } from "jose"\n',
        'import { createRemoteJWKSet, jwtVerify } from "jose"\nimport type { ProjectSandbox } from "./sandbox"\n\n'
        '// Per-project containers for opencode\'s file and shell tools (see ./opencode-host.ts and ./sandbox.ts).\n'
        'export { ProjectSandbox, S3Gateway } from "./sandbox"\n', 1)
    assert 'from "./sandbox"' in s
open(p, "w").write(s)

p = f"{root}/wrangler.jsonc"; s = open(p).read()
cfg = json.loads(re.sub(r"^\s*//.*$", "", s, flags=re.M))
cfg.setdefault("vars", {}).update({"R2_ACCOUNT_ID": "0123456789abcdef0123456789abcdef", "R2_BUCKET": "opencode-workerd-projects"})
b = cfg["durable_objects"]["bindings"]
if not any(x["name"] == "PROJECT_SANDBOX" for x in b):
    b.append({"name": "PROJECT_SANDBOX", "class_name": "ProjectSandbox"})
if not any(m["tag"] == "v2" for m in cfg["migrations"]):
    cfg["migrations"].append({"tag": "v2", "new_sqlite_classes": ["ProjectSandbox"]})
cfg["containers"] = [{
    "name": "opencode-workerd-projects",
    "class_name": "ProjectSandbox",
    "scheduling_policy": "durable_object",
    "images": {"workspace": {"dockerfile": "./container/Dockerfile"}},
}]
order = ["$schema","name","main","compatibility_date","compatibility_flags","workers_dev","preview_urls","routes","vars","durable_objects","migrations","containers"]
out = {k: cfg[k] for k in order if k in cfg}
out.update({k: v for k, v in cfg.items() if k not in out})
open(p, "w").write(json.dumps(out, indent=2) + "\n")
print("applied")

#!/usr/bin/env bash
# Commit all changes in /workspace/opencode-workerd and push main to the Cloudflare Artifacts repo
# default/opencode-workerd. The repo-scoped write token is read by scripts/artifacts-git-credential.sh
# from /path/to/secrets/opencode-workerd-artifacts-git.env (never printed, never stored in .git/config).
# Usage: scripts/push-artifacts.sh "commit message"
set -euo pipefail
MSG="${1:-}"
if [ -z "$MSG" ]; then echo "usage: $0 \"commit message\"" >&2; exit 2; fi
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

git add -A
if git diff --cached --quiet; then
  echo "No changes to commit."
else
  git -c user.name="Cloudflare Manager" -c user.email="cloudflare-manager@example.com" commit -q -m "$MSG"
  echo "Committed: $(git rev-parse --short HEAD) $MSG"
fi

# Refuse to push if a tracked file contains a stored secret value (compares without printing values).
python3 - <<'PY'
import glob, os, subprocess, sys
files = subprocess.check_output(["git", "ls-files"], text=True).split()
vals = set()
for f in glob.glob("/path/to/secrets/*"):
    if not os.path.isfile(f):
        continue
    for line in open(f, errors="ignore"):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        k, v = line.split("=", 1) if "=" in line else ("", line)
        v = v.strip().strip('"').strip("'")
        key = k.strip().upper() or "TOKEN"  # bare values are treated as secrets
        # Only compare values stored under secret-like names (account ids, team domains, API bases,
        # model names are identifiers and appear in config on purpose).
        if len(v) >= 16 and any(w in key for w in ("TOKEN", "SECRET", "KEY", "PASSWORD", "AUD", "CLIENT_ID", "PEM")):
            vals.add(v)
bad = []
for p in files:
    try:
        data = open(p, errors="ignore").read()
    except OSError:
        continue
    if any(v in data for v in vals):
        bad.append(p)
if bad:
    print("Refusing to push: stored secret value found in: " + ", ".join(bad), file=sys.stderr)
    sys.exit(1)
PY

GIT_TERMINAL_PROMPT=0 git push artifacts HEAD:main
echo "Remote main: $(GIT_TERMINAL_PROMPT=0 git ls-remote artifacts refs/heads/main | cut -f1)"

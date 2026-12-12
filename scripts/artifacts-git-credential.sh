#!/usr/bin/env bash
# Git credential helper for the Cloudflare Artifacts repo default/opencode-workerd.
# Reads the repo-scoped write token from /path/to/secrets/opencode-workerd-artifacts-git.env
# so the token is never stored in .git/config or in the remote URL. Never prints it elsewhere.
[ "${1:-}" = "get" ] || exit 0
SECRETS=/path/to/secrets/opencode-workerd-artifacts-git.env
[ -r "$SECRETS" ] || { echo "artifacts-git-credential: cannot read $SECRETS" >&2; exit 1; }
TOKEN=$(sed -n 's/^ARTIFACTS_REPO_TOKEN=//p' "$SECRETS" | head -n1 | tr -d '"'"'"'\r')
[ -n "$TOKEN" ] || { echo "artifacts-git-credential: ARTIFACTS_REPO_TOKEN missing in $SECRETS" >&2; exit 1; }
printf 'username=x\npassword=%s\n' "$TOKEN"

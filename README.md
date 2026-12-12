# opencode-workerd

An [OpenCode](https://opencode.ai) server packaged as a Cloudflare Worker. The Worker serves the OpenCode API behind Cloudflare Access, keeps the server in a Durable Object, and runs each project in its own Cloudflare Container sandbox with file and shell tools.

This is a copy of the source, shared for reference. It is not an official OpenCode or Cloudflare project.

## Install in your own account

`setup.sh` is a guided installer for a fresh account. It checks prerequisites, walks through the accounts and products you need, creates the R2 bucket, Vectorize index, AI Gateway, Access application and policy, writes a single-environment `wrangler.jsonc`, builds the container image, deploys the Worker, and sets the secrets.

```sh
git clone https://github.com/PatrickLaflamme/opencode-workerd.git
cd opencode-workerd
./setup.sh
```

You need a Cloudflare account, a domain on Cloudflare, Workers Paid (Containers), R2 enabled, Zero Trust with a team domain, Docker, Node.js 20+, and an API token with the permissions listed at the top of `setup.sh`. The script pauses at the dashboard-only steps (Zero Trust setup and the R2 API token) and is safe to re-run.

It installs one primary environment. The optional test/backup release setup is not created.

## Manual setup

Requirements: Node 20+, and a Cloudflare account with Workers, Containers, Durable Objects (SQLite), R2, Vectorize, Workers AI and an AI Gateway.

1. `npm ci`
2. Replace the placeholder values in `wrangler.jsonc` (custom domains, `R2_ACCOUNT_ID`, bucket and index names, container image registry path) with your own.
3. Build and push the image from `container/Dockerfile` (the `sandbox-shim` tag must match `@cloudflare/sandbox` in `package.json`), then pin its digest in `wrangler.jsonc`.
4. Create the R2 bucket and Vectorize index named there.
5. Set the secrets the Worker expects (`npx wrangler secret put NAME`): `CF_ACCESS_AUD`, `ISOQUANT_API_KEY`, `CLOUDFLARE_AI_GATEWAY_TOKEN`, `COMPOSIO_API_KEY`, `MCP_SECRETS_KEY` (32 random bytes, base64), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, plus the release-only service token configuration used by `src/release.ts`.
6. `npx wrangler deploy` (or `npm run deploy:backup` for the backup environment).

## Tests

`npm test` (Vitest), `npm run test:changed`, `npm run typecheck`.

## Layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Worker entry point: Access verification, routing, the `OpenCodeDO` Durable Object, admin endpoints |
| `src/opencode-host.ts`, `src/sandbox.ts` | Bridges OpenCode's file/shell tools to per-project containers |
| `src/providers.ts` | Model providers, including Cloudflare AI Gateway |
| `src/memory-plugin.ts`, `src/dream.ts` | Proactive memory (Workers AI embeddings + Vectorize) and a nightly consolidation pass |
| `src/mcp-plugin.ts`, `src/mcp-store.ts` | Self-managed remote MCP servers and per-project encrypted secrets |
| `src/release*.ts`, `scripts/artifact.sh` | Self-deploying release flow with test/backup environments and a watchdog rollback |
| `src/artifacts-plugin.ts`, `src/topic-gate*`, `src/codemode-plugin.ts` | Optional plugins (Artifacts repos, topic gating, Code Mode) |
| `container/Dockerfile` | Workspace image: Node 24, Cloudflare sandbox shim, s3fs, git, ripgrep |
| `wrangler.jsonc` | Primary, test and backup Worker definitions with placeholder identifiers |
| `test/`, `scripts/`, `tools/` | Vitest suites and deploy/test helpers |

## Notes

- The source was written for one specific deployment; expect to adjust bindings and hostnames for yours.
- No credentials are committed. `wrangler.jsonc` contains placeholder identifiers to replace.
- License: ISC, see [LICENSE](LICENSE).

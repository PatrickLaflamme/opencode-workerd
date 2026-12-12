// Three-environment release flow for opencode-workerd (test -> primary, with backup as the watchdog).
//
//   test    opencode-workerd-test    ROLE=test     primary deploys here (TEST_DEPLOY_TOKEN: Editor on opencode-workerd-test only)
//   primary opencode-workerd         ROLE=primary  uploads a new version of itself (PRIMARY_PROMOTE_TOKEN: Editor on opencode-workerd
//                                                  only) and asks backup to deploy it, assess it, and roll it back if unhealthy
//   backup  opencode-workerd-backup  ROLE=backup   holds PRIMARY_ROLLBACK_TOKEN (Editor on opencode-workerd only). Its every-minute
//                                                  cron watches primary's active deployment; a new version must pass health checks
//                                                  or backup puts the last known-good version back.
//
// Safety invariant: no environment holds a credential for opencode-workerd-backup. Backup is deployed only by Cloudflare Manager.
// Callers whose Access service-token client ID is listed in RELEASE_ONLY_CLIENT_IDS may reach only /release/* on this Worker, so
// primary's token for backup (and backup's token for primary) cannot drive the other side's opencode API, shell or secret store.
import type { ProjectBinding, ProjectSandbox } from "./sandbox"

export type Role = "primary" | "test" | "backup"

export interface ReleaseEnv {
  ROLE?: string
  PUBLIC_ORIGIN?: string
  PRIMARY_ORIGIN?: string
  TEST_ORIGIN?: string
  BACKUP_ORIGIN?: string
  R2_ACCOUNT_ID: string
  CF_VERSION?: WorkerVersionMetadata
  PROJECT_SANDBOX: DurableObjectNamespace<ProjectSandbox>
  ARTIFACTS: Artifacts
  DREAMS?: R2Bucket
  // primary only
  TEST_DEPLOY_TOKEN?: string
  PRIMARY_PROMOTE_TOKEN?: string
  TEST_ACCESS_CLIENT_ID?: string
  TEST_ACCESS_CLIENT_SECRET?: string
  BACKUP_ACCESS_CLIENT_ID?: string
  BACKUP_ACCESS_CLIENT_SECRET?: string
  // backup only
  PRIMARY_ROLLBACK_TOKEN?: string
  PRIMARY_ACCESS_CLIENT_ID?: string
  PRIMARY_ACCESS_CLIENT_SECRET?: string
  // all: Access client IDs limited to /release/*
  RELEASE_ONLY_CLIENT_IDS?: string
}

export const DEFAULT_ORIGIN = "https://opencode.example.com"
export const role = (env: ReleaseEnv): Role => (env.ROLE === "test" || env.ROLE === "backup" ? env.ROLE : "primary")
export const publicOrigin = (env: ReleaseEnv): string => (env.PUBLIC_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "")
const origin = (value: string | undefined, fallback: string) => (value || fallback).replace(/\/+$/, "")
const primaryOrigin = (env: ReleaseEnv) => origin(env.PRIMARY_ORIGIN, DEFAULT_ORIGIN)
const testOrigin = (env: ReleaseEnv) => origin(env.TEST_ORIGIN, "https://opencode-test.example.com")
const backupOrigin = (env: ReleaseEnv) => origin(env.BACKUP_ORIGIN, "https://opencode-backup.example.com")

const PRIMARY_SCRIPT = "opencode-workerd"
const TEST_SCRIPT = "opencode-workerd-test"
export const SELF_PROJECT = "opencode-workerd"
const SELF_BINDING: ProjectBinding = { project: SELF_PROJECT, mountPath: `/projects/${SELF_PROJECT}`, keyPrefix: `projects/${SELF_PROJECT}/` }
const SELF_REPO = "opencode-workerd"
const EXPECTED_PLUGINS = ["opencode-notify-callback", "cloudflare-artifacts", "proactive-memory", "self-mcp", "release", "codemode-all-tools"]

/** Values that must never leave the Worker in a response (used by the JSON redaction in OpenCodeDO). */
export const releaseSecrets = (env: ReleaseEnv): string[] =>
  [env.TEST_DEPLOY_TOKEN, env.PRIMARY_PROMOTE_TOKEN, env.PRIMARY_ROLLBACK_TOKEN, env.TEST_ACCESS_CLIENT_SECRET, env.BACKUP_ACCESS_CLIENT_SECRET, env.PRIMARY_ACCESS_CLIENT_SECRET].filter(
    (s): s is string => !!s,
  )

/** True when this Access identity may only call /release/* (service tokens listed in RELEASE_ONLY_CLIENT_IDS). */
export function releaseOnly(env: ReleaseEnv, payload: Record<string, unknown>): boolean {
  const ids = (env.RELEASE_ONLY_CLIENT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  const cn = typeof payload.common_name === "string" ? payload.common_name : ""
  return !!cn && ids.includes(cn)
}

// ---------------------------------------------------------------------------------------------------------------------
// Health (every role): GET /release/health -> { role, worker_version, do: { do_version, info, plugins } }

export type DoHealth = { do_version?: string; instance: string; info: unknown; plugins: Array<{ id: string; state: string }>; plugin_error?: string }

export function versionOf(env: ReleaseEnv) {
  return { id: env.CF_VERSION?.id, tag: env.CF_VERSION?.tag, timestamp: env.CF_VERSION?.timestamp }
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } })
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function timed(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), ms)
  try {
    return await fetch(url, { ...init, signal: ctl.signal })
  } finally {
    clearTimeout(t)
  }
}

const accessHeaders = (id?: string, secret?: string): Record<string, string> =>
  id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {}

// ---------------------------------------------------------------------------------------------------------------------
// Probing another environment over its public, Access-protected hostname.

export type Probe = {
  origin: string
  checked_at: string
  verdict: "healthy" | "adopting" | "unhealthy"
  reasons: string[]
  expected_version?: string
  worker_version?: string
  do_version?: string
  role?: string
  plugins?: Array<{ id: string; state: string }>
  info_version?: string
  unauthenticated_status?: number
}

async function probe(target: string, headers: Record<string, string>, expect: { role: Role; version?: string }): Promise<Probe> {
  const out: Probe = { origin: target, checked_at: new Date().toISOString(), verdict: "healthy", reasons: [], expected_version: expect.version }
  const bad = (reason: string) => {
    out.reasons.push(reason)
    out.verdict = "unhealthy"
  }
  // Access must still be in front: no credentials -> redirect to login (302) or 401/403.
  try {
    const anon = await timed(`${target}/api/info`, { redirect: "manual" }, 15_000)
    out.unauthenticated_status = anon.status
    if (![302, 401, 403].includes(anon.status)) bad(`unauthenticated /api/info returned ${anon.status} (Access not enforced?)`)
  } catch (error) {
    bad(`unauthenticated probe failed: ${errorText(error)}`)
  }
  let health: { role?: string; worker_version?: { id?: string }; do?: DoHealth } | undefined
  try {
    const res = await timed(`${target}/release/health`, { headers, redirect: "manual" }, 45_000)
    if (res.status !== 200) bad(`/release/health returned ${res.status}`)
    else health = (await res.json()) as typeof health
  } catch (error) {
    bad(`/release/health failed: ${errorText(error)}`)
  }
  if (health) {
    out.role = health.role
    out.worker_version = health.worker_version?.id
    out.do_version = health.do?.do_version
    out.plugins = health.do?.plugins
    out.info_version = (health.do?.info as { version?: string } | undefined)?.version
    if (health.role !== expect.role) bad(`role is ${health.role}, expected ${expect.role}`)
    if (!out.info_version) bad("server info has no version")
    if (health.do?.plugin_error) bad(`plugin list failed: ${health.do.plugin_error}`)
    const states = new Map((health.do?.plugins ?? []).map((p) => [p.id, p.state]))
    for (const id of EXPECTED_PLUGINS) if (states.get(id) !== "active") bad(`plugin ${id} is ${states.get(id) ?? "missing"}`)
    for (const [id, state] of states) if (state !== "active") bad(`plugin ${id} is ${state}`)
    if (expect.version) {
      if (out.worker_version !== expect.version) bad(`worker runs ${out.worker_version}, expected ${expect.version}`)
      else if (out.do_version !== expect.version && out.verdict === "healthy") {
        out.verdict = "adopting"
        out.reasons.push(`Durable Object still runs ${out.do_version} (code updates can take up to ~5 minutes)`)
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------------
// Cloudflare API (Workers deployments/versions), always with a token scoped to a single Worker.

type CfResult<T> = { success: boolean; errors?: Array<{ code: number; message: string }>; result: T }

async function cf<T>(env: ReleaseEnv, token: string | undefined, path: string, init: RequestInit = {}): Promise<T> {
  if (!token) throw new Error("no Cloudflare API token configured for this action")
  const res = await timed(`https://api.cloudflare.com/client/v4/accounts/${env.R2_ACCOUNT_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
  }, 30_000)
  const body = (await res.json().catch(() => ({ success: false, errors: [{ code: res.status, message: res.statusText }] }))) as CfResult<T>
  if (!body.success) throw new Error(`Cloudflare API ${path}: ${(body.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ") || res.status}`)
  return body.result
}

export type Deployment = { id: string; created_on: string; source?: string; versions: Array<{ version_id: string; percentage: number }>; annotations?: Record<string, string> }
type Version = { id: string; number?: number; metadata?: { created_on?: string; source?: string }; annotations?: Record<string, string> }

async function deployments(env: ReleaseEnv, token: string | undefined, script: string): Promise<Deployment[]> {
  const r = await cf<{ deployments: Deployment[] }>(env, token, `/workers/scripts/${script}/deployments`)
  return r.deployments ?? []
}
export const activeVersion = (d: Pick<Deployment, "versions"> | undefined) => d?.versions.reduce((a, b) => (b.percentage > a.percentage ? b : a), d.versions[0])?.version_id

async function versionInfo(env: ReleaseEnv, token: string | undefined, script: string, id: string): Promise<Version> {
  return cf<Version>(env, token, `/workers/scripts/${script}/versions/${id}`)
}

async function deployVersion(env: ReleaseEnv, token: string | undefined, script: string, versionId: string, message: string): Promise<Deployment> {
  return cf<Deployment>(env, token, `/workers/scripts/${script}/deployments`, {
    method: "POST",
    body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: versionId, percentage: 100 }], annotations: { "workers/message": message.slice(0, 100) } }),
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Backup: watchdog state in its own R2 bucket (release/state.json, release/log/*.json).

type Pending = { version: string; previous_known_good?: string; started_at: string; deadline: string; failures: number; source: "promote" | "observed"; requested_by?: string }
type State = { known_good?: string; known_good_at?: string; pending?: Pending; last_assessment?: Probe; last_action?: Record<string, unknown>; updated_at?: string }

const STATE_KEY = "release/state.json"
const WATCH_MS = 12 * 60 * 1000
const FAIL_LIMIT = 3

async function loadState(env: ReleaseEnv): Promise<State> {
  const obj = await env.DREAMS?.get(STATE_KEY)
  return obj ? ((await obj.json()) as State) : {}
}
async function saveState(env: ReleaseEnv, state: State): Promise<void> {
  state.updated_at = new Date().toISOString()
  await env.DREAMS?.put(STATE_KEY, JSON.stringify(state, null, 2), { httpMetadata: { contentType: "application/json" } })
}
async function logEvent(env: ReleaseEnv, event: Record<string, unknown>): Promise<void> {
  const at = new Date().toISOString()
  console.log(JSON.stringify({ release: event.action ?? "event", ...event }))
  await env.DREAMS?.put(`release/log/${at}.json`, JSON.stringify({ at, ...event }, null, 2), { httpMetadata: { contentType: "application/json" } })
}

const assessHeaders = (env: ReleaseEnv) => accessHeaders(env.PRIMARY_ACCESS_CLIENT_ID, env.PRIMARY_ACCESS_CLIENT_SECRET)

/** Backup: current primary deployment + live health probe (read-only). */
async function assessPrimary(env: ReleaseEnv) {
  // Without PRIMARY_ROLLBACK_TOKEN backup can still health-check primary, just not read its deployments.
  let deploymentsError: string | undefined
  const deps = await deployments(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT).catch((e: unknown) => {
    deploymentsError = e instanceof Error ? e.message : String(e)
    return [] as Deployment[]
  })
  const current = activeVersion(deps[0])
  const health = await probe(primaryOrigin(env), assessHeaders(env), { role: "primary", version: current })
  const state = await loadState(env)
  return {
    primary: { script: PRIMARY_SCRIPT, active_version: current, deployments_error: deploymentsError, deployed_at: deps[0]?.created_on, message: deps[0]?.annotations?.["workers/message"], previous_versions: deps.slice(1, 6).map((d) => ({ version: activeVersion(d), at: d.created_on })) },
    health,
    known_good: state.known_good,
    known_good_at: state.known_good_at,
    pending: state.pending,
    recommendation:
      health.verdict === "healthy" ? "healthy: nothing to do" : health.verdict === "adopting" ? "new code still being adopted: re-check in a minute" : state.known_good && state.known_good !== current ? `unhealthy: roll back to ${state.known_good}` : "unhealthy, and no different known-good version is recorded",
  }
}

async function rollbackTo(env: ReleaseEnv, state: State, target: string, reason: string, by: string) {
  const deployment = await deployVersion(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT, target, `backup rollback: ${reason}`)
  state.pending = undefined
  state.last_action = { action: "rollback", to: target, reason, by, deployment: deployment.id, at: new Date().toISOString() }
  await saveState(env, state)
  await logEvent(env, { action: "rollback", to: target, reason, by, deployment: deployment.id })
  return deployment
}

/** Backup: deploy an uploaded primary version (or just watch an already-deployed one), then watch it from the cron. */
async function promotePrimary(env: ReleaseEnv, body: Record<string, unknown>, by: string) {
  const version = typeof body.version_id === "string" ? body.version_id : ""
  if (!/^[0-9a-f-]{36}$/.test(version)) throw new Error("version_id (a Worker version UUID of opencode-workerd) is required")
  const deployNow = body.deploy !== false
  const info = await versionInfo(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT, version)
  const state = await loadState(env)
  const deps = await deployments(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT)
  const before = activeVersion(deps[0])
  // The fallback is the recorded known-good version; without one, whatever was live before this promotion.
  const fallback = state.known_good ?? before
  let deployment: Deployment | undefined
  if (deployNow && before !== version) {
    const note = typeof body.message === "string" ? body.message : info.annotations?.["workers/message"] ?? ""
    deployment = await deployVersion(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT, version, `backup promote: ${note}`)
  }
  const now = Date.now()
  state.pending = { version, previous_known_good: fallback, started_at: new Date(now).toISOString(), deadline: new Date(now + WATCH_MS).toISOString(), failures: 0, source: "promote", requested_by: by }
  state.last_action = { action: deployNow ? "promote" : "watch", version, from: before, deployment: deployment?.id, by, at: new Date(now).toISOString() }
  await saveState(env, state)
  await logEvent(env, { action: state.last_action.action, version, from: before, fallback, deployment: deployment?.id, by })
  return {
    ok: true,
    action: state.last_action.action,
    version,
    version_message: info.annotations?.["workers/message"],
    previous_active: before,
    rollback_target: fallback,
    deployment: deployment?.id,
    watching_until: state.pending.deadline,
    note: "backup re-checks primary every minute; once the Durable Object runs this version and all checks pass it becomes known-good, otherwise backup rolls primary back to rollback_target",
  }
}

/** Backup: roll primary back now (to the given version, else the known-good one, else the previous deployment). */
async function rollbackPrimary(env: ReleaseEnv, body: Record<string, unknown>, by: string) {
  const state = await loadState(env)
  const deps = await deployments(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT)
  const current = activeVersion(deps[0])
  let target = typeof body.version_id === "string" ? body.version_id : undefined
  if (target && !/^[0-9a-f-]{36}$/.test(target)) throw new Error("version_id must be a Worker version UUID")
  target ??= state.known_good && state.known_good !== current ? state.known_good : deps.map(activeVersion).find((v) => v && v !== current)
  if (!target) throw new Error("no rollback target: no known-good version and no earlier deployment")
  if (target === current) return { ok: true, action: "none", reason: `primary already runs ${current}` }
  await versionInfo(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT, target)
  const reason = typeof body.reason === "string" ? body.reason.slice(0, 80) : "requested"
  const deployment = await rollbackTo(env, state, target, reason, by)
  return { ok: true, action: "rollback", from: current, to: target, deployment: deployment.id, note: "the Durable Object picks up the rolled-back code within ~5 minutes" }
}

/** Backup cron (every minute): watch new primary versions until healthy, else roll back. Cheap when nothing changed. */
export async function watchTick(env: ReleaseEnv): Promise<void> {
  if (role(env) !== "backup" || !env.PRIMARY_ROLLBACK_TOKEN) return
  const state = await loadState(env)
  const deps = await deployments(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT)
  const current = activeVersion(deps[0])
  if (!current) return
  // A deployment backup did not start (a direct deploy or rollback by someone else): watch it like a promotion.
  if (current !== state.known_good && state.pending?.version !== current) {
    const now = Date.now()
    state.pending = { version: current, previous_known_good: state.known_good, started_at: new Date(now).toISOString(), deadline: new Date(now + WATCH_MS).toISOString(), failures: 0, source: "observed" }
    await logEvent(env, { action: "observe", version: current, fallback: state.known_good })
  }
  const pending = state.pending
  if (!pending || pending.version !== current) {
    if (pending && pending.version !== current) state.pending = undefined
    if (pending) await saveState(env, state)
    return
  }
  const health = await probe(primaryOrigin(env), assessHeaders(env), { role: "primary", version: current })
  state.last_assessment = health
  if (health.verdict === "healthy") {
    state.known_good = current
    state.known_good_at = new Date().toISOString()
    state.pending = undefined
    state.last_action = { action: "verified", version: current, at: state.known_good_at }
    await saveState(env, state)
    await logEvent(env, { action: "verified", version: current })
    return
  }
  const overdue = Date.now() > Date.parse(pending.deadline)
  if (health.verdict === "unhealthy") pending.failures++
  if ((pending.failures >= FAIL_LIMIT || overdue) && pending.previous_known_good && pending.previous_known_good !== current) {
    await rollbackTo(env, state, pending.previous_known_good, `${pending.version} ${overdue ? "not healthy before deadline" : "failed health checks"}: ${health.reasons.slice(0, 2).join("; ")}`.slice(0, 80), "watchdog")
    return
  }
  if ((pending.failures >= FAIL_LIMIT || overdue) && !pending.previous_known_good) {
    // Nothing to roll back to: record it and stop watching.
    state.pending = undefined
    state.last_action = { action: "unhealthy-no-fallback", version: current, reasons: health.reasons, at: new Date().toISOString() }
    await logEvent(env, state.last_action)
  }
  await saveState(env, state)
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP: /release/* on every Worker (behind Access and the Worker's JWT check).

export async function handleRelease(request: Request, env: ReleaseEnv, doHealth: () => Promise<DoHealth>, caller: string): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method
  try {
    if (path === "/release/health" && method === "GET") {
      const d = await doHealth()
      return json({ role: role(env), origin: publicOrigin(env), worker_version: versionOf(env), do: d })
    }
    if (role(env) === "backup") {
      const body = method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {}
      if (path === "/release/assess" && (method === "GET" || method === "POST")) return json(await assessPrimary(env))
      if (path === "/release/state" && method === "GET") return json(await loadState(env))
      if (path === "/release/promote" && method === "POST") return json(await promotePrimary(env, body, caller))
      if (path === "/release/rollback" && method === "POST") return json(await rollbackPrimary(env, body, caller))
      if (path === "/release/known-good" && method === "POST") {
        // Mark the live primary version as known-good after a manual verification (no deploy).
        const deps = await deployments(env, env.PRIMARY_ROLLBACK_TOKEN, PRIMARY_SCRIPT)
        const current = activeVersion(deps[0])
        const health = await probe(primaryOrigin(env), assessHeaders(env), { role: "primary", version: current })
        if (health.verdict !== "healthy") return json({ ok: false, health }, 409)
        const state = await loadState(env)
        state.known_good = current
        state.known_good_at = new Date().toISOString()
        if (state.pending?.version === current) state.pending = undefined
        state.last_assessment = health
        await saveState(env, state)
        await logEvent(env, { action: "known-good", version: current, by: caller })
        return json({ ok: true, known_good: current, health })
      }
    }
    return json({ error: "not found" }, 404)
  } catch (error) {
    return json({ error: errorText(error) }, 500)
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Primary (and test): build in the opencode-workerd project container, deploy test, smoke-test it, promote via backup.

type ExecResult = { code: number | null; stdout: string; stderr: string }

async function readAll(stream: ReadableStream<Uint8Array> | null | undefined, limit = 200_000): Promise<string> {
  if (!stream) return ""
  const text = await new Response(stream).text()
  return text.length > limit ? `...[${text.length - limit} chars cut]...\n` + text.slice(-limit) : text
}

async function runInSelfProject(env: ReleaseEnv, script: string, extraEnv: Record<string, string> = {}): Promise<ExecResult> {
  const stub = env.PROJECT_SANDBOX.get(env.PROJECT_SANDBOX.idFromName(SELF_PROJECT))
  const started = await stub.exec(SELF_BINDING, { command: "bash", args: ["-c", script], cwd: "/", env: { CI: "1", WRANGLER_SEND_METRICS: "false", ...extraEnv } })
  const [stdout, stderr, done] = await Promise.all([readAll(started.stdout as never), readAll(started.stderr as never), started.handle.wait()])
  return { code: done.code, stdout, stderr }
}

const tail = (s: string, n = 4000) => (s.length > n ? "..." + s.slice(-n) : s)
const RELEASE_SCRIPT = `/projects/${SELF_PROJECT}/scripts/release.sh`

function needPrimaryOrTest(env: ReleaseEnv) {
  if (role(env) === "backup") throw new Error("release tools that deploy run on primary (and test); backup only watches and rolls back primary")
}

/** Clone default/opencode-workerd from Artifacts into /projects/opencode-workerd (no-op when it already has a git repo). */
export async function seedWorkspace(env: ReleaseEnv, opts: { force?: boolean } = {}) {
  needPrimaryOrTest(env)
  const repo = await env.ARTIFACTS.get(SELF_REPO)
  let token: { id: string; plaintext: string } | undefined
  try {
    const info = (await repo.info()) as unknown as { remote?: string; defaultBranch?: string }
    const remote = info.remote ?? `https://${env.R2_ACCOUNT_ID}.artifacts.cloudflare.net/git/default/${SELF_REPO}.git`
    token = await repo.createToken("read", 600)
    const dir = SELF_BINDING.mountPath
    const script = `set -euo pipefail
if [ -d ${dir}/.git ] && [ "\${FORCE:-0}" != 1 ]; then echo "already seeded: $(git -C ${dir} log --oneline -1)"; exit 0; fi
rm -rf /tmp/oc-seed && mkdir -p /tmp/oc-seed
git -c credential.helper= -c 'credential.helper=!f() { echo username=x; echo "password=$SEED_TOKEN"; }; f' clone -q "$REMOTE" /tmp/oc-seed/repo
git -C /tmp/oc-seed/repo remote rename origin artifacts
git -C /tmp/oc-seed/repo config user.name "opencode (primary)"
git -C /tmp/oc-seed/repo config user.email "opencode@example.com"
mkdir -p ${dir}
if [ "\${FORCE:-0}" = 1 ]; then find ${dir} -mindepth 1 -maxdepth 1 -exec rm -rf {} +; fi
cp -r /tmp/oc-seed/repo/. ${dir}/  # not -a/-p: the s3fs mount rejects timestamp/owner preservation
rm -rf /tmp/oc-seed
git -C ${dir} status --short | head -5
echo "seeded: $(git -C ${dir} log --oneline -1)"`
    const r = await runInSelfProject(env, script, { SEED_TOKEN: token.plaintext, REMOTE: remote, FORCE: opts.force ? "1" : "0" })
    const clean = (s: string) => s.split(token!.plaintext).join("[redacted]")
    return { ok: r.code === 0, code: r.code, directory: dir, remote, stdout: tail(clean(r.stdout)), stderr: tail(clean(r.stderr)), note: "push with an artifacts_token_create write token; the read token used here was revoked" }
  } finally {
    if (token) await repo.revokeToken(token.id).catch(() => {})
    repo[Symbol.dispose]?.()
  }
}

const VERSION_RE = /(?:Current Version ID|Worker Version ID|Version ID):\s*([0-9a-f-]{36})/i
/** Worker version id printed by `wrangler deploy` / `wrangler versions upload`. */
export const parseVersionId = (out: string): string | undefined => VERSION_RE.exec(out)?.[1]
/** 40-hex git tree from a release fingerprint or deployment message ("... tree=<sha> ..."). */
export const parseTree = (text: string): string | undefined => /tree=([0-9a-f]{40})/.exec(text)?.[1]
/** Replace every occurrence of each secret in text (release logs pass through this before leaving the Worker). */
export const redact = (text: string, secrets: Array<string | undefined>): string =>
  secrets.reduce<string>((t, s) => (s ? t.split(s).join("[redacted]") : t), text)

/** Build /projects/opencode-workerd and deploy it to opencode-workerd-test. */
export async function deployTest(env: ReleaseEnv) {
  needPrimaryOrTest(env)
  if (!env.TEST_DEPLOY_TOKEN) throw new Error("TEST_DEPLOY_TOKEN is not configured on this Worker")
  const r = await runInSelfProject(env, `bash ${RELEASE_SCRIPT} deploy-test`, { CLOUDFLARE_API_TOKEN: env.TEST_DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.R2_ACCOUNT_ID })
  const out = redact(r.stdout + "\n" + r.stderr, [env.TEST_DEPLOY_TOKEN])
  const version = parseVersionId(out)
  const fingerprint = /fingerprint (tree=\S+ head=\S+ dirty=\S+)/.exec(out)?.[1]
  return { ok: r.code === 0 && !!version, code: r.code, target: TEST_SCRIPT, version, fingerprint, log: tail(out, 5000), next: version ? "run release_smoke_test" : "fix the build error above" }
}

/** Health + smoke checks against test, waiting (up to wait_seconds) for the test Durable Object to run the deployed version. */
export async function smokeTest(env: ReleaseEnv, opts: { version?: string; waitSeconds?: number } = {}) {
  needPrimaryOrTest(env)
  const headers = accessHeaders(env.TEST_ACCESS_CLIENT_ID, env.TEST_ACCESS_CLIENT_SECRET)
  if (!headers["CF-Access-Client-Id"]) throw new Error("TEST_ACCESS_CLIENT_ID/SECRET are not configured on this Worker")
  let version = opts.version
  let message: string | undefined
  if (!version && env.TEST_DEPLOY_TOKEN) {
    const deps = await deployments(env, env.TEST_DEPLOY_TOKEN, TEST_SCRIPT)
    version = activeVersion(deps[0])
    message = deps[0]?.annotations?.["workers/message"]
  }
  const deadline = Date.now() + Math.min(Math.max(opts.waitSeconds ?? 420, 0), 600) * 1000
  let result = await probe(testOrigin(env), headers, { role: "test", version })
  while (result.verdict === "adopting" && Date.now() < deadline) {
    await sleep(15_000)
    result = await probe(testOrigin(env), headers, { role: "test", version })
  }
  // Extra API checks that need an authenticated opencode server.
  const extra: Record<string, number | string> = {}
  for (const p of ["/api/info", "/api/session", "/api/project"]) {
    try {
      extra[p] = (await timed(`${testOrigin(env)}${p}`, { headers, redirect: "manual" }, 30_000)).status
      if (extra[p] !== 200) {
        result.verdict = "unhealthy"
        result.reasons.push(`${p} returned ${extra[p]}`)
      }
    } catch (error) {
      extra[p] = errorText(error)
      result.verdict = "unhealthy"
      result.reasons.push(`${p} failed`)
    }
  }
  return { ok: result.verdict === "healthy", target: TEST_SCRIPT, version, deployment_message: message, checks: result, api: extra }
}

/** Promote: check test is healthy and runs this exact tree, upload it as a new primary version, then ask backup to deploy and watch it. */
export async function promote(env: ReleaseEnv, opts: { skipSmoke?: boolean; direct?: boolean } = {}) {
  if (role(env) !== "primary") throw new Error("promotion runs on primary")
  if (!env.PRIMARY_PROMOTE_TOKEN) throw new Error("PRIMARY_PROMOTE_TOKEN is not configured")
  const testDeps = await deployments(env, env.TEST_DEPLOY_TOKEN, TEST_SCRIPT)
  const testMessage = testDeps[0]?.annotations?.["workers/message"] ?? ""
  const testTree = parseTree(testMessage)
  const fp = await runInSelfProject(env, `bash ${RELEASE_SCRIPT} fingerprint`)
  const tree = parseTree(fp.stdout)
  if (!tree) return { ok: false, step: "fingerprint", log: tail(fp.stdout + fp.stderr) }
  if (tree !== testTree) return { ok: false, step: "match", reason: `test runs tree ${testTree ?? "unknown"}, but /projects/opencode-workerd is tree ${tree}: deploy and smoke-test it first`, test_message: testMessage }
  if (!opts.skipSmoke) {
    const smoke = await smokeTest(env, { version: activeVersion(testDeps[0]), waitSeconds: 60 })
    if (!smoke.ok) return { ok: false, step: "smoke", smoke }
  }
  const up = await runInSelfProject(env, `bash ${RELEASE_SCRIPT} upload-primary`, { CLOUDFLARE_API_TOKEN: env.PRIMARY_PROMOTE_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.R2_ACCOUNT_ID })
  const out = redact(up.stdout + "\n" + up.stderr, [env.PRIMARY_PROMOTE_TOKEN])
  const version = parseVersionId(out)
  if (up.code !== 0 || !version) return { ok: false, step: "upload", code: up.code, log: tail(out, 5000) }
  if (opts.direct) {
    // Deploy it ourselves, then have backup watch it (backup also notices un-announced deploys on its own).
    const d = await deployVersion(env, env.PRIMARY_PROMOTE_TOKEN, PRIMARY_SCRIPT, version, `primary self-promote tree=${tree.slice(0, 12)}`)
    const watch = await askBackup(env, "/release/promote", { version_id: version, deploy: false }).catch((e) => ({ error: errorText(e) }))
    return { ok: true, step: "deployed", version, deployment: d.id, tree, backup: watch }
  }
  const backup = await askBackup(env, "/release/promote", { version_id: version, message: `tree=${tree.slice(0, 12)}` })
  return { ok: !(backup as { error?: string }).error, step: "handed-to-backup", version, tree, upload_log: tail(out, 1200), backup }
}

/** Call backup's /release/* API with primary's service token (that token can reach nothing else on backup). */
export async function askBackup(env: ReleaseEnv, path: "/release/assess" | "/release/state" | "/release/promote" | "/release/rollback", body?: unknown): Promise<unknown> {
  needPrimaryOrTest(env)
  const headers = accessHeaders(env.BACKUP_ACCESS_CLIENT_ID, env.BACKUP_ACCESS_CLIENT_SECRET)
  if (!headers["CF-Access-Client-Id"]) throw new Error("BACKUP_ACCESS_CLIENT_ID/SECRET are not configured on this Worker")
  const res = await timed(`${backupOrigin(env)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  }, 90_000)
  const text = await res.text()
  try {
    return { status: res.status, ...(JSON.parse(text) as object) }
  } catch {
    return { status: res.status, body: text.slice(0, 500) }
  }
}

/** Overview for tools: this Worker, test, and backup's view of primary. */
export async function status(env: ReleaseEnv) {
  const self = { role: role(env), version: versionOf(env) }
  const test = env.TEST_DEPLOY_TOKEN ? await deployments(env, env.TEST_DEPLOY_TOKEN, TEST_SCRIPT).then((d) => ({ active_version: activeVersion(d[0]), message: d[0]?.annotations?.["workers/message"], at: d[0]?.created_on })).catch((e) => ({ error: errorText(e) })) : { error: "no TEST_DEPLOY_TOKEN" }
  const backup = env.BACKUP_ACCESS_CLIENT_ID ? await askBackup(env, "/release/state").catch((e) => ({ error: errorText(e) })) : { error: "no backup credentials" }
  return { self, test, backup }
}

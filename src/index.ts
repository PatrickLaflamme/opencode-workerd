import { DurableObject } from "cloudflare:workers"
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd"
import { createRemoteJWKSet, jwtVerify } from "jose"
import type { ProjectSandbox } from "./sandbox"
import { WakeAlarm, type AlarmedAutomations } from "./automation-alarm"
import { DEFAULT_SCOPE, GLOBAL, McpStore, validateScope, validateSecretName } from "./mcp-store"
import { DEFAULT_MODEL, modelProviders } from "./providers"
import { handleRelease, publicOrigin, releaseOnly, releaseSecrets, role, versionOf, watchTick, type DoHealth, type ReleaseEnv } from "./release"

// Per-project containers for opencode's file and shell tools (see ./opencode-host.ts and ./sandbox.ts).
export { ProjectSandbox, S3Gateway } from "./sandbox"

export interface Env extends ReleaseEnv {
  OPENCODE: DurableObjectNamespace<OpenCodeDO>
  ACCESS_TEAM_DOMAIN: string
  CF_ACCESS_AUD: string
  ISOQUANT_API_KEY?: string
  // Cloudflare API token with AI Gateway Run, used by the `cloudflare` model provider below.
  CLOUDFLARE_AI_GATEWAY_TOKEN?: string
  // Composio Connect (remote MCP) consumer key; sent only as the x-consumer-api-key request header.
  COMPOSIO_API_KEY?: string
  // AES-256-GCM key (32 bytes, base64) for the per-project MCP secret store (./mcp-store.ts).
  MCP_SECRETS_KEY?: string
  ARTIFACTS: Artifacts
  // Proactive memory (./memory-plugin.ts): Workers AI embeddings and the opencode-memory Vectorize index.
  AI: Ai
  MEMORY: VectorizeIndex
  PROJECT_SANDBOX: DurableObjectNamespace<ProjectSandbox>
  R2_ACCOUNT_ID: string
  R2_BUCKET: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
  // Same bucket as the project mounts; the dream pass writes reports under dreams/ (outside projects/).
  DREAMS?: R2Bucket
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined

async function verifyAccess(request: Request, env: Env): Promise<Record<string, unknown> | null> {
  if (!env.CF_ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return null
  const token = request.headers.get("cf-access-jwt-assertion")
  if (!token) return null
  jwks ??= createRemoteJWKSet(new URL(`${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`))
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: env.ACCESS_TEAM_DOMAIN, audience: env.CF_ACCESS_AUD })
    return payload as Record<string, unknown>
  } catch {
    return null
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Fail closed: every request must carry a valid Cloudflare Access JWT for this app.
    const access = await verifyAccess(request, env)
    if (!access) return new Response("Forbidden", { status: 403 })
    const stub = env.OPENCODE.get(env.OPENCODE.idFromName("default"))
    const pathname = new URL(request.url).pathname
    // Release API (./release.ts). Cross-environment service tokens listed in RELEASE_ONLY_CLIENT_IDS reach nothing else.
    const limited = releaseOnly(env, access)
    if (pathname.startsWith("/release/")) {
      const caller = String(access.email ?? access.common_name ?? "unknown")
      return handleRelease(request, env, () => stub.releaseHealth(), caller)
    }
    if (limited) return new Response("Forbidden: this service token may only call /release/*", { status: 403 })
    // Self-editing release actions without a model in the loop (same code as the release_* tools): {op:"status"|"seed"|"deploy-test"|"smoke-test"|"promote"|"backup-assess"|"backup-rollback"}.
    if (pathname === "/admin/release") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
      const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>
      return Response.json(await stub.releaseAdmin(body))
    }
    // Memory maintenance and test hooks (./dream.ts memoryAdmin): stats, list, seed, delete, dream, report.
    if (pathname === "/admin/memory") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
      const body = await request.json().catch(() => null)
      return Response.json(await stub.memoryAdmin(body))
    }
    // Encrypted MCP secret store: {op:"set"|"delete"|"list", scope, name, value, hosts}. Never returns values.
    if (pathname === "/admin/secrets" || pathname === "/admin/mcp") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
      const body = await request.json().catch(() => null)
      const result = pathname === "/admin/secrets" ? await stub.secretsAdmin(body) : await stub.mcpAdmin(body)
      return Response.json(result, { status: (result as { error?: string }).error ? 400 : 200 })
    }
    return stub.fetch(request)
  },

  // Nightly dream pass (cron 0 8 * * * UTC = 3 AM EST / 4 AM EDT). An empty index does not wake the object.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    // backup: every-minute watchdog over primary's deployments (./release.ts). test: no crons. primary: nightly dream below.
    if (role(env) === "backup") return watchTick(env)
    if (role(env) !== "primary") return
    try {
      const info = (await (env.MEMORY as unknown as Vectorize).describe()) as VectorizeIndexInfo
      if (info.vectorCount === 0) {
        console.log(JSON.stringify({ memory: "dream", trigger: "cron", noop: true, reason: "empty index", cron: controller.cron }))
        return
      }
    } catch {}
    const stub = env.OPENCODE.get(env.OPENCODE.idFromName("default"))
    await stub.dreamNow()
  },
} satisfies ExportedHandler<Env>


// GET /api/credential returns stored credential values (OAuth access/refresh tokens, DCR client secrets, API keys).
// Clients only need ids, labels and state, so every secret-bearing field is replaced before it leaves the object.
const SECRET_FIELDS = new Set(["access", "refresh", "key", "token", "secret", "client_secret", "access_token", "refresh_token", "id_token", "password"])
const scrub = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(scrub)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_FIELDS.has(k) && (typeof v === "string" || typeof v === "object") ? "[redacted]" : scrub(v)]))
}
async function redactCredentials(response: Response): Promise<Response> {
  if (!(response.headers.get("content-type") ?? "").includes("json")) return response
  const text = await response.text()
  try {
    return new Response(JSON.stringify(scrub(JSON.parse(text))), response)
  } catch {
    return new Response("{}", { status: response.status, headers: response.headers })
  }
}

const page = (status: number, message: string) =>
  new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>opencode</title><p style="font:16px system-ui;margin:2em">${message.replace(/[<>&]/g, "")}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  })

// After a run whose result is still overdue (e.g. a stale lease), retry this much later instead of spinning.
const OVERDUE_RETRY_MS = 15_000

export class OpenCodeDO extends DurableObject<Env> {
  private readonly opencode: Promise<OpenCodeWorkerd.Interface>
  private instance?: OpenCodeWorkerd.Interface
  // Random per-isolate ID: a new value in the logs proves the object was evicted and constructed again.
  private readonly instanceID = crypto.randomUUID().slice(0, 8)
  // Automations and workspace idle-suspend share the object's one alarm (./automation-alarm.ts).
  private readonly wake: WakeAlarm
  private loopStarted = false
  // Saved MCP servers and their encrypted secrets (./mcp-store.ts, ./mcp-plugin.ts).
  private readonly mcpStore: McpStore
  // Pending MCP OAuth sign-ins by OAuth state (opencode keeps attempts in memory for 10 minutes).
  private readonly oauthPending = new Map<string, { integrationID: string; attemptID: string; server: string; directory?: string; expires: number }>()

  // Recent self-mcp / OAuth / secret-store lines (never values), readable with POST /admin/mcp {op:"log"}.
  private readonly recent: string[] = []

  private log(message: string) {
    console.log(`OpenCodeDO[${this.instanceID}] ${message}`)
    if (/^(self-mcp|mcp )/.test(message)) {
      this.recent.push(`${new Date().toISOString()} [${this.instanceID}] ${message}`)
      if (this.recent.length > 200) this.recent.shift()
    }
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    console.log(`OpenCodeDO init instance=${this.instanceID}`)
    this.wake = new WakeAlarm(ctx.storage, (message) => this.log(message))
    this.mcpStore = new McpStore(ctx.storage.sql, env.MCP_SECRETS_KEY)
    this.opencode = ctx.blockConcurrencyWhile(() =>
      // Lazy import keeps the heavy SDK module graph out of Worker global-scope startup (1s limit).
      Promise.all([import("./opencode-host"), import("opencode-mobile-notifications"), import("./artifacts-plugin"), import("./memory-plugin"), import("./mcp-plugin"), import("./codemode-plugin"), import("./release-plugin"), import("./topic-gate-plugin"), import("./composio-skill-plugin"), this.mcpStore.load((m) => this.log(m))]).then(([{ OpenCodeWorkerd }, notify, artifacts, memory, selfMcp, codemode, release, topicGate, composioSkill]) => OpenCodeWorkerd.create({
        storage: this.wake.storage,
        state: ctx,
        automations: { changed: (why: string) => void this.rearm(why) },
        // Report a real release string: without it /api/info says "unknown", which clients can't match to a contract.
        app: { name: "opencode", version: "2.5.1", channel: "latest" },
        // iOS push notifications (plugin id opencode-notify-callback) and Cloudflare Artifacts tools (plugin id cloudflare-artifacts), bundled with the Worker.
        // Proactive memory (plugin id proactive-memory). Self-managed MCP servers (plugin id self-mcp). codemode-all-tools must stay last.
        plugins: [
          notify.default,
          artifacts.artifactsPlugin(env.ARTIFACTS),
          memory.memoryPlugin(env, ctx),
          selfMcp.mcpPlugin(this.mcpStore, {
            redirectUri: `${publicOrigin(env)}/mcp/oauth/callback`,
            signInLink: (server, scope) => `${publicOrigin(env)}/mcp/oauth/start?server=${encodeURIComponent(server)}&scope=${encodeURIComponent(scope === GLOBAL ? "all" : scope)}`,
            log: (message) => this.log(message),
          }),
          // Self-editing release tools (plugin id release): deploy test, smoke-test it, promote via backup (./release-plugin.ts).
          release.releasePlugin(env),
          // Topic gate (plugin id acme.topic-gate): scores prompts with clef-flash through the AI binding.
          // Supervised in test: it records and nudges, but autoSplit is off so no prompt ever moves.
          topicGate.topicGatePlugin({ binding: env.AI, autoSplit: false }),
          // Routing skill, embedded like the stock ones (project .opencode/skills is not read under workerd).
          composioSkill.composioSkillPlugin,
          codemode.codemodeAllToolsPlugin,
        ],
        config: {
          // opencode's LocationActivity sweeper re-arms a 1-minute timer while any location (session directory) is
          // loaded, which keeps the object active for the default 60 minutes after the last session activity. Unload
          // idle locations after 2 minutes so the object can sleep between uses (running sessions/jobs stay loaded).
          experimental: { location_idle_timeout: "2 minutes" },
          // Composio Connect: hosted MCP server with dynamic tool search over the user's connected apps. Without the secret the
          // server is left out. codemode keeps its tools behind `execute`/`search()`; oauth is off (header key auth only).
          ...(env.COMPOSIO_API_KEY
            ? {
                mcp: {
                  composio: {
                    type: "remote",
                    url: "https://connect.composio.dev/mcp",
                    headers: { "x-consumer-api-key": "{env:COMPOSIO_API_KEY}" }, // substituted from process.env at read time; the literal key never sits in config
                    oauth: false,
                    codemode: true,
                    timeout: 30000,
                  },
                },
              }
            : {}),
          default_agent: "build",
          model: DEFAULT_MODEL,
          providers: modelProviders(env),
        },
      } as Parameters<typeof OpenCodeWorkerd.create>[0])).then(async (o) => {
        this.instance = o
        // The startup catch-up rearm runs from the first fetch/WebSocket event (wake.started()) or at the end of alarm().
        return o
      }),
    )
  }

  private get automations(): AlarmedAutomations | undefined {
    return (this.instance as unknown as { automations?: AlarmedAutomations } | undefined)?.automations
  }

  private async rearm(why: string, overdueDelayMs?: number) {
    this.maybeStartLoop()
    await this.wake.rearm(why, overdueDelayMs)
  }

  private maybeStartLoop() {
    if (!this.loopStarted && this.wake.eventWatches() && this.automations) {
      // MCP event watches need live subscriptions: fall back to opencode's in-memory loop (keeps the object awake).
      this.loopStarted = true
      this.log("event-triggered automation active: starting in-memory automation loop (object stays awake)")
      this.automations.startLoop()
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.opencode
    // Catch up after a restart or deploy: arm for anything already due (or start the event-watch fallback).
    if (!this.wake.isStarted) this.maybeStartLoop()
    await this.wake.started()
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === "/mcp/oauth/start") return this.oauthStart(url)
    if (request.method === "GET" && url.pathname === "/mcp/oauth/callback") return this.oauthCallback(url)
    if (url.pathname === "/" || url.pathname === "/health") {
      const opencode = await this.opencode
      return Response.json(await opencode.server.info())
    }
    // Clients configured with a server URL ending in /api would call /api/api/*; serve those as /api/*.
    if (url.pathname.startsWith("/api/api/")) {
      url.pathname = url.pathname.slice(4)
      request = new Request(url, request)
    }
    const response = await (await this.opencode).fetch(request)
    console.log(`${request.method} ${url.pathname} ${response.status}`)
    if (url.pathname.startsWith("/api/credential")) return this.redacted(await redactCredentials(response))
    return this.redacted(response)
  }

  // opencode echoes its resolved config (including MCP headers) from GET /api/config. JSON responses never carry the
  // Composio key or any value from the MCP secret store out of the object; streams (SSE, WebSocket) are not rewritten.
  private async redacted(response: Response): Promise<Response> {
    const secrets = [this.env.COMPOSIO_API_KEY, ...releaseSecrets(this.env), ...this.mcpStore.secretValues()].filter((s): s is string => !!s && s.length >= 6)
    if (!secrets.length || !(response.headers.get("content-type") ?? "").includes("json")) return response
    let text = await response.text()
    // Longest first, so a secret that contains another is removed whole.
    for (const secret of secrets.sort((a, b) => b.length - a.length)) if (text.includes(secret)) text = text.split(secret).join("[redacted]")
    return new Response(text, response)
  }

  async secretsAdmin(input: unknown): Promise<unknown> {
    try {
      const body = (input ?? {}) as Record<string, unknown>
      const scope = body.scope === undefined || body.scope === "all" ? GLOBAL : validateScope(body.scope)
      switch (body.op) {
        case "list":
          return { secrets: this.mcpStore.listSecrets() }
        case "set": {
          const name = validateSecretName(body.name)
          const hosts = body.hosts === undefined ? [] : Array.isArray(body.hosts) ? (body.hosts as string[]) : []
          await this.mcpStore.setSecret(scope, name, body.value as string, hosts)
          this.log(`mcp secrets: set ${scope}/${name} hosts=${hosts.join(",") || "any"}`)
          await this.reloadMcp()
          return { ok: true, scope, name, hosts }
        }
        case "delete": {
          const name = validateSecretName(body.name)
          const deleted = this.mcpStore.deleteSecret(scope, name)
          this.log(`mcp secrets: delete ${scope}/${name} deleted=${deleted}`)
          await this.reloadMcp()
          return { ok: true, scope, name, deleted }
        }
        default:
          return { error: `op must be "set", "delete" or "list"` }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  // Saved MCP servers: {op:"list"} (no secret values) or {op:"remove", scope, name} for cleanup without a session.
  async mcpAdmin(input: unknown): Promise<unknown> {
    try {
      const body = (input ?? {}) as Record<string, unknown>
      const opencode = await this.opencode
      switch (body.op) {
        case "list": {
          const directory = typeof body.directory === "string" ? body.directory : undefined
          const live = (await (opencode as any).mcp.list(directory ? { location: { directory } } : undefined)) as { data?: unknown[] }
          return {
            saved: this.mcpStore.allServers().map((r) => ({ scope: r.scope === GLOBAL ? "all" : r.scope, name: r.name, url: r.url, headers: r.headers, oauth: r.oauth, deny_tools: r.deny_tools })),
            live: live?.data ?? live,
            secrets: this.mcpStore.listSecrets().map((s) => `${s.scope}/${s.name}`),
          }
        }
        case "remove": {
          const scope = body.scope === "all" ? GLOBAL : validateScope(body.scope)
          const removed = this.mcpStore.removeServer(scope, String(body.name))
          await this.reloadMcp()
          return { ok: true, removed }
        }
        case "log":
          return { instance: this.instanceID, lines: this.recent }
        default:
          return { error: `op must be "list", "remove" or "log"` }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async reloadMcp() {
    await this.opencode
    await this.mcpStore.notify()
  }

  // GET /mcp/oauth/start?server=&scope= (behind Access): starts opencode's MCP OAuth attempt for a saved server and redirects
  // the browser to the server's sign-in page. Each visit makes a fresh attempt, so the link does not expire.
  private async oauthStart(url: URL): Promise<Response> {
    const server = url.searchParams.get("server") ?? ""
    const scope = url.searchParams.get("scope") ?? DEFAULT_SCOPE
    const directory = scope === "all" ? undefined : `/projects/${scope}`
    const opencode = (await this.opencode) as any
    const location = directory ? { location: { directory } } : {}
    try {
      const live = (await opencode.mcp.list(directory ? { location: { directory } } : undefined)) as { data?: Array<{ name: string; integrationID?: string; status: { status: string } }> }
      const entry = (live?.data ?? []).find((s) => s.name === server)
      if (!entry) return page(404, `No MCP server named ${server} is loaded here.`)
      if (entry.status.status === "connected") return page(200, `${server} is already connected.`)
      if (!entry.integrationID) return page(400, `${server} does not use OAuth.`)
      const attempt = (await opencode.integration.oauth.connect({ integrationID: entry.integrationID, methodID: entry.integrationID, ...location })) as { data: { attemptID: string; url: string } }
      const state = new URL(attempt.data.url).searchParams.get("state")
      if (!state) return page(502, "The server's sign-in link has no state parameter.")
      const expires = Date.now() + 10 * 60 * 1000
      this.oauthPending.set(state, { integrationID: entry.integrationID, attemptID: attempt.data.attemptID, server, directory, expires })
      this.log(`mcp oauth: started for ${server} (attempt ${attempt.data.attemptID})`)
      this.keepAliveForOAuth(state)
      return Response.redirect(attempt.data.url, 302)
    } catch (error) {
      this.log(`mcp oauth: start failed for ${server}: ${error instanceof Error ? error.message : String(error)}`)
      return page(500, `Could not start sign-in for ${server}.`)
    }
  }

  // The sign-in attempt lives in memory: poll its status (a request into the location) so neither the location nor the
  // object goes idle while the user signs in, for at most the attempt's 10 minutes.
  private keepAliveForOAuth(state: string) {
    const tick = async () => {
      const pending = this.oauthPending.get(state)
      if (!pending) return
      if (Date.now() > pending.expires) {
        this.oauthPending.delete(state)
        return
      }
      try {
        const opencode = (await this.opencode) as any
        const status = (await opencode.integration.oauth.status({ integrationID: pending.integrationID, attemptID: pending.attemptID, ...(pending.directory ? { location: { directory: pending.directory } } : {}) })) as { data?: { status?: string } }
        if (status?.data?.status && status.data.status !== "pending") {
          this.oauthPending.delete(state)
          this.log(`mcp oauth: ${pending.server} attempt ${status.data.status}`)
          return
        }
      } catch {
        this.oauthPending.delete(state)
        return
      }
      setTimeout(() => void tick(), 20_000)
    }
    setTimeout(() => void tick(), 20_000)
  }

  // GET /mcp/oauth/callback (behind Access; registered as the OAuth redirect_uri): hands the full redirect URL to opencode,
  // which checks the state, exchanges the code (PKCE) and stores the credential; the MCP server then reconnects.
  private async oauthCallback(url: URL): Promise<Response> {
    const state = url.searchParams.get("state") ?? ""
    const pending = this.oauthPending.get(state)
    if (!pending) return page(400, "This sign-in link has expired or was already used. Open the sign-in link again.")
    this.oauthPending.delete(state)
    const opencode = (await this.opencode) as any
    const location = pending.directory ? { location: { directory: pending.directory } } : {}
    try {
      await opencode.integration.oauth.complete({ integrationID: pending.integrationID, attemptID: pending.attemptID, code: url.toString(), ...location })
      // complete() hands the redirect to opencode, which exchanges the code in the background and stores the credential
      // (tokens + DCR client); the server then reconnects. Wait for that, nudging a reconnect once, for up to ~15 s.
      const statusOf = async () => {
        const live = (await opencode.mcp.list(pending.directory ? { location: { directory: pending.directory } } : undefined)) as { data?: Array<{ name: string; status: { status: string } }> }
        return live?.data?.find((s) => s.name === pending.server)?.status.status ?? "unknown"
      }
      let status = "unknown"
      for (let i = 0; i < 30; i++) {
        status = await statusOf()
        if (status === "connected") break
        if (i === 6) await opencode.mcp.connect({ server: pending.server, ...location }).catch(() => {})
        await new Promise((r) => setTimeout(r, 500))
      }
      this.log(`mcp oauth: ${pending.server} callback handled, status=${status}`)
      if (status === "connected") return page(200, `${pending.server} is connected. You can close this tab.`)
      return page(400, `Sign-in for ${pending.server} did not complete (status: ${status}). Open the sign-in link again.`)
    } catch (error) {
      this.log(`mcp oauth: ${pending.server} completion failed: ${error instanceof Error ? error.message : String(error)}`)
      return page(400, `Sign-in for ${pending.server} did not complete. Open the sign-in link again.`)
    }
  }

  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const started = Date.now()
    this.log(`alarm() retry=${info?.retryCount ?? 0} isRetry=${info?.isRetry ?? false}`)
    this.wake.hold()
    try {
      await this.runAlarm(started)
    } finally {
      // The constructor hold is dropped here too when an alarm (not a request) woke the object.
      await this.wake.started()
      this.maybeStartLoop()
      await this.wake.release("alarm", OVERDUE_RETRY_MS)
      this.log(`alarm() done in ${Date.now() - started} ms`)
    }
  }

  private async runAlarm(started: number) {
    const opencode = await this.opencode
    const workspace = this.wake.reason("workspace")
    if (workspace !== null && workspace <= started + 1000) {
      this.wake.clear("workspace")
      try {
        await opencode.alarm() // workspace idle-suspend; it re-arms itself through the storage wrapper
        this.log("alarm: workspace idle-suspend ran")
      } catch (error) {
        this.log(`alarm: workspace idle-suspend failed: ${String(error)}`)
      }
    }
    const due = this.wake.automationDue()
    if (due !== null && due <= started + 1000 && !this.loopStarted && this.automations) {
      // One live instance per object: any other leader lease is left over from a dead isolate.
      this.wake.releaseStaleLease()
      try {
        await this.automations.tick()
      } catch (error) {
        this.log(`alarm: automation tick failed: ${String(error)}`)
      }
      for (const row of this.wake.ranSince(started)) {
        this.log(`alarm: automation ${row.id} status=${row.status} runCount=${row.run_count} lastOutcome=${row.last_outcome}`)
      }
    }
  }

  private async ready() {
    await this.opencode
    if (!this.wake.isStarted) this.maybeStartLoop()
    await this.wake.started()
  }

  // GET /release/health: the code version this object runs (after a deploy the object adopts new code up to ~5 minutes later),
  // server info and plugin states. The plugin list of a freshly loaded location can be empty for a moment, so retry briefly.
  async releaseHealth(): Promise<DoHealth> {
    await this.ready()
    const opencode = await this.opencode
    const out: DoHealth = { do_version: versionOf(this.env).id, instance: this.instanceID, info: await opencode.server.info(), plugins: [] }
    try {
      for (let i = 0; i < 6 && out.plugins.length === 0; i++) {
        if (i) await new Promise((r) => setTimeout(r, 1000))
        const res = await opencode.fetch(new Request("https://do.internal/api/plugin"))
        const body = (await res.json()) as { data?: Array<{ id: string; source?: { type?: string }; state?: { status?: string } | string }> }
        out.plugins = (body.data ?? []).filter((p) => p.source?.type !== "builtin").map((p) => ({ id: p.id, state: typeof p.state === "string" ? p.state : p.state?.status ?? "unknown" }))
      }
    } catch (error) {
      out.plugin_error = error instanceof Error ? error.message : String(error)
    }
    return out
  }

  async releaseAdmin(input: Record<string, unknown>): Promise<unknown> {
    await this.ready()
    const r = await import("./release")
    try {
      switch (input.op) {
        case "status":
          return await r.status(this.env)
        case "seed":
          return await r.seedWorkspace(this.env, { force: input.force === true })
        case "deploy-test":
          return await r.deployTest(this.env)
        case "smoke-test":
          return await r.smokeTest(this.env, { version: typeof input.version === "string" ? input.version : undefined, waitSeconds: typeof input.wait_seconds === "number" ? input.wait_seconds : undefined })
        case "promote":
          return await r.promote(this.env, { direct: input.direct === true })
        case "backup-assess":
          return await r.askBackup(this.env, "/release/assess")
        case "backup-state":
          return await r.askBackup(this.env, "/release/state")
        case "backup-rollback":
          return await r.askBackup(this.env, "/release/rollback", { version_id: input.version_id, reason: input.reason ?? "requested via /admin/release" })
        case "backup-probe": {
          // Prove what primary's backup token can and cannot reach: everything outside /release/* must be refused.
          const id = this.env.BACKUP_ACCESS_CLIENT_ID, secret = this.env.BACKUP_ACCESS_CLIENT_SECRET
          if (!id || !secret) return { error: "no backup credentials" }
          const h = { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret }
          const base = this.env.BACKUP_ORIGIN ?? "https://opencode-backup.example.com"
          const check = async (method: string, path: string, body?: unknown) => {
            const res = await fetch(`${base}${path}`, { method, headers: { ...h, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" })
            return { method, path, status: res.status }
          }
          return {
            results: await Promise.all([
              check("GET", "/release/health"),
              check("GET", "/api/info"),
              check("GET", "/api/session"),
              check("POST", "/api/session", {}),
              check("POST", "/admin/secrets", { op: "list" }),
              check("POST", "/admin/release", { op: "status" }),
            ]),
          }
        }
        default:
          return { error: 'op must be one of status, seed, deploy-test, smoke-test, promote, backup-assess, backup-state, backup-rollback, backup-probe' }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  async memoryAdmin(input: unknown): Promise<unknown> {
    await this.ready()
    const { memoryAdmin } = await import("./dream")
    return memoryAdmin(this.env, this.ctx.storage.sql, input)
  }

  async dreamNow(): Promise<unknown> {
    await this.ready()
    this.log("dream: cron run")
    const { cronDream } = await import("./dream")
    return cronDream(this.env, this.ctx.storage.sql)
  }

  // Forwarded synchronously, in order: blockConcurrencyWhile guarantees the host exists before any event arrives.
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    void this.wake.started()
    this.log(`webSocketMessage ${typeof message === "string" ? message.length : message.byteLength} bytes`)
    this.instance!.webSocketMessage(ws as never, message)
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean) {
    this.log(`webSocketClose code=${code} wasClean=${wasClean}`)
    this.instance!.webSocketClose(ws as never, code, reason, wasClean)
  }

  webSocketError(ws: WebSocket, error: unknown) {
    this.log(`webSocketError ${error instanceof Error ? error.message : String(error)}`)
    this.instance!.webSocketError(ws as never, error)
  }
}

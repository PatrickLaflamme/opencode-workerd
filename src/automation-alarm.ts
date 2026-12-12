// Durable Object alarms for opencode automations (pinned to @opencode/sdk 2.5.1 / @opencode/core 2.5.1).
//
// Why: at startup the SDK forks `Automation.Service.run`, an in-memory scheduler loop that wakes at least every 30 s
// (core MAX_SLEEP) and renews a leader lease, so the OpenCodeDO object never goes idle. This module swaps that loop
// for Durable Object alarms without patching node_modules:
//   - `createWorkerd` is the SDK's `@opencode/sdk/workerd/effect` create, plus one layer-node override
//     (the SDK's own `embed.overrides` hook) that decorates Automation.Service with `node.mapLayer`:
//     `run` becomes a no-op, and create/pause/resume/runNow/remove/tick report a change.
//   - On every change, after each alarm run, and at startup, `WakeAlarm.rearm` reads the earliest due automation from
//     the `automation` table and sets the object's alarm for it.
//   - OpenCodeDO.alarm() runs due rows with the service's one-shot `tick` (the same tickAt the loop used).
//
// One alarm per object: the SDK's workspace idle-suspend hook (server/dist/workerd.js:151) also calls
// storage.setAlarm/deleteAlarm. `WakeAlarm.storage` wraps storage so those calls record a "workspace" wake reason
// instead; the real alarm is always the earliest pending reason.
//
// Leader lease: core's runDue only runs a row after claiming the `automation:leader` KV lease (60 s TTL, owner = a
// random ID per isolate). A Durable Object has exactly one live instance, so a lease held by another owner can only
// be left over from an earlier, now-dead instance; `releaseStaleLease` deletes it before each tick.
//
// Event-triggered automations (MCP event watches) need live subscriptions, which only the loop provides. If any are
// active, OpenCodeDO starts the original loop as a fallback, and the object stays awake while they exist.

const LEADER_KEY = "automation:leader" // core/dist/chunks/project-cwrp2eym.js (2.5.1)
export const WORKSPACE = "workspace"

export interface AutomationHooks {
  /** Called (synchronously) after any automation create/pause/resume/runNow/remove and after each tick. */
  readonly changed: (why: string) => void
}

export interface AlarmedAutomations {
  /** Run every due automation once (core Automation.Service.tick, real implementation). */
  readonly tick: () => Promise<void>
  /** Start the original in-memory loop (fallback for event watches). */
  readonly startLoop: () => void
}

type Log = (message: string) => void

export class WakeAlarm {
  readonly storage: DurableObjectStorage
  private queue: Promise<void> = Promise.resolve()
  // While held, rearm() only records; the holder sets the alarm on release. Held from construction until the first
  // fetch/WebSocket event, and for the length of alarm(): rewriting the alarm while one is being delivered leaves a
  // duplicate alarm invocation that was seen to stay open (and keep the object active) for about 3 minutes.
  private holds = 1
  private startupReleased = false

  constructor(private readonly raw: DurableObjectStorage, private readonly log: Log) {
    this.storage = new Proxy(raw, {
      get: (target, prop) => {
        if (prop === "setAlarm") {
          return async (at: number | Date) => {
            this.set(WORKSPACE, typeof at === "number" ? at : at.getTime())
            await this.rearm("workspace idle-suspend scheduled")
          }
        }
        if (prop === "deleteAlarm") {
          return async () => {
            this.clear(WORKSPACE)
            await this.rearm("workspace idle-suspend cleared")
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }

  reason(name: string): number | null {
    try {
      const row = this.raw.sql.exec<{ at: number }>("SELECT at FROM wake_reason WHERE reason = ?", name).toArray()[0]
      return row ? row.at : null
    } catch {
      return null // no table yet
    }
  }

  set(name: string, at: number) {
    // Created lazily: opencode's first-boot migration refuses a non-empty database without its own tables.
    this.raw.sql.exec("CREATE TABLE IF NOT EXISTS wake_reason (reason TEXT PRIMARY KEY, at INTEGER NOT NULL)")
    this.raw.sql.exec("INSERT INTO wake_reason (reason, at) VALUES (?, ?) ON CONFLICT(reason) DO UPDATE SET at = excluded.at", name, at)
  }

  clear(name: string) {
    try {
      this.raw.sql.exec("DELETE FROM wake_reason WHERE reason = ?", name)
    } catch {}
  }

  /** Earliest time an active timer automation becomes eligible (core tickAt: next_due_at <= now and retry_at <= now). */
  automationDue(): number | null {
    try {
      const row = this.raw.sql
        .exec<{ at: number | null }>(
          "SELECT min(CASE WHEN retry_at IS NOT NULL AND retry_at > next_due_at THEN retry_at ELSE next_due_at END) AS at FROM automation WHERE status = 'active' AND next_due_at IS NOT NULL",
        )
        .toArray()[0]
      return row?.at ?? null
    } catch {
      return null // table not migrated yet
    }
  }

  /** Active event-triggered automations (no due time): they need the live loop. */
  eventWatches(): boolean {
    try {
      return this.raw.sql.exec("SELECT 1 FROM automation WHERE status = 'active' AND next_due_at IS NULL LIMIT 1").toArray().length > 0
    } catch {
      return false
    }
  }

  /** Rows that ran at or after `since` (for proof logs: ids and outcomes only, no names or output). */
  ranSince(since: number): Array<{ id: string; run_count: number; last_outcome: string | null; status: string }> {
    try {
      return this.raw.sql
        .exec<{ id: string; run_count: number; last_outcome: string | null; status: string }>(
          "SELECT id, run_count, last_outcome, status FROM automation WHERE last_run_at >= ? OR time_updated >= ?",
          since,
          since,
        )
        .toArray()
    } catch {
      return []
    }
  }

  releaseStaleLease() {
    try {
      this.raw.sql.exec("DELETE FROM kv WHERE key = ?", LEADER_KEY)
    } catch {}
  }

  hold() {
    this.holds++
  }

  release(why: string, overdueDelayMs?: number): Promise<void> {
    this.holds = Math.max(0, this.holds - 1)
    return this.rearm(why, overdueDelayMs)
  }

  get isStarted() {
    return this.startupReleased
  }

  /** Drop the construction-time hold once (first fetch or WebSocket event). */
  started(): Promise<void> {
    if (this.startupReleased) return Promise.resolve()
    this.startupReleased = true
    return this.release("startup")
  }

  /** Set (or clear) the object's single alarm for the earliest pending reason. Serialized. */
  rearm(why: string, overdueDelayMs = 1000): Promise<void> {
    if (this.holds > 0) return Promise.resolve()
    const next = this.queue.then(() => this.rearmNow(why, overdueDelayMs))
    this.queue = next.catch((error) => this.log(`rearm failed (${why}): ${error instanceof Error ? error.message : String(error)}`))
    return this.queue
  }

  private async rearmNow(why: string, overdueDelayMs: number) {
    const now = Date.now()
    const workspace = this.reason(WORKSPACE)
    const automation = this.automationDue()
    const pending = [workspace, automation].filter((at): at is number => at !== null)
    const current = await this.raw.getAlarm()
    if (pending.length === 0) {
      if (current !== null) {
        await this.raw.deleteAlarm()
        this.log(`alarm cleared (${why}): no pending wake reasons`)
      }
      return
    }
    const earliest = Math.min(...pending)
    const at = earliest <= now ? now + overdueDelayMs : earliest
    if (current !== null && Math.abs(current - at) < 50) return
    await this.raw.setAlarm(at)
    this.log(
      `alarm set (${why}) for ${new Date(at).toISOString()} [automation=${automation === null ? "-" : new Date(automation).toISOString()} workspace=${workspace === null ? "-" : new Date(workspace).toISOString()}]`,
    )
  }
}

/** `@opencode/sdk/workerd/effect` create (2.5.1), plus an Automation.Service override that drops the in-memory loop. */
export async function loadWorkerd(hooks: AutomationHooks) {
  const [{ Effect, Layer }, { Automation }, { createWithHost }, { make }] = await Promise.all([
    import("effect"),
    import("@opencode/core/automation") as Promise<any>,
    // Internal SDK modules (not in the exports map), imported by path on purpose, like ./opencode-host's driver.
    import("../node_modules/@opencode/sdk/dist/internal/effect.js") as Promise<any>,
    import("../node_modules/@opencode/sdk/dist/internal/workerd.js") as Promise<any>,
  ])

  const real: { service?: any } = {}
  const changed = (why: string) => Effect.sync(() => hooks.changed(why))
  const after = (svc: any, name: string) => (...args: unknown[]) => svc[name](...args).pipe(Effect.ensuring(changed(name)))
  // mapLayer keeps the node's dependency wiring; the replacement is picked up for every consumer (HTTP routes, tools).
  const override = Automation.node.replace(
    Automation.node.mapLayer((layer: any) =>
      Layer.effect(
        Automation.Service,
        Effect.gen(function* () {
          const svc: any = yield* Automation.Service
          real.service = svc
          return Automation.Service.of({
            ...svc,
            create: after(svc, "create"),
            pause: after(svc, "pause"),
            resume: after(svc, "resume"),
            runNow: after(svc, "runNow"),
            remove: after(svc, "remove"),
            tick: svc.tick.pipe(Effect.ensuring(changed("tick"))),
            // The SDK forks this at startup; the Durable Object alarm drives ticks instead.
            run: Effect.void,
          })
        }),
      ).pipe(Layer.provide(layer)),
    ),
  )

  const create = (options: any) =>
    createWithHost(
      { log: options.log, plugins: options.plugins, workspaceProviders: options.workspaceProviders, instances: options.instances },
      { profile: make(options), overrides: [override] },
    ).pipe(
      Effect.map((created: any) => {
        const automations: AlarmedAutomations = {
          tick: () => created.host.runtime.runPromise(real.service.tick).then(() => hooks.changed("tick")),
          startLoop: () => void created.host.runtime.runFork(real.service.run),
        }
        return {
          ...created.sdk,
          webSocketMessage: created.host.served.webSocketMessage,
          webSocketClose: created.host.served.webSocketClose,
          webSocketError: created.host.served.webSocketError,
          fetch: created.host.handler,
          alarm: Effect.asVoid(created.sdk.workspace.suspendIdle()),
          automations,
        }
      }),
    )

  return { OpenCodeWorkerd: { create } }
}

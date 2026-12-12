// Per-project Linux workspace for opencode-workerd: one Durable Object (and its Container) per opencode project,
// with the project directory mounted from one R2 prefix. opencode's built-in tools reach it through the
// workspace provider in ./opencode-host.ts, which calls exec() here over Durable Object RPC.
import { DurableObject, RpcTarget } from "cloudflare:workers"
import { S3Mount } from "@cloudflare/sandbox"
import { instanceFor } from "./sandbox-size"

export { S3Gateway } from "@cloudflare/sandbox"

export interface SandboxEnv {
  R2_ACCOUNT_ID: string
  R2_BUCKET: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
}

/** What the workspace binding stores: the project, where it is mounted, and its R2 key prefix. */
export interface ProjectBinding {
  readonly project: string
  readonly mountPath: string
  readonly keyPrefix: string
}

export interface ExecRequest {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stdin?: ReadableStream<Uint8Array>
}

// Lifecycle (cost control). The container starts lazily on the first exec (never on session or workspace creation) and is
// stopped by an alarm in this object: once nothing has run for IDLE_STOP_MS and the container holds no user processes
// or listening ports. Something long-running (a dev server, `sleep 600 &`) keeps it up, re-checked every BUSY_CHECK_MS,
// but never past HARD_CEILING_MS since the last command: a forgotten server cannot run forever.
const IDLE_STOP_MS = 2 * 60 * 1000
const CHECK_MS = 30 * 1000
const BUSY_CHECK_MS = 60 * 1000
const HARD_CEILING_MS = 2 * 60 * 60 * 1000
// Platform backstop only (the alarm does the real stopping): ceiling plus margin, so it never cuts a legitimate server short.
const INACTIVITY_TIMEOUT_MS = HARD_CEILING_MS + 15 * 60 * 1000
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 }

// Runs inside the container with shell builtins only (no forks), so the only process it adds is its own shell ($$).
// Prints "proc <pid> <name>" for every live process other than PID 1 (`sleep infinity`), the s3fs mount daemon and zombies,
// and "port <hex>" for every TCP listener (state 0A). Neither the Container API nor Sandbox SDK 1.0.3 lists processes or ports.
const INSPECT_SCRIPT = `
for d in /proc/[0-9]*; do
  p=\${d#/proc/}
  [ "$p" = 1 ] && continue
  [ "$p" = "$$" ] && continue
  line=
  read -r line < "$d/stat" 2>/dev/null || continue
  rest=\${line#*(}
  comm=\${rest%) *}
  after=\${rest##*) }
  state=\${after%% *}
  ppid=\${after#* }; ppid=\${ppid%% *}
  [ "$state" = Z ] && continue
  [ "$comm" = s3fs ] && [ "$ppid" = 1 ] && continue
  echo "proc $p $comm"
done
for f in /proc/net/tcp /proc/net/tcp6; do
  while read -r sl local remote st rest; do
    [ "$st" = 0A ] && echo "port $local"
  done < "$f" 2>/dev/null
done
exit 0
`

class ProcessHandle extends RpcTarget {
  constructor(private readonly process: ExecProcess) {
    super()
  }
  async wait(): Promise<{ code: number | null }> {
    try {
      return { code: await this.process.exitCode }
    } catch {
      return { code: null }
    }
  }
  kill(signal?: string): void {
    try {
      this.process.kill(SIGNALS[signal ?? "SIGTERM"] ?? 15)
    } catch {
      // Already exited.
    }
  }
}

export class ProjectSandbox extends DurableObject<SandboxEnv> {
  private ready?: Promise<void>
  private mounts?: S3Mount
  private inFlight = 0
  private lastActivity = Date.now()
  private stopping?: Promise<void>
  private project = "unknown"

  constructor(ctx: DurableObjectState, env: SandboxEnv) {
    super(ctx, env)
    // A restarted Durable Object (after a deploy or eviction) starts without the timeout and may find the container running;
    // restore the backstop, reload the last activity time and make sure the idle alarm is armed.
    const container = ctx.container
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
        const stored = await ctx.storage.get<number>("lastActivity")
        this.lastActivity = stored ?? Date.now()
        this.project = (await ctx.storage.get<string>("project")) ?? this.project
        if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + CHECK_MS)
      })
    }
  }

  private get container(): Container {
    const container = this.ctx.container
    if (!container) throw new Error("ProjectSandbox has no container configured")
    return container
  }

  /** Records activity (a command started or finished) and arms the idle alarm. */
  private async touch(): Promise<void> {
    this.lastActivity = Date.now()
    await this.ctx.storage.put("lastActivity", this.lastActivity)
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CHECK_MS)
  }

  /** Starts the container if needed and mounts the project's R2 prefix at its directory. Idempotent. */
  async ensure(binding: ProjectBinding): Promise<void> {
    this.project = binding.project
    await this.stopping // An idle stop in progress finishes first, then this starts a fresh container.
    const container = this.container
    if (!container.running) this.ready = undefined
    this.ready ??= this.start(binding).catch((error) => {
      this.ready = undefined
      throw error
    })
    return this.ready
  }

  private async start(binding: ProjectBinding): Promise<void> {
    const container = this.container
    if (!container.running) {
      container.start({
        image: container.images.workspace,
        enableInternet: true, // No egress restrictions yet (asked for 2026-12-10).
        // lite (256 MiB) by default; the self-editing build project gets standard-1 (4 GiB), see sandbox-size.ts.
        instance: instanceFor(binding.project),
        labels: { project: binding.project },
      })
      this.mounts = undefined // A fresh container has no mounts or intercepts yet.
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
    if (!this.env.R2_ACCESS_KEY_ID || !this.env.R2_SECRET_ACCESS_KEY) throw new Error("R2 credentials are not configured")
    const mkdir = await container.exec(["mkdir", "-p", binding.mountPath])
    await mkdir.exitCode
    this.mounts ??= new S3Mount(container, (this.ctx.exports as unknown as { S3Gateway: never }).S3Gateway)
    await this.mounts.mount({
      mountPath: binding.mountPath,
      source: {
        type: "s3",
        endpoint: `https://${this.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        region: "auto",
        bucket: this.env.R2_BUCKET,
        credentials: { type: "static", accessKeyId: this.env.R2_ACCESS_KEY_ID, secretAccessKey: this.env.R2_SECRET_ACCESS_KEY },
      },
      keyPrefix: binding.keyPrefix,
      access: "read-write",
    })
  }

  /** Spawns a process in the project container; streams come back over RPC, and `handle` waits or kills. */
  async exec(binding: ProjectBinding, request: ExecRequest) {
    await this.ensure(binding)
    await this.ctx.storage.put("project", binding.project)
    this.inFlight++
    await this.touch()
    let process: ExecProcess
    try {
      process = await this.container.exec([request.command, ...request.args], {
        cwd: request.cwd,
        env: { PATH: DEFAULT_PATH, HOME: "/root", LANG: "C.UTF-8", ...request.env },
        stdin: request.stdin,
        stdout: "pipe",
        stderr: "pipe",
      })
    } catch (error) {
      this.inFlight--
      throw error
    }
    const finished = () => {
      this.inFlight--
      void this.touch()
    }
    process.exitCode.then(finished, finished)
    // Relay the output through byte streams owned by this object, so they outlive this RPC call's context.
    return {
      pid: process.pid,
      stdout: this.relay(process.stdout),
      stderr: this.relay(process.stderr),
      handle: new ProcessHandle(process),
    }
  }

  private relay(source: ReadableStream | null): ReadableStream<Uint8Array> {
    const { readable, writable } = new IdentityTransformStream()
    if (source) this.ctx.waitUntil(source.pipeTo(writable).catch(() => {}))
    else this.ctx.waitUntil(writable.close().catch(() => {}))
    return readable as ReadableStream<Uint8Array>
  }

  /** Read-only state for checks and tests. */
  async status(): Promise<{ running: boolean; image?: string; labels?: Record<string, string> }> {
    const container = this.container
    const info = container.running ? await container.inspect() : null
    return { running: container.running, image: info?.image, labels: info?.labels }
  }

  /** Idle check: stop the container when nothing has run for IDLE_STOP_MS and it holds no processes or listeners. */
  async alarm(): Promise<void> {
    const container = this.container
    if (!container.running) return // Nothing to watch; the next exec re-arms the alarm.
    const idleFor = Date.now() - this.lastActivity
    if (idleFor >= HARD_CEILING_MS) {
      console.log(`sandbox ${this.project}: hard ceiling reached (${Math.round(idleFor / 60000)} min since the last command), stopping`)
      return this.stopNow("ceiling")
    }
    if (this.inFlight > 0 || idleFor < IDLE_STOP_MS) return this.rearm(CHECK_MS)
    const seen = this.lastActivity
    let busy: string[]
    try {
      busy = await this.inspectBusy()
    } catch (error) {
      console.log(`sandbox ${this.project}: idle check failed, keeping it up: ${error instanceof Error ? error.message : String(error)}`)
      return this.rearm(BUSY_CHECK_MS)
    }
    // A command may have arrived while inspecting.
    if (this.inFlight > 0 || this.lastActivity !== seen) return this.rearm(CHECK_MS)
    if (busy.length > 0) {
      console.log(`sandbox ${this.project}: idle ${Math.round(idleFor / 1000)}s but still in use (${busy.join(", ")}); keeping it up until the ceiling`)
      return this.rearm(BUSY_CHECK_MS)
    }
    console.log(`sandbox ${this.project}: idle ${Math.round(idleFor / 1000)}s with nothing running, stopping`)
    return this.stopNow("idle")
  }

  private rearm(ms: number): Promise<void> {
    return this.ctx.storage.setAlarm(Date.now() + ms)
  }

  /** Lists what is keeping the container busy: user processes and TCP listeners. Empty means nothing is running. */
  private async inspectBusy(): Promise<string[]> {
    const process = await this.container.exec(["sh", "-c", INSPECT_SCRIPT], { stdout: "pipe", stderr: "pipe" })
    const { stdout, exitCode } = await process.output()
    if (exitCode !== 0) throw new Error(`inspect exited with ${exitCode}`)
    const found: string[] = []
    for (const line of new TextDecoder().decode(stdout).split("\n")) {
      const [kind, a, b] = line.trim().split(" ")
      if (kind === "proc") found.push(`${b ?? "?"}[${a}]`)
      else if (kind === "port") found.push(`listening ${a}`)
    }
    return found
  }

  private stopNow(reason: string): Promise<void> {
    this.ready = undefined
    this.mounts = undefined
    const stopping = (async () => {
      await this.ctx.storage.deleteAlarm()
      if (this.container.running) await this.container.destroy(reason)
    })().finally(() => {
      if (this.stopping === stopping) this.stopping = undefined
    })
    this.stopping = stopping
    return stopping
  }

  /** Stops the container now (files live in R2, so nothing is lost). */
  async stop(): Promise<void> {
    await this.stopNow("stopped")
  }
}

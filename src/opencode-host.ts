// Drop-in for `@opencode/sdk/workerd`'s OpenCodeWorkerd.create that also registers a workspace provider, so opencode's
// built-in file and shell tools (bash, read, write, edit, grep, glob, list, ...) run in a per-project container.
//
// The Promise `OpenCodeWorkerd.create` drops `workspaceProviders`, so this boots the Effect variant
// (`@opencode/sdk/workerd/effect`) with the same options and returns the same Promise-shaped interface.
//
// Project mapping: a session created over HTTP with `location.directory` = `/projects/<name>` (or below it) is created
// in workspace `wrk_proj-<name>` (provider `cf-sandbox`). That workspace is the ProjectSandbox Durable Object named
// `<name>`, whose container mounts R2 prefix `projects/<name>/` of bucket R2_BUCKET at `/projects/<name>`.
// Every other session (such as the default `/bundle`) keeps the bare, container-free location.
import { env } from "cloudflare:workers"
import type { OpenCodeWorkerd as Promised } from "@opencode/sdk/workerd"
import type { ProjectBinding, ProjectSandbox } from "./sandbox"
import type { AutomationHooks } from "./automation-alarm"
// Internal SDK helpers (pinned to @opencode/sdk 2.5.1): build a core EnvironmentDriver from a Promise exec function.
// Not in the package's exports map; imported by path on purpose.
import { acquireDriver, makeDriver } from "../node_modules/@opencode/sdk/dist/internal/environment/promise.js"

export const PROVIDER = "cf-sandbox"
// Default project: where every session without an explicit directory lives. workerd reports process.cwd() as `/bundle`, which has
// no filesystem or shell, so the default location is moved to a container-backed project (and legacy `/bundle` is mapped to it).
export const DEFAULT_DIRECTORY = "/projects/default"
const LEGACY_DIRECTORY = "/bundle"
try {
  ;(globalThis as { process: { cwd: () => string } }).process.cwd = () => DEFAULT_DIRECTORY
} catch {}
const remapDirectory = (directory: unknown): unknown => (directory === LEGACY_DIRECTORY || directory === `${LEGACY_DIRECTORY}/` ? DEFAULT_DIRECTORY : directory)
// Stale clients still send `/bundle` (query, x-opencode-directory header or session-create body); answer them in the default project.
const remapRequest = (request: Request): Request => {
  const url = new URL(request.url)
  let changed = false
  const query = url.searchParams.get("location[directory]")
  if (query !== null && remapDirectory(query) !== query) {
    url.searchParams.set("location[directory]", DEFAULT_DIRECTORY)
    changed = true
  }
  const headers = new Headers(request.headers)
  const header = headers.get("x-opencode-directory")
  if (header !== null) {
    let decoded = header
    try {
      decoded = decodeURIComponent(header)
    } catch {}
    if (remapDirectory(decoded) !== decoded) {
      headers.set("x-opencode-directory", DEFAULT_DIRECTORY)
      changed = true
    }
  }
  return changed ? new Request(url, new Request(request, { headers })) : request
}
const PROJECT_DIRECTORY = /^\/projects\/([a-z0-9][a-z0-9-]{0,47})(?:\/.*)?$/
const WORKSPACE_PREFIX = "wrk_proj-"

type Options = Promised.CreateOptions & { readonly plugins?: ReadonlyArray<unknown>; readonly automations?: AutomationHooks }

interface HostEnv {
  PROJECT_SANDBOX: DurableObjectNamespace<ProjectSandbox>
}

export const projectFor = (directory: unknown): string | undefined =>
  typeof directory === "string" ? PROJECT_DIRECTORY.exec(directory)?.[1] : undefined

const bindingFor = (project: string): ProjectBinding => ({
  project,
  mountPath: `/projects/${project}`,
  keyPrefix: `projects/${project}/`,
})

const projectOfWorkspace = (workspaceID: string): string => {
  const project = workspaceID.startsWith(WORKSPACE_PREFIX) ? workspaceID.slice(WORKSPACE_PREFIX.length) : ""
  if (!PROJECT_DIRECTORY.test(`/projects/${project}`)) throw new Error(`Workspace ${workspaceID} is not a cf-sandbox project`)
  return project
}

// Worker secrets reach opencode through process.env and from there into tool environments; never pass them into a container.
const hostOnly = (): Set<string> => new Set(Object.keys((globalThis as { process?: { env?: object } }).process?.env ?? {}))
const KEEP = new Set(["PATH", "HOME", "LANG", "TERM", "USER", "SHELL"])

// Durable Object-managed containers have no max_instances setting, so the host caps running project containers itself:
// a project counts as running for one sleep window after its last command.
const MAX_RUNNING = 5
const SLEEP_WINDOW_MS = 3 * 60 * 1000 // containers stop after 2 minutes idle (see sandbox.ts)
const lastActive = new Map<string, number>()
const admit = (project: string) => {
  const now = Date.now()
  for (const [name, at] of lastActive) if (now - at > SLEEP_WINDOW_MS) lastActive.delete(name)
  if (!lastActive.has(project) && lastActive.size >= MAX_RUNNING) {
    throw new Error(`${MAX_RUNNING} project containers are already running (${[...lastActive.keys()].join(", ")}); try again after one stops (about 2 minutes idle).`)
  }
  lastActive.set(project, now)
}

const sandboxFor = (project: string) => {
  const namespace = (env as unknown as HostEnv).PROJECT_SANDBOX
  return namespace.get(namespace.idFromName(project))
}

export async function create(options: Options): Promise<Promised.Interface> {
  const [{ Effect, Exit, Scope }, { OpenCodeWorkerd }, { PluginPromise }, { SessionID }, { OpenCode }, { ChildProcess, ChildProcessSpawner }] = await Promise.all([
    import("effect"),
    // `@opencode/sdk/workerd/effect` create, with automations driven by Durable Object alarms (./automation-alarm.ts).
    import("./automation-alarm").then((m) => m.loadWorkerd(options.automations ?? { changed: () => {} })),
    import("@opencode/core/plugin/promise"),
    import("@opencode/schema/session-id"),
    import("@opencode/client"),
    import("effect/process"),
  ])

  const exec = (binding: ProjectBinding) => async (input: {
    command: string
    args: ReadonlyArray<string>
    cwd: string
    env: Readonly<Record<string, string | undefined>>
    stdin: ReadableStream<Uint8Array> | "ignore"
    signal: AbortSignal
  }) => {
    admit(binding.project)
    const blocked = hostOnly()
    const childEnv: Record<string, string> = {}
    for (const [key, value] of Object.entries(input.env)) {
      if (value === undefined) continue
      if (blocked.has(key) && !KEEP.has(key)) continue
      childEnv[key] = value
    }
    const started = await sandboxFor(binding.project).exec(binding, {
      command: input.command,
      args: [...input.args],
      cwd: input.cwd,
      env: childEnv,
      ...(input.stdin === "ignore" ? {} : { stdin: input.stdin }),
    })
    const handle = started.handle
    input.signal.addEventListener("abort", () => {
      try {
        void Promise.resolve(handle.kill("SIGKILL")).catch(() => {})
      } catch {}
    }, { once: true })
    return {
      pid: started.pid,
      stdout: started.stdout as ReadableStream<Uint8Array>,
      stderr: started.stderr as ReadableStream<Uint8Array>,
      // Release the RPC stub once the process exits, so a held stub does not keep the sandbox object (and its container) awake.
      exitCode: (handle.wait() as Promise<{ code: number | null }>).finally(() => {
        setTimeout(() => (handle as unknown as Partial<Disposable>)[Symbol.dispose]?.(), 1000)
      }),
      kill: (signal?: string) => handle.kill(signal) as unknown as Promise<void>,
    }
  }

  const driverOptions = { shell: "/bin/bash", home: "/root", rg: "/usr/bin/rg" }
  const effectOptions = {
    shell: driverOptions.shell,
    home: Effect.succeed(driverOptions.home),
    rg: Effect.succeed(driverOptions.rg),
  }
  const toError = (cause: unknown) => cause

  // WorkspaceDriver.Interface (Effect): each project workspace is a ProjectSandbox Durable Object plus its container.
  const cfSandbox = {
    options: effectOptions,
    create: ({ workspaceID }: { workspaceID: string }) =>
      Effect.try({ try: () => ({ binding: { ...bindingFor(projectOfWorkspace(workspaceID)) } }), catch: toError }),
    connect: ({ binding }: { binding: Record<string, unknown> }) =>
      Effect.suspend(() => {
        const project = bindingFor(String(binding.project))
        return Effect.map(acquireDriver(makeDriver({ exec: exec(project), options: driverOptions })), (driver: any) => ({
          ...driver,
          // Core's process-backed file operations (read, write, stat, list, ...) spawn `sh -c` without a working
          // directory, which EnvironmentDriver.make refuses; give those commands `/` so they run in the container.
          spawner: ChildProcessSpawner.make((command: any) =>
            driver.spawner.spawn(command._tag === "StandardCommand" && command.options.cwd === undefined ? ChildProcess.setCwd(command, "/") : command),
          ),
        }))
      }),
    // The container sleeps on its own inactivity timeout, so idle suspension needs no work here.
    suspendForIdle: () => Effect.void,
    destroy: ({ workspaceID }: { workspaceID: string }) =>
      Effect.tryPromise({ try: () => sandboxFor(projectOfWorkspace(workspaceID)).stop(), catch: toError }),
  }

  const scope = Scope.makeUnsafe()
  const { plugins, automations: _hooks, ...rest } = options
  const opencode = await Effect.runPromise(
    OpenCodeWorkerd.create({
      ...rest,
      plugins: plugins?.map((plugin) => PluginPromise.fromPromise(plugin as never)),
      workspaceProviders: { [PROVIDER]: cfSandbox as never },
    } as never).pipe(Effect.provideService(Scope.Scope, scope)) as never,
  ) as any

  // Puts a new HTTP-created session at a project directory into that project's workspace, then lets the normal
  // handler answer: session.create returns an existing session ID unchanged, so the client gets the usual response.
  const placeSession = async (request: Request): Promise<Request> => {
    let body: any
    try {
      body = await request.clone().json()
    } catch {
      return request
    }
    if (!body || typeof body !== "object" || body.parentID !== undefined) return request
    // No directory (or the legacy `/bundle`) means the default project.
    const requested = remapDirectory(body.location?.directory)
    if (requested === undefined) body.location = { ...(body.location ?? {}), directory: DEFAULT_DIRECTORY }
    else if (requested !== body.location?.directory) body.location = { ...body.location, directory: requested }
    const project = projectFor(body.location.directory)
    if (!project) return request
    const workspaceID = WORKSPACE_PREFIX + project
    await Effect.runPromise(
      opencode.workspace.create({ id: workspaceID, provider: PROVIDER }).pipe(
        Effect.catchTag("Workspace.CreateConflict" as never, () => Effect.void),
      ),
    )
    const id = typeof body.id === "string" ? body.id : SessionID.create()
    await Effect.runPromise(
      opencode.sessions.create({
        id,
        ...(body.title === undefined ? {} : { title: body.title }),
        ...(body.agent === undefined ? {} : { agent: body.agent }),
        ...(body.model === undefined ? {} : { model: body.model }),
        ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
        ...(body.permissions === undefined ? {} : { permissions: body.permissions }),
        location: { directory: body.location.directory, workspaceID },
      }),
    )
    const headers = new Headers(request.headers)
    headers.delete("content-length")
    return new Request(request.url, { method: "POST", headers, body: JSON.stringify({ ...body, id }) })
  }

  // The same Promise client the Promise SDK returns, over the in-process handler (no request leaves the isolate).
  const client = OpenCode.make({ baseUrl: "http://opencode.local", fetch: ((input: RequestInfo, init?: RequestInit) => opencode.fetch(new Request(input, init))) as typeof fetch })
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void))
  return {
    ...client,
    sessions: client.session,
    events: client.event,
    close,
    [Symbol.asyncDispose]: close,
    webSocketMessage: opencode.webSocketMessage,
    webSocketClose: opencode.webSocketClose,
    webSocketError: opencode.webSocketError,
    fetch: async (request: Request) => {
      request = remapRequest(request)
      if (request.method === "POST" && new URL(request.url).pathname === "/api/session") {
        request = await placeSession(request)
      }
      return opencode.fetch(request)
    },
    alarm: () => Effect.runPromise(opencode.alarm),
    automations: opencode.automations,
  } as unknown as Promised.Interface
}

export const OpenCodeWorkerd = { create }

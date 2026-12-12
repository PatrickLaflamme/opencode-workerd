import { Plugin } from "@opencode/plugin"
import { DEFAULT_SCOPE, GLOBAL, McpStore, deniedTool, parseServer, toConfig } from "./mcp-store"

// Lets the agent add its own hosted MCP servers without a redeploy (plugin id self-mcp):
// - mcp_list / mcp_add / mcp_remove tools. mcp_add and mcp_remove always ask the user first (permission hook below
//   forces "ask" even where the agent's rules would allow), and are refused when nobody is present to approve.
// - Saved servers (./mcp-store.ts, DO SQLite) are merged into opencode's MCP config with an mcp.transform on every
//   config build; after a change the tool calls mcp.reload(), which re-runs the transform and reconciles the MCP pool,
//   so the new server connects (or disconnects) in the running object, with no restart.
// - Tools named in a server's deny_tools are denied by the permission hook before they can run.

export interface McpHostHooks {
  redirectUri: string
  /** Starts opencode's MCP OAuth sign-in for a server; returns the link to open (an Access-protected /mcp/oauth/start URL). */
  signInLink: (server: string, scope: string) => string
  log: (message: string) => void
}

const ASKED = new Set(["mcp_add", "mcp_remove"])

type Args = Record<string, unknown>
const json = (value: unknown) => ({ content: JSON.stringify(value, null, 2) })
const fail = (message: string): never => {
  throw new Error(message)
}

// Same mapping as ./opencode-host.ts projectFor (not imported, to keep this module light).
const PROJECT_DIRECTORY = /^\/projects\/([a-z0-9][a-z0-9-]{0,47})(?:\/.*)?$/
export const scopeOf = (directory: unknown) => (typeof directory === "string" ? PROJECT_DIRECTORY.exec(directory)?.[1] : undefined) ?? DEFAULT_SCOPE

export function mcpPlugin(store: McpStore, host: McpHostHooks) {
  return Plugin.define({
    id: "self-mcp",
    async setup(ctx) {
      const directory = (ctx.location as { directory?: string } | undefined)?.directory
      const scope = scopeOf(directory)

      await ctx.mcp.transform((editor) => {
        // A throw here would fail the whole plugin group (tools and hooks too), so errors are logged and skipped.
        let rows: ReturnType<McpStore["effective"]> = []
        try {
          rows = store.effective(scope)
        } catch (error) {
          host.log(`self-mcp: reading saved servers failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        for (const row of rows) try {
          if (editor.get(row.name)) continue // never shadow a built-in (e.g. composio)
          const config = toConfig(store, scope, row, host.redirectUri)
          if (!config) {
            host.log(`self-mcp: ${scope}/${row.name} skipped (missing or host-restricted secret)`)
            continue
          }
          editor.set(row.name, config as never)
        } catch (error) {
          host.log(`self-mcp: ${scope}/${row.name} not applied: ${error instanceof Error ? error.message : String(error)}`)
        }
        host.log(`self-mcp: config built for ${scope}: ${rows.map((r) => r.name).join(",") || "(none)"}`)
      })

      // Secret or server changes made through the admin routes rebuild this location's MCP config.
      const unsubscribe = store.subscribe(() => ctx.mcp.reload())

      await ctx.permission.hook("evaluate", (event) => {
        if (ASKED.has(event.action)) {
          if (event.effect !== "deny") event.effect = "ask"
          return
        }
        const denied = deniedTool(store.effective(scope), event.action)
        if (denied) {
          event.effect = "deny"
          event.message = `Tool ${denied} is blocked on this server (deny_tools).`
        }
      })

      const servers = async (): Promise<Array<{ name: string; status: { status: string; error?: string } }>> => {
        const out = (await ctx.mcp.list()) as unknown
        const data = (out as { data?: unknown })?.data ?? out
        return Array.isArray(data) ? (data as never) : []
      }
      // MCP tools register as namespace <server> (ids <server>_<tool>); the tool catalog updates just after connect.
      const toolsOf = async (name: string) => {
        const prefix = `${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_`
        let names: string[] = []
        for (let i = 0; i < 8 && names.length === 0; i++) {
          if (i) await new Promise((r) => setTimeout(r, 500))
          names = (await ctx.tool.list())
            .filter((t) => (t.options as { namespace?: string } | undefined)?.namespace === name || t.id.startsWith(prefix))
            .map((t) => String((t as { name?: string }).name ?? t.id))
        }
        return names
      }
      const settle = async (name: string, ms = 15000) => {
        const end = Date.now() + ms
        let status: { status: string; error?: string } | undefined
        while (Date.now() < end) {
          status = (await servers()).find((s) => s.name === name)?.status
          if (status && status.status !== "pending") break
          await new Promise((r) => setTimeout(r, 750))
        }
        return status
      }

      const reload = async () => {
        try {
          await ctx.mcp.reload()
        } catch (error) {
          host.log(`self-mcp: reload failed: ${error instanceof Error ? error.message : String(error)}`)
          throw error
        }
      }

      // OAuth servers: connected, needs_auth (never signed in) or expired (a stored sign-in that can no longer refresh).
      const authState = (name: string, rowScope: string, status: { status: string; error?: string }) => {
        if (status.status === "connected") return { auth: "connected" }
        if (status.status !== "needs_auth" && status.status !== "failed") return { auth: status.status }
        const expired = /expire|invalid_grant|refresh/i.test(status.error ?? "")
        return { auth: expired ? "expired" : "needs_auth", sign_in: host.signInLink(name, rowScope) }
      }

      type Context = { sessionID: never; agent: never; messageID: string; id: string }
      const approve = (context: Context, action: string, resources: string[], metadata: Args) =>
        ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action,
          resources,
          metadata,
          source: { type: "tool", messageID: context.messageID, id: context.id },
        })

      const scopeArg = (args: Args) => {
        const s = args.scope ?? "project"
        if (s !== "project" && s !== "all") fail(`scope must be "project" (this project only) or "all" (every project).`)
        return s === "all" ? GLOBAL : scope
      }

      const describe = (row: ReturnType<McpStore["servers"]>[number]) => ({
        name: row.name,
        scope: row.scope === GLOBAL ? "all" : row.scope,
        url: row.url,
        transport: row.transport,
        headers: row.headers, // references only, e.g. {env:NAME}; values are never stored here
        oauth: row.oauth,
        deny_tools: row.deny_tools,
      })

      await ctx.tool.transform((tools) => {
        tools.add({
          name: "mcp_list",
          description:
            "List MCP servers available here: saved servers you added (name, url, scope, header references, deny_tools) and the live connection status of every server, including built-ins such as composio.",
          input: { type: "object", properties: {}, additionalProperties: false } as never,
          options: { codemode: false },
          execute: async () => {
            const live = await servers()
            return json({
              saved: store.effective(scope).map((row) => {
                const status = live.find((s) => s.name === row.name)?.status ?? { status: "not loaded" }
                return { ...describe(row), status, ...(row.oauth ? authState(row.name, row.scope, status) : {}) }
              }),
              all: live.map((s) => ({ name: s.name, status: s.status })),
            })
          },
        })

        tools.add({
          name: "mcp_add",
          description: [
            "Add a hosted MCP server (streamable-http or SSE over https) and connect it now, without a restart. The user is asked to approve every add.",
            "BEFORE adding: check whether Composio (the built-in `composio` server) already offers that app/toolkit, by searching its tools; if it does, use Composio instead and do not add a server.",
            "Local/stdio servers (npx, uvx, docker, any command) are refused.",
            "Never put a secret in arguments. Header values may only reference secrets as {env:NAME}; the user stores the value in the Worker's encrypted secret store (POST /admin/secrets) beforehand. If a referenced secret is missing, the add is refused and tells you which name to ask the user for.",
            "Servers with no headers use OAuth: the result then includes a sign-in link to give the user.",
            "Use deny_tools to block tools that spend money or change infrastructure (a trailing * matches a prefix).",
          ].join(" "),
          input: {
            type: "object",
            properties: {
              name: { type: "string", description: "Server name (lowercase, e.g. vobiz). Tools appear as <name>_<tool>." },
              url: { type: "string", description: "https URL of the hosted MCP endpoint" },
              transport: { type: "string", enum: ["streamable-http", "sse"], description: "Default streamable-http; opencode falls back to SSE automatically" },
              headers: { type: "object", additionalProperties: { type: "string" }, description: 'Request headers; secret values only as references, e.g. {"Authorization": "Bearer {env:EXAMPLE_TOKEN}"}' },
              oauth: { type: "boolean", description: "Use the server's OAuth sign-in. Default: true when there are no headers" },
              deny_tools: { type: "array", items: { type: "string" }, description: "Tool names on this server to block" },
              scope: { type: "string", enum: ["project", "all"], description: "project (default): this project only; all: every project" },
              // Listed so that a stdio/local request reaches validation and is refused with a clear message
              // (unlisted keys would be dropped by schema validation before the tool runs).
              type: { type: "string", description: 'Only "remote" is accepted; local/stdio servers are refused' },
              command: { type: "array", items: { type: "string" }, description: "Not allowed: local/stdio servers are refused" },
              environment: { type: "object", description: "Not allowed: local/stdio servers are refused" },
            },
            required: ["name", "url"],
            additionalProperties: false,
          } as never,
          options: { codemode: false },
          execute: async (input, context) => {
            const args = (input ?? {}) as Args
            const target = scopeArg(args)
            const { scope: _s, ...rest } = args
            const row = parseServer(rest, target)
            if (row.name !== undefined && (await servers()).some((s) => s.name === row.name) && !store.effective(scope).some((r) => r.name === row.name))
              fail(`A server named "${row.name}" already exists here (built in). Pick another name.`)
            const missing = store.missingRefs(target, row.headers)
            if (missing.length)
              fail(`Missing secret(s): ${missing.join(", ")}. Ask the user to store them with POST /admin/secrets {op:"set", scope:"${target === GLOBAL ? "*" : target}", name, hosts:["${new URL(row.url).hostname}"]}, then try again.`)
            await approve(context as never, "mcp_add", [row.name], { ...describe(row) })
            store.upsertServer(row)
            host.log(`self-mcp: added ${row.scope}/${row.name} ${new URL(row.url).host} oauth=${row.oauth}`)
            await reload()
            const status = await settle(row.name)
            const tools = status?.status === "connected" ? await toolsOf(row.name) : []
            return json({
              added: describe(row),
              status: status ?? { status: "unknown" },
              tools: { count: tools.length, names: tools.slice(0, 200) },
              ...(status?.status === "needs_auth" || (row.oauth && status?.status === "failed")
                ? { sign_in: { link: host.signInLink(row.name, row.scope), note: "Give this link to the user; after they sign in the server connects by itself." } }
                : {}),
            })
          },
        })

        tools.add({
          name: "mcp_remove",
          description: "Remove a saved MCP server you added (not built-ins) and disconnect it now. The user is asked to approve.",
          input: {
            type: "object",
            properties: {
              name: { type: "string", description: "Saved server name" },
              scope: { type: "string", enum: ["project", "all"], description: "Which saved entry: project (default) or all" },
            },
            required: ["name"],
            additionalProperties: false,
          } as never,
          options: { codemode: false },
          execute: async (input, context) => {
            const args = (input ?? {}) as Args
            const target = scopeArg(args)
            const name = typeof args.name === "string" ? args.name : fail("name is required.")
            const row = store.servers([target]).find((r) => r.name === name) ?? fail(`No saved server "${name}" in scope ${target === GLOBAL ? "all" : target}.`)
            await approve(context as never, "mcp_remove", [name], describe(row))
            store.removeServer(target, name)
            host.log(`self-mcp: removed ${target}/${name}`)
            await reload()
            const still = (await servers()).find((s) => s.name === name)
            return json({ removed: name, scope: target === GLOBAL ? "all" : target, stillPresent: still ? still.status : false })
          },
        })
      })
      return () => unsubscribe()
    },
  })
}

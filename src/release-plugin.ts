import { Plugin } from "@opencode/plugin"
import { askBackup, deployTest, promote, role, seedWorkspace, smokeTest, status, type ReleaseEnv } from "./release"

// Self-editing release tools (plugin id `release`). On primary (and test):
//   release_status        where test, primary and backup stand
//   release_seed          clone default/opencode-workerd from Artifacts into /projects/opencode-workerd (if missing)
//   release_deploy_test   build /projects/opencode-workerd and deploy it to opencode-workerd-test
//   release_smoke_test    health + API checks against https://opencode-test.example.com
//   release_promote       (primary) upload the tested tree as a new primary version and ask backup to deploy + watch it
//   release_backup_assess ask backup for its assessment of primary
//   release_backup_rollback ask backup to roll primary back to the last known-good version
// Backup registers no tools: it is deployed only by Cloudflare Manager and acts through its /release/* API and cron.

type Param = Record<string, unknown>
const object = (properties: Record<string, Param>, required: string[] = []): Param => ({ type: "object", properties, required, additionalProperties: false })
const asJson = (value: unknown) => ({ content: JSON.stringify(value, null, 2) })

export function releasePlugin(env: ReleaseEnv) {
  return Plugin.define({
    id: "release",
    async setup(ctx) {
      if (role(env) === "backup") return
      type Context = { sessionID: never; agent: never; messageID: string; id: string }
      const approve = (context: Context, action: string, metadata: Record<string, unknown>) =>
        ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action, resources: ["opencode-workerd"], metadata, source: { type: "tool", messageID: context.messageID, id: context.id } })
      type Def = { name: string; description: string; input: Param; mutates?: boolean; run: (a: Record<string, unknown>) => Promise<unknown> }
      const defs: Def[] = [
        { name: "release_status", description: "Show the active versions of test and primary and backup's watchdog state (known-good version, pending promotion, last assessment).", input: object({}), run: () => status(env) },
        {
          name: "release_seed",
          description: "Clone the opencode-workerd source (Artifacts default/opencode-workerd, branch main) into /projects/opencode-workerd so you can edit your own code there. No-op if it already has a git repo unless force=true (force replaces the directory).",
          input: object({ force: { type: "boolean", description: "Replace an existing checkout" } }),
          mutates: true,
          run: (a) => seedWorkspace(env, { force: a.force === true }),
        },
        {
          name: "release_deploy_test",
          description: "Build the current contents of /projects/opencode-workerd (tracked + untracked, not ignored) and deploy them to the TEST Worker opencode-workerd-test (https://opencode-test.example.com). Takes 1-4 minutes. Never touches primary or backup.",
          input: object({}),
          mutates: true,
          run: () => deployTest(env),
        },
        {
          name: "release_smoke_test",
          description: "Smoke-test the TEST Worker: Access still enforced, /release/health (role, version, plugins all active), /api/info, /api/session, /api/project. Waits up to wait_seconds (default 420) for test's Durable Object to pick up the newly deployed version.",
          input: object({ version: { type: "string", description: "Expected test version id (default: test's active deployment)" }, wait_seconds: { type: "integer", minimum: 0, maximum: 600 } }),
          run: (a) => smokeTest(env, { version: typeof a.version === "string" ? a.version : undefined, waitSeconds: typeof a.wait_seconds === "number" ? a.wait_seconds : undefined }),
        },
        {
          name: "release_promote",
          description: "Promote what test runs to PRIMARY (this server). Requires that test runs exactly the current /projects/opencode-workerd tree and passes the smoke test. Uploads a new primary version, then asks backup to deploy it and watch it; backup rolls primary back to the last known-good version if the new one fails health checks. direct=true deploys it from primary and has backup watch it.",
          input: object({ direct: { type: "boolean", description: "Deploy from primary instead of asking backup to deploy (backup still watches)" } }),
          mutates: true,
          run: (a) => promote(env, { direct: a.direct === true }),
        },
        { name: "release_backup_assess", description: "Ask backup (https://opencode-backup.example.com) to assess primary now: active version, health probe, known-good version and a recommendation. Read-only.", input: object({}), run: () => askBackup(env, "/release/assess") },
        {
          name: "release_backup_rollback",
          description: "Ask backup to roll primary back now: to version_id if given, else the last known-good version, else the previous deployment.",
          input: object({ version_id: { type: "string" }, reason: { type: "string" } }),
          mutates: true,
          run: (a) => askBackup(env, "/release/rollback", { version_id: a.version_id, reason: a.reason ?? "requested by primary" }),
        },
      ]
      await ctx.tool.transform((tools) => {
        for (const def of defs) {
          tools.add({
            name: def.name,
            description: def.description,
            input: def.input as never,
            options: { codemode: false },
            execute: async (input, context) => {
              const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
              if (def.mutates) await approve(context as never, def.name, args)
              try {
                return asJson(await def.run(args))
              } catch (error) {
                throw new Error(error instanceof Error ? error.message : String(error))
              }
            },
          })
        }
      })
    },
  })
}

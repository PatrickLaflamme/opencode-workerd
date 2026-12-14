import { Plugin } from "@opencode/plugin"
import { judgeClef } from "./judgement"
import { runClairic } from "./clairic"

// Tools for Cloudflare Artifacts (Git-compatible repos), backed by the Worker's `ARTIFACTS` binding (no API token).
// The binding exposes: create/get/list/import/delete on the namespace and info/createToken/listTokens/revokeToken/
// fork/log/readCommit/readTree/readBlob/readFile on a repo. It has no repo "update" and no file-write call (files
// are written by `git push`), so there are no artifacts_update or file-write tools.
// The same plugin also exposes `judgement` and `clairic`, which ask Clef and Clairic through the Worker's `AI`
// binding (also no token).

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const HASH_RE = /^[0-9a-f]{40}$/
const DEFAULT_READ_BYTES = 65_536
const MAX_READ_BYTES = 1_048_576

type Args = Record<string, unknown>
type Param = Record<string, unknown>

const str = (description: string, extra: Param = {}): Param => ({ type: "string", description, ...extra })
const int = (description: string, extra: Param = {}): Param => ({ type: "integer", description, ...extra })
const bool = (description: string): Param => ({ type: "boolean", description })
const nameParam = (what: string): Param => str(what, { pattern: NAME_RE.source })
const object = (properties: Record<string, Param>, required: string[] = []): Param => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

function fail(message: string): never {
  throw new Error(message)
}

function reqName(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== "string" || !NAME_RE.test(value))
    fail(`${key} must be a repo name: start with a letter or digit, then letters, digits, ".", "_" or "-".`)
  return value
}

function optString(args: Args, key: string, max = 4096): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || value.length === 0 || value.length > max) fail(`${key} must be a non-empty string of at most ${max} characters.`)
  return value
}

function reqString(args: Args, key: string, max = 4096): string {
  return optString(args, key, max) ?? fail(`${key} is required.`)
}

function optStrings(args: Args, key: string, min: number, max: number): string[] | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length < min || value.length > max)
    fail(`${key} must be an array of ${min} to ${max} strings.`)
  if (!value.every((item) => typeof item === "string" && item.length > 0))
    fail(`${key} must contain only non-empty strings.`)
  return value
}

const CLAIRIC_FIELD_TYPES = [
  "text",
  "number",
  "compute",
  "date",
  "time",
  "datetime",
  "duration",
  "boolean",
  "enum",
  "object",
  "list",
  "estimate",
  "forecast",
] as const

function reqFields(args: Args): Record<string, unknown> {
  const value = args.fields
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail("fields must be an object mapping a field name to a typed field spec.")
  const entries = Object.entries(value)
  if (entries.length === 0) fail("fields must contain at least one field.")
  for (const [name, spec] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(name)) fail(`fields.${name} is not a valid field name.`)
    if (typeof spec !== "object" || spec === null || Array.isArray(spec)) fail(`fields.${name} must be an object.`)
    const type = (spec as { type?: unknown }).type
    if (typeof type !== "string" || !(CLAIRIC_FIELD_TYPES as readonly string[]).includes(type))
      fail(`fields.${name}.type must be one of: ${CLAIRIC_FIELD_TYPES.join(", ")}.`)
  }
  return value as Record<string, unknown>
}

function optArray(args: Args, key: string, max: number): unknown[] | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > max) fail(`${key} must be an array of at most ${max} items.`)
  return value
}

function optObject(args: Args, key: string): Record<string, unknown> | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) fail(`${key} must be an object.`)
  return value as Record<string, unknown>
}

function optBool(args: Args, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "boolean") fail(`${key} must be true or false.`)
  return value
}

function optInt(args: Args, key: string, min: number, max: number): number | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    fail(`${key} must be an integer from ${min} to ${max}.`)
  return value
}

function reqHash(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== "string" || !HASH_RE.test(value)) fail(`${key} must be a lowercase 40-character Git SHA-1.`)
  return value
}

function requireObject(input: unknown): Args {
  if (typeof input !== "object" || input === null || Array.isArray(input)) fail("Arguments must be an object.")
  return input as Args
}

function reject(args: Args, allowed: string[]) {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key))
  if (extra.length) fail(`Unknown argument(s): ${extra.join(", ")}.`)
}

function describeError(error: unknown): Error {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return new Error(typeof code === "string" ? `${code}: ${error.message}` : error.message)
  }
  return new Error(String(error))
}

function json(value: unknown) {
  return { content: JSON.stringify(value, null, 2) }
}

async function withRepo<T>(artifacts: Artifacts, name: string, use: (repo: ArtifactsRepo) => Promise<T>): Promise<T> {
  const repo = await artifacts.get(name)
  try {
    return await use(repo)
  } finally {
    repo[Symbol.dispose]?.()
  }
}

// Tokens and secrets never appear in a tool result unless the caller asks for them explicitly.
const publicRepo = (r: ArtifactsCreateRepoResult, includeToken: boolean) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  defaultBranch: r.defaultBranch,
  remote: r.remote,
  ...(includeToken ? { token: r.token } : { tokenOmitted: "Pass include_token=true to receive the initial write token, or use artifacts_token_create." }),
})

export function artifactsPlugin(artifacts: Artifacts, ai: Ai) {
  return Plugin.define({
    id: "cloudflare-artifacts",
    async setup(ctx) {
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

      type Def = {
        name: string
        description: string
        input: Param
        allowed: string[]
        // Mutating or credential-minting tools ask the user first.
        ask?: (args: Args) => { resources: string[]; metadata: Args }
        run: (args: Args) => Promise<unknown>
      }

      const defs: Def[] = [
        {
          name: "artifacts_list",
          description: "List Cloudflare Artifacts repos in the namespace (name, status, default branch, timestamps). Paginated; pass the returned cursor for the next page.",
          input: object({ limit: int("Maximum repos to return (1-200)", { minimum: 1, maximum: 200 }), cursor: str("Cursor from a previous page") }),
          allowed: ["limit", "cursor"],
          run: async (a) => {
            const page = await artifacts.list({ limit: optInt(a, "limit", 1, 200) ?? 50, cursor: optString(a, "cursor") as never })
            return { total: page.total, repos: page.repos, nextCursor: page.cursor ?? null }
          },
        },
        {
          name: "artifacts_get",
          description: "Get one Artifacts repo's metadata: id, description, default branch, remote URL, read-only flag, created/updated/last-push times and fork source.",
          input: object({ name: nameParam("Repo name") }, ["name"]),
          allowed: ["name"],
          run: async (a) => withRepo(artifacts, reqName(a, "name"), (repo) => repo.info()),
        },
        {
          name: "artifacts_create",
          description:
            "Create a new empty Artifacts repo. Returns its metadata and remote URL. The initial write token is hidden unless include_token is true.",
          input: object(
            {
              name: nameParam("New repo name"),
              description: str("Repo description", { maxLength: 1024 }),
              read_only: bool("Create the repo read-only"),
              default_branch: str("Default branch name (for example main)"),
              include_token: bool("Also return the initial write token (a secret; it will appear in the session)"),
            },
            ["name"],
          ),
          allowed: ["name", "description", "read_only", "default_branch", "include_token"],
          ask: (a) => ({ resources: [reqName(a, "name")], metadata: a }),
          run: async (a) => {
            const created = await artifacts.create(reqName(a, "name"), {
              description: optString(a, "description", 1024),
              readOnly: optBool(a, "read_only"),
              setDefaultBranch: optString(a, "default_branch", 255),
            })
            return publicRepo(created, optBool(a, "include_token") === true)
          },
        },
        {
          name: "artifacts_import",
          description: "Import a public HTTPS Git remote (for example a GitHub repo) into a new Artifacts repo.",
          input: object(
            {
              url: str("HTTPS URL of the public source repository"),
              name: nameParam("Name for the new Artifacts repo"),
              branch: str("Branch to import (default: the remote's default branch)"),
              depth: int("Shallow clone depth", { minimum: 1 }),
              description: str("Repo description", { maxLength: 1024 }),
              read_only: bool("Make the imported repo read-only"),
              include_token: bool("Also return the initial write token (a secret)"),
            },
            ["url", "name"],
          ),
          allowed: ["url", "name", "branch", "depth", "description", "read_only", "include_token"],
          ask: (a) => ({ resources: [reqName(a, "name"), reqString(a, "url")], metadata: a }),
          run: async (a) => {
            const url = reqString(a, "url")
            let parsed: URL
            try {
              parsed = new URL(url)
            } catch {
              fail("url must be a valid URL.")
            }
            if (parsed.protocol !== "https:") fail("url must use https.")
            if (parsed.username || parsed.password) fail("url must not contain credentials.")
            const imported = await artifacts.import({
              source: { url, branch: optString(a, "branch", 255), depth: optInt(a, "depth", 1, 1_000_000) },
              target: { name: reqName(a, "name"), opts: { description: optString(a, "description", 1024), readOnly: optBool(a, "read_only") } },
            })
            return publicRepo(imported, optBool(a, "include_token") === true)
          },
        },
        {
          name: "artifacts_fork",
          description: "Fork an existing Artifacts repo into a new repo.",
          input: object(
            {
              source: nameParam("Name of the repo to fork"),
              name: nameParam("Name for the fork"),
              description: str("Fork description", { maxLength: 1024 }),
              read_only: bool("Make the fork read-only"),
              default_branch_only: bool("Copy only the default branch (default true)"),
              include_token: bool("Also return the initial write token (a secret)"),
            },
            ["source", "name"],
          ),
          allowed: ["source", "name", "description", "read_only", "default_branch_only", "include_token"],
          ask: (a) => ({ resources: [reqName(a, "source"), reqName(a, "name")], metadata: a }),
          run: async (a) =>
            withRepo(artifacts, reqName(a, "source"), async (repo) =>
              publicRepo(
                await repo.fork(reqName(a, "name"), {
                  description: optString(a, "description", 1024),
                  readOnly: optBool(a, "read_only"),
                  defaultBranchOnly: optBool(a, "default_branch_only"),
                }),
                optBool(a, "include_token") === true,
              ),
            ),
        },
        {
          name: "artifacts_delete",
          description: "Permanently delete an Artifacts repo and all of its contents. Cannot be undone.",
          input: object({ name: nameParam("Repo to delete") }, ["name"]),
          allowed: ["name"],
          ask: (a) => ({ resources: [reqName(a, "name")], metadata: a }),
          run: async (a) => {
            const name = reqName(a, "name")
            return { name, deleted: await artifacts.delete(name) }
          },
        },
        {
          name: "artifacts_log",
          description: "List commits of an Artifacts repo along the first-parent chain, newest first. Returns an empty list if the ref does not resolve (for example an empty repo).",
          input: object(
            {
              name: nameParam("Repo name"),
              ref: str("Branch, tag or commit (default HEAD)"),
              limit: int("Maximum commits (1-1000, default 50)", { minimum: 1, maximum: 1000 }),
              offset: int("Commits to skip", { minimum: 0 }),
            },
            ["name"],
          ),
          allowed: ["name", "ref", "limit", "offset"],
          run: async (a) =>
            withRepo(artifacts, reqName(a, "name"), (repo) =>
              repo.log({ ref: optString(a, "ref", 255), limit: optInt(a, "limit", 1, 1000), offset: optInt(a, "offset", 0, 1_000_000) }),
            ),
        },
        {
          name: "artifacts_list_files",
          description: "List the files and folders in a directory of an Artifacts repo at a ref (the repo root when path is omitted).",
          input: object(
            { name: nameParam("Repo name"), ref: str("Branch, tag or commit (default HEAD)"), path: str("Directory path relative to the repo root; omit for the root") },
            ["name"],
          ),
          allowed: ["name", "ref", "path"],
          run: async (a) =>
            withRepo(artifacts, reqName(a, "name"), async (repo) => {
              const ref = optString(a, "ref", 255) ?? "HEAD"
              const segments = (optString(a, "path") ?? "").split("/").filter(Boolean)
              if (segments.some((s) => s === "." || s === "..")) fail('path must not contain "." or ".." segments.')
              const [head] = await repo.log({ ref, limit: 1 })
              if (!head) return { ref, commit: null, entries: [], note: "Ref does not resolve (empty repo or unknown ref)." }
              let hash = head.treeHash
              for (const segment of segments) {
                const entries = await repo.readTree(hash)
                const next = entries?.find((entry) => entry.name === segment && entry.type === "tree")
                if (!next) fail(`Directory not found: ${segments.join("/")}`)
                hash = next.hash
              }
              const entries = await repo.readTree(hash)
              if (!entries) fail("Tree not found.")
              return { ref, commit: head.hash, path: segments.join("/"), entries }
            }),
        },
        {
          name: "artifacts_read_file",
          description: "Read a file from an Artifacts repo at a ref. Text is returned (truncated at max_bytes); binary files return only their type and size.",
          input: object(
            {
              name: nameParam("Repo name"),
              ref: str("Branch, tag or commit ID"),
              path: str("File path relative to the repo root"),
              max_bytes: int(`Maximum bytes of text to return (default ${DEFAULT_READ_BYTES}, max ${MAX_READ_BYTES})`, { minimum: 1, maximum: MAX_READ_BYTES }),
            },
            ["name", "ref", "path"],
          ),
          allowed: ["name", "ref", "path", "max_bytes"],
          run: async (a) =>
            withRepo(artifacts, reqName(a, "name"), async (repo) => {
              const ref = reqString(a, "ref", 255)
              const path = reqString(a, "path")
              const max = optInt(a, "max_bytes", 1, MAX_READ_BYTES) ?? DEFAULT_READ_BYTES
              const file = await repo.readFile({ ref, path })
              if (file === null) fail(`No file at ${ref}:${path}.`)
              const type = file.type || "application/octet-stream"
              const textual = /^text\/|json|xml|javascript|yaml|toml|svg/.test(type)
              if (!textual) return { path, ref, contentType: type, size: file.size, text: null, note: "Binary file; contents not returned." }
              const bytes = new Uint8Array(await file.slice(0, max).arrayBuffer())
              return { path, ref, contentType: type, size: file.size, truncated: file.size > max, text: new TextDecoder().decode(bytes) }
            }),
        },
        {
          name: "artifacts_token_list",
          description: "List a repo's Git access tokens (id, scope, state, created and expiry times; never the secret).",
          input: object({ name: nameParam("Repo name") }, ["name"]),
          allowed: ["name"],
          run: async (a) => withRepo(artifacts, reqName(a, "name"), (repo) => repo.listTokens()),
        },
        {
          name: "artifacts_token_create",
          description:
            "Mint a repo-scoped Git token for cloning (read) or pushing (write). Returns a secret that will appear in this session; keep ttl short.",
          input: object(
            {
              name: nameParam("Repo name"),
              scope: { type: "string", enum: ["read", "write"], description: "read for clone/fetch, write for push (default read)" },
              ttl: int("Lifetime in seconds (60 to 31536000, default 3600)", { minimum: 60, maximum: 31_536_000 }),
            },
            ["name"],
          ),
          allowed: ["name", "scope", "ttl"],
          ask: (a) => ({ resources: [reqName(a, "name")], metadata: a }),
          run: async (a) => {
            const scope = a.scope ?? "read"
            if (scope !== "read" && scope !== "write") fail('scope must be "read" or "write".')
            return withRepo(artifacts, reqName(a, "name"), (repo) => repo.createToken(scope, optInt(a, "ttl", 60, 31_536_000) ?? 3600))
          },
        },
        {
          name: "artifacts_token_revoke",
          description: "Revoke a repo's Git token by token id (from artifacts_token_list) or by the token value.",
          input: object({ name: nameParam("Repo name"), token_or_id: str("Token id or token value") }, ["name", "token_or_id"]),
          allowed: ["name", "token_or_id"],
          ask: (a) => ({ resources: [reqName(a, "name")], metadata: { name: a.name } }),
          run: async (a) => {
            const name = reqName(a, "name")
            return { name, revoked: await withRepo(artifacts, name, (repo) => repo.revokeToken(reqString(a, "token_or_id", 512))) }
          },
        },
        {
          name: "judgement",
          description:
            "Ask Clef, Cloudflare's decision model on Workers AI, for a calibrated judgement. With options it returns the chosen option and confidence; without options it returns the probability that the answer is yes. Read-only; it never touches a repo.",
          input: object(
            {
              question: str("The single question Clef should answer", { maxLength: 4000 }),
              context: str("Facts, state, or text to weigh", { maxLength: 24000 }),
              options: {
                type: "array",
                items: { type: "string", minLength: 1 },
                minItems: 2,
                maxItems: 32,
                description: "Candidate answers. When set, Clef must choose one and returns confidence.",
              },
              model: { type: "string", enum: ["clef-flash", "clef"], description: "clef-flash (9B, default) is faster; clef (27B) is slower and stronger." },
            },
            ["question"],
          ),
          allowed: ["question", "context", "options", "model"],
          run: async (a) =>
            judgeClef(ai, {
              question: reqString(a, "question", 4000),
              context: optString(a, "context", 24000),
              options: optStrings(a, "options", 2, 32),
              model: optString(a, "model", 32),
            }),
        },
        {
          name: "clairic",
          description:
            "Extract, compute, estimate, or forecast typed values from text, images, or PDFs with Cloudflare's Clairic model. Provide a `state` and a `fields` map of typed specs; returns one answer per field. `value` is null when the input does not determine it; inspect `confidence`, `p_null`, `valid`, and `complete`. Estimates carry `median`, `p10`, and `p90`; forecasts carry `steps`.",
          input: object(
            {
              state: str("Text to read and predict from. Required unless images or documents are supplied.", { maxLength: 200000 }),
              fields: {
                type: "object",
                minProperties: 1,
                description:
                  "Map of field name to a typed spec. Each spec needs `type`: text, number, compute, date, time, datetime, duration, boolean, enum, object, list, estimate, or forecast. Required shape: enum needs `enum`; list needs `items`; object needs `properties`; estimate and forecast need `min` and `max`. Optional: instructions, unit, decimals, integer, minLength, maxLength, pattern, minimum, maximum, nullable, knowledge, source_only, null_threshold, scale, step, horizon, interval.",
                additionalProperties: { type: "object" },
              },
              images: {
                type: "array",
                maxItems: 32,
                description: "PNG, JPEG, or WebP images, as data URLs or {content_type, base64, rotation?}.",
                items: {
                  anyOf: [
                    { type: "string", pattern: "^[Dd][Aa][Tt][Aa]:" },
                    {
                      type: "object",
                      properties: {
                        content_type: { type: "string" },
                        base64: { type: "string" },
                        rotation: { type: "integer", enum: [0, 90, 180, 270] },
                      },
                      required: ["content_type", "base64"],
                      additionalProperties: false,
                    },
                  ],
                },
              },
              documents: {
                type: "array",
                maxItems: 32,
                description: 'PDFs, as data:application/pdf URLs or {content_type: "application/pdf", base64}.',
                items: {
                  anyOf: [
                    { type: "string", pattern: "^[Dd][Aa][Tt][Aa]:[Aa][Pp][Pp][Ll][Ii][Cc][Aa][Tt][Ii][Oo][Nn]/[Pp][Dd][Ff];[Bb][Aa][Ss][Ee]64," },
                    {
                      type: "object",
                      properties: {
                        content_type: { type: "string", enum: ["application/pdf"] },
                        base64: { type: "string" },
                      },
                      required: ["content_type", "base64"],
                      additionalProperties: false,
                    },
                  ],
                },
              },
              reference_date: str("ISO date that anchors dates written without a year.", { maxLength: 64 }),
              options: {
                type: "object",
                description: "include_quantiles adds 99 percentiles to estimates; return_state_text returns the text spans index into.",
                additionalProperties: false,
                properties: {
                  include_quantiles: bool("Add 99 percentiles to estimates."),
                  return_state_text: bool("Return the text that spans index into."),
                },
              },
            },
            ["fields"],
          ),
          allowed: ["state", "fields", "images", "documents", "reference_date", "options"],
          run: async (a) =>
            runClairic(ai, {
              state: optString(a, "state", 200000),
              fields: reqFields(a),
              images: optArray(a, "images", 32),
              documents: optArray(a, "documents", 32),
              reference_date: optString(a, "reference_date", 64),
              options: optObject(a, "options"),
            }),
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
              let args: Args
              try {
                args = requireObject(input)
                reject(args, def.allowed)
              } catch (error) {
                throw describeError(error)
              }
              if (def.ask) {
                let ask: { resources: string[]; metadata: Args }
                try {
                  ask = def.ask(args)
                } catch (error) {
                  throw describeError(error)
                }
                // Not wrapped: a rejection must reach the runtime unchanged so it can end the step.
                await approve(context as never, def.name, ask.resources, ask.metadata)
              }
              try {
                return json(await def.run(args))
              } catch (error) {
                throw describeError(error)
              }
            },
          })
        }
      })
    },
  })
}

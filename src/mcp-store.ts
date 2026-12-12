// Saved MCP servers and their secrets, per project, in the OpenCodeDO's SQLite storage.
//
// - mcp_server: one row per (scope, name). scope is a project name (`/projects/<name>` sessions), "default" for the
//   bundle location, or "*" for every location. Config is a hosted (streamable-http/SSE) remote server only; header
//   values may contain `{env:NAME}` references, never literal secrets.
// - mcp_secret: AES-256-GCM ciphertext of each secret value (key: the MCP_SECRETS_KEY Worker secret, 32 bytes base64;
//   AAD binds the row to its scope and name). Optional `hosts` limits which server hosts a secret is substituted for,
//   so a secret cannot be sent to a server it was not meant for. Values are decrypted into memory at object start and
//   substituted into server headers when the config is built (./mcp-plugin.ts); they are never returned by any route.
//   `{env:NAME}` resolves only from this store, never from the Worker's own secrets (process.env).

type Sql = SqlStorage

export const GLOBAL = "*"
export const DEFAULT_SCOPE = "default"
const NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/
const SECRET_RE = /^[A-Z][A-Z0-9_]{0,63}$/
const SCOPE_RE = /^(\*|default|[a-z0-9][a-z0-9-]{0,47})$/
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/
const REF_RE = /\{env:([^}]+)\}/g
// Names opencode or this Worker already configure; a saved server may not shadow them.
export const RESERVED = new Set(["composio", "opencode"])

export interface ServerRow {
  scope: string
  name: string
  url: string
  transport: "streamable-http" | "sse"
  headers: Record<string, string>
  oauth: boolean
  deny_tools: string[]
  created: number
}

const fail = (message: string): never => {
  throw new Error(message)
}

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

export function validateScope(scope: unknown): string {
  if (typeof scope !== "string" || !SCOPE_RE.test(scope)) fail(`scope must be "*", "default" or a project name.`)
  return scope as string
}

export function validateSecretName(name: unknown): string {
  if (typeof name !== "string" || !SECRET_RE.test(name)) fail("secret name must be UPPER_SNAKE_CASE (A-Z, 0-9, _), up to 64 characters.")
  return name as string
}

export class McpStore {
  private key?: CryptoKey
  // scope -> name -> { value, hosts }
  private readonly secrets = new Map<string, Map<string, { value: string; hosts: string[] }>>()
  private readonly listeners = new Set<() => Promise<void> | void>()

  private ready = false

  constructor(private readonly sql: Sql, private readonly rawKey: string | undefined) {
    // opencode's first-boot migration refuses a non-empty database without its own session table, so on a fresh
    // Durable Object these tables are created only after opencode has bootstrapped (see ensure()). Empty copies
    // left by an earlier build that created them eagerly are dropped so the bootstrap can run.
    if (!this.hasTable("session") && !this.hasTable("session_v2")) {
      for (const t of ["mcp_server", "mcp_secret"]) {
        if (this.hasTable(t) && !this.sql.exec(`SELECT 1 FROM ${t} LIMIT 1`).toArray().length) this.sql.exec(`DROP TABLE ${t}`)
      }
    }
  }

  private hasTable(name: string): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0
  }

  /** Create the tables once opencode's schema exists (or they already exist). False while the database is still fresh. */
  private ensure(): boolean {
    if (this.ready) return true
    if (!this.hasTable("mcp_server") && !this.hasTable("session") && !this.hasTable("session_v2")) return false
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mcp_server (
      scope TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, transport TEXT NOT NULL, headers TEXT NOT NULL,
      oauth INTEGER NOT NULL, deny_tools TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (scope, name))`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mcp_secret (
      scope TEXT NOT NULL, name TEXT NOT NULL, iv TEXT NOT NULL, ct TEXT NOT NULL, hosts TEXT NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY (scope, name))`)
    this.ready = true
    return true
  }

  private mustEnsure() {
    if (!this.ensure()) throw new Error("opencode storage is still initialising; try again in a moment")
  }

  subscribe(listener: () => Promise<void> | void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Reloads the MCP config of every loaded location (after admin changes). */
  async notify() {
    await Promise.allSettled([...this.listeners].map(async (l) => l()))
  }

  get hasKey() {
    return !!this.rawKey
  }

  private async cryptoKey(): Promise<CryptoKey> {
    if (this.key) return this.key
    if (!this.rawKey) fail("The secret store is not configured (MCP_SECRETS_KEY is not set).")
    const bytes = unb64(this.rawKey!)
    if (bytes.length !== 32) fail("MCP_SECRETS_KEY must be 32 bytes, base64.")
    this.key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"])
    return this.key
  }

  /** Decrypts every stored secret into memory. Rows that fail to decrypt are skipped (and reported by name only). */
  async load(log: (message: string) => void) {
    this.secrets.clear()
    if (!this.rawKey || !this.ensure()) return
    const key = await this.cryptoKey()
    for (const row of this.sql.exec<{ scope: string; name: string; iv: string; ct: string; hosts: string }>("SELECT scope, name, iv, ct, hosts FROM mcp_secret")) {
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(row.iv), additionalData: new TextEncoder().encode(`${row.scope}\0${row.name}`) }, key, unb64(row.ct))
        this.put(row.scope, row.name, new TextDecoder().decode(plain), JSON.parse(row.hosts))
      } catch {
        log(`mcp secrets: could not decrypt ${row.scope}/${row.name}`)
      }
    }
  }

  private put(scope: string, name: string, value: string, hosts: string[]) {
    let map = this.secrets.get(scope)
    if (!map) this.secrets.set(scope, (map = new Map()))
    map.set(name, { value, hosts })
  }

  async setSecret(scope: string, name: string, value: string, hosts: string[]) {
    if (typeof value !== "string" || value.length < 1 || value.length > 8192) fail("value must be a non-empty string (up to 8 KB).")
    for (const host of hosts) if (typeof host !== "string" || !/^[a-z0-9.-]{1,253}$/.test(host)) fail("hosts must be lowercase host names.")
    const key = await this.cryptoKey()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`${scope}\0${name}`) }, key, new TextEncoder().encode(value))
    this.mustEnsure()
    this.sql.exec(
      "INSERT OR REPLACE INTO mcp_secret (scope, name, iv, ct, hosts, updated) VALUES (?, ?, ?, ?, ?, ?)",
      scope, name, b64(iv), b64(ct), JSON.stringify(hosts), Date.now(),
    )
    this.put(scope, name, value, hosts)
  }

  deleteSecret(scope: string, name: string): boolean {
    const had = this.secrets.get(scope)?.delete(name) ?? false
    if (!this.ensure()) return had
    const n = this.sql.exec("DELETE FROM mcp_secret WHERE scope = ? AND name = ?", scope, name).rowsWritten
    return had || n > 0
  }

  /** Names, scopes and host limits only. */
  listSecrets() {
    if (!this.ensure()) return []
    return [...this.sql.exec<{ scope: string; name: string; hosts: string; updated: number }>("SELECT scope, name, hosts, updated FROM mcp_secret ORDER BY scope, name")].map((r) => ({
      scope: r.scope,
      name: r.name,
      hosts: JSON.parse(r.hosts) as string[],
      updated: new Date(r.updated).toISOString(),
    }))
  }

  /** Every decrypted value, for response redaction. */
  secretValues(): string[] {
    const out: string[] = []
    for (const map of this.secrets.values()) for (const { value } of map.values()) out.push(value)
    return out
  }

  private secretFor(scope: string, name: string) {
    return this.secrets.get(scope)?.get(name) ?? this.secrets.get(GLOBAL)?.get(name)
  }

  /** Missing secret names referenced by headers (for a server in `scope`). */
  missingRefs(scope: string, headers: Record<string, string>): string[] {
    const missing = new Set<string>()
    for (const value of Object.values(headers)) for (const [, name] of value.matchAll(REF_RE)) if (!this.secretFor(scope, name)) missing.add(name)
    return [...missing]
  }

  /** Header values with `{env:NAME}` replaced from the store; undefined when a reference is missing or not allowed for the host. */
  resolveHeaders(scope: string, url: string, headers: Record<string, string>): Record<string, string> | undefined {
    const host = new URL(url).hostname
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) {
      let ok = true
      out[key] = value.replace(REF_RE, (_, name: string) => {
        const secret = this.secretFor(scope, name)
        if (!secret || (secret.hosts.length > 0 && !secret.hosts.includes(host))) {
          ok = false
          return ""
        }
        return secret.value
      })
      if (!ok) return undefined
    }
    return out
  }

  // --- servers ---

  servers(scopes: string[]): ServerRow[] {
    const rows: ServerRow[] = []
    if (!this.ensure()) return rows
    for (const r of this.sql.exec<Record<string, string | number>>("SELECT * FROM mcp_server ORDER BY scope, name")) {
      if (!scopes.includes(String(r.scope))) continue
      rows.push({
        scope: String(r.scope),
        name: String(r.name),
        url: String(r.url),
        transport: String(r.transport) as ServerRow["transport"],
        headers: JSON.parse(String(r.headers)),
        oauth: Number(r.oauth) === 1,
        deny_tools: JSON.parse(String(r.deny_tools)),
        created: Number(r.created),
      })
    }
    return rows
  }

  allServers(): ServerRow[] {
    if (!this.ensure()) return []
    return this.servers([...new Set([...this.sql.exec<{ scope: string }>("SELECT DISTINCT scope FROM mcp_server")].map((r) => r.scope))])
  }

  /** Effective servers for a location scope: project rows win over "*" rows of the same name. */
  effective(scope: string): ServerRow[] {
    const byName = new Map<string, ServerRow>()
    for (const row of this.servers([GLOBAL])) byName.set(row.name, row)
    if (scope !== GLOBAL) for (const row of this.servers([scope])) byName.set(row.name, row)
    return [...byName.values()]
  }

  upsertServer(row: ServerRow) {
    this.mustEnsure()
    this.sql.exec(
      "INSERT OR REPLACE INTO mcp_server (scope, name, url, transport, headers, oauth, deny_tools, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.scope, row.name, row.url, row.transport, JSON.stringify(row.headers), row.oauth ? 1 : 0, JSON.stringify(row.deny_tools), row.created,
    )
  }

  removeServer(scope: string, name: string): boolean {
    if (!this.ensure()) return false
    const n = this.sql.exec("DELETE FROM mcp_server WHERE scope = ? AND name = ?", scope, name).rowsWritten
    return n > 0
  }
}

/** Validates an add request. Throws a readable error for anything other than a hosted HTTP server. */
export function parseServer(input: Record<string, unknown>, scope: string): ServerRow {
  const allowed = ["name", "url", "transport", "headers", "oauth", "deny_tools", "scope", "type", "command", "environment"]
  const extra = Object.keys(input).filter((k) => !allowed.includes(k))
  if (extra.length) fail(`Unknown argument(s): ${extra.join(", ")}.`)
  if (input.command !== undefined || input.environment !== undefined || input.type === "local" || input.type === "stdio" || input.transport === "stdio")
    fail("Only hosted HTTP MCP servers (streamable-http or SSE over https) can be added. Local/stdio servers (commands such as npx or uvx) are not allowed.")
  if (input.type !== undefined && input.type !== "remote") fail(`type must be "remote".`)
  const name = input.name
  if (typeof name !== "string" || !NAME_RE.test(name)) fail("name must be lowercase letters, digits, _ or -, starting with a letter (up to 40).")
  if (RESERVED.has(name as string)) fail(`"${name}" is a built-in server name.`)
  if (typeof input.url !== "string") fail("url is required.")
  let url: URL
  try {
    url = new URL(input.url as string)
  } catch {
    return fail("url must be an absolute https URL.")
  }
  if (url.protocol !== "https:") fail("url must use https.")
  if (url.username || url.password) fail("url must not contain credentials.")
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[|0\.)/.test(url.hostname) || url.hostname.endsWith(".local") || url.hostname.endsWith(".internal")) fail("url must be a public host.")
  for (const [key] of url.searchParams) if (/key|token|secret|auth|password/i.test(key)) fail("Put credentials in headers as {env:NAME} references, not in the URL.")
  const transport = input.transport ?? "streamable-http"
  if (transport !== "streamable-http" && transport !== "sse") fail(`transport must be "streamable-http" or "sse".`)
  const headers: Record<string, string> = {}
  if (input.headers !== undefined) {
    if (typeof input.headers !== "object" || input.headers === null || Array.isArray(input.headers)) fail("headers must be an object of header name to value.")
    for (const [key, value] of Object.entries(input.headers as Record<string, unknown>)) {
      if (!HEADER_RE.test(key)) fail(`Invalid header name: ${key}`)
      if (typeof value !== "string" || value.length > 1024) fail(`Header ${key} must be a string.`)
      const literal = (value as string).replace(REF_RE, "")
      // Only references (plus short fixed prefixes such as "Bearer ") may appear; anything secret-looking is refused.
      if (literal.trim().length > 0 && !/^(Bearer|Basic|Token)?\s*$/i.test(literal.trim()) && /[A-Za-z0-9_\-]{16,}/.test(literal))
        fail(`Header ${key} looks like it contains a literal secret. Store the value with the secret store and use {env:NAME}.`)
      for (const [, ref] of (value as string).matchAll(REF_RE)) validateSecretName(ref)
      headers[key] = value as string
    }
  }
  const deny: string[] = []
  if (input.deny_tools !== undefined) {
    if (!Array.isArray(input.deny_tools)) fail("deny_tools must be an array of tool names (a trailing * matches a prefix).")
    for (const t of input.deny_tools as unknown[]) {
      if (typeof t !== "string" || !/^[A-Za-z0-9_.*-]{1,128}$/.test(t)) fail("deny_tools entries must be tool names.")
      deny.push(t as string)
    }
  }
  return {
    scope,
    name: name as string,
    url: url.toString(),
    transport: transport as ServerRow["transport"],
    headers,
    oauth: input.oauth === undefined ? Object.keys(headers).length === 0 : input.oauth === true,
    deny_tools: deny,
    created: Date.now(),
  }
}

const norm = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_")

/** True when the permission action (opencode's `<server>_<tool>` name) is a denied tool of one of `rows`. */
export function deniedTool(rows: ServerRow[], action: string): string | undefined {
  for (const row of rows) {
    const prefix = `${norm(row.name)}_`
    if (!action.startsWith(prefix)) continue
    const tool = action.slice(prefix.length)
    for (const pattern of row.deny_tools) {
      const p = norm(pattern.replace(/\*$/, ""))
      if (pattern.endsWith("*") ? tool.startsWith(p) : tool === p) return `${row.name}/${pattern}`
    }
  }
  return undefined
}

/** opencode `mcp` config entry for a saved row, with secrets substituted. Undefined when a secret is missing. */
export function toConfig(store: McpStore, scope: string, row: ServerRow, redirectUri: string): Record<string, unknown> | undefined {
  const headers = store.resolveHeaders(scope, row.url, row.headers)
  if (!headers) return undefined
  return {
    type: "remote",
    url: row.url,
    ...(Object.keys(headers).length ? { headers } : {}),
    // OAuth servers sign in through opencode's MCP OAuth flow with the Worker's Access-protected callback.
    oauth: row.oauth ? { redirect_uri: redirectUri } : false,
    codemode: true,
    // Mcp.TimeoutConfig (ms). A bare number fails the plugin editor's schema decode.
    timeout: { startup: 30000, catalog: 30000, execution: 120000 },
  }
}

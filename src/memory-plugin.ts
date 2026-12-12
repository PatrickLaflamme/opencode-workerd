import { Plugin } from "@opencode/plugin"

// Recall-style proactive memory, per project.
//
// Read: the `prompt` session hook runs before each user message is admitted (core SessionPrompt.prepare). It embeds the
// message with Workers AI, queries Vectorize filtered to the session's project, and, on hits, admits a synthetic message
// (`session.synthetic`, resume: false) just ahead of the user message, so the model sees it this turn and it is stored in
// the transcript (the closest 2.5.1 equivalent of the recall pass's synthetic recall tool call/result). Hard budget 750 ms: a
// timeout, an error or a missing binding injects nothing and the turn goes on. Notes the dream pass suppressed (low
// confidence) are skipped. Hits bump retrievalCount in the ledger after the hook returns.
// Write, after every reply: the `experimental.idle` session hook (core runs it when a Session finishes model work with no
// pending input, just before it goes idle; not after interrupts, failures or manual compactions). In the background it
// reads the latest exchange through session.context and makes one cheap model call for durable notes (all may be empty).
// Write, at compaction: the `compaction` hook sees the messages being summarized away; same extraction, but the episode
// falls back to the transcript tail (the recall pass's behavior). It never sets a compaction result.
// Dedupe: every new note is compared with the project's notes of the same kind (Vectorize topK 3, plus an in-memory
// cache of this object's recent writes because Vectorize takes ~3 min to index). Cosine >= DEDUPE_SCORE updates the
// existing note in place (newest text wins, the old text goes to `supersedes`) instead of inserting.
// Ledger: per-note bookkeeping (retrievalCount, lastRetrieved, lastTested, nextTestAt, confidence, passStreak,
// provenance, createdAt) lives in table memory_note of this Durable Object's SQLite storage; Vectorize has no list
// call on the binding, so the ledger is also how the nightly dream pass (./dream.ts) finds notes.
// On demand: a `recall` tool (Code Mode puts it behind `execute` like every other tool).

export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5"
const EMBED_INPUT_CHARS = 1500
export const NOTE_CHARS = 240
const HIT_CAP = 4
const RECALL_BUDGET_MS = 750
// bge-base cosine: unrelated prompts scored <= 0.45 and related ones 0.53-0.78 against test notes (2026-12-10).
const MIN_SCORE = 0.5
// Same-kind notes at or above this cosine are treated as one note (update in place).
export const DEDUPE_SCORE = 0.9
export const KINDS = ["episode", "pattern", "relationship"] as const
export type Kind = (typeof KINDS)[number]
export const EXTRACT_MODEL = { providerID: "isoquant", id: "deepseek-v4.1-flash-1017-fast" }
const MARKER = "[Recalled memory"
const PROJECT_DIRECTORY = /^\/projects\/([a-z0-9][a-z0-9-]{0,47})(?:\/.*)?$/
export const PROVENANCES = ["user", "tool", "inferred"] as const
export type Provenance = (typeof PROVENANCES)[number]
export const CONFIDENCE_FLOOR = 0.3
const INITIAL_CONFIDENCE: Record<Provenance, number> = { user: 0.7, tool: 0.7, inferred: 0.5 }

export interface MemoryEnv {
  AI?: Ai
  MEMORY?: VectorizeIndex
}
interface Host {
  waitUntil?(promise: Promise<unknown>): void
  storage?: DurableObjectStorage
}
type Hit = { id: string; kind: Kind; text: string; score: number; createdAt?: string; sessionId?: string }
export type NoteMetadata = {
  kind: Kind
  project: string
  sessionId: string
  text: string
  createdAt: string
  updatedAt?: string
  provenance: string
  confidence?: number
  suppressed?: boolean
  supersedes?: string // JSON array of earlier texts (newest first), never recalled
  reason?: string
  [key: string]: unknown
}

export const projectOf = (directory: unknown): string =>
  (typeof directory === "string" ? PROJECT_DIRECTORY.exec(directory)?.[1] : undefined) ?? "default"

export const clipTail = (text: string, max: number) => {
  const t = text.trim()
  return t.length <= max ? t : t.slice(t.length - max)
}
export const clipHead = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max))

export function withinBudget<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("recall budget")), ms)
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    )
  })
}

export async function embed(ai: Ai, texts: string[]): Promise<number[][]> {
  const raw = (await ai.run(EMBEDDING_MODEL as never, { text: texts.map((t) => clipTail(t, EMBED_INPUT_CHARS)), pooling: "cls" } as never)) as { data?: number[][] }
  if (!Array.isArray(raw?.data) || raw.data.length !== texts.length) throw new Error("Workers AI returned the wrong number of embeddings.")
  return raw.data
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

export const mergeProvenance = (...values: Array<string | undefined>): string => {
  const set = new Set<string>()
  for (const v of values) for (const p of (v ?? "").split("+")) if (PROVENANCES.includes(p as Provenance)) set.add(p)
  return PROVENANCES.filter((p) => set.has(p)).join("+") || "inferred"
}
const initialConfidence = (provenance: string) => Math.max(...provenance.split("+").map((p) => INITIAL_CONFIDENCE[p as Provenance] ?? 0.5))

export const supersedesOf = (md: { supersedes?: unknown }): string[] => {
  try {
    const v = typeof md.supersedes === "string" ? JSON.parse(md.supersedes) : []
    return Array.isArray(v) ? v.filter((s) => typeof s === "string") : []
  } catch {
    return []
  }
}
export const withSupersedes = (older: string[], ...texts: string[]) => JSON.stringify([...texts, ...older].map((t) => clipHead(t, NOTE_CHARS)).slice(0, 4))

// ---------------------------------------------------------------------------------------------------------------------
// Ledger (Durable Object SQLite). Created lazily: opencode's first-boot migration refuses a non-empty database.

export type LedgerRow = {
  id: string
  project: string
  kind: Kind
  created_at: number
  updated_at: number
  retrieval_count: number
  last_retrieved: number | null
  last_tested: number | null
  next_test_at: number | null
  confidence: number
  pass_streak: number
  provenance: string
  suppressed: number
  last_touched: number | null
  touch_count: number
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",")

export class Ledger {
  private ready = false
  constructor(private readonly sql: SqlStorage) {}

  private ensure() {
    if (this.ready) return
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS memory_note (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        retrieval_count INTEGER NOT NULL DEFAULT 0, last_retrieved INTEGER, last_tested INTEGER, next_test_at INTEGER,
        confidence REAL NOT NULL DEFAULT 0.5, pass_streak INTEGER NOT NULL DEFAULT 0, provenance TEXT NOT NULL DEFAULT 'inferred',
        suppressed INTEGER NOT NULL DEFAULT 0, last_touched INTEGER, touch_count INTEGER NOT NULL DEFAULT 0)`,
    )
    this.sql.exec("CREATE INDEX IF NOT EXISTS memory_note_project ON memory_note (project)")
    this.ready = true
  }

  count(): number {
    this.ensure()
    return (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM memory_note").toArray()[0]?.n ?? 0) as number
  }

  projects(): Array<{ project: string; n: number }> {
    this.ensure()
    return this.sql.exec<{ project: string; n: number }>("SELECT project, count(*) AS n FROM memory_note GROUP BY project ORDER BY project").toArray()
  }

  rows(project: string): LedgerRow[] {
    this.ensure()
    return this.sql.exec<LedgerRow>("SELECT * FROM memory_note WHERE project = ?", project).toArray() as unknown as LedgerRow[]
  }

  get(id: string): LedgerRow | undefined {
    this.ensure()
    return this.sql.exec<LedgerRow>("SELECT * FROM memory_note WHERE id = ?", id).toArray()[0] as unknown as LedgerRow | undefined
  }

  insert(row: { id: string; project: string; kind: Kind; createdAt: number; provenance: string; confidence?: number }) {
    this.ensure()
    this.sql.exec(
      "INSERT INTO memory_note (id, project, kind, created_at, updated_at, confidence, provenance) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      row.id,
      row.project,
      row.kind,
      row.createdAt,
      Date.now(),
      row.confidence ?? initialConfidence(row.provenance),
      row.provenance,
    )
  }

  /** A restated note: newest text wins; provenance is merged; a user restatement lifts suppression. */
  restated(id: string, row: { project: string; kind: Kind; createdAt: number; provenance: string }) {
    this.ensure()
    if (!this.get(id)) return this.insert({ id, ...row })
    this.sql.exec(
      "UPDATE memory_note SET updated_at = ?, provenance = ?, confidence = max(confidence, ?), suppressed = CASE WHEN ? THEN 0 ELSE suppressed END WHERE id = ?",
      Date.now(),
      row.provenance,
      initialConfidence(row.provenance),
      row.provenance.includes("user") ? 1 : 0,
      id,
    )
  }

  update(id: string, fields: Partial<Omit<LedgerRow, "id">>) {
    this.ensure()
    const keys = Object.keys(fields).filter((k) => (fields as Record<string, unknown>)[k] !== undefined)
    if (!keys.length) return
    this.sql.exec(`UPDATE memory_note SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...keys.map((k) => (fields as Record<string, unknown>)[k] as never), id)
  }

  remove(ids: string[]) {
    this.ensure()
    if (ids.length) this.sql.exec(`DELETE FROM memory_note WHERE id IN (${placeholders(ids.length)})`, ...ids)
  }

  suppressedAmong(ids: string[]): Set<string> {
    if (!ids.length) return new Set()
    this.ensure()
    return new Set(this.sql.exec<{ id: string }>(`SELECT id FROM memory_note WHERE suppressed = 1 AND id IN (${placeholders(ids.length)})`, ...ids).toArray().map((r) => r.id as string))
  }

  retrieved(ids: string[], at = Date.now()) {
    if (!ids.length) return
    this.ensure()
    this.sql.exec(`UPDATE memory_note SET retrieval_count = retrieval_count + 1, last_retrieved = ? WHERE id IN (${placeholders(ids.length)})`, at, ...ids)
  }

  touched(ids: string[], at = Date.now()) {
    if (!ids.length) return
    this.ensure()
    this.sql.exec(`UPDATE memory_note SET touch_count = touch_count + 1, last_touched = ? WHERE id IN (${placeholders(ids.length)})`, at, ...ids)
  }
}

// What ./dream.ts and the admin route need from the live plugin (set in setup; one OpenCodeDO per Worker).
export const runtime: { store?: Required<MemoryEnv>; ledger?: Ledger; generate?: (prompt: string) => Promise<string> } = {}

// ---------------------------------------------------------------------------------------------------------------------
// Read

export type Timing = { embedMs?: number; queryMs?: number }

// One embedding of the message and one project-filtered query (topK 20), grouped to at most HIT_CAP per kind. The recall pass runs
// three prefixed queries; one round trip each keeps this inside the 750 ms budget.
async function search(env: Required<MemoryEnv>, project: string, text: string, kinds: readonly Kind[] = KINDS, timing: Timing = {}, ledger?: Ledger): Promise<Hit[]> {
  let t = Date.now()
  const [vector] = await embed(env.AI, [text])
  timing.embedMs = Date.now() - t
  t = Date.now()
  const filter: VectorizeVectorMetadataFilter = kinds.length === 1 ? { project, kind: kinds[0] } : { project }
  const result = await env.MEMORY.query(vector, { topK: 20, returnMetadata: "all", filter })
  timing.queryMs = Date.now() - t
  let suppressed = new Set<string>()
  try {
    suppressed = ledger?.suppressedAmong(result.matches.map((m) => m.id)) ?? suppressed
  } catch {}
  const hits: Hit[] = []
  const perKind: Record<string, number> = {}
  for (const m of result.matches) {
    const md = (m.metadata ?? {}) as Record<string, unknown>
    const kind = md.kind as Kind
    if (m.score < MIN_SCORE || md.project !== project || typeof md.text !== "string" || !kinds.includes(kind)) continue
    if (md.suppressed === true || suppressed.has(m.id)) continue
    if ((perKind[kind] = (perKind[kind] ?? 0) + 1) > HIT_CAP) continue
    hits.push({ id: m.id, kind, text: md.text, score: m.score, createdAt: md.createdAt as string | undefined, sessionId: md.sessionId as string | undefined })
  }
  return hits
}

function render(project: string, hits: Hit[]): string | undefined {
  if (hits.length === 0) return undefined
  const block = (title: string, kind: Kind) => {
    const rows = hits.filter((h) => h.kind === kind).slice(0, HIT_CAP)
    return rows.length ? `${title}:\n${rows.map((h) => `- ${h.text}${h.createdAt ? ` (${h.createdAt.slice(0, 10)})` : ""}`).join("\n")}` : ""
  }
  return [
    `${MARKER}: notes from earlier opencode sessions in project "${project}". They may be stale or wrong. The current files, tool results and the user's words win over these notes.]`,
    block("Episodes", "episode"),
    block("Patterns", "pattern"),
    block("Relationships", "relationship"),
  ]
    .filter(Boolean)
    .join("\n\n")
}

// ---------------------------------------------------------------------------------------------------------------------
// Write

function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .filter((p) => p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => (p as { text: string }).text)
    .join("\n")
    .trim()
}

// User and assistant text only; tool output, system text and earlier recalled-memory notes stay out.
export function transcriptOf(messages: ReadonlyArray<{ role: string; content: unknown }>): string {
  const lines: string[] = []
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue
    const text = textOf(m.content)
      .split(/\n(?=\[Synthetic context\]: )/)
      .filter((chunk) => !chunk.includes(MARKER))
      .join("\n")
      .trim()
    if (text && !text.startsWith(MARKER)) lines.push(`${m.role === "user" ? "User" : "Assistant"}: ${text}`)
  }
  return lines.join("\n")
}

// session.context messages (SessionMessageInfo): user `text`, assistant `content[]`; synthetic/system/shell/etc skipped.
type ContextMessage = { id?: string; type?: string; text?: unknown; content?: unknown }
export function latestExchange(messages: ReadonlyArray<ContextMessage>): { assistantId: string; earlier: string; exchange: string } | undefined {
  const flat = messages
    .filter((m) => m.type === "user" || m.type === "assistant")
    .map((m) => ({ id: String(m.id ?? ""), role: m.type as string, content: m.type === "user" ? m.text : m.content }))
  let lastUser = -1
  for (let i = flat.length - 1; i >= 0; i--) if (flat[i].role === "user") { lastUser = i; break }
  if (lastUser < 0) return undefined
  const turn = flat.slice(lastUser)
  const replies = turn.filter((m) => m.role === "assistant" && textOf(m.content))
  if (!replies.length) return undefined
  const exchange = clipTail(transcriptOf(turn), 4000)
  if (!exchange.includes("Assistant:")) return undefined
  return { assistantId: replies[replies.length - 1].id, earlier: clipTail(transcriptOf(flat.slice(0, lastUser)), 1500), exchange }
}

const EXTRACT_RULES =
  'Reply with JSON only: {"episode":"","pattern":"","relationship":"","sources":{"episode":"","pattern":"","relationship":""}}. ' +
  "episode is one or two sentences (max 240 characters) on what was done or decided and why. pattern is one short sentence of what keeps happening, or \"\". " +
  'relationship is one short sentence of who or what is connected (people, repos, services, files), or "". ' +
  'sources gives, for each non-empty note, "user" if the user stated it, "tool" if it came from a tool result, file or data, or "inferred" if you concluded it. ' +
  "Never include secrets, tokens or keys. Do not copy the transcript."

export const replyPrompt = (earlier: string, exchange: string) =>
  EXTRACT_RULES +
  ' Only write notes for durable facts that are NEW in the latest exchange and worth remembering in later sessions of this project (decisions, preferences, names, settings, outcomes). Earlier context is only there to resolve references: never restate a fact that already appeared earlier. Use "" for a note with nothing durable; all "" is right for thanks, small talk, greetings or tests with no lasting fact.' +
  (earlier ? `\n\nEarlier in the session (context only):\n${earlier}` : "") +
  `\n\nLatest exchange:\n${exchange}`

const compactionPrompt = (transcript: string) => EXTRACT_RULES + "\n\nTranscript:\n" + transcript

type Extracted = Partial<Record<Kind, { text: string; provenance: Provenance }>>
export function readNotes(text: string): Extracted {
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return {}
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>
    const sources = (parsed.sources && typeof parsed.sources === "object" ? parsed.sources : {}) as Record<string, unknown>
    const out: Extracted = {}
    for (const k of KINDS) {
      const v = parsed[k]
      if (typeof v !== "string" || !v.trim()) continue
      const p = sources[k]
      out[k] = { text: clipHead(v.trim(), NOTE_CHARS), provenance: PROVENANCES.includes(p as Provenance) ? (p as Provenance) : "inferred" }
    }
    return out
  } catch {
    return {}
  }
}

async function vectorId(kind: Kind, project: string, sessionId: string, text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${kind}\n${project}\n${sessionId}\n${text}`))
  return `${kind.slice(0, 3)}-${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}`
}

export interface NoteInput {
  kind: Kind
  text: string
  provenance: string
  createdAt?: string
  confidence?: number
}

// Recent writes by this object, for dedupe before Vectorize has indexed them (~3 min). Per project, newest last.
const recent = new Map<string, Array<{ id: string; values: number[]; metadata: NoteMetadata }>>()
const remember = (project: string, entry: { id: string; values: number[]; metadata: NoteMetadata }) => {
  const list = (recent.get(project) ?? []).filter((e) => e.id !== entry.id)
  list.push(entry)
  recent.set(project, list.slice(-50))
}
export const forgetRecent = (project: string, ids?: string[]) => {
  if (!ids) return void recent.delete(project)
  recent.set(project, (recent.get(project) ?? []).filter((e) => !ids.includes(e.id)))
}
export const rememberRecent = remember

export async function storeNotes(
  store: Required<MemoryEnv>,
  ledger: Ledger | undefined,
  project: string,
  sessionId: string,
  notes: NoteInput[],
  options: { dedupe?: boolean } = {},
): Promise<{ inserted: string[]; updated: string[] }> {
  const out = { inserted: [] as string[], updated: [] as string[] }
  if (notes.length === 0) return out
  const vectors = await embed(store.AI, notes.map((n) => n.text))
  const upserts: VectorizeVector[] = []
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i]
    const now = new Date().toISOString()
    let best: { id: string; score: number; metadata: NoteMetadata } | undefined
    if (options.dedupe !== false) {
      for (const e of recent.get(project) ?? []) {
        if (e.metadata.kind !== n.kind) continue
        const score = cosine(vectors[i], e.values)
        if (!best || score > best.score) best = { id: e.id, score, metadata: e.metadata }
      }
      try {
        const result = await store.MEMORY.query(vectors[i], { topK: 3, returnMetadata: "all", filter: { project, kind: n.kind } })
        for (const m of result.matches) {
          const md = m.metadata as NoteMetadata | undefined
          if (!md || md.project !== project || md.kind !== n.kind || typeof md.text !== "string") continue
          // The local cache has the newest metadata for anything written here recently.
          if (best?.id === m.id) continue
          if (!best || m.score > best.score) best = { id: m.id, score: m.score, metadata: md }
        }
      } catch (e) {
        console.log(JSON.stringify({ memory: "dedupe", outcome: "query error", error: String((e as Error)?.message ?? e).slice(0, 160) }))
      }
    }
    if (best && best.score >= DEDUPE_SCORE) {
      const old = best.metadata
      const provenance = mergeProvenance(old.provenance, n.provenance)
      const metadata: NoteMetadata = {
        ...old,
        text: n.text,
        updatedAt: now,
        provenance,
        lastSessionId: sessionId,
        ...(old.text !== n.text ? { supersedes: withSupersedes(supersedesOf(old), old.text) } : {}),
        ...(n.provenance.includes("user") ? { suppressed: false } : {}),
      }
      upserts.push({ id: best.id, values: vectors[i], metadata: metadata as never })
      remember(project, { id: best.id, values: vectors[i], metadata })
      try {
        ledger?.restated(best.id, { project, kind: n.kind, createdAt: Date.parse(old.createdAt) || Date.now(), provenance })
      } catch {}
      out.updated.push(best.id)
      console.log(JSON.stringify({ memory: "dedupe", outcome: "updated", kind: n.kind, score: Number(best.score.toFixed(3)) }))
      continue
    }
    const createdAt = n.createdAt ?? now
    const provenance = mergeProvenance(n.provenance)
    const confidence = n.confidence ?? initialConfidence(provenance)
    const id = await vectorId(n.kind, project, sessionId, n.text)
    const metadata: NoteMetadata = { kind: n.kind, project, sessionId, text: n.text, createdAt, provenance, confidence }
    upserts.push({ id, values: vectors[i], metadata: metadata as never })
    remember(project, { id, values: vectors[i], metadata })
    try {
      ledger?.insert({ id, project, kind: n.kind, createdAt: Date.parse(createdAt) || Date.now(), provenance, confidence })
    } catch {}
    out.inserted.push(id)
  }
  if (upserts.length) await store.MEMORY.upsert(upserts)
  return out
}

// ---------------------------------------------------------------------------------------------------------------------

export function memoryPlugin(env: MemoryEnv, state: Host) {
  const ready = (): Required<MemoryEnv> | undefined => (env.AI && env.MEMORY ? (env as Required<MemoryEnv>) : undefined)
  let ledger: Ledger | undefined
  try {
    ledger = state.storage?.sql ? new Ledger(state.storage.sql) : undefined
  } catch {}
  const background = (work: Promise<unknown>, what = "write") => {
    const p = work.catch((e) => console.log(JSON.stringify({ memory: what, outcome: "error", error: String((e as Error)?.message ?? e).slice(0, 200) })))
    try {
      state.waitUntil?.(p)
    } catch {}
  }

  return Plugin.define({
    id: "proactive-memory",
    async setup(ctx) {
      const generate = async (prompt: string) => ((await ctx.experimental.generate.text({ model: EXTRACT_MODEL, prompt } as never)) as { text?: string })?.text ?? ""
      runtime.store = ready()
      runtime.ledger = ledger
      runtime.generate = generate
      // Warm the Workers AI connection once per object start, so the first turn's lookup is not the cold one.
      if (ready()) {
        const t = Date.now()
        background(embed(env.AI!, ["warm up"]).then(() => console.log(JSON.stringify({ memory: "warm", ms: Date.now() - t }))))
      }
      const projects = new Map<string, { project: string; child: boolean }>()
      const sessionInfo = async (sessionID: string) => {
        const known = projects.get(sessionID)
        if (known) return known
        const s = (await ctx.session.get({ sessionID } as never)) as { parentID?: string; location?: { directory?: string } }
        const info = { project: projectOf(s.location?.directory), child: s.parentID !== undefined }
        if (projects.size > 500) projects.clear()
        projects.set(sessionID, info)
        return info
      }

      // Read side.
      await ctx.session.hook("prompt", async (event) => {
        const text = event.prompt.text?.trim()
        if (!text) return
        const started = Date.now()
        let project = "?"
        let hits: Hit[] = []
        let outcome = "ok"
        const timing: Timing & { sessionMs?: number } = {}
        try {
          const store = ready()
          if (!store) throw new Error("memory bindings missing")
          const work = (async () => {
            const info = await sessionInfo(event.sessionID)
            timing.sessionMs = Date.now() - started
            project = info.project
            if (info.child) return []
            return search(store, info.project, text, KINDS, timing, ledger)
          })()
          // A lookup that misses the budget is dropped for this turn; log when it lands, for tuning.
          work.then(
            () => Date.now() - started > RECALL_BUDGET_MS && console.log(JSON.stringify({ memory: "recall-late", project, ...timing, doneMs: Date.now() - started })),
            () => {},
          )
          hits = await withinBudget(work, RECALL_BUDGET_MS)
        } catch (e) {
          outcome = String((e as Error)?.message ?? e).slice(0, 160)
          hits = []
        }
        const lookupMs = Date.now() - started
        const note = render(project, hits)
        if (note) {
          try {
            await ctx.session.synthetic({
              sessionID: event.sessionID,
              text: note,
              description: "Recalled memory",
              metadata: { source: "proactive-memory", project, hits: hits.length },
              delivery: event.delivery,
              resume: false,
            } as never)
          } catch (e) {
            outcome = `inject failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`
          }
          // retrievalCount / lastRetrieved, after the hook returns (one local SQLite UPDATE for all hits).
          const ids = hits.map((h) => h.id)
          background(Promise.resolve().then(() => ledger?.retrieved(ids)), "retrieved")
        }
        console.log(JSON.stringify({ memory: "recall", project, outcome, hits: hits.length, injected: !!note && !outcome.startsWith("inject"), lookupMs, ...timing, totalMs: Date.now() - started }))
      })

      // Write side, after every reply.
      const processed = new Map<string, string>() // sessionID -> last assistant message ID already extracted
      await ctx.session.hook("experimental.idle", (event) => {
        const store = ready()
        if (!store) return
        const sessionID = event.sessionID
        background(
          (async () => {
            const started = Date.now()
            const info = await sessionInfo(sessionID)
            if (info.child) return
            const messages = (await ctx.session.context({ sessionID } as never)) as unknown as ContextMessage[]
            const turn = latestExchange(Array.isArray(messages) ? messages : [])
            if (!turn || processed.get(sessionID) === turn.assistantId) return
            if (processed.size > 500) processed.clear()
            processed.set(sessionID, turn.assistantId)
            const notes = readNotes(await generate(replyPrompt(turn.earlier, turn.exchange)))
            const rows = KINDS.flatMap((kind) => (notes[kind] ? [{ kind, text: notes[kind]!.text, provenance: notes[kind]!.provenance }] : []))
            const result = await storeNotes(store, ledger, info.project, sessionID, rows)
            console.log(
              JSON.stringify({ memory: "write", trigger: "reply", project: info.project, outcome: "ok", inserted: result.inserted.length, updated: result.updated.length, kinds: rows.map((r) => r.kind), ms: Date.now() - started }),
            )
          })(),
          "reply-write",
        )
      })

      // Write side, at compaction.
      await ctx.session.hook("compaction", (event) => {
        const store = ready()
        if (!store) return
        const transcript = clipTail(transcriptOf(event.messages as never), 6000)
        if (!transcript) return
        const sessionID = event.sessionID
        background(
          (async () => {
            const info = await sessionInfo(sessionID)
            let notes: Extracted = {}
            try {
              notes = readNotes(await generate(compactionPrompt(transcript)))
            } catch (e) {
              console.log(JSON.stringify({ memory: "extract", outcome: "error", error: String((e as Error)?.message ?? e).slice(0, 160) }))
            }
            // As with recall: an extraction failure still keeps the episode (the tail of the dropped transcript).
            if (!notes.episode) notes.episode = { text: clipTail(transcript, EMBED_INPUT_CHARS), provenance: "inferred" }
            const rows = KINDS.flatMap((kind) => (notes[kind] ? [{ kind, text: notes[kind]!.text, provenance: notes[kind]!.provenance }] : []))
            const result = await storeNotes(store, ledger, info.project, sessionID, rows)
            console.log(JSON.stringify({ memory: "write", trigger: "compaction", project: info.project, outcome: "ok", inserted: result.inserted.length, updated: result.updated.length, kinds: rows.map((r) => r.kind) }))
          })(),
        )
      })

      // On demand.
      await ctx.tool.transform((tools) => {
        tools.add({
          name: "recall",
          description:
            "Search notes saved from earlier opencode sessions in this project (episodes, patterns, relationships). Notes may be stale; prefer current files and tool results.",
          input: {
            type: "object",
            properties: {
              query: { type: "string", description: "What to look for." },
              kind: { type: "string", enum: [...KINDS], description: "Limit to one kind of note." },
            },
            required: ["query"],
            additionalProperties: false,
          } as never,
          options: { codemode: false },
          execute: async (input, context) => {
            const args = (input ?? {}) as { query?: unknown; kind?: unknown }
            if (typeof args.query !== "string" || !args.query.trim()) throw new Error("query is required.")
            if (args.kind !== undefined && !KINDS.includes(args.kind as Kind)) throw new Error("kind must be episode, pattern or relationship.")
            const store = ready()
            if (!store) return { content: "No notes." }
            const info = await sessionInfo((context as { sessionID: string }).sessionID)
            try {
              const hits = await withinBudget(search(store, info.project, args.query, args.kind ? [args.kind as Kind] : KINDS, {}, ledger), 2000)
              if (hits.length) background(Promise.resolve().then(() => ledger?.retrieved(hits.map((h) => h.id))), "retrieved")
              return { content: render(info.project, hits) ?? "No notes." }
            } catch {
              return { content: "No notes." }
            }
          },
        })
      })
    },
  })
}

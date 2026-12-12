// Nightly "dreaming": recall-and-correct memory maintenance (Mind Lab's suggestion), run inside OpenCodeDO.
//
// Per project, sample up to SAMPLE notes that are due (spaced re-tests: 1d, 3d, 7d, 21d, 60d after consecutive passes),
// prioritizing notes retrieved often, older notes and low-confidence notes. For each sampled note:
//   1. a cheap model writes a question the note should answer (one batched call per project),
//   2. the question is answered WITHOUT the note, from its vector neighbors only (the note itself excluded),
//   3. a judge compares the note, the answer and the neighbors: pass | stale | duplicate | unsupported.
// pass: confidence up, streak up, next test later. stale: the outdated note (the sampled one or a neighbor) is rewritten
// in place with the corrected fact and a short reason; the old text moves to `supersedes`, which is never recalled.
// duplicate: merged into one note (keeps the most-retrieved/oldest ID, sums retrievals, merges provenance); the other is
// deleted. unsupported: confidence down; below CONFIDENCE_FLOOR the note is suppressed (not recalled, not deleted).
// Retrieval-induced forgetting caution: a few unsampled neighbors of each tested note get a "touch" (last_touched,
// touch_count) and are never downgraded for not being tested. Isolated notes (no neighbors) are not model-tested.
// The run writes a report to the Worker logs and to R2 `dreams/<YYYY-MM-DD>.json` (America/New_York date; one array of
// runs per day). An empty ledger is a no-op with no model, Vectorize or R2 calls.
import {
  CONFIDENCE_FLOOR,
  NOTE_CHARS,
  clipHead,
  embed,
  forgetRecent,
  mergeProvenance,
  supersedesOf,
  withSupersedes,
  type LedgerRow,
  type MemoryEnv,
  type NoteMetadata,
  runtime,
  storeNotes,
  KINDS,
  PROVENANCES,
  type Kind,
  Ledger,
  EXTRACT_MODEL,
} from "./memory-plugin"

const SAMPLE = 30
const NEIGHBORS = 5
const NEIGHBOR_MIN = 0.5
const TOUCH_PER_NOTE = 2
const TOUCH_CAP = 10
const MAX_MODEL_CALLS = 150 // hard cap per run across all projects
const DAY = 86_400_000
const INTERVALS_DAYS = [1, 3, 7, 21, 60]

export interface DreamDeps {
  store: Required<MemoryEnv>
  ledger: Ledger
  generate: (prompt: string) => Promise<string>
  bucket?: R2Bucket
}
export interface DreamOptions {
  trigger: "cron" | "manual"
  project?: string
  force?: boolean // test every note regardless of nextTestAt
  now?: number
}

type Outcome = "pass" | "stale" | "duplicate" | "unsupported" | "isolated" | "error" | "skipped"
type NoteResult = { id: string; outcome: Outcome; target?: string; reason?: string }
type Counts = Record<"notes" | "due" | "sampled" | "tested" | "passed" | "rewritten" | "merged" | "downgraded" | "suppressed" | "isolated" | "touched" | "errors" | "orphans", number>
const zero = (): Counts => ({ notes: 0, due: 0, sampled: 0, tested: 0, passed: 0, rewritten: 0, merged: 0, downgraded: 0, suppressed: 0, isolated: 0, touched: 0, errors: 0, orphans: 0 })

export interface DreamReport {
  date: string
  trigger: string
  startedAt: string
  ms: number
  noop: boolean
  totals: Counts
  modelCalls: number
  embedCalls: number
  vectorizeQueries: number
  projects: Record<string, { counts: Counts; results: NoteResult[] }>
  r2Key?: string
}

const etDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms)
const intervalMs = (streak: number) => INTERVALS_DAYS[Math.min(Math.max(streak, 1), INTERVALS_DAYS.length) - 1] * DAY
const day = (iso: unknown) => (typeof iso === "string" ? iso.slice(0, 10) : "?")

function json<T>(text: string): T | undefined {
  // Objects first: a reply that cites "[1]" before its JSON object must not be parsed from the bracket.
  for (const re of [/\{[\s\S]*\}/, /\[[\s\S]*\]/]) {
    const m = text.match(re)
    if (!m) continue
    try {
      return JSON.parse(m[0]) as T
    } catch {}
  }
  return undefined
}

export function priority(row: LedgerRow, now: number): number {
  const ageDays = Math.max(0, (now - row.created_at) / DAY)
  return Math.log1p(row.retrieval_count) + 0.5 * Math.log1p(ageDays) + 2 * (1 - row.confidence) + Math.random() * 0.1
}

export async function dream(deps: DreamDeps, options: DreamOptions): Promise<DreamReport> {
  const now = options.now ?? Date.now()
  const report: DreamReport = {
    date: etDate(now),
    trigger: options.trigger,
    startedAt: new Date(now).toISOString(),
    ms: 0,
    noop: false,
    totals: zero(),
    modelCalls: 0,
    embedCalls: 0,
    vectorizeQueries: 0,
    projects: {},
  }
  const { store, ledger } = deps
  const ask = async (prompt: string) => {
    if (report.modelCalls >= MAX_MODEL_CALLS) throw new Error("model call cap reached")
    report.modelCalls++
    return deps.generate(prompt)
  }

  const projects = ledger.projects().filter((p) => !options.project || p.project === options.project)
  if (projects.length === 0) {
    report.noop = true
    report.ms = Date.now() - now
    console.log(JSON.stringify({ memory: "dream", ...summary(report) }))
    return report
  }

  for (const { project } of projects) {
    const counts = zero()
    const results: NoteResult[] = []
    report.projects[project] = { counts, results }
    const rows = ledger.rows(project)
    counts.notes = rows.length
    const due = rows.filter((r) => options.force || r.next_test_at === null || r.next_test_at <= now)
    counts.due = due.length
    const sample = due.sort((a, b) => priority(b, now) - priority(a, now)).slice(0, SAMPLE)
    counts.sampled = sample.length
    if (!sample.length) continue
    const sampled = new Set(sample.map((r) => r.id))

    // Full vectors + metadata for the sample.
    const vectors = new Map<string, VectorizeVector>()
    for (let i = 0; i < sample.length; i += 20) {
      for (const v of await store.MEMORY.getByIds(sample.slice(i, i + 20).map((r) => r.id))) vectors.set(v.id, v)
    }
    const orphans = sample.filter((r) => !vectors.has(r.id)).map((r) => r.id)
    if (orphans.length) {
      ledger.remove(orphans)
      counts.orphans = orphans.length
    }
    const live = sample.filter((r) => vectors.has(r.id))
    if (!live.length) continue

    // 1. Questions, one batched call.
    let questions: string[] = []
    try {
      const reply = await ask(
        'For each numbered memory note, write one short question that the note answers (do not include the answer in the question). Reply with JSON only: {"questions":["...", ...]} in the same order.\n\n' +
          live.map((r, i) => `${i + 1}. ${(vectors.get(r.id)!.metadata as NoteMetadata).text}`).join("\n"),
      )
      questions = json<{ questions?: string[] }>(reply)?.questions ?? []
    } catch (e) {
      console.log(JSON.stringify({ memory: "dream", project, outcome: "questions error", error: String((e as Error)?.message ?? e).slice(0, 160) }))
    }

    const gone = new Set<string>() // deleted this run
    const changed = new Set<string>() // rewritten or merged this run: not re-tested from the stale snapshot
    let touchedTotal = 0
    for (let i = 0; i < live.length; i++) {
      const row = ledger.get(live[i].id)
      const vec = vectors.get(live[i].id)!
      const md = vec.metadata as NoteMetadata
      if (!row || gone.has(row.id) || changed.has(row.id)) {
        results.push({ id: live[i].id, outcome: "skipped" })
        continue
      }
      const question = typeof questions[i] === "string" && questions[i].trim() ? questions[i].trim() : undefined
      try {
        // Neighbors: related memories excluding this note (and anything removed or suppressed).
        report.vectorizeQueries++
        const found = await store.MEMORY.query(vec.values as number[], { topK: NEIGHBORS + 3, returnMetadata: "all", returnValues: true, filter: { project } })
        const suppressed = ledger.suppressedAmong(found.matches.map((m) => m.id))
        const neighbors = found.matches
          .filter((m) => m.id !== row.id && !gone.has(m.id) && !changed.has(m.id) && m.score >= NEIGHBOR_MIN && !suppressed.has(m.id) && (m.metadata as NoteMetadata | undefined)?.suppressed !== true && typeof (m.metadata as NoteMetadata | undefined)?.text === "string")
          .slice(0, NEIGHBORS)

        // Touch a few unsampled neighbors (rehearsal without testing; never a downgrade).
        const touch = neighbors.filter((m) => !sampled.has(m.id)).slice(0, TOUCH_PER_NOTE).map((m) => m.id).slice(0, Math.max(0, TOUCH_CAP - touchedTotal))
        if (touch.length) {
          ledger.touched(touch, now)
          touchedTotal += touch.length
        }

        if (!neighbors.length || !question) {
          // Nothing to rehearse against: keep the schedule (no confidence change) and re-check later.
          ledger.update(row.id, { last_tested: now, next_test_at: now + intervalMs(row.pass_streak || 1) })
          counts.isolated++
          results.push({ id: row.id, outcome: "isolated" })
          continue
        }
        const listed = neighbors.map((m, k) => {
          const n = m.metadata as NoteMetadata
          return `[${k + 1}] (${n.kind}, saved ${day(n.updatedAt ?? n.createdAt)}, source ${n.provenance ?? "inferred"}) ${n.text}`
        })

        // 2. Answer without the note.
        const answer = clipHead(
          (await ask(`Answer the question using ONLY the memories below. If they do not answer it, reply exactly UNKNOWN. One or two sentences.\n\nQuestion: ${question}\n\nMemories:\n${listed.join("\n")}`)).trim(),
          600,
        )

        // 3. Judge.
        const raw = await ask(
            "You maintain a memory store. Compare the NOTE with the related memories and with an answer that was written from the related memories only (without the NOTE).\n" +
              'Reply with JSON only: {"verdict":"pass|stale|duplicate|unsupported","target":0,"text":"","reason":""}.\n' +
              "- pass: the NOTE is consistent with the memories and not contradicted (an UNKNOWN answer is fine). target 0, text \"\".\n" +
              "- stale: two memories state conflicting facts and one is outdated (prefer the more recently saved one, and user-stated over inferred). target = number of the OUTDATED memory (0 = the NOTE). text = that memory rewritten with the corrected, current fact (max 240 characters).\n" +
              "- duplicate: the NOTE and memory [k] are about the same fact(s) with no conflict, even if worded differently or one adds a compatible detail. target = k. text = one merged note keeping every distinct fact (max 240 characters).\n" +
              "- unsupported: the NOTE is vague or speculative, or is contradicted with no clear newer fact. Missing support alone is not a reason (use pass). target 0.\n" +
              "reason: max 120 characters. Never include secrets.\n\n" +
              `NOTE [0] (${md.kind}, saved ${day(md.updatedAt ?? md.createdAt)}, source ${md.provenance ?? "inferred"}): ${md.text}\n\nRelated memories:\n${listed.join("\n")}\n\nQuestion: ${question}\nAnswer without the NOTE: ${answer}`,
        )
        const verdict = json<{ verdict?: string; target?: number | string; text?: string; reason?: string }>(raw)
        const kind = typeof verdict?.verdict === "string" ? verdict.verdict.trim().toLowerCase() : undefined
        const reason = clipHead(String(verdict?.reason ?? ""), 160)
        const target = Number.isInteger(Number(verdict?.target)) ? Number(verdict!.target) : 0
        const text = clipHead(String(verdict?.text ?? "").trim(), NOTE_CHARS)
        counts.tested++

        if (kind === "pass" || ((kind === "stale" || kind === "duplicate") && (!text || target < 0 || target > neighbors.length || (kind === "duplicate" && target === 0)))) {
          if (kind !== "pass") console.log(JSON.stringify({ memory: "dream", project, id: row.id, outcome: `bad ${kind} verdict treated as pass` }))
          const streak = row.pass_streak + 1
          ledger.update(row.id, { confidence: Math.min(1, row.confidence + 0.1), pass_streak: streak, last_tested: now, next_test_at: now + intervalMs(streak) })
          counts.passed++
          results.push({ id: row.id, outcome: "pass" })
        } else if (kind === "stale") {
          const t = target === 0 ? { id: row.id, values: vec.values as number[], md } : { id: neighbors[target - 1].id, values: neighbors[target - 1].values as number[], md: neighbors[target - 1].metadata as NoteMetadata }
          const [values] = await embed(store.AI, [text])
          report.embedCalls++
          const metadata: NoteMetadata = {
            ...t.md,
            text,
            updatedAt: new Date(now).toISOString(),
            supersedes: withSupersedes(supersedesOf(t.md), t.md.text),
            reason: reason || "corrected by a newer memory",
            provenance: mergeProvenance(t.md.provenance),
            confidence: 0.6,
          }
          await store.MEMORY.upsert([{ id: t.id, values, metadata: metadata as never }])
          forgetRecent(project, [t.id])
          changed.add(t.id)
          ledger.update(t.id, { confidence: 0.6, pass_streak: 0, last_tested: now, next_test_at: now + DAY, updated_at: now })
          if (t.id !== row.id) ledger.update(row.id, { last_tested: now, next_test_at: now + intervalMs(Math.max(1, row.pass_streak)) })
          counts.rewritten++
          results.push({ id: row.id, outcome: "stale", target: t.id, reason })
        } else if (kind === "duplicate") {
          const other = neighbors[target - 1]
          const otherRow = ledger.get(other.id)
          const otherMd = other.metadata as NoteMetadata
          // Keep the more-retrieved note, then the older one.
          const rowFirst = !otherRow || row.retrieval_count > otherRow.retrieval_count || (row.retrieval_count === otherRow.retrieval_count && row.created_at <= otherRow.created_at)
          const keep = rowFirst ? { id: row.id, md, ledger: row } : { id: other.id, md: otherMd, ledger: otherRow! }
          const drop = rowFirst ? { id: other.id, md: otherMd, ledger: otherRow } : { id: row.id, md, ledger: row }
          const [values] = await embed(store.AI, [text])
          report.embedCalls++
          const createdAt = [keep.md.createdAt, drop.md.createdAt].filter(Boolean).sort()[0] ?? keep.md.createdAt
          const metadata: NoteMetadata = {
            ...keep.md,
            text,
            createdAt,
            updatedAt: new Date(now).toISOString(),
            provenance: mergeProvenance(keep.md.provenance, drop.md.provenance),
            supersedes: withSupersedes([...supersedesOf(keep.md), ...supersedesOf(drop.md)], keep.md.text, drop.md.text),
            mergedFrom: drop.id,
            reason: reason || "merged duplicate",
          }
          await store.MEMORY.upsert([{ id: keep.id, values, metadata: metadata as never }])
          await store.MEMORY.deleteByIds([drop.id])
          forgetRecent(project, [keep.id, drop.id])
          ledger.update(keep.id, {
            retrieval_count: keep.ledger.retrieval_count + (drop.ledger?.retrieval_count ?? 0),
            confidence: Math.max(keep.ledger.confidence, drop.ledger?.confidence ?? 0),
            provenance: metadata.provenance,
            created_at: Math.min(keep.ledger.created_at, drop.ledger?.created_at ?? keep.ledger.created_at),
            last_tested: now,
            next_test_at: now + DAY,
            pass_streak: 0,
            updated_at: now,
          })
          ledger.remove([drop.id])
          gone.add(drop.id)
          changed.add(keep.id)
          counts.merged++
          results.push({ id: row.id, outcome: "duplicate", target: rowFirst ? drop.id : keep.id, reason })
        } else if (kind === "unsupported") {
          const confidence = Math.max(0, Math.round((row.confidence - 0.2) * 100) / 100)
          const suppress = confidence < CONFIDENCE_FLOOR
          ledger.update(row.id, { confidence, pass_streak: 0, last_tested: now, next_test_at: now + DAY, suppressed: suppress ? 1 : row.suppressed })
          if (suppress && !row.suppressed) {
            await store.MEMORY.upsert([{ id: row.id, values: vec.values as number[], metadata: { ...md, suppressed: true, confidence, reason: reason || "low confidence" } as never }])
            counts.suppressed++
          }
          counts.downgraded++
          results.push({ id: row.id, outcome: "unsupported", reason })
        } else {
          counts.errors++
          results.push({ id: row.id, outcome: "error", reason: `unreadable verdict: ${clipHead(raw.replace(/\s+/g, " "), 100)}` })
        }
      } catch (e) {
        counts.errors++
        results.push({ id: row.id, outcome: "error", reason: String((e as Error)?.message ?? e).slice(0, 120) })
        if (String((e as Error)?.message).includes("cap reached")) break
      }
    }
    counts.touched = touchedTotal
  }

  for (const { counts } of Object.values(report.projects)) for (const k of Object.keys(counts) as Array<keyof Counts>) report.totals[k] += counts[k]
  report.ms = Date.now() - now
  if (deps.bucket && (report.totals.sampled > 0 || options.trigger === "manual")) {
    const key = `dreams/${report.date}.json`
    report.r2Key = key
    try {
      const prior = await deps.bucket.get(key)
      const runs = prior ? runsOf(await prior.text()) : []
      runs.push(report)
      await deps.bucket.put(key, JSON.stringify(runs, null, 2), { httpMetadata: { contentType: "application/json" } })
    } catch (e) {
      report.r2Key = undefined
      console.log(JSON.stringify({ memory: "dream", outcome: "r2 error", error: String((e as Error)?.message ?? e).slice(0, 160) }))
    }
  }
  console.log(JSON.stringify({ memory: "dream", ...summary(report) }))
  return report
}

// The day's file is a JSON array of runs (a lone object from an older write is kept as the first run).
function runsOf(text: string): DreamReport[] {
  try {
    const v = JSON.parse(text) as unknown
    return Array.isArray(v) ? (v as DreamReport[]) : v && typeof v === "object" ? [v as DreamReport] : []
  } catch {
    return []
  }
}

const summary = (r: DreamReport) => ({
  date: r.date,
  trigger: r.trigger,
  noop: r.noop,
  ms: r.ms,
  projects: Object.keys(r.projects).length,
  ...r.totals,
  modelCalls: r.modelCalls,
  embedCalls: r.embedCalls,
  vectorizeQueries: r.vectorizeQueries,
  r2Key: r.r2Key,
})

// ---------------------------------------------------------------------------------------------------------------------
// Admin (POST /admin/memory, behind the Worker's Access check; runs in OpenCodeDO). Testing and maintenance only.

const PROJECT = /^[a-z0-9][a-z0-9-]{0,47}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

export interface DreamHost {
  AI?: Ai
  MEMORY?: VectorizeIndex
  DREAMS?: R2Bucket
  ISOQUANT_API_KEY?: string
}

// The same model and provider settings as the opencode config (index.ts), called directly: plugin setup runs per loaded
// location, so a cron-woken object has no plugin context to borrow. It is a reasoning model: reasoning tokens count
// against max_tokens (400 left judge replies empty), so low effort plus room for the JSON.
export function isoquantGenerate(apiKey: string): (prompt: string) => Promise<string> {
  return async (prompt) => {
    const response = await fetch("https://api.isoquant.ai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, "Isoquant-ZDR": "required" },
      body: JSON.stringify({ model: EXTRACT_MODEL.id, messages: [{ role: "user", content: prompt }], max_tokens: 1500, temperature: 0.2, reasoning_effort: "low" }),
    })
    if (!response.ok) throw new Error(`isoquant ${response.status}`)
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
    return data.choices?.[0]?.message?.content ?? ""
  }
}

function depsFor(host: DreamHost, sql: SqlStorage): DreamDeps | undefined {
  if (!host.AI || !host.MEMORY || !host.ISOQUANT_API_KEY) return undefined
  return { store: { AI: host.AI, MEMORY: host.MEMORY }, ledger: runtime.ledger ?? new Ledger(sql), generate: isoquantGenerate(host.ISOQUANT_API_KEY), bucket: host.DREAMS }
}

export async function memoryAdmin(host: DreamHost, sql: SqlStorage, input: unknown): Promise<unknown> {
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const deps = depsFor(host, sql)
  if (!deps) return { error: "memory is not configured" }
  const { store, ledger, generate, bucket } = deps
  const project = typeof body.project === "string" ? body.project : undefined
  if (project !== undefined && !PROJECT.test(project)) return { error: "bad project" }
  switch (body.op) {
    case "stats": {
      let vectorCount: number | undefined
      try {
        vectorCount = ((await (store.MEMORY as unknown as Vectorize).describe()) as VectorizeIndexInfo).vectorCount
      } catch {}
      return { vectorCount, ledger: ledger.projects(), total: ledger.count() }
    }
    case "list": {
      if (!project) return { error: "project is required" }
      const rows = ledger.rows(project)
      const meta = new Map<string, unknown>()
      for (let i = 0; i < rows.length; i += 20) for (const v of await store.MEMORY.getByIds(rows.slice(i, i + 20).map((r) => r.id))) meta.set(v.id, v.metadata)
      return { project, notes: rows.map((r) => ({ ...r, metadata: meta.get(r.id) ?? null })) }
    }
    case "seed": {
      if (!project) return { error: "project is required" }
      const notes = (Array.isArray(body.notes) ? body.notes : []).flatMap((n: any) =>
        n && KINDS.includes(n.kind) && typeof n.text === "string" && n.text.trim()
          ? [{ kind: n.kind as Kind, text: clipHead(n.text.trim(), NOTE_CHARS), provenance: PROVENANCES.includes(n.provenance) ? n.provenance : "inferred", createdAt: typeof n.createdAt === "string" ? n.createdAt : undefined, confidence: typeof n.confidence === "number" ? n.confidence : undefined }]
          : [],
      )
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : "admin-seed"
      return storeNotes(store, ledger, project, sessionId, notes, { dedupe: body.dedupe !== false })
    }
    case "delete": {
      if (!project) return { error: "project is required" }
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).filter((i): i is string => typeof i === "string") : ledger.rows(project).map((r) => r.id)
      for (let i = 0; i < ids.length; i += 100) await store.MEMORY.deleteByIds(ids.slice(i, i + 100))
      ledger.remove(ids)
      forgetRecent(project, Array.isArray(body.ids) ? ids : undefined)
      return { project, deleted: ids.length }
    }
    case "dream":
      return dream({ store, ledger, generate, bucket }, { trigger: "manual", project, force: body.force === true })
    case "report": {
      if (typeof body.date !== "string" || !DATE.test(body.date) || !bucket) return { error: "date (YYYY-MM-DD) is required" }
      const obj = await bucket.get(`dreams/${body.date}.json`)
      return obj ? { key: `dreams/${body.date}.json`, runs: runsOf(await obj.text()) } : { key: `dreams/${body.date}.json`, runs: null }
    }
    case "delete-report": {
      if (typeof body.date !== "string" || !DATE.test(body.date) || !bucket) return { error: "date (YYYY-MM-DD) is required" }
      await bucket.delete(`dreams/${body.date}.json`)
      return { deleted: `dreams/${body.date}.json` }
    }
    default:
      return { error: "op must be stats, list, seed, delete, dream, report or delete-report" }
  }
}

export async function cronDream(host: DreamHost, sql: SqlStorage): Promise<DreamReport | { error: string }> {
  const deps = depsFor(host, sql)
  if (!deps) return { error: "memory is not configured" }
  return dream(deps, { trigger: "cron" })
}

import { Plugin } from "@opencode/plugin"
import { choiceProbability, clamp01, decide, guardOf, noulProbability } from "./lib/parse"

/**
 * topic-gate v0.5
 *
 * Scores each admitted prompt against the session with a Clef decision model
 * (three typed questions: turn_kind, self_contained, shares_artifacts). On a
 * confident, self-contained topic change it moves the prompt to a new session:
 * interrupts the source turn, asks the source agent for handoff notes, seeds
 * the new session, and announces it. Records end-to-end latency.
 *
 * No approval card. /split is the manual path, /topic-stats the latency report.
 */

type ModelRef = { providerID: string; id: string }

type Options = {
  model?: string
  fallbackModel?: string
  threshold?: number
  contextThreshold?: number
  minTurns?: number
  digestTurns?: number
  autoSplit?: boolean
  notify?: boolean
  /** Post a one-line /split suggestion when a decision lands near the threshold. */
  askNearThreshold?: boolean
  /** Confidence required to move a prompt without asking. Below it, the plugin nudges instead. */
  autoSplitThreshold?: number
  /** Character budget for the trail of all user messages sent to the classifier. */
  trailChars?: number
  /** Character budget for the tail of the most recent agent response. */
  stateChars?: number
  /** Deterministic pre-filters. Disable to measure the model without them. */
  guards?: boolean
  /** POST clef directly (Workers AI run endpoint or an internal route). */
  classifyUrl?: string
  /** Bearer token for classifyUrl, if it is not a same-origin route. */
  classifyToken?: string
  /** Model selector sent in the body: "clef-flash" or "clef". */
  classifyModel?: string
  /** Cloudflare account id; builds the Workers AI REST URL when classifyUrl is unset. */
  classifyAccount?: string
  /** REST base, override for tests. */
  classifyBase?: string
  /** Environment variable holding the API token. Default CLOUDFLARE_API_TOKEN. */
  classifyTokenEnv?: string
  /** Global that holds the Workers AI binding, set by worker code before startup. */
  classifyBinding?: string
  /** The Workers AI binding itself, when the host constructs the plugin with a closure. */
  binding?: any
  /** Cloudflare Access service token id, for an Access-protected classifyUrl. */
  classifyAccessId?: string
  /** Cloudflare Access service token secret. */
  classifyAccessSecret?: string
  /** Emit one structured "tg_metrics" log line per split, for Workers Logs. */
  metricsLog?: boolean
  debug?: boolean
}

type Verdict = {
  inboxID: string
  text: string
  different: number
  depends: number
  decision: "split" | "confirm" | "unsure" | "stay"
  kind?: string
  title?: string
  created: number
  splitAt?: number
  deferredAt?: number
}

type ScoreInput = { trail: string; current: string; start: string; artifacts: string[] }

type Timing = {
  at: number
  queue: number
  classify: number
  interrupt?: number
  handoff?: number
  create?: number
  prompt?: number
}

type Sample = {
  at: number
  total: number
  queue: number
  classify: number
  interrupt: number
  handoff: number
  create: number
  prompt: number
  firstToken?: number
}

const MAX_SAMPLES = 200

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const truncate = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1) + "\u2026")

const percentile = (values: number[], p: number) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.floor(p * sorted.length))
  return sorted[index]
}

const parseModel = (value?: string): ModelRef | undefined => {
  if (!value) return undefined
  const slash = value.indexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) }
}

const artifactsOf = (messages: readonly any[], stopAt: number, limit = 12) => {
  const found = new Set<string>()
  for (let i = stopAt - 1; i >= 0 && found.size < limit; i--) {
    const message = messages[i]
    if (message.type !== "assistant") continue
    for (const part of message.content ?? []) {
      if (part.type !== "tool") continue
      const input = part.state?.input
      if (!input || typeof input !== "object") continue
      for (const key of ["filePath", "path", "command", "pattern", "url", "query", "description"]) {
        const value = input[key]
        if (typeof value === "string" && value.trim()) found.add(value.trim().slice(0, 120))
      }
    }
  }
  return [...found].slice(0, limit)
}

const SECRETS =
  /\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{12,}|[A-Fa-f0-9]{40,})\b/g
const scrub = (s: string) => s.replace(SECRETS, "[redacted]")

export { decide }

const titleOf = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length <= 60 ? line : truncate(line, 57).trimEnd() + "\u2026"
}

const lastUserText = (messages: readonly any[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "user") return String(messages[i].text ?? "").trim()
  }
  return ""
}

const firstUserText = (messages: readonly any[]) => {
  for (const message of messages) {
    if (message.type === "user") return truncate(String(message.text ?? "").trim(), 240)
  }
  return ""
}

const messageText = (message: any) =>
  (message.content ?? [])
    .filter((part: any) => part.type === "text")
    .map((part: any) => part.text)
    .join(" ")

const recentOf = (messages: readonly any[], stopAt: number, pairs: number) => {
  const items: Array<{ role: "user" | "assistant"; text: string }> = []
  for (let i = stopAt - 1; i >= 0 && items.length < pairs * 2; i--) {
    const message = messages[i]
    if (message.type === "user") {
      items.push({ role: "user", text: truncate(String(message.text ?? ""), 500) })
    } else if (message.type === "assistant") {
      const text = messageText(message)
      if (text) items.push({ role: "assistant", text: truncate(text, 400) })
    }
  }
  return items.reverse()
}

// Every user message, newest last, each trimmed, within a character budget.
const trailOf = (messages: readonly any[], stopAt: number, budget: number, perMessage = 240) => {
  const parts: string[] = []
  let used = 0
  for (let i = stopAt - 1; i >= 0 && used < budget; i--) {
    const message = messages[i]
    if (message.type !== "user") continue
    const text = truncate(String(message.text ?? "").replace(/\s+/g, " ").trim(), perMessage)
    if (!text) continue
    parts.push("- " + text)
    used += text.length + 3
  }
  const joined = parts.reverse().join("\n")
  return joined.length <= budget ? joined : "…" + joined.slice(-budget)
}

// The most recent agent response that has text, tail-trimmed: the conclusion is
// at the end, and that is the state the next prompt has to be read against.
const stateOf = (messages: readonly any[], stopAt: number, budget: number) => {
  for (let i = stopAt - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type !== "assistant") continue
    const text = messageText(message).trim()
    if (!text) continue
    return text.length <= budget ? text : "…" + text.slice(-budget)
  }
  return ""
}

const digestOf = (recent: Array<{ role: string; text: string }>) =>
  recent.map((item) => item.role.toUpperCase() + ": " + item.text).join("\n")

const transcriptOf = (messages: readonly any[], from: string) => {
  const lines: string[] = []
  for (let i = messages.length - 1; i >= 0 && lines.length < 10; i--) {
    const message = messages[i]
    if (message.type === "user") lines.push("USER: " + truncate(String(message.text ?? ""), 700))
    else if (message.type === "assistant") {
      const text = messageText(message)
      if (text) lines.push("ASSISTANT: " + truncate(text, 500))
    }
  }
  return "Continuing from session " + from + ".\n\n" + lines.reverse().join("\n")
}

const extractJson = (text: string): any => {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

type LedgerEntry = {
  id: string
  at: number
  sessionID: string
  text: string
  recent: Array<{ role: string; text: string }>
  sessionStart: string
  different: number
  depends: number
  kind?: string
  decision: "split" | "confirm" | "unsure" | "stay"
  splitSessionID?: string
  outcome?: "continued_in_new" | "resent" | "moved_on"
  outcomeAt?: number
}

type Label = { id: string; label: "fork" | "nofork"; note?: string; at: number }

const STOPWORDS = new Set(
  "a an and are as at be by for from has have in is it its of on or that the to was were will with this those these".split(" "),
)
const wordsOf = (text: string) =>
  new Set((text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((word) => !STOPWORDS.has(word)))
const jaccard = (a: Set<string>, b: Set<string>) => {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared / (a.size + b.size - shared)
}

export function createTopicGate(provided: Partial<Options> = {}) {
  return Plugin.define({
  id: "acme.topic-gate",
  async setup(ctx) {
    const options = { ...((ctx.options ?? {}) as Options), ...provided } as Options
    const model = parseModel(options.model)
    const fallbackModel = parseModel(options.fallbackModel)

    const threshold = clamp01(options.threshold ?? 0.88)
    const contextThreshold = clamp01(options.contextThreshold ?? 0.8)
    const minTurns = options.minTurns ?? 6
    const digestTurns = options.digestTurns ?? 4
    const autoSplit = options.autoSplit !== false
    const notify = options.notify !== false
    const askNearThreshold = options.askNearThreshold !== false
    const autoSplitThreshold = clamp01(options.autoSplitThreshold ?? threshold)
    const trailChars = Math.max(500, options.trailChars ?? 6000)
    const stateChars = Math.max(500, options.stateChars ?? 12000)
    const guards = options.guards !== false
    const metricsLog = options.metricsLog !== false
    const classifyModel = options.classifyModel ?? "clef-flash"
    const classifyBase = options.classifyBase ?? "https://api.cloudflare.com/client/v4"
    const envName = options.classifyTokenEnv ?? "CLOUDFLARE_API_TOKEN"
    const envToken = ((globalThis as any).process?.env ?? {})[envName]
    const classifyToken =
      options.classifyToken ?? (typeof envToken === "string" && envToken ? envToken : undefined)
    const envStore: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}
    const classifyAccessId = options.classifyAccessId ?? envStore.CF_ACCESS_CLIENT_ID
    const classifyAccessSecret = options.classifyAccessSecret ?? envStore.CF_ACCESS_CLIENT_SECRET
    const binding: any = options.binding ?? (options.classifyBinding ? (globalThis as any)[options.classifyBinding] : undefined)
    const classifyUrl =
      options.classifyUrl ??
      (options.classifyAccount
        ? classifyBase + "/accounts/" + options.classifyAccount + "/ai/run/@cf/cloudflare/" + classifyModel
        : undefined)
    const debug = options.debug === true

    const say = (...args: unknown[]) => {
      if (debug) console.error("[topic-gate]", ...args)
    }

    const projectID = (ctx.location as any)?.project?.id ?? "default"
    const verdictKey = (sessionID: string) => "verdict:" + projectID + ":" + sessionID
    const statsKey = "stats:" + projectID

    const readVerdict = async (sessionID: string) =>
      (await ctx.storage.get(verdictKey(sessionID)).catch(() => undefined)) as Verdict | undefined
    const writeVerdict = (sessionID: string, verdict: Verdict) => ctx.storage.set(verdictKey(sessionID), verdict)

    const stored = (await ctx.storage.get(statsKey).catch(() => undefined)) as any
    const samples: Sample[] = Array.isArray(stored?.samples) ? stored.samples : []
    const bands: Record<string, number> =
      stored?.bands && typeof stored.bands === "object"
        ? stored.bands
        : { split: 0, unsure: 0, near: 0, stay: 0, nudges: 0 }
    let bandWrites = 0

    type DayKey = "seen" | "guarded" | "classified" | "split" | "confirm" | "unsure" | "stay" | "nudges" | "tokens" | "errors"
    const metricsKey = "metrics:" + projectID
    const storedMetrics = (await ctx.storage.get(metricsKey).catch(() => undefined)) as any
    const days: Record<string, Partial<Record<DayKey, number>>> = storedMetrics?.days ?? {}
    let metricWrites = 0
    const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)
    const flushMetrics = () => ctx.storage.set(metricsKey, { days }).catch(() => {})
    const bump = (key: DayKey, n = 1) => {
      const day = dayOf(Date.now())
      const bucket = (days[day] ??= {})
      bucket[key] = (bucket[key] ?? 0) + n
      if (++metricWrites % 5 === 0) void flushMetrics()
      const keys = Object.keys(days).sort()
      while (keys.length > 14) delete days[keys.shift()!]
    }
    const saveSamples = () => ctx.storage.set(statsKey, { samples, bands }).catch(() => {})
    const bumpBand = (name: string) => {
      bands[name] = (bands[name] ?? 0) + 1
      if (++bandWrites % 5 === 0) void saveSamples()
    }
    const recordSample = (sample: Sample) => {
      samples.push(sample)
      while (samples.length > MAX_SAMPLES) samples.shift()
      void saveSamples()
      void flushMetrics()
    }
    const pendingFirstToken = new Map<string, Sample>()

    const ledgerKey = "ledger:" + projectID
    const labelsKey = "labels:" + projectID
    const storedLedger = (await ctx.storage.get(ledgerKey).catch(() => undefined)) as any
    const ledger: LedgerEntry[] = Array.isArray(storedLedger?.entries) ? storedLedger.entries : []
    const saveLedger = () => ctx.storage.set(ledgerKey, { entries: ledger }).catch(() => {})
    const storedLabels = (await ctx.storage.get(labelsKey).catch(() => undefined)) as any
    const labels: Label[] = Array.isArray(storedLabels?.labels) ? storedLabels.labels : []
    const saveLabels = () => ctx.storage.set(labelsKey, { labels }).catch(() => {})
    const pendingOutcome = new Map<string, { id: string; text: string; at: number; newSession: string }>()
    const nearNudged = new Map<string, number>()

    const nudge = (sessionID: string, text: string) => {
      const last = nearNudged.get(sessionID) ?? 0
      if (Date.now() - last < 10 * 60_000) return
      nearNudged.set(sessionID, Date.now())
      bands.nudges = (bands.nudges ?? 0) + 1
      bump("nudges")
      void saveSamples()
      void ctx.session.synthetic({ sessionID, text }).catch(() => {})
    }

    const queue: Array<{ sessionID: string; inboxID: string; at: number }> = []
    const pending = new Map<string, true>()
    let draining = false

    // ---- scoring ----------------------------------------------------------

    async function scoreWithWorkers(input: ScoreInput, text: string) {
      if (!classifyUrl && !binding?.run && typeof binding?.classify !== "function") return undefined

      const payload = {
        model: classifyModel,
        state: {
          session_start: input.start || null,
          user_trail: input.trail || null,
          current_state: input.current || null,
          artifacts: input.artifacts,
          request: truncate(text, 1500),
        },
        questions: {
          turn_kind: {
            type: "choice",
            instructions: [
              "Classify what the request does relative to the work in user_trail and current_state.",
              "continue: the same task, a follow-up, refinement, correction, or debugging of it.",
              "new_dependent: a different task that still reuses a file, identifier, decision, or plan from that work.",
              "new_independent: a different task that reuses nothing from that work.",
              "An earlier unrelated topic in user_trail does not make the request a continuation; compare with current_state and the most recent turns.",
            ].join(" "),
            criteria: {
              continue: "same task, or a step in it",
              new_dependent: "different task that depends on the current work",
              new_independent: "different task, self-contained",
            },
          },
          self_contained: {
            type: "noul",
            instructions:
              "A competent engineer with this repository and only the request could answer it well, without the trail or the current state. A demonstrative with a concrete noun ('this CSV', 'this regex') still names its own subject; only bare pronouns and ellipsis depend on context.",
          },
          shares_artifacts: {
            type: "noul",
            instructions:
              "The request operates on the same files, services, branches, commands, or identifiers as the current work.",
          },
        },
      }

      let answers: any
      if (typeof binding?.classify === "function") {
        // Narrow surface: the worker may return the two numbers directly, so the
        // caller cannot use this as a general-purpose classifier.
        const result: any = await binding.classify(payload)
        if (typeof result?.different === "number" && typeof result?.depends === "number") {
          return { different: clamp01(result.different), depends: clamp01(result.depends), kind: result.kind }
        }
        answers = result?.answers ?? result?.result?.answers
      } else if (binding?.run) {
        // In-process: the worker put env.AI on a global before the server started.
        const result: any = await binding.run("@cf/cloudflare/" + classifyModel, payload)
        answers = result?.answers ?? result?.result?.answers
      } else {
        const response = await fetch(classifyUrl!, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(classifyToken ? { authorization: "Bearer " + classifyToken } : {}),
            ...(classifyAccessId
              ? { "CF-Access-Client-Id": classifyAccessId, "CF-Access-Client-Secret": classifyAccessSecret }
              : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) throw new Error("classify " + response.status + " " + (await response.text()).slice(0, 200))
        const json: any = await response.json()
        if (typeof json?.different === "number" && typeof json?.depends === "number") {
          return { different: clamp01(json.different), depends: clamp01(json.depends), kind: json.kind }
        }
        answers = json?.result?.answers ?? json?.answers
      }

      const kind = answers?.turn_kind
      if (!kind || answers?.self_contained == null || answers?.shares_artifacts == null) return undefined

      const selfContained = noulProbability(answers.self_contained)
      const shares = noulProbability(answers.shares_artifacts)

      return {
        different: clamp01(choiceProbability(kind, "new_independent")),
        depends: clamp01(Math.max(shares, 1 - selfContained)),
        kind: kind.choice,
      }
    }

    async function scoreWithDecisions(input: ScoreInput, text: string) {
      if (classifyUrl || binding?.run || typeof binding?.classify === "function") return scoreWithWorkers(input, text)

      const decisions = (ctx as any).experimental?.generate?.decisions
      if (!decisions || !model) return undefined

      const result = await decisions.call((ctx as any).experimental.generate, {
        model,
        input: [
          {
            type: "json",
            value: {
              session_start: input.start || null,
              user_trail: input.trail || null,
              current_state: input.current || null,
              artifacts: input.artifacts,
              request: truncate(text, 1500),
            },
          },
        ],
        questions: [
          {
            type: "choice",
            name: "turn_kind",
            instructions: [
              "Classify what the request does relative to the work in user_trail and current_state.",
              "continue: the same task, a follow-up, refinement, correction, or debugging of it.",
              "new_dependent: a different task that still reuses a file, identifier, decision, or plan from that work.",
              "new_independent: a different task that reuses nothing from that work.",
              "An earlier unrelated topic in user_trail does not make the request a continuation; compare with current_state and the most recent turns.",
            ].join(" "),
            choices: [
              { value: "continue", description: "same task, or a step in it" },
              { value: "new_dependent", description: "different task that depends on the current work" },
              { value: "new_independent", description: "different task, self-contained" },
            ],
          },
          {
            type: "predicate",
            name: "self_contained",
            instructions:
              "A competent engineer with this repository and only the request could answer it well, without the trail or the current state.",
            criteria: {
              true: "names its own subject, target, and goal — including a demonstrative with a concrete noun, as in 'this CSV' or 'this regex'",
              false: "relies on a bare pronoun, ellipsis, or unstated context — 'it', 'that', 'the one', 'again'",
            },
          },
          {
            type: "predicate",
            name: "shares_artifacts",
            instructions:
              "The request operates on the same files, services, branches, commands, or identifiers as the current work.",
            criteria: {
              true: "mentions or clearly targets artifacts from the current work",
              false: "targets artifacts absent from the current work",
            },
          },
        ],
      })

      const answers = result.answers ?? []
      const kind = answers.find((answer: any) => answer.type === "choice" && answer.name === "turn_kind")
      const selfContained = answers.find(
        (answer: any) => answer.type === "predicate" && answer.name === "self_contained",
      )
      const shares = answers.find((answer: any) => answer.type === "predicate" && answer.name === "shares_artifacts")
      if (!kind || !selfContained || !shares) return undefined

      const probabilityOf = (value: string) =>
        kind.probabilities?.find((entry: any) => entry.value === value)?.probability ?? 0

      return {
        different: clamp01(probabilityOf("new_independent")),
        depends: clamp01(Math.max(shares.probability, 1 - selfContained.probability)),
        kind: kind.choice,
      }
    }

    async function scoreWithChat(input: ScoreInput, text: string) {
      const generate = (ctx as any).experimental?.generate?.text ?? (ctx as any).generate?.text
      if (!generate || !fallbackModel) return undefined

      const result = await generate.call((ctx as any).experimental?.generate ?? ctx, {
        model: fallbackModel,
        prompt: [
          "Classify the request against the session. JSON only:",
          '{"different": 0..1, "depends": 0..1}',
          "different = a different task that reuses nothing from the current work.",
          "depends = it reuses a file, identifier, decision, or plan from the current work,",
          "or it cannot be understood without the recent conversation.",
          "",
          "SESSION START:",
          input.start || "(none)",
          "",
          "USER TRAIL:",
          input.trail || "(none)",
          "",
          "CURRENT STATE:",
          input.current || "(none)",
          "",
          "ARTIFACTS:",
          input.artifacts.join(" | ") || "(none)",
          "",
          "REQUEST:",
          truncate(text, 1500),
        ].join("\n"),
      })

      const raw = extractJson(String(result?.text ?? ""))
      if (!raw || typeof raw.different !== "number" || typeof raw.depends !== "number") return undefined
      return { different: clamp01(raw.different), depends: clamp01(raw.depends), kind: undefined }
    }

    async function score(input: ScoreInput, text: string) {
      try {
        return (await scoreWithDecisions(input, text)) ?? (await scoreWithChat(input, text))
      } catch (error) {
        say("decisions failed", error)
        return scoreWithChat(input, text).catch(() => undefined)
      }
    }

    // ---- handoff ----------------------------------------------------------

    async function handoffNotes(sessionID: string, request: string, fallback: string) {
      const started = Date.now()
      try {
        const result: any = await ctx.session.generate({
          sessionID,
          prompt: [
            "You are handing one user request to a fresh session that has no history.",
            "Do NOT answer the request. Write the context an engineer needs to answer it well:",
            "- what this project is and what we were doing",
            "- decisions, constraints, conventions already settled",
            "- files, paths, branches, commands, identifiers that matter",
            "- what was tried and failed, and why",
            "- open questions that change the answer",
            "Be specific and terse; omit anything unrelated to this request.",
            "Never include credentials, tokens, or secrets.",
            "If the request needs no context, say so in one line.",
            "",
            "The request: " + request,
          ].join("\n"),
        })
        say("handoff", Date.now() - started, "ms", result?.tokens, result?.cost)
        return scrub(String(result?.text ?? "").trim()) || fallback
      } catch (error) {
        say("handoff failed, using transcript", error)
        return fallback
      }
    }

    // ---- split ------------------------------------------------------------

    async function stopTurn(sessionID: string, attempts = 4) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const result = await ctx.session.interrupt({ sessionID, resume: false }).catch(() => undefined)
        if (result?.interrupted) return true
        await delay(250)
      }
      return false
    }

    async function split(
      sessionID: string,
      verdict: Verdict | undefined,
      how: "auto" | "manual",
      timing: Timing,
    ) {
      const messages = (await ctx.session.context({ sessionID })) as readonly any[]
      const seed = (verdict?.text ?? "").trim() || lastUserText(messages)
      if (!seed) {
        await ctx.session.synthetic({ sessionID, text: "Nothing to split." })
        return
      }

      const handoffStart = Date.now()
      const notes = await handoffNotes(sessionID, seed, transcriptOf(messages, sessionID))
      timing.handoff = Date.now() - handoffStart

      const createStart = Date.now()
      const title = verdict?.title ?? titleOf(seed)
      const created = await ctx.session.create({ title })
      await ctx.session.instructions.entry
        .put({ sessionID: created.id, key: "handoff", value: notes })
        .catch((error) => say("handoff entry failed", error))

      const source = (await ctx.session.get({ sessionID }).catch(() => undefined)) as any
      if (source?.agent) {
        await ctx.session.switchAgent({ sessionID: created.id, agent: source.agent }).catch(() => {})
      }
      if (source?.model) {
        await ctx.session.switchModel({ sessionID: created.id, model: source.model }).catch(() => {})
      }
      timing.create = Date.now() - createStart

      const promptStart = Date.now()
      await ctx.session.prompt({ sessionID: created.id, text: seed })
      timing.prompt = Date.now() - promptStart

      await ctx.session.synthetic({
        sessionID,
        text: "\u21aa Continued in \"" + created.title + "\" \u2014 session " + created.id,
      })

      if (notify && (ctx as any).experimental?.push?.send) {
        await (ctx as any).experimental.push
          .send({
            id: "topic-split:" + created.id,
            sessionID: created.id,
            body: "New session: " + created.title,
            attention: true,
          })
          .catch(() => {})
      }

      const sample: Sample = {
        at: timing.at,
        total: Date.now() - timing.at,
        queue: timing.queue,
        classify: timing.classify,
        interrupt: timing.interrupt ?? 0,
        handoff: timing.handoff ?? 0,
        create: timing.create ?? 0,
        prompt: timing.prompt ?? 0,
      }
      recordSample(sample)
      if (pendingFirstToken.size >= 20) {
        const oldest = pendingFirstToken.keys().next().value
        if (oldest) pendingFirstToken.delete(oldest)
      }
      pendingFirstToken.set(created.id, sample)

      if (verdict?.inboxID) {
        const entry = ledger.find((item) => item.id === verdict.inboxID)
        if (entry) {
          entry.splitSessionID = created.id
          void saveLedger()
        }
        const pendingRecord = { id: verdict.inboxID, text: seed, at: Date.now(), newSession: created.id }
        pendingOutcome.set(sessionID, pendingRecord)
        pendingOutcome.set(created.id, pendingRecord)
      }

      logMetrics()

      if (verdict?.inboxID) await writeVerdict(sessionID, { ...verdict, splitAt: Date.now() })
      console.error(
        "[topic-gate] split (" +
          how +
          ") " +
          sessionID +
          " -> " +
          created.id +
          " p=" +
          (verdict?.different?.toFixed(2) ?? "n/a") +
          " total=" +
          sample.total +
          "ms handoff=" +
          sample.handoff +
          "ms",
      )
    }

    async function attemptSplit(sessionID: string, verdict: Verdict, timing: Timing) {
      if (pending.has(sessionID)) return
      pending.set(sessionID, true)
      try {
        const interruptStart = Date.now()
        const stopped = await stopTurn(sessionID)
        timing.interrupt = Date.now() - interruptStart

        if (!stopped) {
          await ctx.session.synthetic({
            sessionID,
            text: "That looked like a new topic. Run /split to continue in a fresh session.",
          })
          await writeVerdict(sessionID, { ...verdict, deferredAt: Date.now() })
          return
        }
        await split(sessionID, verdict, "auto", timing)
      } catch (error) {
        say("auto split failed", error)
      } finally {
        pending.delete(sessionID)
      }
    }

    // ---- classification ---------------------------------------------------

    async function classify(job: { sessionID: string; inboxID: string; at: number }) {
      const started = Date.now()
      bump("classified")
      const messages = (await ctx.session.context({ sessionID: job.sessionID })) as readonly any[]
      const index = messages.findIndex((message) => message.type === "user" && message.id === job.inboxID)
      if (index < 0) return say("message not in context", job.inboxID)

      const text = String(messages[index].text ?? "").trim()

      const outgoing = pendingOutcome.get(job.sessionID)
      if (outgoing) {
        pendingOutcome.delete(job.sessionID)
        const entry = ledger.find((item) => item.id === outgoing.id)
        if (entry && text) {
          const same = jaccard(wordsOf(text), wordsOf(outgoing.text)) >= 0.5
          entry.outcome =
            job.sessionID === outgoing.newSession ? "continued_in_new" : same ? "resent" : "moved_on"
          entry.outcomeAt = Date.now()
          void saveLedger()
        }
      }

      const guard = guardOf(text)
      if (guard && guards) {
        bump("guarded")
        bumpBand("guard." + guard)
        return say("skipped", guard, text.slice(0, 40))
      }

      const priorTurns = messages.slice(0, index).filter((message) => message.type === "user").length
      if (priorTurns < minTurns) return

      const existing = await readVerdict(job.sessionID)
      if (existing?.inboxID === job.inboxID) return

      const recent = recentOf(messages, index, digestTurns)
      const sessionStart = firstUserText(messages)
      const input: ScoreInput = {
        trail: trailOf(messages, index, trailChars),
        current: stateOf(messages, index, stateChars),
        start: sessionStart,
        artifacts: artifactsOf(messages, index),
      }
      const scores = await score(input, text)
      if (!scores) return say("no score", job.inboxID)

      const timing: Timing = { at: job.at, queue: started - job.at, classify: Date.now() - started }
      const decided = decide(scores.different, scores.depends, threshold, contextThreshold)
      const decision: Verdict["decision"] =
        decided === "split" && scores.different < autoSplitThreshold ? "confirm" : decided

      const verdict: Verdict = {
        inboxID: job.inboxID,
        text,
        different: scores.different,
        depends: scores.depends,
        decision,
        kind: scores.kind,
        title: decision === "stay" ? undefined : titleOf(text),
        created: Date.now(),
      }
      await writeVerdict(job.sessionID, verdict)

      if (decision !== "stay" || scores.different >= 0.7) {
        ledger.unshift({
          id: job.inboxID,
          at: Date.now(),
          sessionID: job.sessionID,
          text: truncate(text, 400),
          recent: recent.slice(-3),
          sessionStart,
          different: scores.different,
          depends: scores.depends,
          kind: scores.kind,
          decision,
        })
        while (ledger.length > 120) ledger.pop()
        void saveLedger()
      }

      bumpBand(decision)
      bump(decision as DayKey)

      const nearMiss =
        decision === "stay" && scores.different >= threshold - 0.1 && scores.depends <= contextThreshold + 0.15

      if (decision === "confirm" && askNearThreshold) {
        nudge(
          job.sessionID,
          "topic-gate: this looks like a new topic, but not confidently enough to move it. /split to continue in a fresh session.",
        )
      }
      if (decision === "unsure" && askNearThreshold) {
        nudge(
          job.sessionID,
          "topic-gate: this looks like a new topic that still uses this session. /split to continue in a fresh session.",
        )
      }
      if (nearMiss && askNearThreshold) {
        bumpBand("near")
        nudge(job.sessionID, "topic-gate: this might be a new topic. /split to continue it in a fresh session.")
      }

      if (decision === "stay") return say("stay", scores.different, scores.depends)
      console.error(
        "[topic-gate] " +
          decision +
          " p=" +
          scores.different.toFixed(2) +
          " d=" +
          scores.depends.toFixed(2) +
          " kind=" +
          (scores.kind ?? "?") +
          " classify=" +
          timing.classify +
          "ms " +
          job.sessionID,
      )
      if (decision === "split" && autoSplit) void attemptSplit(job.sessionID, verdict, timing)
    }

    async function drain() {
      if (draining) return
      draining = true
      try {
        while (queue.length > 0) {
          const job = queue.shift()!
          try {
            await classify(job)
          } catch (error) {
            bump("errors")
            say("classify failed", job.inboxID, error)
          }
        }
      } finally {
        draining = false
      }
    }

    // ---- commands ---------------------------------------------------------

    const windowOf = (n: number) => {
      const keys = Object.keys(days).sort().slice(-n)
      const total: Record<string, number> = {}
      for (const key of keys) {
        for (const [field, value] of Object.entries(days[key] ?? {})) {
          total[field] = (total[field] ?? 0) + Number(value ?? 0)
        }
      }
      return total
    }

    const funnelLine = (label: string, window: Record<string, number>) =>
      "funnel     " +
      label.padEnd(5) +
      " seen " +
      (window.seen ?? 0) +
      "  guarded " +
      (window.guarded ?? 0) +
      "  classified " +
      (window.classified ?? 0) +
      "  stay " +
      (window.stay ?? 0) +
      "  unsure " +
      (window.unsure ?? 0) +
      "  confirm " +
      (window.confirm ?? 0) +
      "  split " +
      (window.split ?? 0) +
      "  nudges " +
      (window.nudges ?? 0)

    const calibLine = () => {
      const settledOutcomes = ledger.filter(
        (entry) => entry.outcome === "continued_in_new" || entry.outcome === "resent",
      )
      const ranges: Array<[number, number, string]> = [
        [0.88, 0.92, "0.88-0.92"],
        [0.92, 0.96, "0.92-0.96"],
        [0.96, 1.01, "0.96+"],
      ]
      return (
        "calib      " +
        ranges
          .map(([low, high, name]) => {
            const inRange = settledOutcomes.filter((entry) => entry.different >= low && entry.different < high)
            const accepted = inRange.filter((entry) => entry.outcome === "continued_in_new").length
            return name + " " + accepted + "/" + inRange.length
          })
          .join("  ")
      )
    }

    const unresolvedLine = () => {
      const splits = ledger.filter((entry) => entry.splitSessionID)
      const settledOutcomes = splits.filter(
        (entry) => entry.outcome === "continued_in_new" || entry.outcome === "resent",
      ).length
      return "unresolved " + (splits.length - settledOutcomes) + " of " + splits.length + " splits"
    }

    const logMetrics = () => {
      if (!metricsLog) return
      const window = windowOf(1)
      const settled = ledger.filter((entry) => entry.outcome === "continued_in_new" || entry.outcome === "resent")
      const accepted = settled.filter((entry) => entry.outcome === "continued_in_new").length
      const splits = ledger.filter((entry) => entry.splitSessionID)
      const totals = samples.map((sample) => sample.total)
      const firstTokens = samples
        .map((sample) => sample.firstToken)
        .filter((value): value is number => typeof value === "number")
      const payload = {
        day: dayOf(Date.now()),
        project: projectID,
        threshold,
        context: contextThreshold,
        seen: window.seen ?? 0,
        guarded: window.guarded ?? 0,
        classified: window.classified ?? 0,
        stay: window.stay ?? 0,
        unsure: window.unsure ?? 0,
        confirm: window.confirm ?? 0,
        split: window.split ?? 0,
        nudges: window.nudges ?? 0,
        accepted,
        resent: settled.length - accepted,
        unresolved: splits.length - settled.length,
        total_p50: totals.length ? percentile(totals, 0.5) : null,
        total_p95: totals.length ? percentile(totals, 0.95) : null,
        first_token_p50: firstTokens.length ? percentile(firstTokens, 0.5) : null,
      }
      console.error("tg_metrics " + JSON.stringify(payload))
    }

    const statsText = () => {
      void saveSamples()
      const bandLine =
        "bands      split " +
        (bands.split ?? 0) +
        "  confirm " +
        (bands.confirm ?? 0) +
        "  unsure " +
        (bands.unsure ?? 0) +
        "  near " +
        (bands.near ?? 0) +
        "  stay " +
        (bands.stay ?? 0) +
        "  nudges " +
        (bands.nudges ?? 0)

      const guardCounts = ["short", "continuation", "command", "meta", "restate", "anaphoric"]
        .map((name) => name + " " + (bands["guard." + name] ?? 0))
        .join("  ")
      const guardLine = "guards     " + guardCounts

      const outcomes = { continued_in_new: 0, resent: 0, moved_on: 0 }
      for (const entry of ledger) {
        if (entry.outcome) outcomes[entry.outcome] += 1
      }
      const settled = outcomes.continued_in_new + outcomes.resent
      const outcomeLine =
        "outcomes   accepted " +
        outcomes.continued_in_new +
        "  resent " +
        outcomes.resent +
        "  moved_on " +
        outcomes.moved_on +
        "  success " +
        (settled === 0 ? "n/a" : Math.round((outcomes.continued_in_new / settled) * 100) + "%")

      if (samples.length === 0)
        return (
          "topic-gate: no splits recorded yet.\n" +
          bandLine +
          "\n" +
          guardLine +
          "\n" +
          outcomeLine +
          "\n" +
          funnelLine("today", windowOf(1)) +
          "\n" +
          calibLine()
        )

      const totals = samples.map((sample) => sample.total)
      const classify = samples.map((sample) => sample.classify)
      const handoff = samples.map((sample) => sample.handoff)
      const queues = samples.map((sample) => sample.queue)
      const firstTokens = samples
        .map((sample) => sample.firstToken)
        .filter((value): value is number => typeof value === "number")
      const ms = (value: number) => value + "ms"
      return [
        "topic-gate: " + samples.length + " splits",
        bandLine,
        guardLine,
        outcomeLine,
        funnelLine("today", windowOf(1)),
        funnelLine("7d", windowOf(7)),
        calibLine(),
        unresolvedLine(),
        "queue      p50 " + ms(percentile(queues, 0.5)) + "  p95 " + ms(percentile(queues, 0.95)),
        "classify   p50 " + ms(percentile(classify, 0.5)) + "  p95 " + ms(percentile(classify, 0.95)),
        "handoff    p50 " + ms(percentile(handoff, 0.5)) + "  p95 " + ms(percentile(handoff, 0.95)),
        "total      p50 " +
          ms(percentile(totals, 0.5)) +
          "  p95 " +
          ms(percentile(totals, 0.95)) +
          "  max " +
          ms(Math.max(...totals)),
        "to 1st tok " +
          (firstTokens.length === 0
            ? "n/a"
            : "p50 " +
              ms(percentile(firstTokens, 0.5)) +
              "  p95 " +
              ms(percentile(firstTokens, 0.95)) +
              "  n=" +
              firstTokens.length),
      ].join("\n")
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "split",
        description: "Start a new session and continue the latest prompt there",
        execute: async ({ sessionID, prompt }) => {
          const argument = String((prompt as any).text ?? "")
            .replace(/^\s*\/?split\b/i, "")
            .trim()
          const verdict = await readVerdict(sessionID)
          say("manual split", { argument, hasVerdict: Boolean(verdict) })
          const interruptStart = Date.now()
          await stopTurn(sessionID, 1).catch(() => false)
          const timing: Timing = { at: Date.now(), queue: 0, classify: 0, interrupt: Date.now() - interruptStart }

          const seedVerdict: Verdict | undefined = argument
            ? {
                inboxID: verdict?.inboxID ?? "",
                text: argument,
                different: verdict?.different ?? 0,
                depends: verdict?.depends ?? 0,
                decision: "split",
                title: titleOf(argument),
                created: Date.now(),
              }
            : verdict

          await split(sessionID, seedVerdict, "manual", timing)
        },
      })

      editor.add({
        name: "topic-stats",
        description: "Show topic-gate split count and end-to-end latency",
        execute: async ({ sessionID }) => {
          await ctx.session.synthetic({ sessionID, text: statsText() })
        },
      })

      editor.add({
        name: "topic-review",
        description: "Review borderline topic decisions and label them",
        execute: async ({ sessionID, prompt }) => {
          const argument = String((prompt as any).text ?? "")
            .replace(/^\s*\/?topic-review\b/i, "")
            .trim()
          const limit = Math.max(1, Math.min(10, Number(argument) || 6))
          const labelled = new Set(labels.map((label) => label.id))
          const candidates = ledger
            .filter((entry) => !labelled.has(entry.id))
            .filter((entry) => entry.decision !== "stay" || entry.different >= 0.75 || entry.outcome === "resent")
            .slice(0, limit)

          if (candidates.length === 0) {
            await ctx.session.synthetic({ sessionID, text: "topic-gate: nothing waiting for review." })
            return
          }

          const body = candidates
            .map((entry) =>
              [
                entry.id + "  " + new Date(entry.at).toISOString().slice(0, 16).replace("T", " "),
                "  " +
                  entry.decision +
                  (entry.outcome ? " / " + entry.outcome : "") +
                  "  p=" +
                  entry.different.toFixed(2) +
                  " d=" +
                  entry.depends.toFixed(2) +
                  (entry.kind ? " " + entry.kind : ""),
                "  request: " + entry.text,
                "  recent: " + entry.recent.map((item) => item.role + ": " + item.text).join(" | "),
              ].join("\n"),
            )
            .join("\n\n")

          await ctx.session.synthetic({
            sessionID,
            text:
              "topic-gate review (" +
              candidates.length +
              "):\n\n" +
              body +
              "\n\nLabel: /topic-label <id> fork|nofork [note]",
          })
        },
      })

      editor.add({
        name: "topic-label",
        description: "Label a reviewed case as fork or nofork",
        execute: async ({ sessionID, prompt }) => {
          const argument = String((prompt as any).text ?? "")
            .replace(/^\s*\/?topic-label\b/i, "")
            .trim()
          const [id, label, ...rest] = argument.split(/\s+/)
          if (!id || (label !== "fork" && label !== "nofork")) {
            await ctx.session.synthetic({ sessionID, text: "Usage: /topic-label <id> fork|nofork [note]" })
            return
          }
          labels.push({ id, label, note: rest.join(" ") || undefined, at: Date.now() })
          void saveLabels()
          await ctx.session.synthetic({ sessionID, text: "topic-gate: labelled " + id + " as " + label + "." })
        },
      })

      editor.add({
        name: "topic-export",
        description: "Export labelled cases as corpus JSONL",
        execute: async ({ sessionID }) => {
          const rows = labels
            .map((label) => {
              const entry = ledger.find((item) => item.id === label.id)
              if (!entry) return undefined
              return {
                id: "prod-" + entry.id,
                category: "prod",
                label: label.label,
                source: "prod",
                added: new Date(label.at).toISOString().slice(0, 10),
                note: label.note,
                session: entry.recent.map((item) => item.role.toUpperCase() + ": " + item.text).join("\n"),
                request: entry.text,
                meta: { different: entry.different, depends: entry.depends, kind: entry.kind, outcome: entry.outcome },
              }
            })
            .filter((row): row is NonNullable<typeof row> => Boolean(row))

          if (rows.length === 0) {
            await ctx.session.synthetic({ sessionID, text: "topic-gate: nothing labelled yet." })
            return
          }

          const text = rows.map((row) => JSON.stringify(row)).join("\n")
          try {
            const fs: any = undefined
            const directory = ctx.location.directory + "/.opencode/topic-gate"
            await fs.mkdir(directory, { recursive: true })
            const path = directory + "/prod-corpus.jsonl"
            await fs.writeFile(path, text + "\n")
            await ctx.session.synthetic({
              sessionID,
              text: "topic-gate: exported " + rows.length + " cases to " + path,
            })
          } catch {
            await ctx.session.synthetic({
              sessionID,
              text:
                "topic-gate: exported " + rows.length + " cases (no filesystem; copy below)\n\n" + text,
            })
          }
        },
      })
    })

    if (!model && !fallbackModel && !classifyUrl && !binding?.run && typeof binding?.classify !== "function") {
      console.error("[topic-gate] no model configured; classification disabled, /split still works")
      return
    }

    console.error(
      "[topic-gate] classifier: " +
        (binding?.classify || binding?.run
          ? "binding " + (options.classifyBinding ?? "options.binding") + " model=" + classifyModel
          : classifyUrl
          ? "workers " + classifyUrl + " model=" + classifyModel + " auth=" + (classifyToken ? "yes" : "none")
          : model
            ? "decisions " + model.providerID + "/" + model.id
            : "chat " + fallbackModel!.providerID + "/" + fallbackModel!.id),
    )

    const active = await ctx.plugin
      .list()
      .then((listed: any) => {
        const items = Array.isArray(listed) ? listed : listed?.data ?? []
        return items.map((plugin: any) => plugin.id ?? plugin.name ?? "?").join(", ")
      })
      .catch(() => "unknown")
    console.error("[topic-gate] plugins in this isolate: " + (active || "none"))

    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.inbox.delivered", "session.step.first-token"],
          signal: abort.signal,
        })) {
          if (event.type === "session.step.first-token") {
            const sessionID = (event.data as any)?.sessionID
            const sample = sessionID ? pendingFirstToken.get(sessionID) : undefined
            if (sample) {
              sample.firstToken = Date.now() - sample.at
              pendingFirstToken.delete(sessionID)
              void saveSamples()
            }
            continue
          }

          const location = (event as any).location
          if (location?.directory && location.directory !== ctx.location.directory) continue
          const workspace = (location as any)?.workspaceID
          if (workspace && (ctx.location as any).workspaceID && workspace !== (ctx.location as any).workspaceID) continue
          bump("seen")
          queue.push({ sessionID: event.data.sessionID, inboxID: event.data.inboxID, at: Date.now() })
          void drain()
        }
      } catch (error) {
        if (!abort.signal.aborted) say("event stream ended", error)
      }
    })()

    return () => abort.abort()
  },
})
}

export default createTopicGate()

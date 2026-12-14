// Clef judgement for the `judgement` agent tool. Pure module: the artifacts plugin owns
// registration, this owns the Workers AI call and the response shapes so tests run without the plugin host.

const MODELS = {
  "clef-flash": "@cf/cloudflare/clef-flash",
  clef: "@cf/cloudflare/clef",
} as const

type Model = keyof typeof MODELS

export type JudgementInput = {
  question: string
  context?: string
  options?: string[]
  model?: string
}

function fail(message: string): never {
  throw new Error(message)
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

function noulProbability(value: unknown): number | undefined {
  if (typeof value === "number") return clamp01(value)
  if (typeof value !== "object" || value === null) return undefined
  const answer = value as { noul?: unknown; probability?: unknown }
  if (typeof answer.noul === "number") return clamp01(answer.noul)
  if (typeof answer.probability === "number") return clamp01(answer.probability)
  return undefined
}

function choiceProbability(value: unknown, choice: string): number {
  if (typeof value === "object" && value !== null) {
    const answer = value as { probabilities?: unknown; confidence?: unknown }
    if (Array.isArray(answer.probabilities)) {
      const match = answer.probabilities.find(
        (entry) => typeof entry === "object" && entry !== null && (entry as { value?: unknown }).value === choice,
      ) as { probability?: unknown } | undefined
      if (typeof match?.probability === "number") return clamp01(match.probability)
    } else if (typeof answer.probabilities === "object" && answer.probabilities !== null) {
      const probability = (answer.probabilities as Record<string, unknown>)[choice]
      if (typeof probability === "number") return clamp01(probability)
    }
    if (typeof answer.confidence === "number") return clamp01(answer.confidence)
  }
  return 0
}

/** Ask Clef on Workers AI for one judgement: a choice when options are given, otherwise a yes probability. */
export async function judgeClef(ai: Ai, input: JudgementInput) {
  const model = input.model ?? "clef-flash"
  if (model !== "clef-flash" && model !== "clef") fail('model must be "clef-flash" or "clef".')
  if (!ai?.run) fail("Workers AI binding (AI) is not configured.")

  const output = (await ai.run(MODELS[model as Model] as never, {
    model,
    state: {
      request: input.question,
      ...(input.context === undefined ? {} : { context: input.context }),
    },
    questions: {
      judgement: input.options
        ? {
            type: "choice",
            instructions: input.question,
            criteria: Object.fromEntries(input.options.map((option) => [option, option])),
          }
        : { type: "noul", instructions: input.question },
    },
  } as never)) as {
    model?: unknown
    answers?: Record<string, unknown>
    result?: { answers?: Record<string, unknown> }
  }

  const answer = (output?.answers ?? output?.result?.answers ?? {}).judgement
  const served = typeof output?.model === "string" ? output.model : model

  if (input.options) {
    const choice =
      typeof answer === "object" && answer !== null && !Array.isArray(answer)
        ? (answer as { choice?: unknown }).choice
        : undefined
    if (typeof choice !== "string") fail("Clef returned no choice for the supplied options.")
    return { model: served, choice, probability: choiceProbability(answer, choice) }
  }

  const probability = noulProbability(answer)
  if (probability === undefined) fail("Clef returned no probability for the question.")
  return { model: served, probability }
}

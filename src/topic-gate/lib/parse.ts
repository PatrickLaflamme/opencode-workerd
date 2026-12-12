// Pure decision helpers, no OpenCode dependency. Imported by index.ts and tested
// directly by test/parse.test.mjs.

export const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

export const decide = (different: number, depends: number, threshold: number, contextThreshold: number) =>
  different >= threshold && depends <= contextThreshold
    ? "split"
    : different >= threshold
      ? "unsure"
      : "stay"

const CONTINUATION = /^(y|yes|yep|ok|okay|sure|go|continue|proceed|do it|same|next|and|also|thanks|ty)\b/i
const isCommand = (text: string) => /^\/(?!split\b)/i.test(text)

// Session control and meta requests are never topic changes.
const META =
  /^(commit|push|stop|pause|resume|open a pr|create a pr|list the files|summarize (this|the) session|switch (to )?(the )?.*agent|what have we changed|explain your last answer|undo|revert)\b/i
// Confirmations and restatements open with a discourse marker.
const RESTATE =
  /^\s*(so|right|ok(ay)?\s+so|got it|to confirm|you mean|i see|makes sense|that makes sense)\b|\bthen\s*[.!?]?$/i
// Bare references that only make sense against the current turn.
const ANAPHORIC = /\b(still|again|the same|the second one|the first one|that one|this one|the other one)\b/i

export const guardOf = (text: string) => {
  if (isCommand(text)) return "command"
  if (META.test(text)) return "meta"
  if (RESTATE.test(text)) return "restate"
  if (ANAPHORIC.test(text)) return "anaphoric"
  if (CONTINUATION.test(text)) return "continuation"
  if (text.length < 12) return "short"
  return undefined
}

// Workers AI returns a noul answer as { noul: 0.93, type: "noul" }, older shapes
// as { probability }, and some paths as a bare number. All three appear in the
// wild; treating { noul } as 0 silently disables the dependency gate.
export const noulProbability = (value: any) => {
  if (typeof value === "number") return clamp01(value)
  if (typeof value?.noul === "number") return clamp01(value.noul)
  if (typeof value?.probability === "number") return clamp01(value.probability)
  return 0
}

export const choiceProbability = (answer: any, value: string) => {
  const probabilities = answer?.probabilities
  if (Array.isArray(probabilities)) return clamp01(probabilities.find((e: any) => e?.value === value)?.probability ?? 0)
  if (probabilities && typeof probabilities === "object") return clamp01(probabilities[value] ?? 0)
  return answer?.choice === value ? clamp01(answer?.confidence ?? 0) : 0
}

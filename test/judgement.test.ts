import { describe, expect, it, vi } from "vitest"
import { judgeClef } from "../src/judgement"

const fake = (response: unknown) => {
  const run = vi.fn(async () => response)
  return { run, ai: { run } as unknown as Parameters<typeof judgeClef>[0] }
}

describe("judgeClef", () => {
  it("asks clef-flash for a noul probability", async () => {
    const { run, ai } = fake({ model: "clef-flash", answers: { judgement: { type: "noul", noul: 0.91 } } })

    await expect(judgeClef(ai, { question: "Is this a new topic?" })).resolves.toEqual({
      model: "clef-flash",
      probability: 0.91,
    })
    expect(run).toHaveBeenCalledWith("@cf/cloudflare/clef-flash", {
      model: "clef-flash",
      state: { request: "Is this a new topic?" },
      questions: { judgement: { type: "noul", instructions: "Is this a new topic?" } },
    })
  })

  it("reads the REST envelope, a bare number, and the stronger model", async () => {
    const { run, ai } = fake({ result: { answers: { judgement: 0.4 } } })

    await expect(
      judgeClef(ai, { question: "Ship it?", context: "Tests pass.", model: "clef" }),
    ).resolves.toEqual({ model: "clef", probability: 0.4 })
    expect(run).toHaveBeenCalledWith("@cf/cloudflare/clef", {
      model: "clef",
      state: { request: "Ship it?", context: "Tests pass." },
      questions: { judgement: { type: "noul", instructions: "Ship it?" } },
    })
  })

  it("clamps out-of-range probabilities", async () => {
    const { ai } = fake({ answers: { judgement: { type: "noul", noul: 1.4 } } })
    await expect(judgeClef(ai, { question: "Certain?" })).resolves.toEqual({
      model: "clef-flash",
      probability: 1,
    })
  })

  it("reads choice confidence from array probabilities and sends the options as criteria", async () => {
    const { run, ai } = fake({
      answers: {
        judgement: {
          type: "choice",
          choice: "ship",
          probabilities: [
            { value: "ship", probability: 0.83 },
            { value: "hold", probability: 0.17 },
          ],
        },
      },
    })

    await expect(judgeClef(ai, { question: "Ship it?", options: ["ship", "hold"] })).resolves.toEqual({
      model: "clef-flash",
      choice: "ship",
      probability: 0.83,
    })
    expect((run.mock.calls[0] as unknown[])[1]).toMatchObject({
      questions: {
        judgement: {
          type: "choice",
          instructions: "Ship it?",
          criteria: { ship: "ship", hold: "hold" },
        },
      },
    })
  })

  it("reads a probability map and falls back to the answer confidence", async () => {
    const mapped = fake({ answers: { judgement: { choice: "ship", probabilities: { ship: 0.7 } } } })
    await expect(judgeClef(mapped.ai, { question: "Pick", options: ["ship", "hold"] })).resolves.toMatchObject({
      choice: "ship",
      probability: 0.7,
    })

    const fallback = fake({ answers: { judgement: { choice: "hold", confidence: 0.6 } } })
    await expect(judgeClef(fallback.ai, { question: "Pick", options: ["ship", "hold"] })).resolves.toMatchObject({
      choice: "hold",
      probability: 0.6,
    })
  })

  it("rejects a response with no choice", async () => {
    const { ai } = fake({ answers: { judgement: { type: "noul", noul: 0.9 } } })
    await expect(judgeClef(ai, { question: "Pick", options: ["ship", "hold"] })).rejects.toThrow(/no choice/)
  })

  it("rejects an unknown model", async () => {
    const { ai } = fake({})
    await expect(judgeClef(ai, { question: "Pick", model: "clef2" })).rejects.toThrow(/model must be/)
  })

  it("rejects a missing AI binding", async () => {
    await expect(judgeClef({} as Parameters<typeof judgeClef>[0], { question: "Pick" })).rejects.toThrow(/AI/)
  })
})

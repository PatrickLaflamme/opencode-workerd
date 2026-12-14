import { describe, expect, it, vi } from "vitest"
import { runClairic } from "../src/clairic"

const fake = (response: unknown) => {
  const run = vi.fn(async () => response)
  return { run, ai: { run } as unknown as Parameters<typeof runClairic>[0] }
}

describe("runClairic", () => {
  it("sends typed fields and returns the native answers", async () => {
    const { run, ai } = fake({
      model: "clairic-27b",
      answers: { total: { type: "number", value: 1080, confidence: 0.9999 } },
      truncated: false,
      usage: { input_tokens: 655, output_tokens: 0, passes: 3 },
    })

    await expect(
      runClairic(ai, {
        state: "4 pallets at $250.00 each, shipping $80.00.",
        fields: { total: { type: "number", decimals: 2, unit: "USD" } },
      }),
    ).resolves.toEqual({
      model: "clairic-27b",
      answers: { total: { type: "number", value: 1080, confidence: 0.9999 } },
      truncated: false,
      usage: { input_tokens: 655, output_tokens: 0, passes: 3 },
    })
    expect(run).toHaveBeenCalledWith("@cf/cloudflare/clairic", {
      model: "clairic",
      state: "4 pallets at $250.00 each, shipping $80.00.",
      fields: { total: { type: "number", decimals: 2, unit: "USD" } },
    })
  })

  it("forwards media, reference_date, and options without inventing a state", async () => {
    const { run, ai } = fake({
      model: "clairic-27b",
      answers: { label: { type: "text", value: "ok" } },
      truncated: false,
      usage: {},
    })
    const images = [{ content_type: "image/png", base64: "AAAA" }]
    const documents = ["data:application/pdf;base64,AAAA"]

    await runClairic(ai, {
      fields: { label: { type: "text" } },
      images,
      documents,
      reference_date: "2026-09-02",
      options: { include_quantiles: true, return_state_text: true },
    })

    const payload = (run.mock.calls[0] as unknown[])[1]
    expect(payload).toMatchObject({
      model: "clairic",
      fields: { label: { type: "text" } },
      images,
      documents,
      reference_date: "2026-09-02",
      options: { include_quantiles: true, return_state_text: true },
    })
    expect(payload).not.toHaveProperty("state")
  })

  it("returns state_text only when the model does", async () => {
    const { ai } = fake({
      model: "clairic-27b",
      answers: {},
      truncated: true,
      state_text: "hello",
      usage: {},
    })

    await expect(runClairic(ai, { state: "hello", fields: { x: { type: "text" } } })).resolves.toMatchObject({
      state_text: "hello",
      truncated: true,
    })
  })

  it("rejects a request with no state and no media", async () => {
    const { ai } = fake({})
    await expect(runClairic(ai, { fields: { x: { type: "text" } } })).rejects.toThrow(/state is required/)
  })

  it("rejects a response without answers", async () => {
    const { ai } = fake({ model: "clairic-27b" })
    await expect(runClairic(ai, { state: "x", fields: { y: { type: "text" } } })).rejects.toThrow(/no answers/)
  })

  it("rejects a missing AI binding", async () => {
    await expect(
      runClairic({} as Parameters<typeof runClairic>[0], { state: "x", fields: { y: { type: "text" } } }),
    ).rejects.toThrow(/AI/)
  })
})

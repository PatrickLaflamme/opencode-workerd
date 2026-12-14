// Clairic extraction for the `clairic` agent tool. Pure module: the artifacts plugin owns
// registration, this owns the Workers AI call and the response envelope so tests run without the plugin host.

export type ClairicInput = {
  state?: string
  fields: Record<string, unknown>
  images?: unknown[]
  documents?: unknown[]
  reference_date?: string
  options?: Record<string, unknown>
}

export type ClairicResponse = {
  model: string
  answers: Record<string, unknown>
  truncated: boolean
  state_text?: string
  usage: Record<string, unknown>
}

function fail(message: string): never {
  throw new Error(message)
}

/** Ask Clairic for one typed answer per field. Text, images, and PDFs are all optional, but not all at once empty. */
export async function runClairic(ai: Ai, input: ClairicInput): Promise<ClairicResponse> {
  if (!ai?.run) fail("Workers AI binding (AI) is not configured.")
  if (!input.state && !input.images?.length && !input.documents?.length)
    fail("state is required unless images or documents are supplied.")

  const output = (await ai.run("@cf/cloudflare/clairic", {
    model: "clairic",
    ...(input.state === undefined ? {} : { state: input.state }),
    fields: input.fields,
    ...(input.images === undefined ? {} : { images: input.images }),
    ...(input.documents === undefined ? {} : { documents: input.documents }),
    ...(input.reference_date === undefined ? {} : { reference_date: input.reference_date }),
    ...(input.options === undefined ? {} : { options: input.options }),
  } as never)) as Partial<ClairicResponse> | undefined

  if (!output || typeof output.answers !== "object" || output.answers === null) fail("Clairic returned no answers.")
  return {
    model: typeof output.model === "string" ? output.model : "clairic-27b",
    answers: output.answers,
    truncated: output.truncated === true,
    ...(typeof output.state_text === "string" ? { state_text: output.state_text } : {}),
    usage: typeof output.usage === "object" && output.usage !== null ? output.usage : {},
  }
}

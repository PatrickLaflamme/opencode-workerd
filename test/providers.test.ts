import { describe, expect, it } from "vitest"
import { AI_GATEWAY_ID, CLOUDFLARE_MODELS, DEFAULT_MODEL, aiGatewayBaseURL, modelProviders } from "../src/providers"

const ACCOUNT = "0123456789abcdef0123456789abcdef"
const env = { R2_ACCOUNT_ID: ACCOUNT, ISOQUANT_API_KEY: "iso-key", CLOUDFLARE_AI_GATEWAY_TOKEN: "cf-gw-token" }

describe("model providers", () => {
  it("keeps Isoquant DeepSeek as the default model and it resolves to a configured provider/model", () => {
    expect(DEFAULT_MODEL).toBe("isoquant/deepseek-v4.1-flash-1017-fast")
    const [provider, ...rest] = DEFAULT_MODEL.split("/")
    const providers = modelProviders(env) as Record<string, { models: Record<string, unknown> }>
    expect(providers[provider]?.models[rest.join("/")]).toBeDefined()
  })

  it("points the cloudflare provider at the account's AI Gateway Unified API with the default gateway", () => {
    const cf = modelProviders(env).cloudflare
    expect(cf.package).toBe("@opencode/ai/providers/openai-compatible")
    expect(cf.settings.baseURL).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1`)
    expect(cf.headers).toEqual({ "cf-aig-gateway-id": "default" })
    expect(AI_GATEWAY_ID).toBe("default")
  })

  it("uses CLOUDFLARE_AI_GATEWAY_TOKEN for the cloudflare provider and ISOQUANT_API_KEY for isoquant (never swapped)", () => {
    const p = modelProviders(env)
    expect(p.cloudflare.settings.apiKey).toBe("cf-gw-token")
    expect(p.isoquant.settings.apiKey).toBe("iso-key")
    expect(p.isoquant.headers).toEqual({ "Isoquant-ZDR": "required" })
  })

  it("lists vendor/model ids for third-party models and @cf/ ids for Workers AI, all chat models with names", () => {
    const ids = Object.keys(CLOUDFLARE_MODELS)
    expect(ids).toContain("openai/gpt-6.2-sol")
    expect(ids).toContain("@cf/meta/llama-3.3-70b-instruct-fp8-fast")
    for (const [id, m] of Object.entries(CLOUDFLARE_MODELS)) {
      expect(id).toMatch(/^(@cf\/[a-z0-9-]+\/[a-z0-9.-]+|[a-z0-9-]+\/[a-z0-9.-]+)$/)
      expect(m.type).toBe("chat")
      expect(m.name.length).toBeGreaterThan(3)
    }
  })

  it("builds the gateway URL from the account id", () => {
    expect(aiGatewayBaseURL("abc")).toBe("https://api.cloudflare.com/client/v4/accounts/abc/ai/v1")
  })
})

// Model provider configuration for the opencode instance (pure: no Workers runtime imports, so it is unit-tested in Node).

export interface ProviderEnv {
  R2_ACCOUNT_ID?: string
  ISOQUANT_API_KEY?: string
  // Cloudflare API token with AI Gateway Run, used by the `cloudflare` model provider.
  CLOUDFLARE_AI_GATEWAY_TOKEN?: string
}

export const DEFAULT_MODEL = "isoquant/deepseek-v4.1-flash-1017-fast"
export const AI_GATEWAY_ID = "default"

type ModelEntry = { name: string; type: "chat" }

export const CLOUDFLARE_MODELS: Record<string, ModelEntry> = {
  "openai/gpt-6.2-sol": { name: "GPT-6.2 Sol (Cloudflare)", type: "chat" },
  "openai/gpt-6.2-astra": { name: "GPT-6.2 Astra (Cloudflare)", type: "chat" },
  "anthropic/claude-opus-5.5": { name: "Claude Opus 5.5 (Cloudflare)", type: "chat" },
  "anthropic/claude-sonnet-5.5": { name: "Claude Sonnet 5.5 (Cloudflare)", type: "chat" },
  "google/gemini-4-argon": { name: "Gemini 4 Argon (Cloudflare)", type: "chat" },
  "xai/grok-4.7": { name: "Grok 4.7 (Cloudflare)", type: "chat" },
  "z-ai/glm-5.3": { name: "GLM 5.3 (Cloudflare)", type: "chat" },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { name: "Llama 3.3 70B (Workers AI)", type: "chat" },
}

/** Unified API (OpenAI-compatible) endpoint of the account's AI Gateway. */
export function aiGatewayBaseURL(accountId: string | undefined): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`
}

export function modelProviders(env: ProviderEnv) {
  return {
    isoquant: {
      name: "Isoquant",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://api.isoquant.ai/v1", apiKey: env.ISOQUANT_API_KEY },
      headers: { "Isoquant-ZDR": "required" },
      models: {
        "deepseek-v4.1-flash-1017-fast": { name: "DeepSeek V4.1 Flash (Isoquant)", type: "chat" },
        "glm-5.3-flash": { name: "GLM 5.3 Flash (Isoquant)", type: "chat" },
      },
    },
    // Account's default AI Gateway (Unified API, OpenAI-compatible). Third-party models are billed through
    // Cloudflare Unified Billing; Workers AI models use @cf/... or provider/model IDs from
    // GET /accounts/{account_id}/ai/models?task=Text Generation.
    cloudflare: {
      name: "Cloudflare AI Gateway (default)",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: aiGatewayBaseURL(env.R2_ACCOUNT_ID), apiKey: env.CLOUDFLARE_AI_GATEWAY_TOKEN },
      headers: { "cf-aig-gateway-id": AI_GATEWAY_ID },
      models: CLOUDFLARE_MODELS,
    },
  }
}

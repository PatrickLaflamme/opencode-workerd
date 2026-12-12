import { describe, expect, it } from "vitest"
import {
  activeVersion,
  handleRelease,
  parseTree,
  parseVersionId,
  publicOrigin,
  redact,
  releaseOnly,
  releaseSecrets,
  role,
  versionOf,
  type ReleaseEnv,
} from "../src/release"

const env = (over: Partial<ReleaseEnv> = {}) => ({ R2_ACCOUNT_ID: "acct", ...over }) as ReleaseEnv

describe("role and origins", () => {
  it("treats only test/backup as non-primary roles", () => {
    expect(role(env({ ROLE: "test" }))).toBe("test")
    expect(role(env({ ROLE: "backup" }))).toBe("backup")
    expect(role(env({ ROLE: "primary" }))).toBe("primary")
    expect(role(env({ ROLE: "BACKUP" }))).toBe("primary")
    expect(role(env())).toBe("primary")
  })

  it("strips trailing slashes from PUBLIC_ORIGIN and defaults to the primary domain", () => {
    expect(publicOrigin(env({ PUBLIC_ORIGIN: "https://opencode-test.example.com//" }))).toBe("https://opencode-test.example.com")
    expect(publicOrigin(env())).toBe("https://opencode.example.com")
  })
})

describe("release-only callers", () => {
  const e = env({ RELEASE_ONLY_CLIENT_IDS: " abc.access , def.access ,," })
  it("matches the Access service-token common_name against RELEASE_ONLY_CLIENT_IDS", () => {
    expect(releaseOnly(e, { common_name: "abc.access" })).toBe(true)
    expect(releaseOnly(e, { common_name: "def.access" })).toBe(true)
  })
  it("does not restrict other identities, users without common_name, or when the list is empty", () => {
    expect(releaseOnly(e, { common_name: "xyz.access" })).toBe(false)
    expect(releaseOnly(e, { email: "user@example.com" })).toBe(false)
    expect(releaseOnly(e, { common_name: "" })).toBe(false)
    expect(releaseOnly(env(), { common_name: "abc.access" })).toBe(false)
  })
})

describe("secrets and logs", () => {
  it("collects only configured release secrets", () => {
    expect(releaseSecrets(env({ TEST_DEPLOY_TOKEN: "t1", PRIMARY_ACCESS_CLIENT_SECRET: "s1" })).sort()).toEqual(["s1", "t1"])
    expect(releaseSecrets(env())).toEqual([])
  })
  it("redacts every occurrence of each secret and ignores missing ones", () => {
    expect(redact("a TOKEN b TOKEN c sec", ["TOKEN", undefined, "sec"])).toBe("a [redacted] b [redacted] c [redacted]")
    expect(redact("nothing here", [undefined])).toBe("nothing here")
  })
})

describe("wrangler output and deployments", () => {
  it("parses the version id from wrangler deploy and versions upload output", () => {
    const id = "29b6f64b-a0ba-4baf-b9a7-ef30611e8096"
    expect(parseVersionId(`Uploaded x\nDeployed x triggers\nCurrent Version ID: ${id}\n`)).toBe(id)
    expect(parseVersionId(`Worker Version ID: ${id}`)).toBe(id)
    expect(parseVersionId("✘ [ERROR] build failed")).toBeUndefined()
  })
  it("parses the git tree from a release fingerprint or deployment message", () => {
    const tree = "a".repeat(40)
    expect(parseTree(`oc-release tree=${tree} head=0123456789ab dirty=0`)).toBe(tree)
    expect(parseTree("tree=abc123 head=x")).toBeUndefined()
    expect(parseTree("")).toBeUndefined()
  })
  it("picks the version with the most traffic as the active one", () => {
    expect(activeVersion({ versions: [{ version_id: "a", percentage: 10 }, { version_id: "b", percentage: 90 }] })).toBe("b")
    expect(activeVersion({ versions: [{ version_id: "only", percentage: 100 }] })).toBe("only")
    expect(activeVersion(undefined)).toBeUndefined()
  })
  it("reports the Worker version metadata", () => {
    expect(versionOf(env({ CF_VERSION: { id: "v1", tag: "t", timestamp: "now" } as never }))).toEqual({ id: "v1", tag: "t", timestamp: "now" })
  })
})

describe("handleRelease routing", () => {
  const health = async () => ({ do_version: "v1", instance: "i", info: {}, plugins: [] })
  it("serves /release/health with role, origin and DO health on every role", async () => {
    for (const r of ["primary", "test", "backup"]) {
      const res = await handleRelease(new Request("https://x/release/health"), env({ ROLE: r, PUBLIC_ORIGIN: `https://${r}.example/` }), health, "t")
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.role).toBe(r)
      expect(body.origin).toBe(`https://${r}.example`)
      expect(res.headers.get("cache-control")).toBe("no-store")
    }
  })
  it("does not expose backup-only endpoints on primary or test", async () => {
    for (const r of ["primary", "test"]) {
      const res = await handleRelease(new Request("https://x/release/rollback", { method: "POST", body: "{}" }), env({ ROLE: r }), health, "t")
      expect(res.status).toBe(404)
    }
  })
  it("returns 500 with the error text when DO health fails", async () => {
    const res = await handleRelease(new Request("https://x/release/health"), env(), async () => { throw new Error("boom") }, "t")
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "boom" })
  })
})

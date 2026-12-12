import { execFileSync } from "node:child_process"
import { describe, expect, it } from "vitest"

// Source scripts/artifact.sh's commit_sha() in isolation and run it with a controlled environment.
const run = (env: Record<string, string>) => {
  const script = `die() { echo "artifact: $*" >&2; exit 1; }; source <(sed -n '/^is_sha()/,/^}/p' scripts/artifact.sh); commit_sha`
  try {
    return { code: 0, out: execFileSync("bash", ["-c", script], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" }).trim() }
  } catch (e) {
    return { code: (e as { status: number }).status, out: "" }
  }
}
const SHA = "a".repeat(40)

describe("artifact.sh commit_sha", () => {
  it("uses WORKERS_CI_COMMIT_SHA when it is a full sha", () => {
    expect(run({ WORKERS_CI_COMMIT_SHA: SHA })).toEqual({ code: 0, out: SHA })
  })
  it("ignores a branch name (manual Workers Builds) and falls back to git HEAD, which is a full sha", () => {
    const r = run({ WORKERS_CI_COMMIT_SHA: "main" })
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^[0-9a-f]{40}$/)
  })
})

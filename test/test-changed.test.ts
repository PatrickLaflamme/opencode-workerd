import { describe, expect, it } from "vitest"
import { FULL_RUN_FILES, planTestRun } from "../scripts/test-changed.mjs"

describe("test:changed selection", () => {
  it("runs everything when the base commit is unknown (shallow clone, first build)", () => {
    expect(planTestRun(null).mode).toBe("full")
  })
  it("runs everything when dependencies, Worker config or test config change", () => {
    for (const f of FULL_RUN_FILES) expect(planTestRun(["src/index.ts", f]).mode).toBe("full")
    expect(FULL_RUN_FILES).toEqual(expect.arrayContaining(["package-lock.json", "wrangler.jsonc", "vitest.config.mts"]))
  })
  it("runs related tests for changed source and test files only", () => {
    const plan = planTestRun(["src/providers.ts", "README.md", "test/release.test.ts", "tools/x.py", "scripts/test-changed.mjs"])
    expect(plan.mode).toBe("related")
    expect(plan.files).toEqual(["src/providers.ts", "test/release.test.ts", "scripts/test-changed.mjs"])
  })
  it("runs nothing (and passes) for doc-only or tooling-only commits", () => {
    expect(planTestRun(["README.md", "tools/agent-e2e.py", "container/Dockerfile"]).mode).toBe("none")
    expect(planTestRun([]).mode).toBe("none")
  })
})

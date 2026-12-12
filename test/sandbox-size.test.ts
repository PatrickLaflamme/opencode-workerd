import { describe, expect, it } from "vitest"
import { BUILD_PROJECT_INSTANCE, DEFAULT_INSTANCE, instanceFor } from "../src/sandbox-size"

describe("container instance sizing", () => {
  it("gives the self-editing opencode-workerd project 4 GiB (standard-1) so npm ci + tsc + wrangler fit", () => {
    expect(instanceFor("opencode-workerd")).toBe("standard-1")
    expect(BUILD_PROJECT_INSTANCE).toBe("standard-1")
  })

  it("keeps every other project on lite (256 MiB)", () => {
    for (const p of ["default", "opencode-workerd-test", "Opencode-Workerd", "other", ""]) expect(instanceFor(p)).toBe("lite")
    expect(DEFAULT_INSTANCE).toBe("lite")
  })
})

#!/usr/bin/env node
// Run only the tests affected by a change (used by the opencode-workerd-test build); falls back to the full suite when the
// base is unknown or a change can affect every test.
//   BASE: $TEST_BASE, else the `last-promoted` tag, else HEAD~1. If BASE is not in the clone (shallow), run everything.
//   Full run if package.json, package-lock.json, wrangler.jsonc, vitest.config.* or tsconfig.json changed.
//   Otherwise: vitest related --run --passWithNoTests <changed src/test files> (nothing relevant changed -> no tests, pass).
import { execFileSync, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"

export const FULL_RUN_FILES = ["package.json", "package-lock.json", "wrangler.jsonc", "vitest.config.mts", "vitest.config.ts", "tsconfig.json"]

/** Decide what to run for a list of changed paths (repo-relative). `null` means the base commit is unknown. */
export function planTestRun(changed) {
  if (changed === null) return { mode: "full", reason: "base commit not reachable" }
  const full = changed.filter((f) => FULL_RUN_FILES.includes(f))
  if (full.length) return { mode: "full", reason: `changed: ${full.join(", ")}` }
  const relevant = changed.filter((f) => /^(src|test)\/.*\.(ts|mts|js|mjs)$/.test(f) || /^scripts\/.*\.mjs$/.test(f))
  if (!relevant.length) return { mode: "none", reason: "no source or test files changed", files: [] }
  return { mode: "related", reason: `${relevant.length} changed file(s)`, files: relevant }
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
const tryGit = (...args) => {
  try {
    return git(...args)
  } catch {
    return undefined
  }
}

export function resolveBase(env = process.env) {
  // An explicit TEST_BASE that is not in the clone means "unknown base": run everything rather than guess.
  if (env.TEST_BASE) {
    const sha = tryGit("rev-parse", "-q", "--verify", `${env.TEST_BASE}^{commit}`)
    return sha ? { ref: env.TEST_BASE, sha } : undefined
  }
  for (const ref of ["last-promoted", "HEAD~1"]) {
    if (!ref) continue
    const sha = tryGit("rev-parse", "-q", "--verify", `${ref}^{commit}`)
    if (sha) return { ref, sha }
  }
  return undefined
}

export function changedFiles(base) {
  if (!base) return null
  const out = tryGit("diff", "--name-only", base.sha, "--")
  const untracked = tryGit("ls-files", "--others", "--exclude-standard") ?? ""
  if (out === undefined) return null
  return [...new Set([...out.split("\n"), ...untracked.split("\n")].filter(Boolean))]
}

function main() {
  const base = resolveBase()
  const plan = planTestRun(changedFiles(base))
  console.log(`test:changed base=${base ? `${base.ref} (${base.sha.slice(0, 12)})` : "none"} mode=${plan.mode}: ${plan.reason}`)
  const args =
    plan.mode === "full" ? ["vitest", "run"] : ["vitest", "related", "--run", "--passWithNoTests", ...(plan.files ?? [])]
  if (plan.mode === "none") {
    console.log("nothing to test")
    process.exit(0)
  }
  const r = spawnSync("npx", args, { stdio: "inherit" })
  process.exit(r.status ?? 1)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main()

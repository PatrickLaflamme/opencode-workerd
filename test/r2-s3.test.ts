import { describe, expect, it } from "vitest"
import { signedRequest } from "../scripts/r2-s3.mjs"

describe("R2 S3 SigV4 signing", () => {
  const base = { account: "acct", bucket: "opencode-workerd-projects", key: "release-artifacts/abc/index.js", accessKey: "AK", secretKey: "SK", now: new Date("2026-12-11T15:00:00Z") }
  it("targets the account's R2 S3 endpoint with a path-style, encoded key", () => {
    const r = signedRequest({ ...base, method: "GET" })
    expect(r.url).toBe("https://acct.r2.cloudflarestorage.com/opencode-workerd-projects/release-artifacts/abc/index.js")
    expect(r.headers["x-amz-date"]).toBe("20261211T150000Z")
  })
  it("signs the payload hash and region auto, never putting the secret in headers", () => {
    const r = signedRequest({ ...base, method: "PUT", body: Buffer.from("hello"), contentType: "application/javascript" })
    expect(r.headers["x-amz-content-sha256"]).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
    expect(r.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/20261211\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    expect(JSON.stringify(r.headers)).not.toContain("SK")
  })
  it("is deterministic for the same input and changes with the body", () => {
    const a = signedRequest({ ...base, method: "PUT", body: Buffer.from("a") }).headers.authorization
    expect(signedRequest({ ...base, method: "PUT", body: Buffer.from("a") }).headers.authorization).toBe(a)
    expect(signedRequest({ ...base, method: "PUT", body: Buffer.from("b") }).headers.authorization).not.toBe(a)
  })
})

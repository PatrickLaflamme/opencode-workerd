#!/usr/bin/env node
// Minimal R2 S3 client (SigV4, Node stdlib only) for release artifacts:
//   node scripts/r2-s3.mjs put <bucket> <key> <file> [content-type]
//   node scripts/r2-s3.mjs get <bucket> <key> <file>
// Env: R2_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID), R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY. Credentials are never printed.
import { createHash, createHmac } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

const hmac = (k, s) => createHmac("sha256", k).update(s).digest()
const hex = (b) => createHash("sha256").update(b).digest("hex")
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())

export function signedRequest({ method, account, bucket, key, body = Buffer.alloc(0), contentType, accessKey, secretKey, now = new Date() }) {
  const host = `${account}.r2.cloudflarestorage.com`
  const path = `/${enc(bucket)}/${key.split("/").map(enc).join("/")}`
  const amz = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")
  const date = amz.slice(0, 8)
  const payload = hex(body)
  const headers = { host, "x-amz-content-sha256": payload, "x-amz-date": amz, ...(contentType ? { "content-type": contentType } : {}) }
  const names = Object.keys(headers).sort()
  const canonical = [method, path, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payload].join("\n")
  const scope = `${date}/auto/s3/aws4_request`
  const toSign = ["AWS4-HMAC-SHA256", amz, scope, hex(canonical)].join("\n")
  const kSig = ["auto", "s3", "aws4_request"].reduce(hmac, hmac("AWS4" + secretKey, date))
  const signature = createHmac("sha256", kSig).update(toSign).digest("hex")
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`
  delete headers.host
  return { url: `https://${host}${path}`, headers }
}

async function main() {
  const [op, bucket, key, file, contentType] = process.argv.slice(2)
  const account = process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID
  const accessKey = process.env.R2_ACCESS_KEY_ID
  const secretKey = process.env.R2_SECRET_ACCESS_KEY
  if (!["put", "get"].includes(op) || !bucket || !key || !file) throw new Error("usage: r2-s3.mjs put|get <bucket> <key> <file> [content-type]")
  if (!account || !accessKey || !secretKey) throw new Error("R2_ACCOUNT_ID/CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY are required")
  const body = op === "put" ? readFileSync(file) : undefined
  const { url, headers } = signedRequest({ method: op === "put" ? "PUT" : "GET", account, bucket, key, body, contentType, accessKey, secretKey })
  const res = await fetch(url, { method: op === "put" ? "PUT" : "GET", headers, body })
  if (!res.ok) throw new Error(`R2 ${op} ${bucket}/${key}: HTTP ${res.status}`)
  if (op === "get") writeFileSync(file, Buffer.from(await res.arrayBuffer()))
  console.log(`r2 ${op} ok: ${bucket}/${key}`)
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) main().catch((e) => { console.error(e.message); process.exit(1) })

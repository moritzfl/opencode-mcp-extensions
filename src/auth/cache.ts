import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

export type EncryptedCache = {
  version: 1
  alg: "A256GCM"
  iv: string
  tag: string
  data: string
}

const algorithm = "aes-256-gcm"

function keyBytes(value: string) {
  const key = Buffer.from(value, "base64url")
  if (key.length !== 32) throw new Error("Invalid SSO cache key.")
  return key
}

export function encryptCache(value: string, key: string, aad: string): EncryptedCache {
  const iv = randomBytes(12)
  const cipher = createCipheriv(algorithm, keyBytes(key), iv)
  cipher.setAAD(Buffer.from(aad))
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
  return {
    version: 1,
    alg: "A256GCM",
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    data: data.toString("base64url"),
  }
}

export function decryptCache(value: EncryptedCache, key: string, aad: string) {
  if (value.version !== 1 || value.alg !== "A256GCM") throw new Error("Unsupported SSO cache format.")
  const decipher = createDecipheriv(algorithm, keyBytes(key), Buffer.from(value.iv, "base64url"))
  decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(Buffer.from(value.tag, "base64url"))
  return Buffer.concat([decipher.update(Buffer.from(value.data, "base64url")), decipher.final()]).toString("utf8")
}

export function newCacheKey() {
  return randomBytes(32).toString("base64url")
}

#!/usr/bin/env node
// 开发脚本用的加密登录/注册助手，和前端 src/api/authCrypto.ts 用同一套数字信封
// （随机 AES-256-GCM 加密凭证 JSON，RSA-OAEP(SHA-256) 包裹 AES 密钥，nonce 一次性）。需要 Node 20+。
//
// 用法：node auth-token.mjs <baseUrl> <login|register> <email> <password> [nickname]
// 输出：服务端返回的 Result JSON，并额外带上 HTTP 状态码 status，例如
//       {"status":200,"code":0,"message":"ok","data":{"token":"...","user":{...}}}
//       HTTP 非 2xx 时退出码为 1，便于脚本判断。

const [base, action, email, password, nickname] = process.argv.slice(2)
if (!base || !['login', 'register'].includes(action) || !email || !password) {
  console.error('用法: node auth-token.mjs <baseUrl> <login|register> <email> <password> [nickname]')
  process.exit(2)
}

const subtle = globalThis.crypto.subtle
const b64 = (buf) => Buffer.from(buf).toString('base64')

const challengeRes = await fetch(`${base}/api/auth/challenge`, { method: 'POST' })
const challenge = (await challengeRes.json()).data
if (!challenge?.nonce) {
  console.error('取登录挑战失败：HTTP', challengeRes.status)
  process.exit(1)
}

const publicKey = await subtle.importKey(
  'spki',
  Buffer.from(challenge.publicKey, 'base64'),
  { name: 'RSA-OAEP', hash: 'SHA-256' },
  false,
  ['wrapKey'],
)
const aesKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
const iv = crypto.getRandomValues(new Uint8Array(12))
const payload = { nonce: challenge.nonce, email, password, ...(nickname ? { nickname } : {}) }
const data = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(JSON.stringify(payload)))
const key = await subtle.wrapKey('raw', aesKey, publicKey, { name: 'RSA-OAEP' })

const res = await fetch(`${base}/api/auth/${action}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ key: b64(key), iv: b64(iv), data: b64(data) }),
})
const text = await res.text()
let body
try {
  body = JSON.parse(text)
} catch {
  body = { code: -1, message: text }
}
process.stdout.write(JSON.stringify({ status: res.status, ...body }))
process.exit(res.ok ? 0 : 1)

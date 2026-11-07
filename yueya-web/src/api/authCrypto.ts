import { api } from './client'

interface Challenge {
  nonce: string
  publicKey: string
  expiresIn: number
}

/** 发给 /auth/login、/auth/register 的加密信封，三个字段都是 Base64。 */
export interface SealedRequest {
  key: string
  iv: string
  data: string
}

/**
 * 登录凭证传输加密（数字信封），与后端 CredentialCryptoService 对应：
 * 先向后端取一次性 nonce 和 RSA 公钥；用随机 AES-256-GCM 密钥加密 {…payload, nonce} JSON，
 * 再用 RSA-OAEP(SHA-256) 包裹 AES 密钥。后端解开后核销 nonce，所以同一份密文只能用一次。
 * 这只是 HTTPS 之外多一层保护（请求体、代理、日志里不再有明文密码），不能替代 HTTPS。
 * 每次提交前调用，不要缓存结果：nonce 很快过期，后端重启后公钥也会换。
 */
export async function sealCredentials(payload: Record<string, unknown>): Promise<SealedRequest> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('当前页面不是安全上下文（需要 HTTPS 或 localhost），无法加密登录信息')
  }
  const challenge = await api<Challenge>('/auth/challenge', { method: 'POST' })

  const publicKey = await subtle.importKey(
    'spki',
    fromBase64(challenge.publicKey),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['wrapKey'],
  )
  const aesKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plaintext = new TextEncoder().encode(JSON.stringify({ ...payload, nonce: challenge.nonce }))

  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext)
  const wrappedKey = await subtle.wrapKey('raw', aesKey, publicKey, { name: 'RSA-OAEP' })

  return { key: toBase64(wrappedKey), iv: toBase64(iv), data: toBase64(data) }
}

function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

function fromBase64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
}

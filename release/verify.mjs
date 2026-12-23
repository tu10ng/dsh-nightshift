import { createHash, verify } from 'node:crypto'

export const validVersion = value => typeof value === 'string' && /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/.test(value)
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const channel = 'tu10ng/dsh-nightshift'
export const assets = ['plugin.tgz', 'runtime.gz', 'server.mjs']

export function authenticate(bytes, key) {
  const { payload, signature } = JSON.parse(bytes)
  if (typeof payload !== 'string' || !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
    throw new Error('发布签名验证失败')
  }
  const info = JSON.parse(payload)
  if (info.channel !== channel || !validVersion(info.version) || typeof info.notes !== 'string' ||
      info.format !== 1 || info.protocol !== 2 || info.data !== 1 || info.loader !== 1 ||
      !assets.every(name => /^[a-f0-9]{64}$/.test(info.files?.[name]))) throw new Error('不兼容的发布清单，请检查升级说明')
  return info
}

export function checked(bytes, info, name) {
  if (digest(bytes) !== info.files[name]) throw new Error(`${name} 完整性校验失败`)
  return bytes
}

export async function download(url, max = 32 * 1024 * 1024, github = false) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: github ? 'follow' : 'error' })
  if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > max) throw new Error('下载超过大小限制')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

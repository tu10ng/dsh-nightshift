import { createHash, verify } from 'node:crypto'

const versionPattern = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})(?:-preview\.(0|[1-9]\d{0,6}))?$/
export const validVersion = value => typeof value === 'string' && versionPattern.test(value)
export const isPreview = value => validVersion(value) && value.includes('-preview.')
// The original hot loader accepts only three numeric components, each at
// most seven digits. Reserve a disjoint range; never truncate a component.
export function loaderVersion(version) {
  if (!isPreview(version)) return version
  const [, major, minor, patch, sequence] = versionPattern.exec(version)
  if (+major >= 1_000_000 || +minor >= 10_000 || +patch >= 1000) throw new Error('预览版本超出兼容引导范围')
  return `${9_000_000 + Number(major)}.${Number(minor) * 1000 + Number(patch)}.${sequence}`
}
export const reservedVersion = version => typeof version === 'string' && /^9\d{6}\./.test(version)

export function newer(a, b) {
  if (!validVersion(a) || !validVersion(b)) throw new Error('无效版本号')
  const left = versionPattern.exec(a), right = versionPattern.exec(b)
  // Stable follows every preview of the same major.minor.patch.
  for (let i = 1; i <= 4; i++) {
    if (left[i] !== right[i]) return Number(left[i] ?? Infinity) > Number(right[i] ?? Infinity)
  }
  return false
}
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const channel = 'tu10ng/dsh-nightshift'
export const assets = ['plugin.tgz', 'runtime.gz', 'server.mjs']

function signedInfo({ payload, signature }, key) {
  if (typeof payload !== 'string' || !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
    throw new Error('发布签名验证失败')
  }
  return JSON.parse(payload)
}

export function authenticate(bytes, key) {
  const info = signedInfo(JSON.parse(bytes), key)
  if (reservedVersion(info.version)) throw new Error('引导专用清单不能作为发布版本')
  const preview = isPreview(info.version)
  const required = preview ? ['runtime.gz'] : assets
  if (info.channel !== channel || !validVersion(info.version) || typeof info.notes !== 'string' ||
      info.format !== 1 || info.protocol !== 2 || info.data !== 1 || info.loader !== (preview ? 2 : 1) ||
      (preview && Object.keys(info.files ?? {}).length !== 1) ||
      !required.every(name => /^[a-f0-9]{64}$/.test(info.files?.[name]))) throw new Error('不兼容的发布清单，请检查升级说明')
  if (info.hotLoader) {
    const inner = signedInfo(info.hotLoader, key)
    if (!preview || inner.version !== loaderVersion(info.version) || inner.preview !== info.version || inner.loader !== 1 ||
        !['channel', 'format', 'protocol', 'data', 'dsh', 'node'].every(k => inner[k] === info[k]) ||
        !assets.every(name => inner.files?.[name] === info.files['runtime.gz'])) throw new Error('预览引导清单不匹配')
  }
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

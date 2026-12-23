import { mkdir, readFile, rename, writeFile, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { assets, authenticate, channel, checked, download, validVersion } from '../release/verify.mjs'

const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0
export async function createCatalog(root, bundled, log, fetchAsset = download) {
  const key = await readFile(path.join(bundled, 'public.pem'))
  const manifest = async folder => authenticate(await readFile(path.join(folder, 'release.json')), key)
  const initial = await manifest(bundled)
  const cache = path.join(root, 'versions')
  await mkdir(cache, { recursive: true })
  function folder(version) {
    if (!validVersion(version)) throw new Error('无效版本号')
    return version === initial.version ? bundled : path.join(cache, version)
  }
  async function resolveVersion(version) {
    const location = folder(version)
    const file = name => path.join(location, name)
    const info = await manifest(location)
    if (info.version !== version) throw new Error('版本与清单不一致')
    for (const name of assets) checked(await readFile(file(name)), info, name)
    return { entry: file('server.mjs'), updates: { version, manifest: file('release.json'), plugin: file('plugin.tgz'), runtime: file('runtime.gz') } }
  }
  const base = `https://github.com/${channel}/releases`
  async function check(current) {
    const bytes = await fetchAsset(`${base}/latest/download/release.json`, 128 * 1024, true)
    return prepare(current, bytes, (version, name) => fetchAsset(`${base}/download/v${version}/${name}`, 32 * 1024 * 1024, true))
  }
  async function importPackage(current, raw) {
    let files
    try { files = JSON.parse(raw) } catch { throw new Error('请选择正式发布的 update.nightshift 文件') }
    function decode(name, limit = 32 * 1024 * 1024) {
      if (typeof files?.[name] !== 'string' || Buffer.byteLength(files[name], 'base64') > limit) throw new Error(`离线包缺失或文件过大：${name}`)
      return Buffer.from(files[name], 'base64')
    }
    const result = await prepare(current, decode('release.json', 128 * 1024), (_, name) => decode(name), true)
    if (!result) throw new Error('只能导入比当前版本新的正式包')
    return result
  }
  async function prepare(current, bytes, get, offline = false) {
    const info = authenticate(bytes, key)
    if (!newer(info.version, current)) return null
    if (!/^[a-f0-9]{64}$/.test(info.files['manager.gz'])) throw new Error('此版本缺少已签名的管理程序')
    const names = [...assets, 'manager.gz']
    if (offline) for (const name of names) checked(await get(info.version, name), info, name)
    if (info.node !== initial.node || info.dsh !== initial.dsh) throw new Error('新版更改了运行环境要求，请先核对 DSH 和 Node.js 版本')
    const target = folder(info.version)
    try {
      const cached = await readFile(path.join(target, 'release.json'))
      if (!cached.equals(bytes)) throw new Error('同一版本的发布清单发生变化，拒绝覆盖')
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      const staging = await mkdtemp(path.join(cache, '.download-'))
      try {
        for (const name of names) {
          log(`${offline ? '导入' : '下载'} ${info.version} · ${name}`)
          const content = await get(info.version, name)
          await writeFile(path.join(staging, name), checked(content, info, name))
        }
        await writeFile(path.join(staging, 'release.json'), bytes)
        await rename(staging, target)
      } finally {
        if (path.dirname(staging) === cache && path.basename(staging).startsWith('.download-')) await rm(staging, { recursive: true, force: true })
      }
    }
    await resolveVersion(info.version)
    checked(await readFile(path.join(target, 'manager.gz')), info, 'manager.gz')
    return { version: info.version, notes: info.notes, offline }
  }
  return { initial: initial.version, check, importPackage, resolveVersion, info: version => manifest(folder(version)) }
}

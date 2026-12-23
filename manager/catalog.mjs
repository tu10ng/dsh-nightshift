import { mkdir, readFile, rename, writeFile, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { assets, authenticate, channel, checked, download, isPreview, newer, validVersion } from '../release/verify.mjs'
import { latestPreview } from './github.mjs'

function requireStable(version) {
  if (!validVersion(version) || isPreview(version)) throw new Error('需要正式版本号')
}
function eligible(version, current, activePreview) {
  requireStable(current)
  const active = activePreview?.version ?? activePreview
  return newer(version, current) && (!isPreview(version) || active == null || newer(version, active))
}
export async function createCatalog(root, bundled, log, fetchAsset = download) {
  const key = await readFile(path.join(bundled, 'public.pem'))
  const manifest = async folder => authenticate(await readFile(path.join(folder, 'release.json')), key)
  const initial = await manifest(bundled)
  requireStable(initial.version)
  const cache = path.resolve(root, 'versions')
  await mkdir(cache, { recursive: true })
  function folder(version) {
    if (!validVersion(version)) throw new Error('无效版本号')
    return version === initial.version ? bundled : path.join(cache, version)
  }
  function compatible(info) {
    if (info.node !== initial.node || info.dsh !== initial.dsh) throw new Error('新版更改了运行环境要求，请先核对 DSH 和 Node.js 版本')
  }
  async function info(version) {
    const result = await manifest(folder(version))
    if (result.version !== version) throw new Error('版本与清单不一致')
    return result
  }
  async function resolveVersion(version) {
    requireStable(version)
    const file = name => path.join(folder(version), name)
    const release = await info(version)
    for (const name of assets) checked(await readFile(file(name)), release, name)
    return { entry: file('server.mjs'), updates: { version, manifest: file('release.json'), plugin: file('plugin.tgz'), runtime: file('runtime.gz') } }
  }
  async function resolvePreview(version) {
    if (!isPreview(version)) throw new Error('需要预览版本号')
    const release = await info(version)
    compatible(release)
    const runtime = path.join(folder(version), 'runtime.gz')
    checked(await readFile(runtime), release, 'runtime.gz')
    return { version, manifest: path.join(folder(version), 'release.json'), runtime }
  }
  const base = `https://github.com/${channel}/releases`
  const getAsset = (version, name) => fetchAsset(`${base}/download/v${version}/${name}`, name === 'release.json' ? 128 * 1024 : 32 * 1024 * 1024, true)
  async function check(current) {
    const bytes = await fetchAsset(`${base}/latest/download/release.json`, 128 * 1024, true)
    const release = authenticate(bytes, key)
    requireStable(release.version)
    return eligible(release.version, current) ? prepare(release, bytes, getAsset) : null
  }
  async function checkPreview(current, activePreview = null) {
    const version = await latestPreview(fetchAsset)
    if (!version || !eligible(version, current, activePreview)) return null
    const bytes = await getAsset(version, 'release.json')
    const release = authenticate(bytes, key)
    if (release.version !== version) throw new Error('预览标签与清单不一致')
    return prepare(release, bytes, getAsset)
  }
  async function importPackage(current, raw, activePreview = null) {
    let files
    try { files = JSON.parse(raw) } catch { throw new Error('请选择发布的 update.nightshift 文件') }
    function decode(name, limit = 32 * 1024 * 1024) {
      if (typeof files?.[name] !== 'string' || Buffer.byteLength(files[name], 'base64') > limit) throw new Error(`离线包缺失或文件过大：${name}`)
      return Buffer.from(files[name], 'base64')
    }
    const bytes = decode('release.json', 128 * 1024)
    const release = authenticate(bytes, key)
    if (!eligible(release.version, current, activePreview)) throw new Error('只能导入比当前版本新的更新包')
    return prepare(release, bytes, (_, name) => decode(name), true)
  }
  async function prepare(info, bytes, get, offline = false) {
    const preview = isPreview(info.version)
    if (!preview && !/^[a-f0-9]{64}$/.test(info.files['manager.gz'])) throw new Error('此版本缺少已签名的管理程序')
    const names = preview ? ['runtime.gz'] : [...assets, 'manager.gz']
    compatible(info)
    const target = folder(info.version)
    try {
      const cached = await readFile(path.join(target, 'release.json'))
      if (!cached.equals(bytes)) throw new Error('同一版本的发布清单发生变化，拒绝覆盖')
      if (offline) for (const name of names) checked(await get(info.version, name), info, name)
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
    if (preview) await resolvePreview(info.version)
    else {
      await resolveVersion(info.version)
      checked(await readFile(path.join(target, 'manager.gz')), info, 'manager.gz')
    }
    return { version: info.version, notes: info.notes, offline }
  }
  return { initial: initial.version, check, checkPreview, importPackage, resolveVersion, resolvePreview, info }
}

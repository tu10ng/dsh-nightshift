// Stable entry point: only load a manager authenticated by the original installation.
import { cp, readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { authenticate, checked, isPreview, newer, validVersion } from '../release/verify.mjs'

const stable = version => validVersion(version) && !isPreview(version)

export async function boot(options) {
  const { root, bundled } = options
  const key = await readFile(path.join(bundled, 'public.pem'))
  const manifest = async dir => {
    const info = authenticate(await readFile(path.join(dir, 'release.json')), key)
    if (!stable(info.version)) throw new Error('管理程序只支持正式版本')
    return info
  }
  const initial = await manifest(bundled)
  const shared = { clients: new Map(), logs: [] }
  let active, switching, closing = false
  const loaded = new Map()
  async function load(version) {
    if (!stable(version)) throw new Error('管理版本号无效')
    const folder = version === initial.version ? bundled : path.join(root, 'versions', version)
    const info = await manifest(folder)
    if (info.version !== version) throw new Error('管理程序与目标版本不匹配')
    // Older business releases did not ship a manager. Keep the bootstrap manager.
    if (!info.files['manager.gz'] && version !== initial.version) return load(initial.version)
    const archive = checked(await readFile(path.join(folder, 'manager.gz')), info, 'manager.gz')
    const hash = info.files['manager.gz']
    if (loaded.has(hash)) return { ...loaded.get(hash), version }
    const files = JSON.parse(gunzipSync(archive, { maxOutputLength: 16 * 1024 * 1024 }))
    const modules = path.join(root, 'managers')
    await mkdir(modules, { recursive: true })
    const location = await mkdtemp(path.join(modules, `${version}-`))
    for (const name of ['index.mjs', 'index.html', 'worker.mjs']) {
      if (typeof files[name] !== 'string' || !files[name]) throw new Error(`管理包缺少 ${name}`)
      await writeFile(path.join(location, name), files[name], { flag: 'wx' })
    }
    const { startManager } = await import(pathToFileURL(path.join(location, 'index.mjs')))
    if (typeof startManager !== 'function') throw new Error('管理包入口不兼容')
    const result = { startManager, version }
    loaded.set(hash, result)
    return result
  }
  async function launch(manager, activateVersion, coldUpgrade = false) {
    return manager.startManager({ ...options, shared, activateVersion, coldUpgrade, managerVersion: manager.version,
      autoCheck: options.autoCheck !== false && !activateVersion, periodic: options.autoCheck !== false,
      handoff(target, stop, log) {
        if (switching || closing) throw new Error('管理服务正在切换或退出')
        switching = (async () => {
          const next = await load(target)
          await stop()
          try {
            active = await launch(next, target)
            log(`管理程序 ${next.version} 已接管`)
          } catch (error) {
            active = await launch(manager)
            log(`管理程序切换失败，已重新加载旧管理程序：${error.message}`)
            throw error
          }
        })().finally(() => { switching = null })
        return switching
      } })
  }
  let saved
  try { saved = JSON.parse(await readFile(path.join(root, 'service.json'), 'utf8')) }
  catch (e) { if (e.code !== 'ENOENT') throw e }
  if (isPreview(saved?.version)) throw new Error('管理程序只支持正式版本')
  if (options.upgradeFrom && saved?.version !== initial.version) {
    // One-time cold upgrade for managers that veto maintenance on client reports.
    // Retain the old bundled release for rollback, even if it was never downloaded.
    const old = await manifest(options.upgradeFrom)
    if (!saved || !stable(saved.version) || !newer(initial.version, saved.version)) {
      throw new Error('原管理目录缺少有效版本记录或不是较早版本，请检查设置')
    }
    if (old.version === saved.version) {
      const dest = path.join(root, 'versions', old.version)
      await cp(options.upgradeFrom, dest, { recursive: true, force: false })
    }
    await load(saved.version)
    active = await launch(await load(initial.version), initial.version, true)
  } else try { active = await launch(await load(saved?.version ?? initial.version)) }
  catch (error) {
    if (!saved || saved.version === initial.version) throw error
    console.warn(`当前管理程序不可用，使用初始管理程序：${error.message}`)
    active = await launch(await load(initial.version))
  }
  return { get url() { return active.url }, status: () => active.status(), async close() {
    closing = true
    await switching?.catch(() => {})
    await active.close()
  } }
}

if (import.meta.main) {
  const env = process.env
  const port = Number(env.NIGHTWATCH_PORT || 3191), managementPort = Number(env.NIGHTWATCH_MANAGEMENT_PORT || 3192)
  if (![port, managementPort].every(n => Number.isInteger(n) && n > 0 && n <= 65535) || port === managementPort) throw new Error('请指定两个不同的有效端口')
  const upgradeFrom = env.NIGHTWATCH_UPGRADE_FROM && path.resolve(env.NIGHTWATCH_UPGRADE_FROM, 'bundled')
  const app = await boot({ port, managementPort, upgradeFrom, host: env.NIGHTWATCH_HOST || '127.0.0.1',
    root: path.resolve(env.NIGHTWATCH_MANAGEMENT_DIR || '.nightwatch-management'),
    dir: path.resolve(env.NIGHTWATCH_DIR || '.nightwatch-server'), bundled: path.resolve(import.meta.dirname, '../bundled') })
  const stop = () => app.close().catch(e => { console.error(e); process.exitCode = 1 })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

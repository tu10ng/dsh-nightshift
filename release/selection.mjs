import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { authenticate, checked, digest, download, isPreview, validVersion } from './verify.mjs'
import { writeAtomic } from './atomic.js'

const json = async file => JSON.parse(await readFile(file, 'utf8'))
async function optional(file, fallback) {
  try { return await json(file) } catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
}

// At boot prefer the last mounted build. Live promotion additionally requires a
// fresh, verified target from this connection and an idle in-memory backend.
export async function selectRelease({ boot = false, target } = {}) {
  const base = import.meta.dirname
  const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'nightshift')
  const pkg = await json(path.join(base, 'package.json'))
  const key = await readFile(path.join(base, 'public.pem'))
  const cache = path.join(dir, 'updates', digest(key).slice(0, 16))
  const connection = () => optional(path.join(dir, 'team-connection.json'), {})
  const pointer = path.join(cache, 'versions.json')
  const stateFile = path.join(dir, 'state.json')
  const busy = async () => Object.values((await optional(stateFile, {})).sessions || {}).some(({ plan }) =>
    plan && !['finished', 'stopped'].includes(plan.status))
  const status = { state: '', target: '', notes: '', installed: pkg.version }
  const initial = { version: pkg.version, status, dir: path.join(base, 'initial'), start: ctx => start(ctx, pkg.version) }
  function verifyManifest(bytes) {
    const info = authenticate(bytes, key)
    if (info.dsh !== pkg.engines.dsh || info.node !== pkg.engines.node) throw new Error('运行环境要求已更改，请检查 DSH 和夜班安装包')
    return info
  }
  async function materialize(version) {
    if (version === pkg.version) return initial
    if (!validVersion(version)) throw new Error('无效版本')
    const slot = path.join(cache, version)
    const info = verifyManifest(await readFile(path.join(slot, 'release.json')))
    if (info.version !== version) throw new Error('缓存版本不一致')
    const archive = checked(await readFile(path.join(slot, 'runtime.gz')), info, 'runtime.gz')
    const files = JSON.parse(gunzipSync(archive, { maxOutputLength: 64 * 1024 * 1024 }))
    // Only materialize the two fixed entry points from a verified archive. No archive paths.
    const folder = path.join(slot, info.files['runtime.gz'])
    for (const name of ['backend.mjs', 'browser.js']) {
      const file = path.join(folder, name)
      if (await readFile(file, 'utf8').catch(() => null) !== files[name]) await writeAtomic(file, files[name])
    }
    return { version, status, dir: folder, start: ctx => start(ctx, version), fallback: initial }
  }
  async function startPoll(active, status) {
    const team = await connection()
    if (!team.url || !team.serverId) {
      Object.assign(status, { target: '', state: '', notes: '', error: '' })
      return
    }
    const baseUrl = `${team.url}/updates`
    const identity = path.join(cache, 'client.json')
    await mkdir(cache, { recursive: true })
    await writeFile(identity, JSON.stringify(randomUUID()), { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e })
    const id = await json(identity)
    const report = async state => {
      status.state = state
      await fetch(`${baseUrl}/report`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, user: team.user, version: active, target: status.target, state, busy: await busy() })
      }).catch(() => {})
    }
    try {
      const bytes = await download(`${baseUrl}/release.json`, 128 * 1024)
      const info = verifyManifest(bytes)
      if (isPreview(info.version)) throw new Error('旧版更新路径不能安装预览版')
      const target = status.target = info.version
      status.notes = info.notes
      if (target !== active && target !== pkg.version) {
        const slot = path.join(cache, target)
        let runtime = await readFile(path.join(slot, 'runtime.gz')).catch(() => null)
        if (!runtime || digest(runtime) !== info.files['runtime.gz']) {
          await report('下载中')
          runtime = checked(await download(`${baseUrl}/runtime.gz`), info, 'runtime.gz')
          await writeAtomic(path.join(slot, 'runtime.gz'), runtime)
        }
        await writeAtomic(path.join(slot, 'release.json'), bytes)
      }
      if (status.closed || (await connection()).serverId !== team.serverId) return
      await writeAtomic(pointer, JSON.stringify({ installed: pkg.version, active, target, team: team.serverId }))
      await report(target === active ? '已是最新' : await busy() ? '等待计划结束' : '下次启动生效')
    } catch (e) {
      status.error = e.message
      await report('更新失败')
      throw e
    }
  }
  function start(ctx, version) {
    status.closed = false
    // New backends own the heartbeat and staging; keep this path for rollback to 0.7.0.
    if (status.managed) return () => { status.closed = true }
    const tick = async () => {
      try { await startPoll(version, status) } catch (e) { ctx.logger.warn(`夜班更新：${e.message}`) }
      if (!status.closed) timer = setTimeout(tick, 5 * 60_000).unref()
    }
    let timer = setTimeout(tick, 1500).unref()
    return () => { status.closed = true; clearTimeout(timer) }
  }
  if (target) {
    const saved = await json(pointer)
    if (saved.installed !== pkg.version || saved.target !== target || !saved.team || saved.team !== (await connection()).serverId) return null
    return materialize(target)
  }
  try {
    const saved = await optional(pointer, {})
    if (saved.installed !== pkg.version) return initial
    if (!boot && !isPreview(saved.target) && saved.team === (await connection()).serverId && !(await busy())) {
      try {
        const next = await materialize(saved.target)
        if (saved.target !== saved.active) {
          const begin = next.start
          next.start = ctx => {
            // Record a successful mount even when the team is now offline.
            void writeAtomic(pointer, JSON.stringify({ ...saved, active: saved.target })).catch(e => ctx.logger.warn(e.message))
            return begin(ctx)
          }
        }
        return next
      } catch (e) { console.warn('夜班待更新版本不可用', e.message) }
    }
    if (isPreview(saved.active) && (!boot || !saved.team || saved.team !== (await connection()).serverId)) return initial
    return await materialize(saved.active)
  } catch (e) { console.warn('夜班使用内置版本', e.message); return initial }
}

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { authenticate, checked, digest, download } from '../release/verify.mjs'
import { writeAtomic } from './atomic.js'

// The signed backend carries the same trust root as its loader. A source checkout
// has no release key, so can report its presence but never install a team build.
const release = typeof NIGHTSHIFT_RELEASE_TRUST === 'object' ? NIGHTSHIFT_RELEASE_TRUST : null
export function createClientUpdates({ dir, client, store, logger, version, installedVersion, loaderStatus, trust = release }) {
  const cache = path.join(dir, 'updates', trust ? digest(trust.key).slice(0, 16) : 'development')
  const identity = path.join(cache, 'client.json')
  const pointer = path.join(cache, 'versions.json')
  const busy = () => store.sessions().some(({ plan }) => plan && !['finished', 'stopped'].includes(plan.status))
  let status, id, lastCheck, generation = 0, closed = false, previousBusy = busy()
  let reporting, checking, heartbeatTimer, checkTimer
  const hot = loaderStatus?.hot === true
  const staged = hot ? '等待空闲切换' : '下次启动生效'
  const failure = () => hot && loaderStatus.failure?.version === status.target ? loaderStatus.failure : null
  const view = () => ({ ...status, hot, development: !trust, version,
    ...(failure() && { state: '更新失败', error: failure().message }) })
  const reset = () => {
    generation++
    if (hot) loaderStatus.ready = null
    reporting = checking = null
    lastCheck = 0
    status = { state: trust ? '' : '开发版，不自动更新', target: '', notes: '' }
  }
  reset()
  async function identify() {
    await mkdir(cache, { recursive: true })
    await writeFile(identity, JSON.stringify(randomUUID()), { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e })
    return JSON.parse(await readFile(identity, 'utf8'))
  }
  const current = n => !closed && n === generation
  function report() {
    const team = client.view(), n = generation
    if (closed || !team.user) return Promise.resolve()
    if (reporting) return reporting
    reporting = (async () => {
      id ??= await identify()
      if (!current(n)) return
      const response = await fetch(`${team.url}/updates/report`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, user: team.user, version, target: status.target,
          state: view().state || '检查中', busy: busy(), computer: os.hostname().slice(0, 128), kind: trust ? 'release' : 'development' }) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const target = response.headers.get('x-nightshift-version')
      if (!current(n)) return
      status.reportError = ''
      if (!trust) status.target = target || ''
      else if (target && target !== status.target && !checking) {
        if (hot) loaderStatus.ready = null
        void check()
      }
    })().catch(e => {
      if (!current(n)) return
      if (status.reportError !== e.message) logger.warn(`夜班客户端上报失败：${e.message}`)
      status.reportError = e.message
      id = undefined
    }).finally(() => { if (current(n)) reporting = null })
    return reporting
  }
  function check() {
    const team = client.view(), n = generation
    if (closed || !team.user) return Promise.resolve(view())
    if (!trust) return report().then(view)
    if (checking) return checking
    const base = `${team.url}/updates`
    checking = (async () => {
      const bytes = await download(`${base}/release.json`, 128 * 1024)
      const info = authenticate(bytes, trust.key)
      if (info.dsh !== trust.dsh || info.node !== trust.node) throw new Error('运行环境要求已变更，请核对 DSH 和 Node.js')
      if (!current(n)) return
      const target = info.version
      if (hot && target !== status.target) loaderStatus.ready = null
      Object.assign(status, { target, notes: info.notes, error: '' })
      // An upgraded 0.7.0 shell only knows this on-disk contract. Preserve the
      // installation version, not the currently running backend version.
      let installed = installedVersion
      if (!installed) {
        try { installed = JSON.parse(await readFile(pointer, 'utf8')).installed } catch (e) { if (e.code !== 'ENOENT') throw e }
        installed ??= version
      }
      if (target !== version && target !== installed) {
        const slot = path.join(cache, target)
        const file = path.join(slot, 'runtime.gz')
        const cached = await readFile(file).catch(() => null)
        if (!cached || digest(cached) !== info.files['runtime.gz']) {
          if (!current(n)) return
          status.state = '下载中'
          void report()
          const bytes = checked(await download(`${base}/runtime.gz`), info, 'runtime.gz')
          if (!current(n)) return
          await writeAtomic(file, bytes)
        }
        await writeAtomic(path.join(slot, 'release.json'), bytes)
      }
      if (!current(n)) return
      const teamFile = JSON.parse(await readFile(path.join(dir, 'team-connection.json'), 'utf8'))
      if (!current(n) || teamFile.url !== team.url || teamFile.user !== team.user) return
      await writeAtomic(pointer, JSON.stringify({ installed, active: version, target, team: teamFile.serverId }))
      if (!current(n)) return
      lastCheck = Date.now()
      if (hot) loaderStatus.ready = target
      status.state = target === version ? '已是最新' : busy() ? '等待计划结束' : staged
    })().catch(e => {
      if (!current(n)) return
      status.state = '更新失败'
      status.error = e.message
      logger.warn(`夜班更新：${e.message}`)
    }).then(async () => {
      if (current(n)) {
        if (reporting) await reporting
        if (current(n)) await report()
      }
      return view()
    }).finally(() => { if (current(n)) checking = null })
    return checking
  }
  function start() {
    closed = false
    const connected = () => {
      reset()
      if (!client.view().user) return
      if (trust) void check()
      void report()
    }
    const unsubscribe = client.onChange(connected)
    const stopListening = store.subscribe(() => {
      const value = busy()
      if (previousBusy === value) return
      previousBusy = value
      if (['等待计划结束', staged].includes(status.state)) status.state = value ? '等待计划结束' : staged
      void report()
    })
    connected()
    heartbeatTimer = setInterval(report, process.env.NIGHTSHIFT_TEST_POLL_MS === '1000' ? 1000 : 30_000).unref()
    if (trust) checkTimer = setInterval(() => { if (Date.now() - lastCheck >= 300_000) void check() }, 30_000).unref()
    return () => {
      closed = true
      generation++
      clearInterval(heartbeatTimer); clearInterval(checkTimer)
      unsubscribe(); stopListening()
    }
  }
  return { start, view, check }
}

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { authenticate, checked, digest, download, isPreview, loaderVersion } from '../release/verify.mjs'
import { writeAtomic } from './atomic.js'

// The signed backend carries the same trust root as its loader. A source checkout
// has no release key, so can report its presence but never install a team build.
const release = typeof NIGHTSHIFT_RELEASE_TRUST === 'object' ? NIGHTSHIFT_RELEASE_TRUST : null
function summary(rows) {
  const counts = new Map()
  for (const { reason, count = 1 } of rows) counts.set(reason, (counts.get(reason) ?? 0) + count)
  return [...counts].map(([reason, count]) => `${reason} × ${count}`).join('、')
}

export function createClientUpdates({ dir, client, store, logger, version, installedVersion, loaderStatus, blockers = () => [], trust = release }) {
  const cache = path.join(dir, 'updates', trust ? digest(trust.key).slice(0, 16) : 'development')
  const identity = path.join(cache, 'client.json')
  const pointer = path.join(cache, 'versions.json')
  const legacyBlockers = () => store.sessions().filter(({ plan }) => plan && !['finished', 'stopped'].includes(plan.status))
    .map(({ sessionId }) => ({ sessionId, reason: '旧引导等待计划结束' }))
  let status, id, lastCheck, generation = 0, closed = false, previousSummary = ''
  let reporting, checking, heartbeatTimer, checkTimer
  const hot = loaderStatus?.hot === true
  const previewCapable = !!trust && hot
  const numericOnly = previewCapable && !loaderStatus.previewCapable
  const slotOf = value => numericOnly ? loaderVersion(value) : value
  const staged = hot ? '等待空闲切换' : '下次启动生效'
  const failure = () => hot && loaderStatus.failure?.version === slotOf(status.target) ? loaderStatus.failure : null
  const activity = hot || !trust ? blockers : legacyBlockers
  // A confirmation belongs to one connection and one verified assignment only.
  let ticket, forcedUntil = 0
  function invalidate() {
    ticket = null
    forcedUntil = 0
    if (hot) loaderStatus.ready = null
  }
  const forcing = () => forcedUntil > Date.now() && !failure() && loaderStatus.ready === slotOf(status.target)
  const snapshot = rows => ({ ...status, hot, previewCapable, development: !trust, version,
    ...(ticket && !forcing() && { ticket }),
    ...(status.state === staged && rows.length && { state: hot ? '等待任务空闲' : '等待计划结束', blockers: rows }),
    ...(failure() && status.state !== '更新失败' && { state: '更新失败', error: failure().message }),
    ...(forcing() && { state: '强制更新中', forcing: true, blockers: rows.filter(row => row.critical) }) })
  const view = () => snapshot(activity())
  const reset = () => {
    generation++
    invalidate()
    reporting = checking = null
    lastCheck = 0
    status = { state: trust ? '' : '开发版，不自动更新', target: '', notes: '', channel: previewCapable ? '' : 'stable' }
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
      const rows = activity()
      const detail = summary(rows)
      const response = await fetch(`${team.url}/updates/report`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, user: team.user, version, target: status.target,
          state: snapshot(rows).state || '检查中', busy: rows.length > 0, activity: detail,
          computer: os.hostname().slice(0, 128), kind: trust ? 'release' : 'development',
          ...(previewCapable && { previewCapable: true }) }) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const target = response.headers.get('x-nightshift-version')
      if (!current(n)) return
      previousSummary = detail
      status.reportError = ''
      const channel = response.headers.get('x-nightshift-channel')
      status.channel = previewCapable && channel === 'preview' ? 'preview' : 'stable'
      // Servers predating preview match exact paths and reject query strings.
      const query = previewCapable && channel ? `?client=${encodeURIComponent(id)}` : ''
      if (!trust) status.target = target || ''
      else if ((target && target !== status.target) || (isPreview(status.target) && status.channel !== 'preview')) {
        invalidate()
        if (!checking) void check()
      }
      return { target, query }
    })().catch(e => {
      if (!current(n)) return
      if (status.reportError !== e.message) logger.warn(`夜班客户端上报失败：${e.message}`)
      status.reportError = e.message
      id = undefined
    }).finally(() => { if (current(n)) reporting = null })
    return reporting
  }
  async function force(token) {
    if (checking) await checking
    if (!token || token !== ticket || forcing() || closed) return { ...view(), checkError: '更新状态已变化，请重新检查并确认' }
    const target = status.target
    invalidate()
    return check({ target })
  }
  function check(confirmed = null) {
    const team = client.view(), n = generation
    if (closed || !team.user) return Promise.resolve(view())
    if (!trust) return report().then(view)
    if (checking) return checking
    const base = `${team.url}/updates`
    checking = (async () => {
      // report() identifies this install and registers its capability before
      // either GET. Share the in-flight heartbeat, including at first startup.
      const selection = previewCapable ? await report() : null
      if (!current(n)) return
      if (previewCapable && !selection) throw new Error('未能确认更新通道，请稍后重试')
      const query = selection?.query ?? ''
      const bytes = await download(`${base}/release.json${query}`, 128 * 1024)
      const info = authenticate(bytes, trust.key)
      if (!current(n)) return
      if (isPreview(info.version) && (!query || status.channel !== 'preview' || selection.target !== info.version)) {
        throw new Error('预览版本与当前更新通道不符')
      }
      if (selection?.target && selection.target !== info.version) throw new Error('团队版本已变更，请重新检查')
      if (info.dsh !== trust.dsh || info.node !== trust.node) throw new Error('运行环境要求已变更，请核对 DSH 和 Node.js')
      const target = info.version
      if (confirmed && (confirmed.target !== target || selection?.target !== target)) throw new Error('团队版本已变更，请重新检查并确认')
      if (target !== status.target) invalidate()
      Object.assign(status, { target, notes: info.notes, error: '' })
      // An upgraded 0.7.0 shell only knows this on-disk contract. Preserve the
      // installation version, not the currently running backend version.
      let installed = installedVersion
      if (!installed) {
        try { installed = JSON.parse(await readFile(pointer, 'utf8')).installed } catch (e) { if (e.code !== 'ENOENT') throw e }
        installed ??= version
      }
      const compat = numericOnly && isPreview(target)
      if (compat && !info.hotLoader) throw new Error('此历史预览包不含兼容清单，请使用新版预览包')
      if (target !== version && target !== installed) {
        const slot = path.join(cache, slotOf(target))
        const file = path.join(slot, 'runtime.gz')
        const cached = await readFile(file).catch(() => null)
        if (!cached || digest(cached) !== info.files['runtime.gz']) {
          if (!current(n)) return
          status.state = '下载中'
          void report()
          const bytes = checked(await download(`${base}/runtime.gz${query}`), info, 'runtime.gz')
          if (!current(n)) return
          await writeAtomic(file, bytes)
        }
        await writeAtomic(path.join(slot, 'release.json'), compat ? JSON.stringify(info.hotLoader) : bytes)
      }
      if (!current(n)) return
      const teamFile = JSON.parse(await readFile(path.join(dir, 'team-connection.json'), 'utf8'))
      if (!current(n) || teamFile.url !== team.url || teamFile.user !== team.user) return
      // The old boot path does not check team identity for saved.active. Boot
      // stable after a restart and re-confirm membership before reactivating.
      let active = version
      if (numericOnly && isPreview(version)) {
        const previous = JSON.parse(await readFile(pointer, 'utf8'))
        active = previous.team === teamFile.serverId && previous.installed === installed ? previous.active : installed
      }
      await writeAtomic(pointer, JSON.stringify({ installed, active, target: slotOf(target), team: teamFile.serverId }))
      if (!current(n)) return
      status.state = target === version ? '已是最新' : staged
      return target
    })().catch(e => {
      if (!current(n)) return
      invalidate()
      status.state = '更新失败'
      status.error = e.message
      logger.warn(`夜班更新：${e.message}`)
    }).then(async target => {
      if (current(n) && reporting) await reporting
      const latest = current(n) && await report()
      if (current(n) && target) {
        // Re-check the assignment after a slow download, before the supervisor
        // can promote a cached preview whose rollout was just cancelled.
        if ((latest?.target && latest.target !== target) || (confirmed && latest?.target !== target) ||
            (isPreview(target) && (status.channel !== 'preview' || latest?.target !== target))) {
          invalidate()
          status.state = '更新失败'
          status.error = '未能确认目标版本，将自动重新检查'
          lastCheck = 0
        } else {
          lastCheck = Date.now()
          if (hot) {
            if (target !== version && latest?.target === target) ticket ??= randomUUID()
            if (confirmed) {
              loaderStatus.failure = null
              forcedUntil = Date.now() + 30_000
            }
            loaderStatus.ready = slotOf(target)
          }
        }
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
    // Agent lifecycle changes need not write the plan. Sample while staged,
    // rather than treating the write that saved a draft as an active task.
    const monitor = setInterval(() => {
      if (status.state === staged && summary(activity()) !== previousSummary) void report()
    }, 5000).unref()
    connected()
    heartbeatTimer = setInterval(report, process.env.NIGHTSHIFT_TEST_POLL_MS === '1000' ? 1000 : 30_000).unref()
    if (trust) checkTimer = setInterval(() => { if (Date.now() - lastCheck >= 300_000) void check() }, 30_000).unref()
    return () => {
      closed = true
      generation++
      clearInterval(heartbeatTimer); clearInterval(checkTimer)
      unsubscribe(); clearInterval(monitor)
    }
  }
  return { start, view, check: () => check(), force, busy: () => activity().some(row => row.critical || !forcing()) }
}

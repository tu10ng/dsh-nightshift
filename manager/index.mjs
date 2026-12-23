import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createCatalog } from './catalog.mjs'
import { createSupervisor } from './service.mjs'
import { createDownloader } from './github.mjs'
import { createPreview } from './preview.mjs'
import { isPreview } from '../release/verify.mjs'

const previewActions = { previewCheck: '检查预览版', previewUpdate: '更新预览版', previewRollback: '回退预览版',
  previewPause: '暂停预览', previewResume: '恢复预览', assign: '切换更新通道' }

const titles = { check: '检查更新', update: '更新团队版本', rollback: '回退版本', backup: '备份团队数据' }
export async function startManager({ root, dir, host, port, managementPort, bundled, fetchAsset, autoCheck = true, periodic = autoCheck, managerVersion, handoff, shared, activateVersion, coldUpgrade }) {
  const { logs, clients } = shared ?? { logs: [], clients: new Map() }
  const log = message => {
    logs.push(`${new Date().toLocaleString('zh-CN')}  ${message}`)
    if (logs.length > 200) logs.shift()
    console.log(logs.at(-1))
  }
  const downloader = createDownloader(log)
  const catalog = await createCatalog(root, bundled, log, fetchAsset ?? downloader.fetchAsset)
  const preview = await createPreview(root, catalog, log)
  const html = await readFile(new URL('index.html', import.meta.url))
  let supervisor, busy = '', error = '', available = null, operation, closed = false
  function onReport(row) {
    clients.delete(row.id)
    clients.set(row.id, row)
    if (clients.size > 1000) clients.delete(clients.keys().next().value)
  }
  async function status() {
    const state = supervisor.status()
    const info = await catalog.info(state.version).catch(() => null)
    return { ...state, available, managerVersion: managerVersion ?? catalog.initial, method: downloader.method(), notes: info?.notes ?? '', pluginHash: info?.files['plugin.tgz'],
      preview: preview.view(state.version), clients: preview.rows(clients, state.version), address: `http://${host}:${state.port}`, logs,
      busy: busy || (state.busy ? '正在恢复服务' : ''), error: error || state.error }
  }
  async function importPackage(req) {
    if (busy || closed) throw new Error('正在处理其他操作')
    busy = '验证离线包'
    error = ''
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > 96 * 1024 * 1024) throw new Error('离线包不得超过 96 MiB')
        chunks.push(chunk)
      }
      const stable = supervisor.status().version
      const info = await catalog.importPackage(stable, Buffer.concat(chunks), preview.view(stable).version)
      if (isPreview(info.version)) preview.stage(info)
      else available = info
      log(`离线包 ${info.version} 已验证，等待确认`)
    } catch (e) {
      error = `离线导入失败：${e.message}`
      log(error)
      throw e
    } finally { busy = '' }
  }
  async function changePreview(action, input) {
    if (closed || busy || supervisor.status().busy) throw new Error('正在处理其他操作')
    busy = previewActions[action] || '自动检查预览版'
    error = ''
    try {
      await preview.perform(action, input, supervisor.status().version, clients)
      supervisor.refreshRouting()
    } catch (e) {
      if (action !== 'automatic') error = `${busy}失败：${e.message}`
      log(`${busy}失败：${e.message}`)
      throw e
    } finally { busy = '' }
  }
  async function perform(action, version) {
    if (closed || busy) throw new Error('正在处理其他操作')
    const state = supervisor.status()
    const target = action === 'update' ? available?.version : action === 'rollback' ? state.previous : state.version
    if (!target || target !== version) throw new Error('目标版本已变化，请重新确认')
    busy = titles[action]
    error = ''
    log(busy)
    if (action !== 'check') {
      const count = [...clients.values()].filter(row => row.busy && Date.now() - row.seen < (row.kind && row.kind !== 'legacy' ? 90_000 : 660_000)).length
      if (count) log(`${count} 台客户端上报忙碌；继续维护，不操作成员的计划`)
    }
    try {
      if (action === 'check') {
        available = await catalog.check(version)
        log(available ? `已验证 ${available.version}，等待确认` : '当前已是最新版本')
      } else if (action === 'backup') await supervisor.backup()
      else {
        if (handoff) {
          await catalog.resolveVersion(target)
          await handoff(target, async () => {
            await supervisor.prepareHandoff()
            closed = true
            clearInterval(timer)
            clearInterval(previewTimer)
            server.close()
          }, log)
        } else await supervisor.switchTo(target)
        available = null
      }
    } catch (e) {
      error = `${busy}失败：${e.message}`
      log(error)
      throw e
    } finally { busy = '' }
  }
  const server = createServer(async (req, res) => {
    function reply(code, body) {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      const local = `127.0.0.1:${server.address().port}`
      if (req.headers.host !== local || (req.headers.origin && req.headers.origin !== `http://${local}`)) return reply(403, {})
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" })
        return res.end(html)
      }
      if (!supervisor) return reply(503, { error: '正在启动服务' })
      if (req.method === 'GET' && req.url === '/status') return reply(200, await status())
      const action = req.url.slice(1)
      if (req.method === 'POST' && action === 'import') {
        if (req.headers['x-nightshift'] !== 'manage' || req.headers['content-type'] !== 'application/octet-stream') return reply(403, {})
        if (busy || closed) return reply(409, { error: '正在处理其他操作' })
        operation = importPackage(req)
        await operation
        return reply(200, {})
      }
      const isChannelAction = Object.hasOwn(previewActions, action)
      if (req.method !== 'POST' || (!isChannelAction && !Object.hasOwn(titles, action))) return reply(404, {})
      if (req.headers['x-nightshift'] !== 'manage' || req.headers['content-type'] !== 'application/json') return reply(403, {})
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 1024) return reply(413, {})
      }
      const input = JSON.parse(raw)
      if (busy) return reply(409, { error: '正在处理其他操作' })
      operation = isChannelAction ? changePreview(action, input) : perform(action, input.version)
      await operation
      reply(200, {})
    } catch (e) { reply(409, { error: e.message }) }
  })
  server.listen(managementPort, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  log(`管理页面 ${url}`)
  try { supervisor = await createSupervisor({ ...catalog, routing: preview.routing, root, dir, host, port, log, onReport, activateVersion, coldUpgrade }) }
  catch (e) { server.close(); throw e }
  function follow() {
    const { version, busy: maintaining } = supervisor.status()
    const group = preview.view(version)
    if (!closed && !busy && !maintaining && group.auto && !group.available?.offline) {
      operation = changePreview('automatic', { version }).catch(() => {})
    }
  }
  function check() {
    if (!available?.offline && !busy && !closed) operation = perform('check', supervisor.status().version).catch(() => {}).then(follow)
    else follow()
  }
  const timer = periodic && setInterval(check, 30 * 60_000)
  const previewTimer = periodic && setInterval(follow, 5 * 60_000)
  if (autoCheck) check()
  return { url, status, async close() {
    closed = true
    clearInterval(timer)
    clearInterval(previewTimer)
    server.close()
    await operation?.catch(() => {})
    await supervisor.close()
  } }
}

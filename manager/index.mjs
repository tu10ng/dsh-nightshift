import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { once } from 'node:events'
import { createCatalog } from './catalog.mjs'
import { createSupervisor } from './service.mjs'

const titles = { check: '检查更新', update: '更新团队版本', rollback: '回退版本', backup: '备份团队数据' }
export async function startManager({ root, dir, host, port, managementPort, bundled, fetchAsset, autoCheck = true }) {
  const logs = [], clients = new Map()
  const log = message => {
    logs.push(`${new Date().toLocaleString('zh-CN')}  ${message}`)
    if (logs.length > 200) logs.shift()
    console.log(logs.at(-1))
  }
  const catalog = await createCatalog(root, bundled, log, fetchAsset)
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
    return { ...state, available, notes: info?.notes ?? '', pluginHash: info?.files['plugin.tgz'],
      clients: [...clients.values()].reverse(), address: `http://${host}:${state.port}`, logs,
      busy: busy || (state.busy ? '正在恢复服务' : ''), error: error || state.error }
  }
  async function perform(action, version) {
    if (closed || busy) throw new Error('正在处理其他操作')
    const state = supervisor.status()
    const target = action === 'update' ? available?.version : action === 'rollback' ? state.previous : state.version
    if (!target || target !== version) throw new Error('目标版本已变化，请重新确认')
    if (action !== 'check' && [...clients.values()].some(row => row.busy && Date.now() - row.seen < (row.kind && row.kind !== 'legacy' ? 90_000 : 660_000))) {
      throw new Error('近期有客户端上报未结束的计划，暂不停止团队服务')
    }
    busy = titles[action]
    error = ''
    log(busy)
    try {
      if (action === 'check') {
        available = await catalog.check(version)
        log(available ? `已验证 ${available.version}，等待确认` : '当前已是最新版本')
      } else if (action === 'backup') await supervisor.backup()
      else {
        await supervisor.switchTo(target)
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
      if (req.method !== 'POST' || !Object.hasOwn(titles, action)) return reply(404, {})
      if (req.headers['x-nightshift'] !== 'manage' || req.headers['content-type'] !== 'application/json') return reply(403, {})
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 1024) return reply(413, {})
      }
      const { version } = JSON.parse(raw)
      if (busy) return reply(409, { error: '正在处理其他操作' })
      operation = perform(action, version)
      await operation
      reply(200, {})
    } catch (e) { reply(409, { error: e.message }) }
  })
  server.listen(managementPort, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  log(`管理页面 ${url}`)
  try { supervisor = await createSupervisor({ ...catalog, root, dir, host, port, log, onReport }) }
  catch (e) { server.close(); throw e }
  function check() {
    if (!busy && !closed) operation = perform('check', supervisor.status().version).catch(() => {})
  }
  const timer = autoCheck && setInterval(check, 30 * 60_000)
  if (autoCheck) check()
  return { url, status, async close() {
    closed = true
    clearInterval(timer)
    server.close()
    await operation?.catch(() => {})
    await supervisor.close()
  } }
}

if (import.meta.main) {
  const env = process.env
  const port = Number(env.NIGHTWATCH_PORT || 3191), managementPort = Number(env.NIGHTWATCH_MANAGEMENT_PORT || 3192)
  if (![port, managementPort].every(n => Number.isInteger(n) && n > 0 && n <= 65535) || port === managementPort) throw new Error('请指定两个不同的有效端口')
  const manager = await startManager({ port, managementPort, host: env.NIGHTWATCH_HOST || '127.0.0.1',
    root: path.resolve(env.NIGHTWATCH_MANAGEMENT_DIR || '.nightwatch-management'),
    dir: path.resolve(env.NIGHTWATCH_DIR || '.nightwatch-server'), bundled: path.resolve(import.meta.dirname, '../bundled') })
  const stop = () => manager.close().catch(e => { console.error(e); process.exitCode = 1 })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

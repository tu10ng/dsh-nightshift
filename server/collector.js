import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { parseServers } from '../lib/servers.js'
import { fail } from '../lib/model.js'
import { localSettings } from './collector-script.js'

const now = () => new Date().toISOString()
const windows = process.platform === 'win32'

// Stop the shell and its query process together. Killing just the shell can
// leave stdout open indefinitely, blocking every later refresh and shutdown.
async function terminate(child) {
  if (!child.pid) return
  if (windows) {
    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    await new Promise(resolve => {
      const killer = spawn(executable, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
      killer.once('error', resolve)
      killer.once('close', resolve)
    })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ }
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

// Do not pass command lines, stderr, parser exceptions or raw stdout to the
// public API or logs. Only the documented inventory fields are public.
function query({ command, executable, script, timeoutSeconds }, signal, trial = false) {
  return new Promise(resolve => {
    const child = spawn(executable || command, executable ? [script] : [], {
      shell: !executable, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let diagnostic = ''
    child.stderr.on('error', () => {})
    child.stderr.on('data', chunk => { if (diagnostic.length < 8192) diagnostic += chunk.toString().slice(0, 8192) })
    const chunks = []
    let bytes = 0, stopping, error = ''
    function stop(reason) {
      if (stopping) return
      error = reason
      stopping = terminate(child).catch(() => {}).finally(() => { child.stdout.destroy(); child.stderr.destroy() })
    }
    const abort = () => stop('采集已停止')
    const timer = setTimeout(() => stop('采集超时'), timeoutSeconds * 1000)
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', () => stop('无法启动采集命令'))
    child.stdout.once('error', () => stop('读取采集结果失败'))
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) stop('采集输出超过 4 MiB')
      else chunks.push(chunk)
    })
    child.once('close', async code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      await stopping
      if (error) return resolve({ error })
      if (code !== 0) {
        const kind = diagnostic.match(/\b(SyntaxError|ReferenceError|TypeError|NameError|ModuleNotFoundError|MODULE_NOT_FOUND|PermissionError|EACCES|ENOENT)\b/)?.[1]
        const line = script && diagnostic.split(path.basename(script)).slice(1).map(part => /^(?::|", line )(\d{1,7})/.exec(part)?.[1]).find(Boolean)
        return resolve({ error: `采集命令执行失败（退出码 ${code ?? '未知'}${kind ? `，${kind}` : ''}${line ? `，第 ${line} 行` : ''}）` })
      }
      try {
        const rows = parseServers(Buffer.concat(chunks).toString('utf8'), trial)
        if (trial && !rows.some(row => row.cards)) return resolve({ error: '至少需要一台机器采集成功' })
        resolve({ rows })
      } catch (cause) {
        resolve({ error: `采集输出格式错误：${cause.constructor === Error ? cause.message : '请检查节点和卡字段'}` })
      }
    })
  })
}

function merge(previous, rows, updatedAt) {
  const remaining = new Map(previous.map(node => [node.name, node]))
  const nodes = rows.map(({ name, cards, error }) => {
    const old = remaining.get(name)
    remaining.delete(name)
    if (error || !cards) return { name, cards: old?.cards ?? [], updatedAt: old?.updatedAt ?? null, stale: true, error: '节点查询失败' }
    return { name, cards, updatedAt, stale: false, error: '' }
  })
  for (const node of remaining.values()) nodes.push({ ...node, stale: true, error: '本次未返回该节点' })
  return nodes
}

export async function createCollector({ dir, logger = console, onSnapshot }) {
  let settings = await localSettings(dir)
  const file = path.join(dir, 'collector-snapshot.json')
  let controller, checking, publishing, scriptVersion, requested = false, due = false
  let servers = [], updatedAt = null, attemptedAt = null, error = settings.error
  let running, timer, closing, dirty = false, savedAt = 0, ready = false
  let lastStarted = -Infinity, savedUpdate = null
  try {
    const cached = JSON.parse(await readFile(file, 'utf8'))
    if (cached.version !== 1 || !Array.isArray(cached.servers)) throw new Error()
    servers = cached.servers.map(({ name, cards, updatedAt }) => ({ name, cards, updatedAt, error: '', stale: true }))
    updatedAt = savedUpdate = cached.updatedAt
  } catch (cause) {
    if (cause.code !== 'ENOENT') logger.warn?.('Nightwatch: 服务器状态快照读取失败')
  }

  // Persist the last known inventory, never the command. Coalesce changes for
  // one minute; checkpoint unchanged timestamps only every five minutes.
  async function checkpoint(force = false) {
    if (force ? updatedAt === savedUpdate : !dirty || Date.now() - savedAt < 60_000) return
    try {
      await writeAtomic(file, JSON.stringify({ version: 1, updatedAt, servers }))
      savedUpdate = updatedAt
      dirty = false
    } catch {
      logger.warn?.('Nightwatch: 服务器状态快照保存失败')
    }
    savedAt = Date.now()
  }

  function read(force = false) {
    if (force) reload(true)
    const { command, intervalSeconds, timeoutSeconds } = settings
    const stale = !ready || !updatedAt || Boolean(error) ||
      Date.now() - Date.parse(updatedAt) > (2 * intervalSeconds + timeoutSeconds) * 1000
    return {
      configured: Boolean(command), intervalSeconds, timeoutSeconds, pending: Boolean(running || checking || due),
      updatedAt, attemptedAt, error, stale, scriptVersion,
      servers: stale ? servers.map(node => ({ ...node, stale: true })) : servers,
    }
  }

  async function collect(current, signal) {
    const result = await query(current, signal).catch(() => ({ error: '无法启动采集命令' }))
    if (!signal.aborted) await apply(result, current.scriptVersion)
  }

  // Use the validated sample immediately; never let a late old process
  // overwrite it. Keep the regular schedule untouched on validation failure.
  async function publish(candidate, commit) {
    if (closing || publishing) throw fail('conflict', '采集服务忙，请重新读取')
    publishing = (async () => {
      const result = await query({ ...candidate, timeoutSeconds: Math.min(45, candidate.timeoutSeconds) }, new AbortController().signal, true)
      if (result.error) throw fail('invalid-request', `试跑失败，未发布：${result.error}`)
      if (closing) throw fail('conflict', '采集服务正在关闭')
      const published = await commit()
      controller?.abort()
      await Promise.all([running, checking])
      settings = published
      clearTimeout(timer)
      due = false
      attemptedAt = now()
      lastStarted = performance.now()
      await apply(result, settings.scriptVersion)
      if (!closing) schedule(settings.intervalSeconds * 1000)
    })()
    try { await publishing } finally { publishing = null; reload() }
  }

  async function apply(result, version) {
    error = result.error || ''
    if (!error) {
      scriptVersion = version
      updatedAt = now()
      const next = merge(servers, result.rows, updatedAt)
      dirty ||= Date.now() - savedAt >= 300_000 || next.length !== servers.length || next.some((node, i) => {
        const old = servers[i]
        return old.name !== node.name || old.stale !== node.stale || old.error !== node.error ||
          JSON.stringify(old.cards) !== JSON.stringify(node.cards)
      })
      servers = next
      ready = true
    }
    try { await onSnapshot?.({ ...read(), pending: false }) } catch { logger.warn?.('Nightwatch: 服务器状态通知失败') }
    await checkpoint()
  }

  // Serialize file reads and coalesce concurrent requests. A force request
  // arriving during a read gets one more pass, so it sees the latest save.
  function reload(force = false) {
    if (closing) return
    requested ||= force
    if (checking) return
    checking = (async () => {
      do {
        const manual = requested
        requested = false
        const next = await localSettings(dir)
        if (closing || publishing) return
        if (next.scriptVersion !== settings.scriptVersion || next.command !== settings.command || next.intervalSeconds !== settings.intervalSeconds ||
          next.timeoutSeconds !== settings.timeoutSeconds || next.error !== settings.error) {
          controller?.abort()
          settings = next
          error = next.error
          ready = false
          due = Boolean(next.command)
          clearTimeout(timer)
          timer = null
        }
        refresh(manual)
      } while (requested)
    })().finally(() => { checking = null })
  }

  function refresh(manual = false) {
    if (!settings.command || running || closing) return
    const start = performance.now()
    const elapsed = start - lastStarted
    if (!manual && !due && timer) return
    const delay = (manual || due ? 5000 : settings.intervalSeconds * 1000) - elapsed
    if (delay > 0) {
      if (manual) due = true
      if (manual || !timer) schedule(Math.ceil(delay))
      return
    }
    due = false
    lastStarted = start
    schedule(settings.intervalSeconds * 1000)
    attemptedAt = now()
    controller = new AbortController()
    running = collect(settings, controller.signal).catch(() => { error = '采集处理失败' }).finally(() => {
      running = null
      if (!timer && settings.command && !closing) schedule(0)
    })
  }
  function schedule(delay) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      reload()
    }, delay)
    timer.unref()
  }
  // Keep checking even without a valid command, or with a long interval.
  const poll = setInterval(reload, 2000)
  poll.unref()
  refresh()
  function close() {
    clearInterval(poll)
    clearTimeout(timer)
    controller?.abort()
    closing ??= Promise.all([checking, running, publishing?.catch(() => {})]).then(() => checkpoint(true))
    return closing
  }
  return { read, close, publish }
}

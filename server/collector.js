import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { parseServers } from '../lib/servers.js'

const defaults = { command: '', intervalSeconds: 30, timeoutSeconds: 20, error: '' }
const now = () => new Date().toISOString()
const windows = process.platform === 'win32'

// Only the operator's local file can select executable code. Never resolve
// knowledge placeholders or fall back to settings editable over the network.
async function localSettings(dir) {
  try {
    const raw = JSON.parse((await readFile(path.join(dir, 'collector.json'), 'utf8')).replace(/^\uFEFF/, ''))
    const { command, intervalSeconds = 30, timeoutSeconds = 20 } = raw
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') ||
      !Number.isInteger(intervalSeconds) || intervalSeconds < 5 || intervalSeconds > 86400 ||
      !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) throw new Error()
    return { command, intervalSeconds, timeoutSeconds, error: '' }
  } catch (error) {
    if (error.code === 'ENOENT') return defaults
    return { ...defaults, error: '本机采集配置读取失败，请检查 collector.json' }
  }
}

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
function query(command, timeoutSeconds, signal) {
  return new Promise(resolve => {
    const child = spawn(command, { shell: true, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'ignore'] })
    const chunks = []
    let bytes = 0, stopping, error = ''
    function stop(reason) {
      if (stopping) return
      error = reason
      stopping = terminate(child).catch(() => {}).finally(() => child.stdout.destroy())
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
      if (error || code !== 0) return resolve({ error: error || '采集命令执行失败' })
      try {
        resolve({ rows: parseServers(Buffer.concat(chunks).toString('utf8')) })
      } catch {
        resolve({ error: '采集输出格式错误' })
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
  let controller, checking, requested = false, due = false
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
      updatedAt, attemptedAt, error, stale,
      servers: stale ? servers.map(node => ({ ...node, stale: true })) : servers,
    }
  }

  async function collect({ command, timeoutSeconds }, signal) {
    const result = await query(command, timeoutSeconds, signal).catch(() => ({ error: '无法启动采集命令' }))
    if (signal.aborted) return
    error = result.error || ''
    if (!error) {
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
        if (closing) return
        if (next.command !== settings.command || next.intervalSeconds !== settings.intervalSeconds ||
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
    closing ??= Promise.all([checking, running]).then(() => checkpoint(true))
    return closing
  }
  return { read, close }
}

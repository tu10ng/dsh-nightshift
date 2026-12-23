import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

function launch(options, log, onReport, onCrash) {
  const child = fork(new URL('./worker.mjs', import.meta.url), [JSON.stringify(options)], { execArgv: [] })
  let error, stopping = false, exited = false
  const ready = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const deadline = setTimeout(() => ready.reject(new Error('团队服务启动超时')), 45_000)
  function finish(code, signal) {
    if (exited) return
    exited = true
    clearTimeout(deadline)
    const reason = error || new Error(`团队服务退出：${signal ?? code}`)
    ready.reject(reason)
    finished.resolve(code === 0 && !error ? null : reason)
    if (!stopping) onCrash(reason)
  }
  child.on('error', failure => {
    error = failure
    if (!child.pid) finish(1)
    else log(failure.message)
  })
  child.once('exit', finish)
  child.on('message', message => {
    if (message.type === 'error') error ??= new Error(message.message)
    if (stopping) return
    if (message.type === 'ready') {
      clearTimeout(deadline)
      ready.resolve(message.port)
    }
    if (message.type === 'report') Promise.resolve().then(() => onReport(message.value)).catch(e => log(e.message))
  })
  return {
    pid: child.pid, ready: ready.promise,
    route(value) {
      if (child.connected) child.send({ type: 'routing', value }, failure => { if (failure) log(failure.message) })
    },
    get exited() { return exited },
    async stop() {
      stopping = true
      clearTimeout(deadline)
      if (child.connected) child.send({ type: 'stop' }, failure => { if (failure) log(failure.message) })
      const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL') }, 30_000)
      const failure = await finished.promise
      clearTimeout(timer)
      if (failure) throw failure
    },
  }
}

export async function createSupervisor({ root, dir, host, port, initial, activateVersion, coldUpgrade, log = () => {}, onReport = () => {}, resolveVersion, routing = () => null }) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await mkdir(dir, { recursive: true, mode: 0o700 })
  root = await realpath(root)
  dir = await realpath(dir)
  const relative = path.relative(dir, root)
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) throw new Error('管理目录不能放在团队数据内')
  const file = path.join(root, 'service.json')
  const archive = path.join(root, 'backups')
  await mkdir(archive, { recursive: true, mode: 0o700 })
  const backups = (await readdir(archive, { withFileTypes: true })).filter(row => row.isDirectory() && !row.name.startsWith('.')).map(row => row.name).sort().reverse()
  let version = initial, previous = null, persisted = false
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'))
    if (typeof saved.version !== 'string' || !saved.version || (saved.previous != null && typeof saved.previous !== 'string')) throw new Error('管理服务版本记录损坏')
    version = saved.version
    previous = saved.previous ?? null
    persisted = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let active, bound, retry, operation, closing = false, delay = 1000, lastError = ''
  function status() {
    return { version, previous, running: !!active, pid: active?.pid, port: bound ?? port,
      backups: [...backups], busy: !!operation, error: lastError }
  }
  function failed(error) {
    lastError = error.message
    log(`团队服务：${lastError}`)
  }
  function schedule() {
    if (closing || active || operation || retry) return
    retry = setTimeout(() => {
      retry = null
      run(() => start(version)).catch(() => {}) // run records failures and schedules the next attempt.
    }, delay)
    delay = Math.min(delay * 2, 60_000)
  }
  async function run(task) {
    if (closing || operation) throw new Error('服务正在维护或关闭，请稍后再试')
    clearTimeout(retry)
    retry = null
    operation = Promise.resolve().then(task)
    try {
      return await operation
    } catch (error) {
      failed(error)
      throw error
    } finally {
      operation = null
      schedule()
    }
  }
  async function resolve(target) {
    const { entry, updates } = await resolveVersion(target)
    if (!path.isAbsolute(entry) || !target || updates.version !== target) throw new Error('安装包与目标版本不匹配')
    return { entry, updates }
  }
  async function start(target, release) {
    release ??= await resolve(target)
    const worker = launch({ ...release, dir, host, port }, log, onReport, error => {
      if (active !== worker) return
      active = null
      failed(error)
      schedule()
    })
    // Send large membership lists over IPC, not the Windows command line.
    worker.route(routing(target))
    try {
      const listening = await worker.ready
      if (!persisted || target !== version) {
        const next = { version: target, previous: target === version ? previous : version }
        const temporary = `${file}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true })
          if (worker.exited) throw new Error('团队服务在启动期间退出')
          await rename(temporary, file)
        } catch (error) {
          await unlink(temporary).catch(() => {})
          throw error
        }
        persisted = true
        version = next.version
        previous = next.previous
      }
      if (worker.exited) throw new Error('团队服务在启动期间退出')
      active = worker
      bound = listening
      delay = 1000
      lastError = ''
      log(`团队服务 ${target} 已就绪，端口 ${bound}`)
    } catch (error) {
      await worker.stop().catch(() => {})
      throw error
    }
  }
  async function stop() {
    const worker = active
    active = null
    await worker?.stop()
  }
  async function snapshot() {
    // Reuse the business server's exclusive directory claim during the copy.
    const lock = path.join(dir, '.server.lock')
    await writeFile(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
    try {
      const name = `${new Date().toISOString().replace(/:/g, '-')}-${randomUUID().slice(0, 8)}`
      const staging = path.join(archive, '.' + name)
      await cp(dir, staging, { recursive: true, verbatimSymlinks: true, filter: source => source !== lock })
      await rename(staging, path.join(archive, name))
      backups.unshift(name)
      log(`团队数据已备份：${name}`)
      return name
    } finally {
      await unlink(lock)
    }
  }
  async function maintain(target) {
    // Resolve and verify before taking a healthy server offline. Every release
    // must read the same data format: never restore a snapshot over live writes.
    const release = await resolve(target)
    try {
      await stop()
      const name = await snapshot()
      await start(target, release)
      return name
    } catch (failure) {
      try {
        await start(version)
      } catch (recovery) {
        throw new Error(`${failure.message}；恢复 ${version} 失败：${recovery.message}`)
      }
      throw new Error(`${failure.message}；已重新启动 ${version}`)
    }
  }
  if (activateVersion) {
    try {
      await run(async () => {
        if (coldUpgrade) {
          await resolve(version)
          await resolve(activateVersion)
          await snapshot()
        }
        await start(activateVersion)
      })
    }
    catch (error) { closing = true; clearTimeout(retry); throw error }
  } else await run(() => start(version)).catch(() => {})
  return {
    status,
    refreshRouting: () => active?.route(routing(version)),
    prepareHandoff: () => run(async () => {
      await stop()
      await snapshot()
      closing = true
    }),
    backup: () => run(() => maintain(version)),
    switchTo: target => run(async () => {
      if (target !== version) await maintain(target)
      else if (!active) await start(version)
    }),
    async close() {
      closing = true
      clearTimeout(retry)
      await operation?.catch(() => {})
      await stop()
    },
  }
}

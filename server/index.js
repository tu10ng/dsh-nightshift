import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { ledgerDomain } from '../lib/team-ledger.js'
import { knowledgeDomain } from '../lib/team-knowledge.js'
import { settingsDomain } from '../lib/team-settings.js'
import { submissionsDomain } from '../lib/team-submissions.js'
import { createResources } from './resources.js'
import { teamHttp } from './http.js'
import { customDomain } from './custom.js'

function checkOwner(file) {
  let owner
  try {
    owner = readFileSync(file, 'utf8').trim()
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  const pid = Number(owner)
  if (/^[1-9]\d*$/.test(owner) && pid <= 0x7fffffff) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return true
      throw new Error(`无法确认进程 ${pid} 是否已退出（${error.code}），保留锁：${file}`)
    }
    throw new Error(`团队目录已上锁：${file}。进程 ${pid} 仍在运行，请先停止原服务。`)
  }
  throw new Error(`团队目录已上锁：${file}。锁内 PID 无效，请确认没有实例使用该目录后再手动清理。`)
}

async function lockDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, '.server.lock')
  const claim = () => writeFileSync(file, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  try {
    claim()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    // Only recovery needs serialization. SQLite's OS lock dies with the process.
    // Recheck under the lock so a second contender cannot unlink the winner's PID.
    checkOwner(file)
    const { DatabaseSync } = await import('node:sqlite')
    const guard = new DatabaseSync(`${file}.recovery`)
    try {
      guard.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE')
      if (checkOwner(file)) unlinkSync(file)
      claim()
    } finally {
      guard.close()
    }
  }
  let released = false
  function release() {
    if (released) return
    released = true
    process.off('exit', release)
    unlinkSync(file)
  }
  process.once('exit', release)
  return release
}

export async function createTeamServer({ dir = '.nightwatch-server', logger = console, updates } = {}) {
  dir = path.resolve(dir)
  const release = await lockDirectory(dir)
  try {
    const options = { dir, logger }
    const ledger = await ledgerDomain(options)
    const domains = {
      ledger,
      knowledge: await knowledgeDomain({ ...options, ledger }),
      settings: await settingsDomain(options),
      submissions: await submissionsDomain(options),
    }
    const server = await teamHttp({ dir, logger, domains, updates })
    const resources = await createResources(options)
    domains.servers = resources.dispatch
    domains.custom = customDomain(resources.custom)
    // close(callback) must not report completion until the final checkpoint
    // and any HTTP writes have released the directory for another process.
    let drained
    server.once('close', () => {
      drained = Promise.all([server.drain(), resources.close()]).finally(release)
    })
    const close = server.close.bind(server)
    server.close = callback => close(error => {
      if (callback) Promise.resolve(drained).then(() => callback(error), callback)
    })
    return server
  } catch (error) {
    release()
    throw error
  }
}

async function main() {
  const host = process.env.NIGHTWATCH_HOST || '127.0.0.1'
  const port = Number(process.env.NIGHTWATCH_PORT || '3191')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NIGHTWATCH_PORT 必须是 1–65535 的整数')
  const server = await createTeamServer({ dir: process.env.NIGHTWATCH_DIR || '.nightwatch-server' })
  server.on('error', error => {
    console.error('Nightwatch:', error.message)
    process.exitCode = 1
    server.close()
  })
  server.listen(port, host, () => console.log(`Nightwatch listening on ${host}:${port}`))
  const shutdown = () => server.close()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (import.meta.main) main().catch(error => {
  console.error('Nightwatch:', error.message)
  process.exitCode = 1
})

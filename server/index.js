import { mkdirSync, openSync, writeFileSync, closeSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { ledgerDomain } from '../lib/team-ledger.js'
import { knowledgeDomain } from '../lib/team-knowledge.js'
import { settingsDomain } from '../lib/team-settings.js'
import { createResources } from './resources.js'
import { teamHttp } from './http.js'

function lockDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, '.server.lock')
  let fd
  try {
    fd = openSync(file, 'wx', 0o600)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`团队目录已上锁：${file}。仅在确认记录的进程已退出后才能手动清理锁。`)
  }
  let released = false
  function release() {
    if (released) return
    released = true
    process.off('exit', release)
    unlinkSync(file)
  }
  process.once('exit', release)
  try { writeFileSync(fd, `${process.pid}\n`) } finally { closeSync(fd) }
  return release
}

export async function createTeamServer({ dir = '.nightwatch-server', logger = console } = {}) {
  dir = path.resolve(dir)
  const release = lockDirectory(dir)
  try {
    const options = { dir, logger }
    const ledger = await ledgerDomain(options)
    const domains = {
      ledger,
      knowledge: await knowledgeDomain({ ...options, ledger }),
      settings: await settingsDomain(options),
    }
    const server = await teamHttp({ dir, logger, domains })
    const resources = await createResources(options)
    domains.servers = resources.dispatch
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

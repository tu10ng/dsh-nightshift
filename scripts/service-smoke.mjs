import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createSupervisor } from '../manager/service.mjs'

const root = await mkdtemp(path.join(tmpdir(), 'nightshift-service-'))
const dir = path.join(root, 'team')
const entry = path.join(root, 'mock server.mjs')
const reports = []
const config = {
  root, dir, host: '0.0.0.0', port: 0, initial: '1.0.0', onReport: value => reports.push(value),
  resolveVersion: async version => ({ entry, updates: { version: version === 'bad' ? 'mismatch' : version, runtime: 'test.gz' } }),
}
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await wait(50)
  }
  assert.fail('timed out waiting for worker')
}
let service, conflict
try {
  await writeFile(entry, `
    import { createServer } from 'node:http'
    import { writeFileSync, unlinkSync } from 'node:fs'
    import path from 'node:path'
    export function createTeamServer({ dir, updates }) {
      const file = path.join(dir, '.server.lock')
      writeFileSync(file, String(process.pid))
      const server = createServer((req, res) => {
        if (req.url === '/updates/health') {
          res.end(JSON.stringify({ version: updates.version === '9.9.9' ? 'invalid' : updates.version }))
        } else {
          updates.report({ version: updates.version, runtime: updates.runtime })
          res.end('ok')
        }
      })
      server.once('close', () => {
        writeFileSync(path.join(dir, '.checkpoint'), updates.version)
        unlinkSync(file)
      })
      return server
    }
  `)
  service = await createSupervisor(config)
  const state = () => service.status()
  assert.ok(state().running, state().error)
  const response = await fetch(`http://127.0.0.1:${state().port}/`)
  assert.equal(await response.text(), 'ok')
  await until(() => reports.length === 1)
  assert.deepEqual(reports[0], { version: '1.0.0', runtime: 'test.gz' })
  conflict = await createSupervisor({ ...config, port: state().port, dir: path.join(root, 'other-team'), root: path.join(root, 'other') })
  assert.equal(conflict.status().running, false)
  assert.match(conflict.status().error, /EADDRINUSE/)
  await conflict.close()
  const original = state().pid
  await assert.rejects(service.switchTo('bad'), /不匹配/)
  assert.equal(state().pid, original)
  const pending = service.backup()
  await assert.rejects(service.switchTo('2.0.0'), /维护/)
  const name = await pending
  const copy = path.join(root, 'backups', name)
  assert.equal(await readFile(path.join(copy, '.checkpoint'), 'utf8'), '1.0.0')
  await assert.rejects(access(path.join(copy, '.server.lock')), { code: 'ENOENT' })
  await service.switchTo('2.0.0')
  assert.equal(state().previous, '1.0.0')
  await assert.rejects(service.switchTo('9.9.9'), /健康检查失败/)
  assert.ok(state().running)
  assert.equal(state().version, '2.0.0')
  assert.equal(state().previous, '1.0.0')
  const old = state().pid
  process.kill(old, 'SIGKILL')
  await until(() => state().running && state().pid !== old)
  assert.equal(state().version, '2.0.0')
  await service.close()
  service = await createSupervisor(config)
  assert.equal(state().version, '2.0.0')
  assert.equal(state().backups.length, 3)
  await service.switchTo(state().previous)
  assert.equal(state().version, '1.0.0')
  assert.equal(state().previous, '2.0.0')
  assert.ok(state().running)
  console.log('service smoke passed')
} finally {
  await conflict?.close()
  await service?.close()
  if (path.dirname(root) === tmpdir() && path.basename(root).startsWith('nightshift-service-')) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

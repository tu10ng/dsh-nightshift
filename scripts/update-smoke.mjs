import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { startManager } from '../manager/index.mjs'
import { authenticate } from '../release/verify.mjs'

const root = await mkdtemp(path.join(os.tmpdir(), 'nightshift-updates-'))
const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
const file = (...parts) => path.join(root, ...parts)
const notes = file('notes.md')
const bundle = file('0.7.0')
const home = file('profile')
process.env.DSH_HOME = home
let manager, stop
try {
  for (const version of ['0.7.0', '0.7.1']) {
    await writeFile(notes, `版本 ${version}`)
    execFileSync(process.execPath, ['scripts/release.mjs', version, file(version), notes], {
      stdio: 'inherit', env: { ...process.env, NIGHTSHIFT_SIGNING_KEY: key },
    })
  }
  const bad = JSON.parse(await readFile(file('0.7.1', 'release.json')))
  bad.payload += ' '
  const pub = await readFile(file('0.7.0', 'public.pem'))
  assert.throws(() => authenticate(JSON.stringify(bad), pub), /签名/)
  let corrupt = true
  const fetchAsset = async url => corrupt && url.endsWith('runtime.gz') ? Buffer.from('invalid') : readFile(file('0.7.1', path.basename(url)))
  manager = await startManager({ root: file('management'), dir: file('data'), host: '127.0.0.1', port: 0, managementPort: 0, bundled: bundle, autoCheck: false, fetchAsset })
  const api = async (action, version, code = 200) => {
    const response = await fetch(`${manager.url}/${action}`, version ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-nightshift': 'manage' }, body: JSON.stringify({ version }) } : {})
    const result = await response.json()
    assert.equal(response.status, code, result.error)
    return result
  }
  const status = await api('status')
  assert.ok(status.running, status.error)
  assert.equal((await fetch(manager.url + '/backup', { method: 'POST' })).status, 403)
  assert.equal((await fetch(status.address + '/status')).status, 404)
  await api('check', '0.7.0', 409)
  assert.equal((await api('status')).available, null)
  corrupt = false
  await api('check', '0.7.0')
  assert.equal((await api('status')).available.version, '0.7.1')
  const plugin = file('plugin')
  await mkdir(plugin)
  const res = await fetch(status.address + '/updates/plugin.tgz')
  execFileSync('tar', ['-xzf', '-', '--strip-components=1'], { cwd: plugin, input: Buffer.from(await res.arrayBuffer()) })
  const { selectRelease } = await import(pathToFileURL(file('plugin', 'selection.mjs')))
  const first = await selectRelease()
  assert.equal(first.version, '0.7.0')
  await api('update', '0.7.1')
  const next = await api('status')
  assert.equal(next.version, '0.7.1')
  assert.equal(next.backups.length, 1)
  await mkdir(file('profile', 'nightshift'), { recursive: true })
  const connect = async url => writeFile(file('profile', 'nightshift', 'team-connection.json'), JSON.stringify({ serverId: 'team', url, user: '测试' }))
  await connect(next.address)
  const poll = async (release, expected) => {
    stop = release.start({ logger: console })
    for (let i = 0; i < 100 && release.status.state !== expected; i++) await new Promise(resolve => setTimeout(resolve, 50))
    stop()
    assert.equal(release.status.state, expected)
  }
  const plan = status => writeFile(file('profile', 'nightshift', 'state.json'), JSON.stringify({ sessions: { current: { plan: { status } } } }))
  await plan('running')
  await poll(first, '等待计划结束')
  assert.equal((await selectRelease()).version, '0.7.0')
  await api('rollback', '0.7.0', 409)
  await plan('finished')
  const current = await selectRelease()
  assert.equal(current.version, '0.7.1')
  assert.equal((await import(pathToFileURL(path.join(current.dir, 'backend.mjs')))).VERSION, '0.7.1')
  await poll(current, '已是最新')
  await api('rollback', '0.7.0')
  const rolled = await api('status')
  assert.equal(rolled.version, '0.7.0')
  await connect(rolled.address)
  await poll(current, '下次启动生效')
  assert.equal((await selectRelease()).version, '0.7.0')
  console.log('Signed release, offline distribution, management isolation, staging, busy plan and rollback passed')
} finally {
  stop?.()
  await manager?.close()
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
  assert.ok(path.basename(root).startsWith('nightshift-updates-'))
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

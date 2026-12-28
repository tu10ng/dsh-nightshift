import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { boot as startManager } from '../manager/boot.mjs'
import { authenticate, loaderVersion } from '../release/verify.mjs'

const root = await mkdtemp(path.join(os.tmpdir(), 'nightshift-updates-'))
const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
const file = (...parts) => path.join(root, ...parts)
const notes = file('notes.md')
const bundle = file('0.7.0')
const home = file('profile')
process.env.DSH_HOME = home
let manager, stop
try {
  const firstPreview = '0.7.2-preview.2', latestPreview = '0.7.2-preview.10'
  for (const version of ['0.7.0', '0.7.1', firstPreview, latestPreview]) {
    await writeFile(notes, `版本 ${version}`)
    execFileSync(process.execPath, ['scripts/release.mjs', version, file(version), notes], {
      stdio: 'inherit', env: { ...process.env, NIGHTSHIFT_SIGNING_KEY: key },
    })
  }
  // Exercise a signed change in engine declarations across manager, loader and client updates.
  const manifest = file('0.7.1', 'release.json')
  const release = JSON.parse(await readFile(manifest))
  const payload = JSON.stringify({ ...JSON.parse(release.payload), dsh: '>=0.2.2', node: '>=22' })
  const signed = JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString('base64') })
  await writeFile(manifest, signed)
  const offlineFile = file('0.7.1', 'update.nightshift')
  const offlinePackage = JSON.parse(await readFile(offlineFile))
  offlinePackage['release.json'] = Buffer.from(signed).toString('base64')
  await writeFile(offlineFile, JSON.stringify(offlinePackage))
  const bad = JSON.parse(signed)
  bad.payload += ' '
  const pub = await readFile(file('0.7.0', 'public.pem'))
  assert.throws(() => authenticate(JSON.stringify(bad), pub), /签名/)
  const previewInfo = authenticate(await readFile(file(firstPreview, 'release.json')), pub)
  assert.throws(() => authenticate(JSON.stringify(previewInfo.hotLoader), pub), /引导专用/)
  assert.notEqual(loaderVersion(firstPreview), loaderVersion(latestPreview))
  let corrupt = true
  const fetchAsset = async url => {
    if (url.startsWith('https://api.github.com/')) return Buffer.from(JSON.stringify([latestPreview, firstPreview].map(v => ({ tag_name: `v${v}`, draft: false, prerelease: true }))))
    if (corrupt && url.endsWith('runtime.gz')) return Buffer.from('invalid')
    return readFile(file(url.includes(latestPreview) ? latestPreview : '0.7.1', path.basename(url)))
  }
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
  const offline = await readFile(file('0.7.1', 'update.nightshift'))
  const upload = body => fetch(manager.url + '/import', { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-nightshift': 'manage' }, body })
  const tampered = JSON.parse(offline)
  tampered['manager.gz'] = 'AAAA'
  assert.equal((await upload(JSON.stringify(tampered))).status, 409)
  assert.equal((await upload(offline)).status, 200)
  assert.equal((await api('status')).available.offline, true)
  assert.equal((await api('status')).pid, status.pid)
  corrupt = false
  await api('check', '0.7.0')
  assert.equal((await api('status')).available.version, '0.7.1')
  const plugin = file('plugin')
  await mkdir(plugin)
  const res = await fetch(status.address + '/updates/plugin.tgz')
  execFileSync('tar', ['-xzf', '-', '--strip-components=1'], { cwd: plugin, input: Buffer.from(await res.arrayBuffer()) })
  if (process.env.NIGHTSHIFT_OLD_PLUGIN) {
    // Use the released loader verbatim with the fixture's ephemeral signing key.
    execFileSync('tar', ['-xzf', '-', '--strip-components=1', 'package/selection.mjs', 'package/loader.mjs'], { cwd: plugin, input: await readFile(process.env.NIGHTSHIFT_OLD_PLUGIN) })
  }
  if (process.env.NIGHTSHIFT_NUMERIC_LOADER) {
    execFileSync('tar', ['-xzf', '-', '--strip-components=1', 'package/selection.mjs', 'package/loader.mjs', 'package/verify.mjs'],
      { cwd: plugin, input: await readFile(process.env.NIGHTSHIFT_NUMERIC_LOADER) })
  }
  const { selectRelease } = await import(pathToFileURL(file('plugin', 'selection.mjs')))
  const first = await selectRelease()
  assert.equal(first.version, '0.7.0')
  const busyReport = async address => {
    const response = await fetch(address + '/updates/report', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'a7777777-2222-4444-8888-555555555555', kind: 'release', computer: 'busy-client', version: '0.7.0', target: '', state: '等待计划结束', user: 'busy', busy: true }) })
    assert.equal(response.status, 204)
    for (let i = 0; i < 50; i++) {
      if ((await api('status')).clients.some(row => row.busy)) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('client report not received')
  }
  await busyReport(status.address)
  await api('update', '0.7.1')
  const next = await api('status')
  assert.equal(next.version, '0.7.1')
  assert.equal(next.managerVersion, next.version)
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
  assert.ok((await api('status')).clients.some(row => row.busy))
  await plan('finished')
  const current = await selectRelease()
  assert.equal(current.version, '0.7.1')
  assert.equal((await import(pathToFileURL(path.join(current.dir, 'backend.mjs')))).VERSION, '0.7.1')
  await poll(current, '已是最新')
  const { createClientUpdates } = await import('../lib/client-updates.js')
  const { createTeamClient } = await import('../lib/team-client.js')
  const dir = file('profile', 'nightshift')
  const store = { sessions: () => [], subscribe: () => () => {} }
  const trust = { key: pub }
  const client = await createTeamClient({ dir: file('fresh'), logger: console })
  const official = createClientUpdates({ dir, client, store, version: '0.7.1', trust, logger: console })
  const dev = createClientUpdates({ dir, client, store, version: '0.6.0', logger: console })
  const end = [official.start(), dev.start()]
  await client.configure({ url: next.address, user: 'pilot' })
  for (let i = 0; i < 60 && (await api('status')).clients.filter(c => c.member === 'pilot').length !== 2; i++) await new Promise(resolve => setTimeout(resolve, 50))
  const rows = (await api('status')).clients.filter(c => c.member === 'pilot')
  assert.deepEqual(rows.map(c => c.kind).sort(), ['development', 'release'])
  assert.equal(new Set(rows.map(c => c.id)).size, 2)
  assert.ok(rows.every(c => c.computer === os.hostname() && c.state.startsWith('在线')))
  const old = rows.find(row => row.kind === 'release')
  const legacyReport = await fetch(next.address + '/updates/report', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: old.id, version: old.version, target: '', state: '旧版', user: 'pilot' }) })
  assert.equal(legacyReport.status, 204)
  assert.equal((await api('status')).clients.find(row => row.id === old.id).kind, 'release')
  assert.equal((await dev.check()).target, '0.7.1')
  await writeFile(file('profile', 'nightshift', 'team-connection.json'), await readFile(file('fresh', 'team-connection.json')))
  assert.equal((await official.check()).state, '已是最新')
  end.forEach(dispose => dispose())
  const assign = async (id, channel, expected = 200) => {
    const res = await fetch(manager.url + '/assign', { method: 'POST', headers: { 'content-type': 'application/json', 'x-nightshift': 'manage' },
      body: JSON.stringify({ version: next.version, id, channel }) })
    assert.equal(res.status, expected, await res.text())
  }
  await assign(old.id, 'preview', 409)
  const loaderStatus = { hot: true, previewCapable: true, installed: '0.7.0' }
  const activity = [{ reason: 'Worker 执行中' }]
  const pilot = createClientUpdates({ dir, client, store, version: next.version, trust, loaderStatus, logger: console, blockers: () => activity })
  assert.equal(dev.view().ticket, undefined)
  assert.equal(official.view().ticket, undefined)
  await pilot.check()
  for (let i = 0; i < 50 && !(await api('status')).clients.some(c => c.id === old.id && c.previewCapable); i++) await new Promise(resolve => setTimeout(resolve, 20))
  await assign(old.id, 'preview')
  assert.equal((await upload(await readFile(file(firstPreview, 'update.nightshift')))).status, 200)
  assert.equal((await api('status')).preview.version, null)
  await api('previewUpdate', firstPreview)
  assert.equal((await pilot.check()).target, firstPreview)
  assert.equal(loaderStatus.ready, firstPreview)
  assert.equal(pilot.busy(), true)
  assert.ok((await pilot.force('not-a-ticket')).checkError)
  loaderStatus.failure = { version: firstPreview, message: '模拟挂载失败' }
  assert.equal((await pilot.check()).state, '更新失败')
  const ticket = pilot.view().ticket
  assert.ok(ticket)
  assert.equal((await pilot.force(ticket)).forcing, true)
  assert.equal(loaderStatus.failure, null)
  assert.equal(pilot.busy(), false)
  activity.push({ reason: '数据写入中', critical: true })
  assert.equal(pilot.busy(), true)
  activity.pop()
  assert.ok((await pilot.force(ticket)).checkError)
  loaderStatus.failure = { version: firstPreview, message: '再次失败' }
  assert.equal(pilot.busy(), true)
  const staleTicket = pilot.view().ticket
  assert.ok(staleTicket && staleTicket !== ticket)
  for (const suffix of ['', `?client=${rows.find(c => c.kind === 'development').id}`]) {
    const bytes = await (await fetch(next.address + '/updates/release.json' + suffix)).text()
    assert.equal(authenticate(bytes, pub).version, next.version)
  }
  await api('update', firstPreview, 409)
  await api('previewCheck', next.version)
  assert.equal((await api('status')).preview.available.version, latestPreview)
  await api('previewUpdate', latestPreview)
  assert.equal((await pilot.force(staleTicket)).state, '更新失败')
  assert.equal(loaderStatus.ready, null)
  assert.equal(pilot.busy(), true)
  assert.equal((await pilot.check()).target, latestPreview)
  assert.equal(pilot.busy(), true)
  // Exercise the original numeric-only loader separately from the 0.8.2 path.
  const legacy = { hot: true, installed: first.version }
  const checkLegacy = async (version, target) => {
    const updater = createClientUpdates({ dir, client, store, version, trust, loaderStatus: legacy, logger: console })
    const result = await updater.check()
    assert.equal(result.version, version)
    assert.equal(result.target, target, result.error)
    assert.equal(legacy.ready, loaderVersion(target), result.error)
    if (process.env.NIGHTSHIFT_NUMERIC_LOADER) {
      const loaded = await selectRelease({ target: legacy.ready })
      assert.equal(loaded.version, legacy.ready)
      const backend = await import(pathToFileURL(path.join(loaded.dir, 'backend.mjs')))
      assert.equal(backend.VERSION, loaded.version)
      assert.equal(backend.HOT_UPDATE, 1)
      assert.equal((await selectRelease({ boot: true })).version, next.version)
    }
  }
  await checkLegacy(next.version, latestPreview)
  await api('previewRollback', firstPreview)
  await checkLegacy(latestPreview, firstPreview)
  assert.equal((await api('status')).preview.auto, false)
  assert.equal((await pilot.check()).target, firstPreview)
  await api('previewPause', next.version)
  await checkLegacy(firstPreview, next.version)
  assert.equal((await pilot.check()).target, next.version)
  await api('previewResume', next.version)
  assert.equal((await pilot.check()).target, latestPreview)
  assert.equal((await api('status')).pid, next.pid)
  await assign(old.id, 'stable')
  assert.equal((await pilot.check()).target, next.version)
  assert.equal(pilot.view().ticket, undefined)
  const stableLoader = { hot: true, installed: first.version }
  const stable = createClientUpdates({ dir, client, store, version: first.version, trust, loaderStatus: stableLoader, logger: console, blockers: () => activity })
  const staged = await stable.check()
  assert.equal(staged.target, next.version)
  assert.equal(stable.busy(), true)
  assert.equal((await stable.force(staged.ticket)).forcing, true)
  assert.equal(stableLoader.ready, next.version)
  assert.equal(stable.busy(), false)
  await assign(old.id, 'preview')
  await busyReport(next.address)
  await api('backup', '0.7.1')
  assert.equal((await api('status')).backups.length, 2)
  assert.ok((await api('status')).clients.some(row => row.busy))
  await api('rollback', '0.7.0')
  const rolled = await api('status')
  assert.equal(rolled.version, '0.7.0')
  assert.equal(rolled.managerVersion, '0.7.0')
  await connect(rolled.address)
  await poll(current, '下次启动生效')
  assert.equal((await selectRelease()).version, '0.7.0')
  await manager.close()
  const upgrade = { root: file('management'), dir: file('data'), host: '127.0.0.1', port: 0, managementPort: 0,
    bundled: file('0.7.1'), autoCheck: false }
  manager = await startManager({ ...upgrade, upgradeFrom: bundle })
  const migrated = await api('status')
  assert.equal(migrated.backups.length, 4)
  assert.equal(migrated.previous, '0.7.0')
  assert.equal(migrated.version, '0.7.1')
  assert.ok(migrated.running)
  await manager.close()
  manager = await startManager(upgrade)
  const restarted = await api('status')
  assert.equal(restarted.version, '0.7.1')
  assert.equal(restarted.preview.version, latestPreview)
  assert.equal(restarted.clients.find(row => row.id === old.id).channel, 'preview')
  await assign(old.id, 'stable')
  await api('rollback', '0.7.0')
  assert.equal((await api('status')).version, '0.7.0')
  console.log('Signed release, offline distribution, busy maintenance, cold migration, restart and rollback passed')
} finally {
  stop?.()
  await manager?.close()
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
  assert.ok(path.basename(root).startsWith('nightshift-updates-'))
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

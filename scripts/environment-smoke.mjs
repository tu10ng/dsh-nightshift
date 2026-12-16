// Two independent DSH clients, real localhost Team HTTP server, isolated data and collector.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createTeamClient } from '../lib/team-client.js'
import { createTeamServer } from '../server/index.js'

const root = await mkdtemp(path.join(tmpdir(), 'nightwatch-environment-'))
const dir = path.join(root, 'server')
let server
async function start() {
  server = await createTeamServer({ dir })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  return Promise.all(['张三', '李四'].map(async user => {
    const client = await createTeamClient({ dir: path.join(root, user) })
    await client.configure({ url, user })
    return (action, args) => client.call('servers', action, args)
  }))
}
async function stop() {
  if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}
const view = (env, machine) => {
  const found = env.views.find(row => row.machine === machine)
  assert.ok(found, `Missing environment for ${machine}`)
  return found
}
const monday = '2027-01-04T17:00:00+08:00', tuesday = '2027-01-05T10:00:00+08:00'
const startLoan = '2027-01-04T23:00:00+08:00', endLoan = '2027-01-05T01:00:00+08:00'
const interval = { at: monday, until: tuesday }
const iso = time => new Date(time).toISOString()
const rule = (id, kind, source, fields) => ({ id, kind, source, machines: [], groups: [], teams: [], tags: [], note: '', ...fields })
const rules = [
  rule('base', 'base', '一组归开发。', { groups: ['一组'], teams: ['开发'] }),
  rule('night', 'schedule', '192 周一晚六点至次日九点归推理。', { machines: ['192'], teams: ['推理'], days: [1], from: '18:00', to: '09:00' }),
  rule('loan', 'transfer', '192 周一 23 点至次日 1 点借给测试。', { machines: ['192'], teams: ['测试'], start: startLoan, end: endLoan }),
  rule('edge', 'tag', '192 推荐作为边。', { machines: ['192'], tags: ['边'] }),
  rule('contact', 'note', '使用前请在群里说明。', { note: '使用前请在群里说明。' }),
  rule('shared', 'share', '194 与推理共用。', { machines: ['194'], teams: ['推理'] }),
  rule('maintenance', 'pause', '196 维护中。', { machines: ['196'] }),
  rule('other', 'base', '198 归测试。', { machines: ['198'], teams: ['测试'] }),
]
const text = ['## 机房约定', ...rules.map(r => r.source)].join('\n\n')
const teams = [['开发', ['张三']], ['推理', ['李四', '张三']], ['测试', []]].map(([name, members]) => ({ name, members, contact: '', description: '' }))
const groups = [{ name: '一组', machines: ['192', '194', '196', '198'], description: '' }]
try {
  await mkdir(dir)
  const sample = [...groups[0].machines, '200'].map(name => ({ name, cards: [{ free: true }] }))
  const script = path.join(root, 'sample.cjs')
  await writeFile(script, `console.log(${JSON.stringify(JSON.stringify(sample))})`)
  await writeFile(path.join(dir, 'collector.json'), JSON.stringify({ command: `node "${script}"`, intervalSeconds: 30 }))
  const [alice, bob] = await start()
  let initial = await alice('read')
  for (let i = 0; initial.pending && i < 100; i++) {
    await delay(50)
    initial = await alice('read')
  }
  assert.ok(initial.environment, 'Server must support environment snapshots')
  const directory = await alice('directory', { version: initial.environment.version, teams, groups })
  const { version } = directory
  const draft = { version, text, rules, summary: '发布机房约定', warnings: [] }
  await assert.rejects(alice('environmentPreview', { ...draft, text: '无对应原文' }), { code: 'invalid-request' })
  const preview = await bob('environmentPreview', draft)
  assert.equal(preview.before.version, version)
  assert.equal(preview.after.text, text)
  assert.ok(preview.token)
  assert.equal((await alice('read')).environment.text, directory.text)
  const publish = { version, token: preview.token }
  await assert.rejects(alice('environmentApply', publish), error => ['forbidden', 'conflict', 'invalid-request', 'not-found'].includes(error.code))
  const published = await bob('environmentApply', publish)
  assert.equal(published.user, '李四')
  assert.deepEqual(published.rules, preview.after.rules)
  assert.equal(published.text, text)
  await assert.rejects(alice('directory', { version, teams, groups }), { code: 'conflict' })
  await assert.rejects(alice('directory', { version: published.version, teams, groups: [] }), { code: 'invalid-request' })

  const { environment } = await alice('read', interval)
  assert.equal(environment.text, text)
  assert.deepEqual(environment.teams, published.teams)
  assert.deepEqual(environment.views, (await bob('read', interval)).environment.views)
  const edge = view(environment, '192')
  assert.deepEqual(edge.tags, ['边'])
  assert.ok(edge.rules.includes('contact'))
  // Shanghai Monday night continues into Tuesday. An intervening loan must expire back into that shift.
  assert.deepEqual(edge.windows.map(w => [w.start, w.end, w.teams, w.state]), [
    [monday, '2027-01-04T18:00:00+08:00', '开发'],
    ['2027-01-04T18:00:00+08:00', startLoan, '推理'],
    [startLoan, endLoan, '测试'],
    [endLoan, '2027-01-05T09:00:00+08:00', '推理'],
    ['2027-01-05T09:00:00+08:00', tuesday, '开发'],
  ].map(([start, end, team]) => [iso(start), iso(end), [team], 'assigned']))
  for (const [at, team] of [[startLoan, '测试'], [endLoan, '推理'], [tuesday, '开发']]) {
    assert.deepEqual(view((await bob('read', { at })).environment, '192').teams, [team])
  }
  assert.deepEqual(new Set(view(environment, '194').teams), new Set(['开发', '推理']))
  assert.equal(view(environment, '196').state, 'paused')
  assert.equal(view(environment, '198').state, 'conflict')
  assert.equal(view(environment, '200').state, 'unassigned')
  await assert.rejects(bob('read', { at: monday, until: '2027-01-12T17:00:00+08:00' }), { code: 'invalid-request' })
  // Even an explicit pause is advisory, not an authorization boundary.
  const { claim } = await bob('claim', { source: 'manual', resources: [{ machine: '196' }] })
  assert.equal(claim.user, '李四')

  const restore = { version: published.version, restoreVersion: version }
  const [first, second] = await Promise.all([alice('environmentPreview', restore), bob('environmentPreview', restore)])
  assert.equal(first.after.text, directory.text)
  const reverted = await alice('environmentApply', { version: published.version, token: first.token })
  assert.ok(reverted.version > published.version)
  assert.deepEqual(reverted.rules, directory.rules)
  await assert.rejects(bob('environmentApply', { version: published.version, token: second.token }), { code: 'conflict' })
  await stop()
  const [, restarted] = await start()
  const current = await restarted('read')
  assert.equal(current.environment.version, reverted.version)
  assert.equal(current.environment.text, directory.text)
  assert.ok(current.claims.some(row => row.id === claim.id))
  const { versions } = await restarted('environmentHistory')
  for (const saved of [directory, published, reverted]) {
    assert.ok(versions.some(item => item.version === saved.version && item.user === saved.user))
  }
  const original = await restarted('environmentRead', { version: published.version })
  assert.equal(original.text, text)
  assert.deepEqual(original.rules, published.rules)
  console.log('Environment HTTP smoke passed: two users, preview isolation, windows, advisory claims, conflict, restore and restart.')
} finally {
  await stop()
  await rm(root, { recursive: true, force: true })
}

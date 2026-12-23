// Two independent DSH clients, real localhost Team HTTP server, isolated data and collector.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createTeamClient } from '../lib/team-client.js'
import { createServers } from '../lib/servers.js'
import { createTools } from '../lib/tools.js'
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
    return Object.assign((action, args) => client.call('servers', action, args), { client })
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
const rule = (id, kind, source, fields) => ({ id, kind, source, machines: [], teams: [], tags: [], note: '', ...fields })
const rules = [
  rule('base', 'base', '194、196、198 分给开发。', { machines: ['194', '196', '198'], teams: ['开发'] }),
  rule('day', 'schedule', '192 每天九点至十八点分给开发。', { machines: ['192'], teams: ['开发'], from: '09:00', to: '18:00' }),
  rule('night', 'schedule', '192 每天晚六点至次日九点归推理。', { machines: ['192'], teams: ['推理'], from: '18:00', to: '09:00' }),
  rule('loan', 'transfer', '192 周一 23 点至次日 1 点借给测试。', { machines: ['192'], teams: ['测试'], start: startLoan, end: endLoan }),
  rule('handoff', 'transfer', '204 周一 23 点至次日 1 点给测试。', { machines: ['204'], teams: ['测试'], start: startLoan, end: endLoan }),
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
  // A legacy snapshot: overlapping explicit targets, a global note, and an empty scope.
  const { createEnvironment } = await import('../server/environment.js')
  const legacy = path.join(root, 'legacy')
  await mkdir(path.join(legacy, 'environment'), { recursive: true })
  const oldRules = [
    { ...rules[0], groups: ['一组'] },
    { ...rules.find(r => r.id === 'contact'), groups: [] },
    { ...rules.find(r => r.id === 'maintenance'), groups: ['空'], machines: [] },
  ]
  await writeFile(path.join(legacy, 'environment', '1.json'), JSON.stringify({ version: 1, updatedAt: iso(monday), user: '张三', teams, groups: [...groups, { name: '空', machines: [] }], rules: oldRules, text, summary: '', warnings: [] }))
  const store = await createEnvironment({ dir: legacy })
  const old = store.read(['200'], interval)
  assert.ok(!('groups' in old) && old.rules.every(r => !('groups' in r)))
  assert.deepEqual(view(old, '200').rules, ['contact'])
  assert.deepEqual(view(old, '192').teams, ['开发'])
  assert.equal(old.rules[0].machines.length, 4)
  await store.dispatch('directory', { version: 1, teams }, '张三', [])
  const restored = await store.dispatch('environmentPreview', { version: 2, restoreVersion: 1 }, '张三', ['201'])
  assert.deepEqual(restored.after.rules, old.rules)
  assert.deepEqual(view(restored.after, '201').rules, ['contact'])
  const renamed = await store.dispatch('directory', { version: 2, teams: old.teams.map((team, i) =>
    i ? team : { ...team, name: '研发', machines: ['201'] }) }, '张三', [])
  assert.deepEqual(renamed.rules[0].teams, ['研发'])
  assert.equal(renamed.text, text)
  assert.equal(renamed.teams[0].id, old.teams[0].id)
  assert.deepEqual(renamed.teams[0].members, ['张三'])
  const reopened = await createEnvironment({ dir: legacy })
  const latest = reopened.read([], interval)
  assert.deepEqual(view(latest, '192').teams, ['研发'])
  assert.deepEqual(view(latest, '201').teams, ['研发'])
  assert.deepEqual((await reopened.dispatch('environmentRead', { version: 1 }, '张三', [])).rules, old.rules)
  await assert.rejects(reopened.dispatch('directory', { version: 3, teams: latest.teams.map((team, i) =>
    i ? team : { ...team, id: null }) }, '张三', []), /研发：base/)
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
  assert.deepEqual(initial.topology, { layoutVersion: 0, linksVersion: 0, positions: [], links: [] })
  const servers = createServers({ dir: root, client: alice.client })
  const service = { isEntered: id => id === 'router', workerOf: id => id === 'worker', noteRouter() {} }
  const tools = createTools({ service, servers })
  const execute = (name, args, id = 'router') => tools.find(t => t.name === `nightshift_server_${name}`).execute(args, { agent: { id } })
  const { connectionId } = alice.client.view()
  const a = { machine: '192', x: -17.25, y: 45 }, b = { machine: '194', x: 301, y: 30 }
  const ucx = { from: '192', to: '194', label: 'UCX', directed: false }
  const reverse = { ...ucx, from: '194', to: '192' }
  const cloud = { ...reverse, label: '云边', directed: true }
  const changes = { connectionId, linksVersion: 0, add: [ucx, cloud] }
  assert.equal((await execute('links', changes, 'worker')).reason, 'router-only')
  assert.equal((await execute('links', changes, 'ordinary')).reason, 'not-entered')
  assert.equal((await execute('links', { ...changes, connectionId: 'other' })).reason, 'identity-changed')
  const [saved, changed] = await Promise.all([
    servers.layout({ connectionId, layoutVersion: 0, positions: [a, b] }), execute('links', changes),
  ])
  assert.equal(saved.layoutVersion, 1)
  assert.ok(changed.ok, changed.text)
  const status = await execute('status', { machines: ['192'] })
  assert.ok(status.text.includes(`connectionId=${connectionId} linksVersion=1`))
  assert.ok(status.text.includes('UCX') && status.text.includes('云边'))
  assert.ok(!(await execute('status', { machines: ['196'] })).text.includes('UCX'))
  assert.equal((await execute('links', changes)).reason, 'conflict')
  await assert.rejects(bob('layout', { layoutVersion: 0, positions: [a] }), { code: 'conflict' })
  for (const positions of [[a, a], [{ ...a, x: null }], [{ ...a, y: '4' }]]) {
    await assert.rejects(bob('layout', { layoutVersion: 1, positions }), { code: 'invalid-request' })
  }
  for (const add of [[ucx, reverse], [{ ...ucx, to: '192' }], [{ ...ucx, directed: 1 }], [{ ...ucx, label: ' ' }]]) {
    await assert.rejects(bob('links', { linksVersion: 1, add }), { code: 'invalid-request' })
  }
  const moved = { ...b, y: -123 }
  const layout = await bob('layout', { layoutVersion: 1, positions: [moved] })
  assert.deepEqual(layout.positions, [a, moved])
  assert.deepEqual(layout.links, [ucx, cloud])
  const topology = await bob('links', { linksVersion: 1, remove: [reverse] })
  assert.deepEqual(topology, { layoutVersion: 2, linksVersion: 2, positions: [a, moved], links: [cloud] })
  assert.deepEqual((await servers.read()).topology, topology)
  const shared = teams.map((team, i) => ({ ...team, machines: i < 2 ? ['202', '204'] : ['192'] }))
  const firstSave = await alice('directory', { version: initial.environment.version, teams: shared })
  assert.deepEqual(view(firstSave, '202').teams, ['开发', '推理'])
  assert.deepEqual(view(firstSave, '192').teams, ['测试'])
  assert.equal(firstSave.rules.length, 0)
  const direct = shared.map((team, i) => i === 1 ? { ...team, machines: ['202'] } : team)
  const directory = await alice('directory', { version: firstSave.version, teams: direct })
  assert.deepEqual(view(directory, '204').teams, ['开发'])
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
  await assert.rejects(alice('directory', { version, teams }), { code: 'conflict' })
  await assert.rejects(alice('directory', { version: published.version, teams: teams.slice(1) }), { code: 'invalid-request' })

  const { environment } = await alice('read', interval)
  assert.equal(environment.text, text)
  assert.deepEqual(environment.teams, published.teams)
  assert.deepEqual(environment.views, (await bob('read', interval)).environment.views)
  assert.deepEqual(view(environment, '202').teams, ['开发', '推理'])
  assert.deepEqual(view(environment, '204').windows.map(slot => slot.teams), [['开发'], ['测试'], ['开发']])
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
  assert.deepEqual(view(current.environment, '192').teams, ['测试'])
  assert.deepEqual(view(current.environment, '202').teams, ['开发', '推理'])
  assert.deepEqual(current.topology, topology)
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

// Exercise the real server, the plugin knowledge adapter and versioned disk storage.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createTeamServer } from '../server/index.js'
import { createTeamClient } from '../lib/team-client.js'
import { createTeamKnowledge } from '../lib/team-knowledge.js'
import { knowledgeLinks } from '../lib/knowledge-links.js'

const root = await mkdtemp(path.join(tmpdir(), 'nightwatch-links-'))
const dir = path.join(root, 'team')
const client = await createTeamClient({ dir: path.join(root, 'settings') })
const knowledge = createTeamKnowledge({ client, dir: path.join(root, 'knowledge') })
let server
async function start() {
  server = await createTeamServer({ dir })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await client.configure({ url: `http://127.0.0.1:${server.address().port}`, user: 'alice' })
}
const close = () => new Promise(resolve => server.close(resolve))
try {
  await start()
  const runId = randomUUID(), taskId = 'deploy', lesson = '第一次验证 → 改动 → 验证通过'
  const task = { id: taskId, title: '部署验证', job: { id: 'job-test', version: 1 }, steps: [] }
  const run = { id: runId, status: 'finished', plan: { id: runId, tasks: [task] }, tasks: {
    deploy: { status: 'accepted', results: [{ kind: 'done', lessons: [lesson] }, { kind: 'done' }] },
  } }
  await client.call('ledger', 'record', { row: { runId }, run })
  const base = { description: '测试说明', note: '试验后整理' }
  const source = { runId, taskId, lesson }
  const topic = { ...base, path: '部署', body: '## 步骤\n关键字：test_key' }
  for (const invalid of [{ runId: randomUUID() }, { taskId: 'other' }, { lesson: '第一次验证' }]) {
    await assert.rejects(knowledge.save({ ...topic, source: { ...source, ...invalid } }), /没有这条执行|来源/)
  }
  const saved = await knowledge.save({ ...topic, source: { ...source, taskTitle: '未核实' } })
  assert.deepEqual(saved.source, { ...source, taskTitle: task.title })
  const script = await knowledge.change({ ...base, action: 'save', path: 'scripts/check', title: 'check.py', body: '[[部署]]', code: 'print(123)', source })
  assert.deepEqual((await knowledge.page(script.id)).source, saved.source)
  const related = await knowledge.save({ ...base, path: '指南', body: '[转到部署](knowledge:部署#步骤)\n[[缺失]]\n```sh\npython scripts/check.py\n[[例子]]\n```\n`[[展示]]`' })
  const links = await knowledge.links(related.id)
  assert.deepEqual(links.outgoing.map(item => item.id), ['部署', '缺失', 'scripts/check'])
  assert.equal(links.outgoing[0].section, '步骤')
  assert.ok(links.outgoing[1].missing && links.outgoing[2].script)
  assert.deepEqual((await knowledge.links(script.id)).incoming.map(item => item.id), ['指南'])
  assert.deepEqual((await knowledge.links(saved.id)).incoming.map(item => item.id).sort(), ['scripts/check', '指南'])
  assert.match((await knowledge.list({ query: 'TEST_KEY' }))[0].snippet, /test_key/)
  const next = await knowledge.save({ ...base, entry: saved.id, body: '手工修改' })
  assert.equal(next.source, undefined)
  await close()
  await start()
  assert.deepEqual((await knowledge.page(saved.id, saved.updatedAt)).source, saved.source)
  assert.deepEqual((await knowledge.links(saved.id)).sources, [{ ...saved.source, version: saved.updatedAt, author: 'alice', note: base.note }])
  const restored = await knowledge.change({ ...base, action: 'restore', entry: saved.id, expected: next.updatedAt, version: saved.updatedAt })
  assert.deepEqual(restored.source, saved.source)
  const jobs = ['job-a', 'job-b', 'job-c', 'job-d'].map((id, i) => ({ id, conditions: [{ name: '服务', value: String(i) }], doc: i === 1 ? '[[部署]]' : '' }))
  const goals = [{ doc: '[[部署]]', when: [{ name: '服务', values: ['2'] }] }]
  assert.deepEqual(knowledgeLinks(saved.id, [{ ...saved, body: '[作业](job:job-a)' }], { jobs, goals }).jobs.map(job => job.id), ['job-a', 'job-b', 'job-c'])
  console.log('Knowledge links, matching snippets and verified version sources passed')
} finally {
  if (server?.listening) await close()
  if (path.dirname(root) === path.resolve(tmpdir()) && path.basename(root).startsWith('nightwatch-links-')) await rm(root, { recursive: true, force: true })
}

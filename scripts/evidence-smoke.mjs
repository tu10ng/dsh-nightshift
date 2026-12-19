import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyReport, correctEvidence, freezeEvidence, freshTaskRun, measuredStepMs, measuredTaskMs, parseGoalResults, parseRevision, summarizeRun } from '../lib/model.js'
import { createLedger } from '../lib/ledger.js'
import { impactBaselines } from '../lib/impact.js'

const job = { id: 'job', goals: [{ name: '启动' }, { name: '性能', kind: 'table', cases: ['1', '2', '3'], metrics: [{ name: '吞吐' }] }] }
const definition = { id: 't', job, title: '测试', steps: [] }
const task = freshTaskRun(definition)
const revision = commit => ({ commit, committedAt: '2026-01-01T00:00:00Z' })
const plain = { name: '启动', status: 'pass', value: '启动成功' }
const table = (id, value) => ({ name: '性能', rows: [{ case: id, status: 'pass', values: { 吞吐: value } }] })
const report = (kind, goals, commit) => applyReport(task, definition, { kind, summary: 'test', goals, revision: commit && revision(commit) }, job.goals)
const versions = goals => [goals.启动, ...Object.values(goals.性能.rows)].map(item => item.revision?.commit ?? null)
const baselines = tasks => impactBaselines(job, [{ status: 'finished', endedAt: Date.parse('2027-01-01'), tasks }]).map(item => item.revision?.commit ?? null)

// A late first revision binds progress, not unversioned evidence from a different assignment.
task.status = 'running'
report('progress', [plain, table('1', 10)])
report('done', [], 'A')
assert.deepEqual(versions(task.goals), ['A', 'A'])
freezeEvidence(task)
task.revision = null
task.status = 'running'
report('progress', [table('2', 20)])
freezeEvidence(task)
task.revision = null
report('progress', [table('3', 30)])
report('done', [], 'B')
assert.deepEqual(versions(task.goals), ['A', 'A', null, 'B'])
assert.deepEqual(versions(task.results[0].goals), ['A', 'A'])
assert.throws(() => correctEvidence(task, [], parseRevision(revision('C'))), /指定/)
correctEvidence(task, parseGoalResults([table('1', 11)], job.goals), null)
assert.deepEqual(versions(task.goals), ['A', 'A', null, 'B'])
assert.equal(task.revision, null)
task.status = 'accepted'
task.startedAt = 100
task.results[0].at = 120
task.results[1].at = 190
const run = { id: 'r', status: 'finished', plan: { tasks: [definition] }, tasks: { t: task }, endedAt: Date.parse('2027-01-01') }
const summary = summarizeRun(run)
assert.equal(summary.tasks[0].ms, 90)
assert.equal(measuredTaskMs({ startedAt: 200, results: task.results }), null)
assert.equal(measuredTaskMs({ startedAt: 100, results: [{ synthetic: true, at: 500 }] }), null)
assert.equal(measuredStepMs({ startedAt: 200, endedAt: 100 }), null)
assert.deepEqual(baselines(summary.tasks), ['A', 'A', null, 'B'])
const old = { revision: parseRevision(revision('A')), goals: { 启动: plain, 性能: { rows: { 1: { status: 'pass' }, 2: { status: 'pass', revision: null } } } } }
assert.deepEqual(baselines([old]), ['A', 'A', null, null])
const single = { goals: { 启动: { ...plain } }, revision: old.revision }
correctEvidence(single, [], parseRevision(revision('C')))
assert.equal(single.goals.启动.revision.commit, 'C')
const changed = freshTaskRun(definition)
applyReport(changed, definition, { kind: 'progress', summary: 'first', goals: [plain, table('1', 1)], revision: revision('A') }, job.goals)
applyReport(changed, definition, { kind: 'done', summary: 'second', goals: [table('2', 2)], revision: revision('B') }, job.goals)
assert.deepEqual(versions(changed.goals), ['A', 'A', 'B'])

const dir = await mkdtemp(path.join(os.tmpdir(), 'nightshift-evidence-'))
try {
  const ledger = createLedger({ dir })
  await mkdir(path.join(dir, 'runs'))
  await writeFile(path.join(dir, 'runs', 'r.json'), JSON.stringify(run))
  await ledger.record(summary)
  const changes = parseGoalResults([table('3', 31)], job.goals)
  await ledger.editResults('r', 't', { goals: changes, revision: parseRevision(revision('C')) })
  await ledger.editResults('r', 't', { goals: parseGoalResults([table('1', 12)], job.goals), revision: null })
  await ledger.load()
  const stored = JSON.parse(await readFile(path.join(dir, 'runs', 'r.json'), 'utf8'))
  for (const goals of [ledger.latestGoals('job'), ledger.row('r').tasks[0].goals, stored.tasks.t.goals]) {
    assert.deepEqual(versions(goals), ['A', 'A', null, 'C'])
    assert.equal(goals.性能.rows['1'].values.吞吐, 12)
  }
  assert.deepEqual(baselines(ledger.row('r').tasks), ['A', 'A', null, 'C'])
} finally {
  assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
  assert.match(path.basename(dir), /^nightshift-evidence-[a-zA-Z0-9]+$/)
  await rm(dir, { recursive: true })
}
console.log('PASS: measurement revisions, late binding, corrections, legacy fallback, ledger, PR baselines and elapsed time')

import { branchName, sameCommit } from './cell-history.js'
import { listedRows } from './scope.js'
import { evidenceRevision, isTableGoal } from './table-goal.js'

const iso = time => new Date(time).toISOString().replace('.000Z', 'Z')

/** Walk newest first, not latestGoals: an untested row must not hide its last actual measurement. */
export function impactBaselines(job, executions) {
  const goals = new Map(job.goals.map(goal => {
    const rows = isTableGoal(goal) ? listedRows(goal) : [null]
    return [goal.name, { rows: new Map(rows.map(id => [id, null])), dynamic: rows.length === 0 }]
  }))
  for (const execution of executions) {
    if (execution.status !== 'finished') continue
    // Older executions may group multiple tasks with different revisions.
    for (const task of execution.tasks ?? [execution]) {
      if (task.status && task !== execution && task.status !== 'accepted') continue
      if (task.outcome && task.outcome !== 'done') continue
      for (const [name, result] of Object.entries(task.goals ?? {})) {
        const goal = goals.get(name)
        if (!goal) continue
        const code = evidenceRevision(result, task.revision)
        const record = (id, status, revision) => {
          if (!goal.rows.has(id) && goal.dynamic && id !== null) goal.rows.set(id, null)
          if (goal.rows.get(id) !== null || !['pass', 'warn', 'fail'].includes(status)) return
          const valid = code => code?.commit && Number.isFinite(code.committedAt) && code.committedAt <= execution.endedAt
          // Don't fill a missing repository from a different execution.
          revision = { ...(valid(revision) ? revision : {}), ascend: valid(revision?.ascend) ? revision.ascend : null }
          goal.rows.set(id, { revision, endedAt: execution.endedAt })
        }
        if (result.rows) for (const [id, row] of Object.entries(result.rows)) record(id, row.status, evidenceRevision(row, code))
        else record(null, result.status, code)
      }
    }
  }
  return [...goals].flatMap(([goal, { rows }]) => {
    if (!rows.size) rows.set(null, null)
    return [...rows].map(([row, last]) => ({ goal, ...(row !== null && { row }), revision: last?.revision ?? null, endedAt: last?.endedAt ?? null }))
  })
}

/**
 * The PRs merged into a branch between the code of two results, from a query's
 * list, newest first, whichever of the two is the older code. A commit some
 * PR's merge made is placed by that PR, any other by when it was committed.
 */
export function prsBetween({ list, warnings = [] }, branch, from, to) {
  const placed = code => list.find(pr => sameCommit(pr.commit, code.commit))?.mergedAt ?? code.committedAt
  const [start, end] = [placed(from), placed(to)].sort((a, b) => a - b)
  return {
    list: list.filter(pr => pr.mergedAt !== null && pr.mergedAt > start && pr.mergedAt <= end && (!pr.base || !branch || branchName(pr.base) === branchName(branch))),
    warnings,
  }
}

/** Group by code, then goal. A table with one common revision needs no enumeration. */
export function impactBaselineText(entry) {
  const groups = new Map()
  const counts = new Map()
  for (const { goal, row, revision } of entry.baselines) {
    const describe = code => code?.commit && Number.isFinite(code.committedAt) ? `${code.branch ? `${code.branch}@` : ''}${code.commit.slice(0, 12)} ${iso(code.committedAt)}` : '无有效版本'
    const key = `vLLM ${describe(revision)} / vLLM-Ascend ${describe(revision?.ascend)}`
    if (!groups.has(key)) groups.set(key, new Map())
    const goals = groups.get(key)
    if (!goals.has(goal)) goals.set(goal, [])
    if (row !== undefined) goals.get(goal).push(row)
    counts.set(goal, (counts.get(goal) ?? 0) + 1)
  }
  return [...groups].map(([key, goals]) => {
    const names = [...goals].map(([goal, rows]) => rows.length && rows.length !== counts.get(goal) ? `${goal}（${rows.join('、')}）` : goal)
    return `${names.join('、')}：${key}`
  }).join('；')
}

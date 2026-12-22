import { evidenceRevision } from './table-goal.js'

/**
 * A result cell's history: what the job table's cell showed over the job's
 * executions, and what differed between two of them. Facts only: whether a
 * number is wrong is the reader's to judge. Pure; the panel lays it out
 * (`CellHistory.jsx`), the Host uses the same reading of a commit and a
 * branch to look up the PRs between two results (`prsBetween`).
 */

/** Commits are recorded whole or shortened, so either may be the start of the other. */
export function sameCommit(a, b) {
  const [short, long] = [String(a ?? ''), String(b ?? '')].sort((x, y) => x.length - y.length)
  return short.length >= 7 && long.toLowerCase().startsWith(short.toLowerCase())
}

/** origin/main and main are one branch. */
export const branchName = branch => String(branch ?? '').replace(/^refs\/heads\//, '').replace(/^origin\//, '')

/**
 * Every result of a plain goal, or of one row of a table goal (`rowId`), over
 * a job's executions (`runs`, newest first), oldest first: the result itself
 * (`item`), the goal's whole result it is part of, the code it was measured
 * on and its execution.
 */
export function cellPast(runs, name, rowId = null) {
  return runs.flatMap(run => {
    const result = run.goals?.[name]
    const item = rowId === null ? (result?.rows ? null : result) : result?.rows?.[rowId]
    if (!item) return []
    return [{ id: run.executionId, run, result, item, revision: evidenceRevision(item, evidenceRevision(result, run.revision)) }]
  }).reverse()
}

/** Whether the code changed from one result to the next: 'branch', 'code', 'unknown' when one doesn't say, null when it is the same. */
export function codeStep(a, b) {
  if (!a?.commit || !b?.commit) return 'unknown'
  if (sameCommit(a.commit, b.commit)) return null
  return a.branch && b.branch && branchName(a.branch) !== branchName(b.branch) ? 'branch' : 'code'
}

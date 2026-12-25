import { branchName } from '../lib/cell-history.js'
import { evidenceRevision } from '../lib/table-goal.js'

export const repositories = ['vLLM', 'vLLM-Ascend']
export const defaults = ['vllm-data-comm/vllm', 'vllm-data-comm/vllm-ascend']
export const pulls = repo => `https://github.com/${repo}/pulls`
export const repoOf = value => value.trim().match(/^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\/pulls)?\/?$/i)?.[1]
export const short = commit => commit?.slice(0, 10)

// Keep reruns distinct. Only measurements in the same run with the same evidence
// share a row; never fill in a missing repository from a neighbouring test.
export function timelineData(jobs) {
  const columns = new Map()
  const records = new Map()
  for (const job of jobs) {
    const definitions = new Map(job.goals.map(goal => [goal.name, goal]))
    const executions = new Map()
    for (const run of job.runs) {
      const attempt = executions.get(run.runId) ?? 0
      executions.set(run.runId, attempt + 1)
      for (const [goal, result] of Object.entries(run.goals ?? {})) {
        const revision = evidenceRevision(result, run.revision)
        const add = (row, metric, item, value, number) => {
          const id = JSON.stringify([job.id, goal, row, metric])
          if (!columns.has(id)) {
            const definition = definitions.get(goal)
            const unit = (metric ? definition?.metrics?.find(m => m.name === metric) : definition)?.unit || ''
            const title = [job.name, goal, row, metric].filter(Boolean).join(' · ')
            columns.set(id, { id, title, label: metric || goal, unit, numeric: false })
          }
          if (Number.isFinite(number)) columns.get(id).numeric = true
          const code = evidenceRevision(item, revision)
          const versions = [code, code?.ascend]
          const key = JSON.stringify([run.runId, attempt ? run.executionId : null, ...versions.map(v => [branchName(v?.branch), v?.commit || ''])])
          if (!records.has(key)) records.set(key, { key, versions, runId: run.runId, at: run.endedAt, cells: new Map() })
          const cells = records.get(key).cells
          if (!cells.has(id)) cells.set(id, { value, number, note: item.note })
        }
        if (!result.rows) add(null, null, result, result.value ?? result.number, result.number)
        for (const [row, item] of Object.entries(result.rows ?? {})) {
          for (const [metric, number] of Object.entries(item.values ?? {})) add(row, metric, item, number, number)
        }
      }
    }
  }
  return {
    columns: [...columns.values()].sort((a, b) => Number(b.numeric) - Number(a.numeric)),
    records: [...records.values()].sort((a, b) => b.at - a.at),
  }
}

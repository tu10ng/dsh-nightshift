import { branchName } from '../lib/cell-history.js'
import { evidenceRevision } from '../lib/table-goal.js'

export const repositories = ['vLLM', 'vLLM-Ascend']
export const defaults = ['vllm-data-comm/vllm', 'vllm-data-comm/vllm-ascend']
export const pulls = repo => `https://github.com/${repo}/pulls`
export const repoOf = value => value.trim().match(/^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\/pulls)?\/?$/i)?.[1]
export const short = commit => commit?.slice(0, 10)

// Older preferences stored one field per metric. Keep their order and aliases,
// but expand each distinct row once, including metrics added in later runs.
export function selectedGroups(groups, settings) {
  const byId = new Map(groups.map(g => [g.id, g]))
  const legacy = new Map((settings?.fields ?? []).map(f => [f.id, f.name]))
  let choices = settings?.groups?.filter(f => byId.has(f.id))
  if (!choices && legacy.size) {
    const owners = new Map(groups.flatMap(g => g.metrics.map(c => [c.id, g.id])))
    choices = [...new Set([...legacy.keys()].map(id => owners.get(id)).filter(Boolean))].map(id => ({ id }))
  }
  if (!choices?.length) choices = groups.slice(0, 1).map(({ id }) => ({ id }))
  return choices.map(choice => {
    const g = byId.get(choice.id)
    const name = choice.name || (!g.table && legacy.get(g.metrics[0].id)) ||
      (choices.some(other => other.id !== g.id && byId.get(other.id).label === g.label) ? g.title : g.label)
    const metrics = g.metrics.map(c => ({ ...c, name: g.table ? legacy.get(c.id) || c.label : name }))
    const visible = metrics.filter(c => !choice.hidden?.includes(c.id))
    return { ...g, name, metrics, visible: visible.length ? visible : metrics, hidden: visible.length ? choice.hidden ?? [] : [] }
  })
}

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
            const groupId = JSON.stringify([job.id, goal, row])
            const groupTitle = [job.name, goal, row].filter(Boolean).join(' · ')
            const order = definition?.metrics?.findIndex(m => m.name === metric) ?? -1
            columns.set(id, { id, title, label: metric || goal, unit, numeric: false,
              groupId, groupTitle, groupLabel: row ?? goal, table: row !== null, order: order < 0 ? Infinity : order })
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
  const sorted = [...columns.values()].sort((a, b) => Number(b.numeric) - Number(a.numeric))
  const groups = new Map()
  for (const c of sorted) {
    if (!groups.has(c.groupId)) groups.set(c.groupId, {
      id: c.groupId, title: c.groupTitle, label: c.groupLabel, table: c.table, metrics: [],
    })
    groups.get(c.groupId).metrics.push(c)
  }
  for (const group of groups.values()) group.metrics.sort((a, b) => a.order - b.order)
  return {
    groups: [...groups.values()], columns: sorted,
    records: [...records.values()].sort((a, b) => b.at - a.at),
  }
}

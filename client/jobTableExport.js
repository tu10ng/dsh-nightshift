import { degradation, degradationLevel, tableKeys } from '../lib/table-goal.js'
import { GOAL_LABEL, goalTone } from './labels.js'
import { latestLines } from './TableGoal.jsx'
import { downloadXlsx } from './xlsx.js'

/**
 * 作业表 → Excel: the jobs the filters let through, in the table's order,
 * folded services, groups and columns all open (folding only hides them on
 * the page). One sheet 作业表 with a row per job: its conditions (a feature's
 * default where the job doesn't write it, as the table's filters see it), each
 * goal's latest accepted result and verdict, its latest execution. A goal
 * whose results are all one number and one unit (3.4 ms) is a column of
 * numbers, the unit in its header. Each table goal
 * gets a sheet of its own with a row per job and row of the goal: the job's
 * conditions, the key columns, the metrics as numbers, the verdict, and the
 * 劣化 against the group's base where the goal compares, red and green as on
 * the page.
 */

const shortHash = commit => String(commit ?? '').slice(0, 7)
const timeText = at => (at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '')
const verdict = status => ({ value: GOAL_LABEL[status] ?? status, tone: goalTone(status) })

/** A result's unit when its value is its number and a unit after it (3.4 ms → 'ms', 42 → ''); null otherwise (4/4, 下单失败). */
function unitOf(result) {
  if (typeof result?.number !== 'number') return null
  const match = String(result.value ?? '').trim().match(/^([-+]?\d+(?:\.\d+)?)(?:\s*([A-Za-z%\u00b5\u4e00-\u9fff]\S*))?$/)
  return match && Number(match[1]) === result.number ? match[2] ?? '' : null
}

/** A goal column's unit when every result in it is a number of that one unit; null when some isn't. */
function columnUnit(results) {
  const units = new Set(results.map(unitOf))
  return units.size === 1 && !units.has(null) ? [...units][0] : null
}

function mainSheet({ rows, conditionCols, goalCols, valueOf }) {
  const archived = rows.some(({ job }) => job.archivedAt)
  const units = new Map(goalCols.map(name => [name, columnUnit(rows.map(({ latest }) => latest[name]).filter(Boolean))]))
  return {
    name: '作业表',
    columns: [
      ...conditionCols,
      ...(archived ? ['归档'] : []),
      ...goalCols.flatMap(name => [units.get(name) ? `${name}（${units.get(name)}）` : name, `${name} 结论`]),
      '最近执行',
      '代码',
    ],
    rows: rows.map(({ job, latest, last }) => [
      ...conditionCols.map(name => valueOf(job, name) ?? ''),
      ...(archived ? [job.archivedAt ? '已归档' : ''] : []),
      ...goalCols.flatMap(name => {
        if (!job.goals.some(goal => goal.name === name)) return ['', '']
        const result = latest[name]
        if (!result) return ['', { value: '没有结果', tone: 'muted' }]
        return [{ value: units.get(name) !== null ? result.number : result.value, tone: goalTone(result.status) }, verdict(result.status)]
      }),
      last ? `${timeText(last.endedAt)}${last.status === 'stopped' ? '（已停止）' : ''}` : '还没跑过',
      shortHash(last?.revision?.commit),
    ]),
  }
}

/** One 劣化 cell, as the page's: the row's metric against the base job's same row. */
function degradationCell(goal, degrade, line, name) {
  if (degrade.self) return { value: '基准', tone: 'muted' }
  const base = degrade.base ? degrade.rows?.[line.id] : null
  const metric = goal.metrics.find(item => item.name === name)
  const percent = base ? degradation(line.row?.values?.[name], base.values?.[name], metric?.better) : null
  if (percent === null) return { value: '—', tone: 'muted' }
  const tone = { worse: 'error', better: 'success', within: '' }[degradationLevel(percent, goal.degradation.threshold)]
  return { value: percent / 100, format: 'percent', tone }
}

function tableSheet(name, { rows, conditionCols, valueOf, degradeOf }) {
  const having = rows.map(row => ({ ...row, goal: row.job.goals.find(goal => goal.name === name) })).filter(row => row.goal)
  const [{ goal: first }] = having
  const keys = tableKeys(first)
  const compared = having.find(({ goal }) => goal.degradation)?.goal.degradation.metrics ?? []
  return {
    name,
    columns: [
      ...conditionCols,
      ...keys.map(column => column.name),
      ...first.metrics.map(metric => (metric.unit ? `${metric.name}（${metric.unit}）` : metric.name)),
      '结论',
      ...compared.map(metric => `${metric}劣化`),
      '代码',
    ],
    rows: having.flatMap(({ job, latest, goal }) => {
      const degrade = goal.degradation ? degradeOf(goal, job) : null
      return latestLines(goal, latest[name]).map(line => [
        ...conditionCols.map(column => valueOf(job, column) ?? ''),
        ...keys.map(column => line.key[column.name] ?? ''),
        ...first.metrics.map(metric => line.row?.values?.[metric.name] ?? ''),
        line.row ? verdict(line.row.status) : { value: '还没测过', tone: 'muted' },
        ...compared.map(metric => (degrade && goal.degradation.metrics.includes(metric) ? degradationCell(goal, degrade, line, metric) : '')),
        shortHash(line.row?.revision?.commit),
      ])
    }),
  }
}

/**
 * Download the shown jobs (`rows`: `{ job, latest, last }` in the table's
 * order) with the columns the table shows them with; `valueOf(job, name)` is
 * a job's value of a condition as the table's filters see it, `degradeOf(goal, job)`
 * the table's own base for a goal's 劣化.
 */
export function exportJobTable({ rows, conditionCols, goalCols, tableCols, valueOf, degradeOf }) {
  const sheets = [
    mainSheet({ rows, conditionCols, goalCols, valueOf }),
    ...goalCols.filter(name => tableCols.has(name)).map(name => tableSheet(name, { rows, conditionCols, valueOf, degradeOf })),
  ]
  const now = new Date()
  const pad = number => String(number).padStart(2, '0')
  downloadXlsx(`作业表-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.xlsx`, sheets)
}

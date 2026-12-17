import { degradation, degradationLevel, tableKeys } from '../lib/table-goal.js'
import { GOAL_LABEL, goalTone } from './labels.js'
import { latestLines } from './TableGoal.jsx'
import { downloadXlsx } from './xlsx.js'

/**
 * 作业表 → Excel: the jobs the filters let through, in the table's order,
 * folded services, groups and columns all open (folding only hides them on
 * the page).
 *
 * - 作业表: laid out as the page. A job's conditions (a feature's default
 *   where the job doesn't write it, as the table's filters see it), then each
 *   goal under its name: a plain goal its result and verdict, a table goal
 *   its grid, the key columns, the metrics as numbers, each metric's 劣化
 *   where the goal compares and the row's verdict. A job takes as many rows as
 *   its longest grid, its conditions and plain results merged down them, a
 *   line above each job. A plain goal whose results are all one number and
 *   one unit (3.4 ms) is a column of numbers, the unit in its header. Rows
 *   carried over from an earlier execution are grey, as dimmed on the page.
 * - Each table goal again on a sheet of its own, flat for Excel's filters: a
 *   row per job and row of the goal, the job's conditions written on each,
 *   with the code each row was measured on.
 */

const shortHash = commit => String(commit ?? '').slice(0, 7)
const timeText = at => (at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '')
const verdict = status => ({ value: GOAL_LABEL[status] ?? status, tone: goalTone(status) })
const unitHead = (name, unit) => (unit ? `${name}（${unit}）` : name)

/** A result's unit when its value is its number and a unit after it (3.4 ms → 'ms', 42 → ''); null otherwise (4/4, 下单失败). */
function unitOf(result) {
  if (typeof result?.number !== 'number') return null
  const match = String(result.value ?? '').trim().match(/^([-+]?\d+(?:\.\d+)?)(?:\s*([A-Za-z%µ一-鿿]\S*))?$/)
  return match && Number(match[1]) === result.number ? match[2] ?? '' : null
}

/** A goal column's unit when every result in it is a number of that one unit; null when some isn't. */
function columnUnit(results) {
  const units = new Set(results.map(unitOf))
  return units.size === 1 && !units.has(null) ? [...units][0] : null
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

/**
 * A table goal's columns, from the first shown job that has it (goals are
 * the team's, so every job's has the same keys and metrics): the key columns,
 * the metrics, the metrics it compares for 劣化, the verdict.
 */
function gridOf(name, rows) {
  const goal = rows.map(({ job }) => job.goals.find(item => item.name === name)).find(Boolean)
  return { keys: tableKeys(goal), metrics: goal.metrics, compared: goal.degradation?.metrics ?? [] }
}

/** A table goal's line as cells under `grid`: a row carried over is grey. */
function lineCells(grid, goal, line, degrade) {
  const grey = cell => (line.stale && typeof cell !== 'object' ? { value: cell, tone: 'muted' } : cell)
  return [
    ...grid.keys.map(column => grey(line.key[column.name] ?? '')),
    ...grid.metrics.map(metric => grey(line.row?.values?.[metric.name] ?? '')),
    ...grid.compared.map(metric => (degrade && goal.degradation?.metrics.includes(metric) ? degradationCell(goal, degrade, line, metric) : '')),
    line.row ? verdict(line.row.status) : { value: '还没测过', tone: 'muted' },
  ]
}

const gridWidth = grid => grid.keys.length + grid.metrics.length + grid.compared.length + 1

function mainSheet({ rows, conditionCols, goalCols, tableCols, valueOf, degradeOf }) {
  const archived = rows.some(({ job }) => job.archivedAt)
  const lead = [...conditionCols, ...(archived ? ['归档'] : [])]
  const grids = new Map(goalCols.filter(name => tableCols.has(name)).map(name => [name, gridOf(name, rows)]))
  const units = new Map(goalCols.filter(name => !tableCols.has(name)).map(name => [name, columnUnit(rows.map(({ latest }) => latest[name]).filter(Boolean))]))
  const widthOf = name => (grids.has(name) ? gridWidth(grids.get(name)) : 2)

  // Two header rows: a goal's name over its columns, a column alone in both.
  const top = []
  const under = []
  const merges = []
  const alone = label => {
    merges.push({ row: 0, column: top.length, rows: 2 })
    top.push(label)
    under.push(null)
  }
  lead.forEach(alone)
  for (const name of goalCols) {
    merges.push({ row: 0, column: top.length, columns: widthOf(name) })
    top.push(name, ...Array(widthOf(name) - 1).fill(null))
    if (grids.has(name)) {
      const grid = grids.get(name)
      under.push(...grid.keys.map(column => column.name), ...grid.metrics.map(metric => unitHead(metric.name, metric.unit)), ...grid.compared.map(metric => `${metric}劣化`), '结论')
    } else {
      under.push(units.get(name) ? `结果（${units.get(name)}）` : '结果', '结论')
    }
  }
  alone('最近执行')
  alone('代码')

  const body = []
  for (const { job, latest, last } of rows) {
    const lines = new Map([...grids.keys()].map(name => {
      const goal = job.goals.find(item => item.name === name)
      return [name, goal ? latestLines(goal, latest[name]) : []]
    }))
    const height = Math.max(1, ...[...lines.values()].map(list => list.length))
    const at = body.length
    // Cells written once for the job, merged down its rows.
    const once = (column, value) => {
      if (height > 1) merges.push({ row: 2 + at, column, rows: height })
      return value
    }
    for (let index = 0; index < height; index += 1) {
      const line = []
      const first = index === 0
      lead.forEach((label, column) => line.push(first ? once(column, column < conditionCols.length ? valueOf(job, label) ?? '' : job.archivedAt ? '已归档' : '') : ''))
      for (const name of goalCols) {
        const goal = job.goals.find(item => item.name === name)
        if (grids.has(name)) {
          const grid = grids.get(name)
          const shown = lines.get(name)[index]
          line.push(...(shown ? lineCells(grid, goal, shown, goal.degradation ? degradeOf(goal, job) : null) : Array(gridWidth(grid)).fill('')))
          continue
        }
        const result = goal ? latest[name] : null
        const cells = !first ? ['', ''] : !goal ? ['', ''] : !result ? ['', { value: '没有结果', tone: 'muted' }] : [{ value: units.get(name) !== null ? result.number : result.value, tone: goalTone(result.status) }, verdict(result.status)]
        if (first) cells.forEach((cell, offset) => once(line.length + offset, cell))
        line.push(...cells)
      }
      line.push(first ? once(line.length, last ? `${timeText(last.endedAt)}${last.status === 'stopped' ? '（已停止）' : ''}` : '还没跑过') : '')
      line.push(first ? once(line.length, shortHash(last?.revision?.commit)) : '')
      // A line above each job.
      body.push(first ? line.map(cell => (cell !== null && typeof cell === 'object' ? { ...cell, edge: true } : { value: cell, edge: true })) : line)
    }
  }
  // Merged cells and Excel's filter don't go together: the flat sheets are for filtering.
  return { name: '作业表', head: [top, under], rows: body, merges, frozenColumns: lead.length, filter: false }
}

function tableSheet(name, { rows, conditionCols, valueOf, degradeOf }) {
  const grid = gridOf(name, rows)
  return {
    name,
    head: [[
      ...conditionCols,
      ...grid.keys.map(column => column.name),
      ...grid.metrics.map(metric => unitHead(metric.name, metric.unit)),
      ...grid.compared.map(metric => `${metric}劣化`),
      '结论',
      '代码',
    ]],
    rows: rows.flatMap(({ job, latest }) => {
      const goal = job.goals.find(item => item.name === name)
      if (!goal) return []
      const degrade = goal.degradation ? degradeOf(goal, job) : null
      return latestLines(goal, latest[name]).map(line => [
        ...conditionCols.map(column => valueOf(job, column) ?? ''),
        ...lineCells(grid, goal, line, degrade),
        shortHash(line.row?.revision?.commit),
      ])
    }),
    frozenColumns: conditionCols.length,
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
    mainSheet({ rows, conditionCols, goalCols, tableCols, valueOf, degradeOf }),
    ...goalCols.filter(name => tableCols.has(name)).map(name => tableSheet(name, { rows, conditionCols, valueOf, degradeOf })),
  ]
  const now = new Date()
  const pad = number => String(number).padStart(2, '0')
  downloadXlsx(`作业表-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.xlsx`, sheets)
}

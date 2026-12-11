import React from 'react'

import { currentRowIds, keyOf, metricChange, orderedIds, rowId, tableCases, tableKeys } from '../lib/table-goal.js'
import { GOAL_LABEL, goalTone } from './labels.js'

/**
 * Table goals in the panel: a small grid, the key columns on the left (a value
 * left out when it repeats the row above's, like group headers), the metrics
 * on the right. Each row is either fresh (this run, or the job's latest
 * execution), carried over from an earlier execution (dimmed, says which), or
 * listed but never tested. Folded, the grid is one dot per row.
 */

const shortHash = commit => String(commit ?? '').slice(0, 7)
const sourceLabel = row => (row.ordinal ? `第 ${row.ordinal} 次` : '更早')
const sourceTitle = row => [
  `沿用${row.ordinal ? `作业第 ${row.ordinal} 次执行` : '更早'}的结果`,
  row.revision?.commit ? `代码 ${row.revision.branch ? `${row.revision.branch}@` : ''}${shortHash(row.revision.commit)}` : '',
  row.endedAt ? new Date(row.endedAt).toLocaleString('zh-CN', { hour12: false }) : '',
].filter(Boolean).join(' · ')

/** Every listed row's key by id, so rows never tested still show their key. */
const listedKeys = goal => Object.fromEntries(tableCases(goal).map(key => [rowId(goal, key), key]))

/**
 * Lines of a job's latest picture: its current cases alone when it lists any,
 * each with its newest result; a dynamic table with no cases shows the rows
 * reported instead. Results for cases the job no longer lists stay in history.
 */
export function latestLines(goal, latest) {
  const listed = listedKeys(goal)
  return currentRowIds(goal, [latest?.rows], latest?.first).map(id => {
    const row = latest?.rows?.[id] ?? null
    return { id, key: listed[id] ?? keyOf(goal, id, row), row, stale: Boolean(row && row.runId !== latest.runId), before: null }
  })
}

/**
 * Lines of one run: the rows it reported, each with the row's latest earlier
 * result to compare with; rows it didn't report carry the earlier one over.
 */
export function runLines(goal, result, earlier) {
  const listed = listedKeys(goal)
  return orderedIds(goal, [earlier?.rows, result?.rows], earlier?.first).map(id => {
    const row = result?.rows?.[id] ?? null
    const before = earlier?.rows?.[id] ?? null
    const key = listed[id] ?? keyOf(goal, id, row ?? before)
    return row ? { id, key, row, stale: false, before } : { id, key, row: before, stale: Boolean(before), before: null }
  })
}

function rowTitle(line) {
  if (!line.row) return `${line.id}：还没测过`
  const head = `${line.id}：${GOAL_LABEL[line.row.status] ?? line.row.status}`
  return [head, line.stale ? sourceTitle(line.row) : '', line.before ? `对比：${sourceTitle(line.before).replace(/^沿用/, '')}` : '', line.row.note].filter(Boolean).join('\n')
}

/** Whether a row's key value in column `index` repeats the row above's, along with every column before it. */
function repeats(lines, at, keys, index) {
  if (at === 0) return false
  return keys.slice(0, index + 1).every(column => lines[at].key[column.name] === lines[at - 1].key[column.name])
}

/**
 * The grid itself. Rows carried over from an earlier run are dimmed;
 * `sources` adds a column saying where they came from (otherwise only their tooltip does).
 */
export function TableGrid({ goal, lines, folded = false, sources = true }) {
  const keys = tableKeys(goal)
  if (folded) {
    return (
      <span className="nw-tg-dots" title={lines.map(rowTitle).join('\n')}>
        {lines.map(line => (
          <i key={line.id} className={`nw-tg-dot nw-tone-${line.row ? goalTone(line.row.status) : 'muted'}${line.stale ? ' nw-tg-dot-stale' : ''}${line.row ? '' : ' nw-tg-dot-none'}`} />
        ))}
      </span>
    )
  }
  const carried = sources && lines.some(line => line.stale)
  return (
    <table className="nw-tg">
      <thead>
        <tr>
          {keys.map((column, index) => (
            <th key={column.name} className={`nw-tg-key${index === keys.length - 1 ? ' nw-tg-key-last' : ''}`}>
              {index === 0 ? <i className="nw-gdot nw-tg-hdot" /> : null}{column.name}
            </th>
          ))}
          {goal.metrics.map(metric => (
            <th key={metric.name} title={metric.better ? `越${metric.better === 'lower' ? '低' : '高'}越好` : ''}>
              {metric.name}{metric.unit ? <span className="nw-tg-unit"> {metric.unit}</span> : null}
            </th>
          ))}
          {carried ? <th className="nw-tg-src" /> : null}
        </tr>
      </thead>
      <tbody>
        {lines.map((line, at) => (
          <tr key={line.id} className={line.stale ? 'nw-tg-stale' : line.row ? '' : 'nw-tg-none'} title={rowTitle(line)}>
            {keys.map((column, index) => (
              <th key={column.name} scope={index === 0 ? 'row' : undefined} className={`nw-tg-key${index === keys.length - 1 ? ' nw-tg-key-last' : ''}`}>
                {index === 0 ? <i className={`nw-gdot nw-tone-${line.row ? goalTone(line.row.status) : 'muted'}`} /> : null}
                {repeats(lines, at, keys, index) && index < keys.length - 1 ? '' : line.key[column.name]}
              </th>
            ))}
            {goal.metrics.map(metric => {
              const value = line.row?.values?.[metric.name]
              const change = line.before ? metricChange(value, line.before.values?.[metric.name], metric.better) : null
              return (
                <td key={metric.name} className="nw-tg-num">
                  {typeof value === 'number' ? value : line.row ? '' : '—'}
                  {change ? <span className={`nw-tg-delta nw-tg-${change.tone}`}>{change.up ? '↑' : '↓'}{change.text}</span> : null}
                </td>
              )
            })}
            {carried ? <td className="nw-tg-src">{line.stale ? `沿用${sourceLabel(line.row)}` : ''}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

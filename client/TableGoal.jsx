import React from 'react'

import { metricChange } from '../lib/table-goal.js'
import { GOAL_LABEL, goalTone } from './labels.js'

/**
 * Table goals in the panel: a small grid, rows the goal's cases, columns its
 * metrics. Each row is either fresh (this run, or the job's latest execution),
 * carried over from an earlier execution (dimmed, says which), or has never
 * been tested. Folded, the grid is one dot per case.
 */

const shortHash = commit => String(commit ?? '').slice(0, 7)
const sourceLabel = row => (row.ordinal ? `第 ${row.ordinal} 次` : '更早')
const sourceTitle = row => [
  `沿用${row.ordinal ? `作业第 ${row.ordinal} 次执行` : '更早'}的结果`,
  row.revision?.commit ? `代码 ${row.revision.branch ? `${row.revision.branch}@` : ''}${shortHash(row.revision.commit)}` : '',
  row.endedAt ? new Date(row.endedAt).toLocaleString('zh-CN', { hour12: false }) : '',
].filter(Boolean).join(' · ')

/**
 * Lines of a job's latest picture: each case's newest row; rows not from the
 * newest execution that reported this goal are carried over.
 */
export function latestLines(goal, latest) {
  return goal.cases.map(key => {
    const row = latest?.rows?.[key] ?? null
    return { key, row, stale: Boolean(row && row.runId !== latest.runId), before: null }
  })
}

/**
 * Lines of one run: the cases it reported, each with the case's latest earlier
 * row to compare with; cases it didn't report carry the earlier row over.
 */
export function runLines(goal, result, earlier) {
  return goal.cases.map(key => {
    const row = result?.rows?.[key] ?? null
    const before = earlier?.rows?.[key] ?? null
    return row ? { key, row, stale: false, before } : { key, row: before, stale: Boolean(before), before: null }
  })
}

function rowTitle(goal, line) {
  if (!line.row) return `${line.key}：还没测过`
  const head = `${line.key}：${GOAL_LABEL[line.row.status] ?? line.row.status}`
  return [head, line.stale ? sourceTitle(line.row) : '', line.before ? `对比：${sourceTitle(line.before).replace(/^沿用/, '')}` : '', line.row.note].filter(Boolean).join('\n')
}

/**
 * The grid itself. The corner counts how many cases this picture tested anew;
 * `sources` adds a column saying where carried-over rows came from (otherwise only their tooltip does).
 */
export function TableGrid({ goal, lines, folded = false, sources = true }) {
  const fresh = lines.filter(line => line.row && !line.stale).length
  if (folded) {
    return (
      <span className="nw-tg-dots" title={lines.map(line => rowTitle(goal, line)).join('\n')}>
        {lines.map(line => (
          <i key={line.key} className={`nw-tg-dot nw-tone-${line.row ? goalTone(line.row.status) : 'muted'}${line.stale ? ' nw-tg-dot-stale' : ''}${line.row ? '' : ' nw-tg-dot-none'}`} />
        ))}
        <span className="nw-dim">{fresh}/{lines.length} 新</span>
      </span>
    )
  }
  const carried = sources && lines.some(line => line.stale)
  return (
    <table className="nw-tg">
      <thead>
        <tr>
          <th className="nw-tg-case">{fresh}/{lines.length} 新</th>
          {goal.metrics.map(metric => (
            <th key={metric.name} title={metric.better ? `越${metric.better === 'lower' ? '低' : '高'}越好` : ''}>
              {metric.name}{metric.unit ? <span className="nw-tg-unit"> {metric.unit}</span> : null}
            </th>
          ))}
          {carried ? <th /> : null}
        </tr>
      </thead>
      <tbody>
        {lines.map(line => (
          <tr key={line.key} className={line.stale ? 'nw-tg-stale' : line.row ? '' : 'nw-tg-none'} title={rowTitle(goal, line)}>
            <th scope="row" className="nw-tg-case">
              <i className={`nw-gdot nw-tone-${line.row ? goalTone(line.row.status) : 'muted'}`} />{line.key}
            </th>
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

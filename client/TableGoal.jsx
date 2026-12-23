import React from 'react'

import { evidenceRevision, currentRowIds, degradation, degradationLevel, degradationText, thresholdText, keyOf, metricChange, metricText, orderedIds, rowId, tableCases, tableKeys } from '../lib/table-goal.js'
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
 * Lines of a job's current picture (`currentPicture`): the rows it lists;
 * rows not from the newest execution that reported this goal are carried over.
 */
export function latestLines(goal, latest) {
  const listed = listedKeys(goal)
  return currentRowIds(goal, latest).map(id => {
    const row = latest?.rows?.[id] ?? null
    return { id, key: listed[id] ?? keyOf(goal, id, row), row, stale: Boolean(row && (row.executionId ?? row.runId) !== (latest.executionId ?? latest.runId)), before: null }
  })
}

/**
 * Lines of one run: the rows it reported, each with the row's latest earlier
 * result to compare with; rows it didn't report carry the earlier one over.
 */
export function runLines(goal, result, earlier, revision = result?.revision) {
  const listed = listedKeys(goal)
  return orderedIds(goal, [earlier?.rows, result?.rows], earlier?.first).map(id => {
    const row = result?.rows?.[id] ?? null
    const before = earlier?.rows?.[id] ?? null
    const key = listed[id] ?? keyOf(goal, id, row ?? before)
    return row ? { id, key, row: { ...row, revision: evidenceRevision(row, revision) }, stale: false, before } : { id, key, row: before, stale: Boolean(before), before: null }
  })
}

function rowTitle(line) {
  if (!line.row) return `${line.id}：还没测过`
  const head = `${line.id}：${GOAL_LABEL[line.row.status] ?? line.row.status}`
  return [head, line.stale ? sourceTitle(line.row) : line.row.revision?.commit ? `代码 ${line.row.revision.commit}` : '版本未知', !line.stale && line.row.endedAt ? `执行于 ${new Date(line.row.endedAt).toLocaleString('zh-CN', { hour12: false })}` : '', line.before ? `对比：${sourceTitle(line.before).replace(/^沿用/, '')}` : '', line.row.note].filter(Boolean).join('\n')
}

/** Whether a row's key value in column `index` repeats the row above's, along with every column before it. */
function repeats(lines, at, keys, index) {
  if (at === 0) return false
  return keys.slice(0, index + 1).every(column => lines[at].key[column.name] === lines[at - 1].key[column.name])
}

/**
 * One 劣化 cell: the row's metric against the base job's same row (`degrade`,
 * from `degradationBase`, with `rows` the base's current rows by id).
 */
function DegradationCell({ goal, degrade, line, name }) {
  const metric = goal.metrics.find(item => item.name === name)
  if (degrade.self) return <td className="nw-tg-num nw-tg-muted" title={`这个作业是基准（${degrade.what}）`}>基准</td>
  if (!degrade.base) return <td className="nw-tg-num nw-tg-muted" title={degrade.why}>—</td>
  const base = degrade.rows?.[line.id]
  const now = line.row?.values?.[name]
  const percent = base ? degradation(now, base.values?.[name], metric?.better) : null
  const title = base
    ? `${name}：基准「${degrade.base.name}」${metricText(base.values?.[name], metric)}${base.ordinal ? `（作业第 ${base.ordinal} 次执行${base.revision?.commit ? `，代码 ${shortHash(base.revision.commit)}` : ''}）` : ''}，这里 ${metricText(now, metric)}`
    : `基准「${degrade.base.name}」没测这一行`
  if (percent === null) return <td className="nw-tg-num nw-tg-muted" title={title}>—</td>
  const tone = { worse: 'error', better: 'success', within: 'muted' }[degradationLevel(percent, goal.degradation.threshold)]
  return <td className={`nw-tg-num nw-tg-${tone}`} title={`${title}\n正值是劣化，负值是优化${goal.degradation.threshold ? `；${thresholdText(goal.degradation)}` : ''}`}>{degradationText(percent)}</td>
}

/**
 * The grid itself. Rows carried over from an earlier run are dimmed;
 * `sources` adds a column saying where they came from (otherwise only their
 * tooltip does). `recentOf` tells which of the job table's latest executions a
 * row is from, for its tint. `degrade` adds a 劣化 column for each metric the goal
 * compares with its group's base job.
 */
export function TableGrid({ goal, lines, folded = false, sources = true, showRevision = false, degrade = null, recentOf, parts, grip, editMetric, editCases }) {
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
      {parts ? <colgroup>{parts.map(part => <col key={part.key} style={{ width: part.width }} />)}</colgroup> : null}
      <thead>
        <tr>
          {keys.map((column, index) => (
            <th key={column.name} className={`nw-tg-key${index === keys.length - 1 ? ' nw-tg-key-last' : ''}`}>
              {index === 0 ? <i className="nw-gdot nw-tg-hdot" /> : null}{column.name}
              {parts && grip(parts[index])}
            </th>
          ))}
          {goal.metrics.map((metric, index) => (
            <th key={metric.name} title={metric.better ? `越${metric.better === 'lower' ? '低' : '高'}越好` : ''}>
              {metric.name}{metric.unit ? <span className="nw-tg-unit"> {metric.unit}</span> : null}
              {parts && grip(parts[keys.length + index])}
            </th>
          ))}
          {degrade ? goal.degradation.metrics.map((name, index) => (
            <th key={`d-${name}`} title={degrade.self ? `组里的作业以这个作业为基准（${degrade.what}）` : degrade.base ? `${name}和组里的基准「${degrade.base.name}」（${degrade.what}）逐行比：正值是劣化，负值是优化${goal.degradation.threshold ? `；${thresholdText(goal.degradation)}` : ''}` : degrade.why}>
              {goal.degradation.metrics.length > 1 ? `${name}劣化` : '劣化'}
              {parts && grip(parts[keys.length + goal.metrics.length + index])}
            </th>
          )) : null}
          {showRevision ? <th className="nw-tg-src">代码</th> : null}
          {carried ? <th className="nw-tg-src" /> : null}
        </tr>
      </thead>
      <tbody>
        {lines.map((line, at) => (
          <tr key={line.id} data-recent={recentOf?.(line.row)} className={line.stale ? 'nw-tg-stale' : line.row ? '' : 'nw-tg-none'} title={rowTitle(line)}>
            {keys.map((column, index) => (
              <th key={column.name} {...editCases} scope={index === 0 ? 'row' : undefined} className={`nw-tg-key${index === keys.length - 1 ? ' nw-tg-key-last' : ''}`}>
                {index === 0 ? <i className={`nw-gdot nw-tone-${line.row ? goalTone(line.row.status) : 'muted'}`} /> : null}
                {repeats(lines, at, keys, index) && index < keys.length - 1 ? '' : line.key[column.name]}
              </th>
            ))}
            {goal.metrics.map(metric => {
              const value = line.row?.values?.[metric.name]
              const change = line.before ? metricChange(value, line.before.values?.[metric.name], metric.better) : null
              return (
                <td key={metric.name} className="nw-tg-num" {...(line.row && editMetric?.(line, metric))}>
                  {typeof value === 'number' ? value : line.row ? '' : '—'}
                  {change ? <span className={`nw-tg-delta nw-tg-${change.tone}`}>{change.up ? '↑' : '↓'}{change.text}</span> : null}
                </td>
              )
            })}
            {degrade ? goal.degradation.metrics.map(name => <DegradationCell key={`d-${name}`} goal={goal} degrade={degrade} line={line} name={name} />) : null}
            {showRevision ? <td className="nw-tg-src nw-mono" {...(line.row && goal.metrics.length && editMetric?.(line, goal.metrics[0], true))} title={line.row?.revision?.commit}>{line.row ? shortHash(line.row.revision?.commit) || '未知' : '—'}</td> : null}
            {carried ? <td className="nw-tg-src">{line.stale ? `沿用${sourceLabel(line.row)}` : ''}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

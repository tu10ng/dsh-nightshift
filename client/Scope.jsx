import React from 'react'

import { inScope, listedRows, scopeEntry, scopedGoals, toggleGoal, toggleRow } from '../lib/scope.js'
import { isTableGoal } from '../lib/table-goal.js'

/**
 * What one execution of a job tests (`lib/scope.js`): every goal by default,
 * or some of them, and of a table goal some of its rows. Shown as a line of
 * chips, picked with a checkbox per goal and a toggle per listed row.
 */

/** Whether a job has anything to pick for one execution: more than one goal, or a table goal's rows. */
export const pickable = job => (job.goals?.length ?? 0) > 1 || (job.goals ?? []).some(goal => isTableGoal(goal) && listedRows(goal).length > 1)

/** A table goal's rows in scope, as 2/12 or 全部 12 行. */
function rowsLabel(goal, scope) {
  const listed = listedRows(goal)
  const rows = scopeEntry(scope, goal.name)?.rows
  if (rows) return listed.length ? `${rows.length}/${listed.length} 行` : `${rows.length} 行`
  return listed.length ? `全部 ${listed.length} 行` : '全部行'
}

/** The scope in a line: 测 a · 性能 2/12 行 · 另 1 个目标不测, or 测全部 N 个目标. */
export function ScopeLine({ goals = [], scope, className = '' }) {
  if (goals.length === 0) return null
  if (!scope) return <span className={`nw-scope-line nw-dim ${className}`}>测全部 {goals.length} 个目标</span>
  const picked = scopedGoals(goals, scope)
  const outside = goals.filter(goal => !inScope(scope, goal.name))
  return (
    <span className={`nw-scope-line ${className}`}>
      <span className="nw-dim">只测</span>
      {picked.map(goal => {
        const rows = scopeEntry(scope, goal.name).rows
        return (
          <span key={goal.name} className="nw-scope-chip" title={rows ? `${goal.name}：${rows.join('、')}` : goal.name}>
            {goal.name}{isTableGoal(goal) ? <span className="nw-dim"> {rowsLabel(goal, scope)}</span> : null}
          </span>
        )
      })}
      {outside.length ? <span className="nw-dim" title={outside.map(goal => goal.name).join('、')}>另 {outside.length} 个目标这次不测</span> : null}
    </span>
  )
}

/**
 * Pick what to test: a checkbox per goal, and under a table goal its listed
 * rows to toggle one by one. At least one goal stays picked. `value` null is everything.
 */
export function ScopePicker({ goals = [], value, onChange, disabled = false }) {
  const picked = scopedGoals(goals, value)
  return (
    <div className="nw-scope">
      <div className="nw-scope-head">
        <span className="nw-dim">勾选这次要测的目标；表格目标可以只测其中几行</span>
        <button type="button" className="nw-link" disabled={disabled || !value} onClick={() => onChange(null)}>全部都测</button>
      </div>
      {goals.map(goal => {
        const on = inScope(value, goal.name)
        const listed = isTableGoal(goal) ? listedRows(goal) : []
        return (
          <div key={goal.name} className={`nw-scope-goal${on ? '' : ' nw-scope-off'}`}>
            <label className="nw-scope-check">
              <input type="checkbox" checked={on} disabled={disabled || (on && picked.length === 1)} onChange={() => onChange(toggleGoal(goals, value, goal.name))} />
              <strong>{goal.name}</strong>
              {isTableGoal(goal) ? <span className="nw-dim">表格 · {on ? rowsLabel(goal, value) : `${listed.length || '不定'} 行`}</span> : null}
              {goal.note ? <span className="nw-dim nw-scope-note" title={goal.note}>{goal.note}</span> : null}
            </label>
            {listed.length ? (
              <div className="nw-scope-rows" role="group" aria-label={`${goal.name}的行`}>
                {listed.map(id => {
                  const row = on && inScope(value, goal.name, id)
                  return (
                    <button key={id} type="button" className={`nw-scope-row${row ? ' nw-scope-row-on' : ''}`} aria-pressed={row} disabled={disabled} title={row ? '这次测这一行；点一下不测' : '点一下这次测这一行'} onClick={() => onChange(toggleRow(goals, value, goal.name, id))}>
                      {id}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

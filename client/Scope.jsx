import React from 'react'

import { inScope, listedRows, pickGoal, scopeEntry, scopedGoals, toggleRow } from '../lib/scope.js'
import { isTableGoal, rowId, tableCases, tableKeys } from '../lib/table-goal.js'

/**
 * What one execution of a job tests (`lib/scope.js`): every goal by default,
 * or some of them, and of a table goal some of its rows. Picked the way the
 * job table lays goals out: a column per goal with a checkbox under it.
 */

/** Whether a job has anything to pick for one execution: more than one goal, or a table goal's rows. */
export const pickable = job => (job.goals?.length ?? 0) > 1 || (job.goals ?? []).some(goal => isTableGoal(goal) && listedRows(goal).length > 1)

/** A checkbox; `some` shows it half on (a table with only some rows picked). */
function Check({ checked, some = false, disabled, label, title, onChange }) {
  return <input type="checkbox" checked={checked} disabled={disabled} aria-label={label} title={title} ref={element => { if (element) element.indeterminate = some }} onChange={onChange} />
}

/** Whether a row's key value in column `index` repeats the row above's, along with every column before it (as the job table leaves it out). */
const repeats = (lines, at, keys, index) => at > 0 && keys.slice(0, index + 1).every(column => lines[at].key[column.name] === lines[at - 1].key[column.name])

/**
 * A table goal's listed rows by their key columns, a checkbox on each; the one
 * in the head picks every row, or takes the table out.
 */
function RowPicks({ goals, goal, value, onChange, off, lastGoal }) {
  const keys = tableKeys(goal)
  const lines = tableCases(goal).map(key => ({ id: rowId(goal, key), key }))
  const entry = scopeEntry(value, goal.name)
  const whole = Boolean(entry) && entry.rows === null
  const toggle = id => onChange(toggleRow(goals, value, goal.name, id))
  // The last row of the only goal picked can't go.
  const last = lastGoal && (entry?.rows?.length ?? lines.length) === 1
  return (
    <div className="nw-sg-rows">
      <table className="nw-tg nw-sg-tg">
        <thead>
          <tr>
            {keys.map((column, index) => (
              <th key={column.name} className="nw-tg-key">
                {index === 0 ? <Check checked={whole} some={Boolean(entry) && !whole} disabled={off || (whole && lastGoal)} title={whole && lastGoal && !off ? '至少要测一个目标' : undefined} label={whole ? `${goal.name}：这次不测` : `${goal.name}：每行都测`} onChange={() => onChange(pickGoal(goals, value, goal.name, !whole))} /> : null}
                {column.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((line, at) => {
            const on = inScope(value, goal.name, line.id)
            const locked = off || (on && last)
            return (
              <tr key={line.id} className={`${on ? '' : 'nw-sg-off'}${locked ? '' : ' nw-sg-click'}`} title={on ? `测 ${line.id}` : `不测 ${line.id}`} onClick={event => { if (!locked && event.target.tagName !== 'INPUT') toggle(line.id) }}>
                {keys.map((column, index) => (
                  <td key={column.name} className="nw-tg-key">
                    {index === 0 ? <Check checked={on} disabled={locked} title={on && last && !off ? '至少要测一个目标' : undefined} label={`${goal.name}的 ${line.id}`} onChange={() => toggle(line.id)} /> : null}
                    {repeats(lines, at, keys, index) && index < keys.length - 1 ? '' : line.key[column.name]}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Pick what to test: the job's goals as columns, as on the job table; a goal's
 * checkbox under its name, a table goal's rows listed by their key columns,
 * each with its own. At least one goal stays picked. `value` null is
 * everything; without `onChange` it only shows what is tested. A click shows
 * at once and holds while `disabled` (the page saving it); then `value` again.
 */
export function ScopeGrid({ goals = [], value: saved, onChange: save = null, disabled = false, wrap = false }) {
  const [value, setValue] = React.useState(saved)
  const settled = JSON.stringify(saved ?? null)
  React.useEffect(() => { if (!disabled) setValue(saved) }, [settled, disabled])
  const onChange = save && (next => { setValue(next); save(next) })
  const off = disabled || !onChange
  const picked = scopedGoals(goals, value)
  const groups = wrap ? goals.map(goal => [goal]) : [goals]
  return (
    <div className={`nw-sg${wrap ? ' nw-sg-flow' : ''}`}>
      {groups.map(group => (
      <div key={wrap ? group[0].name : 'all'} className="nw-sg-wrap">
        <table className="nw-sg-table">
          <thead>
            <tr>
              {group.map(goal => <th key={goal.name} className={inScope(value, goal.name) ? '' : 'nw-sg-off'} title={goal.note ? `${goal.name}：${goal.note}` : goal.name}>{goal.name}</th>)}
            </tr>
          </thead>
          <tbody>
            <tr>
              {group.map(goal => {
                const on = inScope(value, goal.name)
                const lastGoal = picked.length === 1 && picked[0].name === goal.name
                if (isTableGoal(goal) && listedRows(goal).length) {
                  return <td key={goal.name} className="nw-sg-rowcell"><RowPicks goals={goals} goal={goal} value={value} onChange={onChange} off={off} lastGoal={lastGoal} /></td>
                }
                return (
                  <td key={goal.name} className={on ? '' : 'nw-sg-off'}>
                    <Check checked={on} disabled={off || (on && lastGoal)} title={on && lastGoal && !off ? '至少要测一个目标' : undefined} label={on ? `${goal.name}：这次不测` : `${goal.name}：这次测`} onChange={() => onChange(pickGoal(goals, value, goal.name, !on))} />
                    {isTableGoal(goal) ? <span className="nw-dim"> 行由 Router 定</span> : null}
                  </td>
                )
              })}
            </tr>
          </tbody>
        </table>
      </div>
      ))}
      {value && !off ? <button type="button" className="nw-link" onClick={() => onChange(null)}>全部都测</button> : null}
    </div>
  )
}

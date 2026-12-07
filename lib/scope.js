import { isOpen, isTableGoal, orderedIds, parseKey, rowId, tableCases, tableKeys } from './table-goal.js'

/**
 * A task's scope: which of its job's goals this execution tests, and of a
 * table goal which rows. `null` is the whole job, every goal and every row.
 * Otherwise `[{ goal, rows }]` in the job's goal order, `rows` null for every
 * row of a table (always null for a plain goal), else the row ids in the
 * table's order. A scope covering the whole job is null, so two scopes that
 * test the same things are equal. Pure; shared by the Host and the panel.
 */

const refuse = (code, message) => Object.assign(new Error(message), { code })

const goalList = goals => goals.map(goal => `「${goal.name}」`).join('')

/** A table's listed row ids, in order. */
export const listedRows = goal => tableCases(goal).map(key => rowId(goal, key))

/** One row as given: its name, the key values in key-column order joined by ·, as listed (32 · 1k), or a key object. */
function rowOf(goal, input, field) {
  const listed = listedRows(goal)
  const keys = tableKeys(goal)
  if (typeof input === 'string' && listed.includes(input.trim())) return input.trim()
  const parts = typeof input === 'string' ? input.split('·').map(part => part.trim()) : null
  const given = parts && keys.length > 1 && parts.length === keys.length ? Object.fromEntries(keys.map((column, index) => [column.name, parts[index]])) : input
  let id
  try {
    id = rowId(goal, parseKey(goal, given, field))
  } catch (cause) {
    throw refuse(cause.code ?? 'invalid-request', `${cause.message}${listed.length ? `。也可以照抄行名：${listed.map(name => `「${name}」`).join('')}` : ''}`)
  }
  if (!isOpen(goal) && !listed.includes(id)) throw refuse('unknown-goal', `${field}：「${goal.name}」没有「${id}」这一行。它的行有：${listed.map(name => `「${name}」`).join('')}`)
  return id
}

/**
 * Settle picked goals into a scope: `picked` maps goal name → null (all of it)
 * or row ids. Goals the job doesn't have drop out; nothing picked is [].
 */
export function settleScope(goals, picked) {
  const scope = goals.filter(goal => picked.has(goal.name)).map(goal => {
    const rows = isTableGoal(goal) ? picked.get(goal.name) : null
    if (!rows) return { goal: goal.name, rows: null }
    const listed = listedRows(goal)
    const ordered = orderedIds(goal, [Object.fromEntries(rows.map(id => [id, true]))]).filter(id => rows.includes(id))
    // Every row of a closed table is the whole table.
    return { goal: goal.name, rows: !isOpen(goal) && listed.every(id => ordered.includes(id)) ? null : ordered }
  })
  return scope.length === goals.length && scope.every(item => item.rows === null) ? null : scope
}

/**
 * A task's scope as the Router or the page gives it: `[{ goal, rows? }]`, a
 * goal also as its bare name; `rows` each a row id, key or value. Absent is
 * the whole job. `job` is the task's job (null: no goals, no scope).
 */
export function parseScope(input, job, field = 'scope') {
  if (input === undefined || input === null) return null
  if (!job) throw refuse('invalid-request', `${field}：范围是作业的目标里这次测哪些；零散任务不写`)
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) throw refuse('invalid-request', `${field} 写成 [{ goal: 目标名称, rows: [行] }]（rows 只有表格目标有，不写就是全部行），最多 100 项；整个作业都测就不写 scope`)
  const picked = new Map()
  input.forEach((item, index) => {
    const at = `${field}[${index}]`
    const name = String((typeof item === 'string' ? item : item?.goal) ?? '').trim()
    const goal = job.goals.find(entry => entry.name === name)
    if (!goal) throw refuse('unknown-goal', `${at}.goal：作业「${job.name}」没有目标「${name}」。${job.goals.length ? `它的目标有：${goalList(job.goals)}` : '它还没有目标'}`)
    const rows = typeof item === 'object' && item.rows !== undefined && item.rows !== null ? item.rows : null
    if (rows === null) return void picked.set(goal.name, null)
    if (!isTableGoal(goal)) throw refuse('invalid-request', `${at}.rows：「${goal.name}」不是表格目标，没有行；测它就只写 goal`)
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 200) throw refuse('invalid-request', `${at}.rows：最多 200 行；表格的每一行都测就不写 rows`)
    const ids = rows.map((row, i) => rowOf(goal, row, `${at}.rows[${i}]`))
    if (picked.has(goal.name) && picked.get(goal.name) === null) return
    picked.set(goal.name, [...new Set([...(picked.get(goal.name) ?? []), ...ids])])
  })
  return settleScope(job.goals, picked)
}

/** The scope's entry for a goal, or null when the goal is out of it. */
export function scopeEntry(scope, name) {
  if (!scope) return { goal: name, rows: null }
  return scope.find(item => item.goal === name) ?? null
}

/** Whether a goal, or one row of it, is in scope. */
export function inScope(scope, name, id = null) {
  const entry = scopeEntry(scope, name)
  return Boolean(entry) && (id === null || entry.rows === null || entry.rows.includes(id))
}

/** The goals in scope, in the job's order. */
export const scopedGoals = (goals, scope) => goals.filter(goal => inScope(scope, goal.name))

export const sameScope = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** A scope as the tools take it, rows only where some are picked; every goal listed for null. */
export const scopeInput = (scope, goals = []) => (scope ?? goals.map(goal => ({ goal: goal.name, rows: null }))).map(item => (item.rows ? { goal: item.goal, rows: item.rows } : { goal: item.goal }))

/** A scope in one phrase: 全部目标 / 延迟、性能表的 32 · 1k、1 · 128. */
export function scopeText(scope) {
  if (!scope) return '全部目标'
  return scope.map(item => (item.rows ? `${item.goal}的 ${item.rows.join('、')}` : item.goal)).join('；')
}

/** The goals and rows a report names that the scope leaves out, refused with what it covers. */
export function checkInScope(results, scope) {
  if (!scope) return
  for (const result of results) {
    const entry = scopeEntry(scope, result.name)
    const extra = entry ? Object.keys(result.rows ?? {}).filter(id => !inScope(scope, result.name, id)) : []
    if (entry && extra.length === 0) continue
    throw refuse('out-of-scope', `goals：${entry ? `「${result.name}」的 ${extra.join('、')} ` : `目标「${result.name}」`}不在这次的范围里（这次测：${scopeText(scope)}）。范围外的不用汇报；顺带测了的写进 summary 或 details，由 Router 决定`)
  }
}

/** Pick a whole goal (a table's every row) or drop it, for the page; the last goal can't go. */
export function pickGoal(goals, scope, name, on) {
  const picked = new Map(scopedGoals(goals, scope).map(goal => [goal.name, scopeEntry(scope, goal.name).rows]))
  if (on) picked.set(name, null)
  else picked.delete(name)
  return picked.size === 0 ? scope : settleScope(goals, picked)
}

/** Pick or drop one row of a table goal, for the page; a table's last row takes the goal out, the last goal can't go. */
export function toggleRow(goals, scope, name, id) {
  const goal = goals.find(item => item.name === name)
  const picked = new Map(scopedGoals(goals, scope).map(item => [item.name, scopeEntry(scope, item.name).rows]))
  const rows = picked.has(name) ? picked.get(name) ?? listedRows(goal) : []
  const next = rows.includes(id) ? rows.filter(item => item !== id) : [...rows, id]
  if (next.length === 0) picked.delete(name)
  else picked.set(name, next)
  return picked.size === 0 ? scope : settleScope(goals, picked)
}

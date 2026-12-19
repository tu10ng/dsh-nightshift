/**
 * Table goals: one goal whose result is a grid. Rows are identified by their
 * key columns taken together (`keys`, e.g. 并发 + 输入长度 + 请求数); columns
 * are its metrics (p95, throughput, …). `cases` lists the known rows, in the
 * order shown; an `open` table also takes rows it doesn't list, shown on a
 * run after them in the order they first appeared, never in a job's current
 * picture (`currentPicture`). A table with no `cases` is open.
 *
 * A run may cover only some rows, so a table result keeps its rows by id, and
 * the latest picture of a job takes each row from the latest execution that
 * has it. Tables from before key columns (`cases` a list of names, no `keys`)
 * read as one key column 「测试集」. Pure; shared by the Host and the panel.
 */

export const isTableGoal = goal => goal?.kind === 'table'

/** Only legacy records without a field inherit a revision. Explicit null means unknown. */
export const evidenceRevision = (result, fallback = null) => result?.revision === undefined ? fallback : result.revision

const LEGACY_KEY = '测试集'

/** The key columns. */
export const tableKeys = goal => (Array.isArray(goal.keys) && goal.keys.length ? goal.keys : [{ name: LEGACY_KEY }])

/** The known rows' keys, in order. */
export const tableCases = goal => {
  const [only] = tableKeys(goal)
  return (goal.cases ?? []).map(item => (typeof item === 'string' ? { [only.name]: item } : item))
}

/** Whether rows not listed in `cases` are taken. */
export const isOpen = goal => goal.open === true || tableCases(goal).length === 0

/** A row's id: its key values in key-column order. */
export const rowId = (goal, key) => tableKeys(goal).map(column => key[column.name] ?? '').join(' · ')

const refuse = (code, message) => Object.assign(new Error(message), { code })

/**
 * A row's key as given: an object of key values (numbers become text, so 32
 * and "32" are one row), or, with one key column, the value alone. Every key
 * column needs a value and no other column may be given.
 */
export function parseKey(goal, input, field) {
  const keys = tableKeys(goal)
  const given = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : keys.length === 1 ? { [keys[0].name]: input } : null
  if (!given) throw refuse('invalid-request', `${field}：要写成 { ${keys.map(column => `${column.name}: …`).join(', ')} }`)
  const unknown = Object.keys(given).find(name => !keys.some(column => column.name === name))
  if (unknown) throw refuse('unknown-goal', `${field}：「${goal.name}」没有 key 列「${unknown}」。它的 key 列有：${keys.map(column => `「${column.name}」`).join('')}`)
  const key = {}
  for (const column of keys) {
    const value = String(given[column.name] ?? '').trim()
    if (!value) throw refuse('invalid-request', `${field}.${column.name} 不能为空（「${goal.name}」的一行由 ${keys.map(item => item.name).join(' + ')} 合起来确定）`)
    if (value.length > 80) throw refuse('invalid-request', `${field}.${column.name} 超过 80 字符`)
    key[column.name] = value
  }
  return key
}

/** A stored row's key; rows from before key columns only have their id. */
export const keyOf = (goal, id, row) => row?.key ?? { [tableKeys(goal)[0].name]: id }

/** A row's key in one phrase, for text. */
export const keyText = (goal, key) => (tableKeys(goal).length === 1 ? String(key[tableKeys(goal)[0].name] ?? '') : tableKeys(goal).map(column => `${column.name} ${key[column.name] ?? ''}`).join('，'))

/**
 * The row ids to show, in order: the listed cases, then (open tables) the
 * others, oldest first appearance first. `rows` are maps of id → row; `first`
 * maps id → when it first appeared, rows without one going last in map order.
 */
export function orderedIds(goal, rowMaps, first = {}) {
  const ids = tableCases(goal).map(key => rowId(goal, key))
  if (!isOpen(goal)) return ids
  const known = new Set(ids)
  const extra = []
  for (const rows of rowMaps) for (const id of Object.keys(rows ?? {})) if (!known.has(id)) { known.add(id); extra.push(id) }
  const at = id => first[id] ?? Infinity
  return [...ids, ...extra.map((id, index) => ({ id, index })).sort((a, b) => at(a.id) - at(b.id) || a.index - b.index).map(item => item.id)]
}

/**
 * The rows of a job's current picture (`latest`, a goal's entry from
 * `foldLatest`): the cases it lists, each with its newest result. Rows it
 * doesn't list, an open table's extra ones or a case taken off the list, stay
 * on the runs that reported them. A job listing none shows every row reported.
 */
export function currentRowIds(goal, latest) {
  const listed = tableCases(goal).map(key => rowId(goal, key))
  return listed.length === 0 ? orderedIds(goal, [latest?.rows], latest?.first) : listed
}

/**
 * A job's current picture of a table goal: `latest` narrowed to
 * `currentRowIds`, its verdict taken from those rows alone; null when none of
 * them has a result yet. A plain goal's `latest` as it is.
 */
export function currentPicture(goal, latest) {
  if (!latest?.rows) return latest ?? null
  const rows = Object.fromEntries(currentRowIds(goal, latest).filter(id => latest.rows[id]).map(id => [id, latest.rows[id]]))
  return Object.keys(rows).length > 0 ? { ...latest, ...tableHead(rows), rows } : null
}

const RANK = { fail: 0, warn: 1, untested: 2, pass: 3 }

/** The worst of some verdicts; none at all is untested. */
export function worstStatus(statuses) {
  let worst = null
  for (const status of statuses) if (worst === null || (RANK[status] ?? 2) < (RANK[worst] ?? 2)) worst = status
  return worst ?? 'untested'
}

/** A table result's verdict and one-line value, from its rows. */
export function tableHead(rows) {
  const ids = Object.keys(rows)
  return { status: worstStatus(ids.map(id => rows[id].status)), value: ids.length === 0 ? '没有结果' : ids.length <= 4 ? `测了 ${ids.join('、')}` : `测了 ${ids.length} 行` }
}

/**
 * Fold one execution's result into a latest-results map, executions taken
 * newest first: a plain goal keeps its newest result; a table goal keeps its
 * newest result's head and, for each row, the newest that has it, plus when
 * each row first appeared (`first`). Every row carries where it came from
 * (`meta`: runId, endedAt, ordinal) and its code.
 */
export function foldLatest(latest, name, result, meta) {
  if (!result.rows) {
    latest[name] ??= { ...result, ...meta }
    return
  }
  latest[name] ??= { ...result, ...meta, rows: {}, first: {} }
  const into = latest[name]
  if (!into.rows) return
  for (const [id, row] of Object.entries(result.rows)) {
    into.rows[id] ??= { ...row, revision: evidenceRevision(row, result.revision), ...meta }
    into.first[id] = meta.endedAt ?? 0
  }
}

/** A metric's number for people: its unit after it. */
export function metricText(number, metric) {
  if (typeof number !== 'number') return '—'
  return metric?.unit ? `${number} ${metric.unit}` : String(number)
}

/**
 * 劣化 of a metric against the base's: how much worse, in percent of the base,
 * positive when worse, negative when better, by whether lower or higher is
 * better (吞吐 1000 → 900 is +10%). Null without both numbers.
 */
export function degradation(now, base, better) {
  if (typeof now !== 'number' || typeof base !== 'number' || base === 0 || !better) return null
  return ((better === 'higher' ? base - now : now - base) / Math.abs(base)) * 100
}

/**
 * How a 劣化 reads against the goal's threshold (`threshold`, percent, 0 for
 * any): 'worse' beyond it (red), 'better' beyond it the other way (green),
 * else 'within' (plain).
 */
export function degradationLevel(percent, threshold = 0) {
  const edge = Math.max(threshold, 0.05)
  return percent > edge ? 'worse' : percent < -edge ? 'better' : 'within'
}

/** A 劣化 rule's threshold in words: 超过 5% 才算劣化或优化. */
export const thresholdText = rule => (rule?.threshold ? `超过 ${rule.threshold}% 才算劣化或优化` : '')

/** 劣化 in words, the sign always written: +10.0%, -3.2%, 0.0%. */
export const degradationText = percent => `${percent > 0.05 ? '+' : percent < -0.05 ? '-' : ''}${Math.abs(percent).toFixed(1)}%`

/** The change from `before` to `now`, toned by whether lower or higher is better. */
export function metricChange(now, before, better = '') {
  if (typeof now !== 'number' || typeof before !== 'number' || before === 0 || now === before) return null
  const percent = Math.abs((now - before) / before) * 100
  const tone = !better ? 'muted' : (now < before) === (better === 'lower') ? 'success' : 'error'
  return { up: now > before, text: `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`, tone }
}

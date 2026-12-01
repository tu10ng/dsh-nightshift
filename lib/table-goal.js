/**
 * Table goals: one goal whose result is a grid, rows its cases (test sets,
 * such as 3500 or 10k requests) and columns its metrics (p95, throughput, …).
 * A run may cover only some of the cases, so a table result keeps its rows by
 * case, and the latest picture of a job takes each row from the latest
 * execution that has it. Pure; shared by the Host and the panel.
 */

export const isTableGoal = goal => goal?.kind === 'table'

const RANK = { fail: 0, warn: 1, untested: 2, pass: 3 }

/** The worst of some verdicts; none at all is untested. */
export function worstStatus(statuses) {
  let worst = null
  for (const status of statuses) if (worst === null || (RANK[status] ?? 2) < (RANK[worst] ?? 2)) worst = status
  return worst ?? 'untested'
}

/** A table result's verdict and one-line value, from its rows. */
export function tableHead(rows) {
  const cases = Object.keys(rows)
  return { status: worstStatus(cases.map(key => rows[key].status)), value: cases.length ? `测了 ${cases.join('、')}` : '没有测试集' }
}

/**
 * Fold one execution's result into a latest-results map, executions taken
 * newest first: a plain goal keeps its newest result; a table goal keeps its
 * newest result's head and, for each case, the newest row that has it. Every
 * row carries where it came from (`meta`: runId, endedAt, ordinal) and its code.
 */
export function foldLatest(latest, name, result, meta) {
  if (!result.rows) {
    latest[name] ??= { ...result, ...meta }
    return
  }
  latest[name] ??= { ...result, ...meta, rows: {} }
  const into = latest[name]
  if (!into.rows) return
  for (const [key, row] of Object.entries(result.rows)) into.rows[key] ??= { ...row, revision: result.revision ?? null, ...meta }
}

/** A metric's number for people: its unit after it. */
export function metricText(number, metric) {
  if (typeof number !== 'number') return '—'
  return metric?.unit ? `${number} ${metric.unit}` : String(number)
}

/** The change from `before` to `now`, toned by whether lower or higher is better. */
export function metricChange(now, before, better = '') {
  if (typeof now !== 'number' || typeof before !== 'number' || before === 0 || now === before) return null
  const percent = Math.abs((now - before) / before) * 100
  const tone = !better ? 'muted' : (now < before) === (better === 'lower') ? 'success' : 'error'
  return { up: now > before, text: `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`, tone }
}

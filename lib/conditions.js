/** Pure helpers on job conditions, shared by the Host and the panel. */

/** The condition every job has, what it tests (a job from before had its service turned into it); the job table groups by it. */
export const SERVICE = '服务'

/** Whether a team goal applies to a job: for each rule, its conditions have one of the values the rule names. */
export const applies = (goal, conditions) => (goal.when ?? []).every(rule => conditions.some(item => item.name === rule.name && rule.values.includes(item.value)))

/** What a job leaves out that has a meaning: the features with `blank` it doesn't write (where their `when` applies), `{ name, blank }`. */
export const blanksOf = (features, conditions) => features.filter(feature => feature.blank && !conditions.some(item => item.name === feature.name) && (!feature.when?.length || applies(feature, conditions))).map(feature => ({ name: feature.name, blank: feature.blank }))

/** A job's value of a feature: what it writes, else the feature's default where that applies (形态 not written is 集中式). */
export const valueOf = (features, conditions, name) => conditions.find(item => item.name === name)?.value ?? blanksOf(features, conditions).find(item => item.name === name)?.blank

/**
 * A job's group in the job table: its conditions but the features marked
 * 组内对比 (形态, 通信方式), a missing one counting as a value. Jobs alike in
 * them are compared side by side.
 */
export function groupKey(features, conditions) {
  const inGroup = new Set(features.filter(feature => feature.inGroup).map(feature => feature.name))
  return JSON.stringify(conditions.filter(item => !inGroup.has(item.name)).map(item => [item.name, item.value]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])))
}

/**
 * The job a table goal's 劣化 compares `job` with (`goal.degradation`): in its
 * group, the live job with the goal whose values are the base's (形态 = 集中式,
 * a default counting). `{ base }`, the job itself when it is the base; none
 * (`{ why }`) when the group has no such job, or more than one (`many`).
 */
export function degradationBase(goal, job, jobs, features) {
  const rule = goal.degradation
  if (!rule) return null
  const key = groupKey(features, job.conditions)
  const isBase = other => rule.base.every(item => valueOf(features, other.conditions, item.name) === item.value)
  const found = jobs.filter(other => !other.archivedAt && applies(goal, other.conditions) && groupKey(features, other.conditions) === key && isBase(other))
  const what = rule.base.map(item => `${item.name} = ${item.value}`).join('，')
  if (found.length === 1) return { base: found[0], self: found[0].id === job.id, what }
  if (found.length === 0) return { base: null, what, why: `这一组里没有 ${what} 的作业` }
  return { base: null, what, many: found, why: `这一组里 ${what} 的作业不止一个` }
}

/**
 * A feature's values in the team's order: those its `order` lists first, as
 * listed (形态b before 形态a), the rest after by name, numbers by size (2机
 * before 10机). Not written (null, among the values where some job leaves the
 * feature out) stands where its default does (`blank`: 集中式 listed after
 * 分布式, so are the jobs without 形态), else first.
 */
export function orderValues(values, feature) {
  const listed = feature?.order ?? []
  const rank = value => {
    const at = listed.indexOf(value)
    return at === -1 ? listed.length : at
  }
  const sorted = [...new Set(values.filter(value => value !== null && value !== undefined))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh-CN', { numeric: true }))
  if (!values.some(value => value === null || value === undefined)) return sorted
  const blankAt = feature?.blank ? listed.indexOf(feature.blank) : -1
  const at = blankAt === -1 ? 0 : sorted.findIndex(value => rank(value) > blankAt)
  sorted.splice(at === -1 ? sorted.length : at, 0, null)
  return sorted
}

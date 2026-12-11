/** Pure helpers on job conditions, shared by the Host and the panel. */

/** The condition every job has, what it tests (a job from before had its service turned into it); the job table groups by it. */
export const SERVICE = '服务'

/** Whether a team goal applies to a job: for each rule, its conditions have one of the values the rule names. */
export const applies = (goal, conditions) => (goal.when ?? []).every(rule => conditions.some(item => item.name === rule.name && rule.values.includes(item.value)))

/** What a job leaves out that has a meaning: the features with `blank` it doesn't write (where their `when` applies), `{ name, blank }`. */
export const blanksOf = (features, conditions) => features.filter(feature => feature.blank && !conditions.some(item => item.name === feature.name) && (!feature.when?.length || applies(feature, conditions))).map(feature => ({ name: feature.name, blank: feature.blank }))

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

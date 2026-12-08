/**
 * A feature's values in the team's order: those its `order` lists first, as
 * listed (形态b before 形态a), the rest after by name, numbers by size (2机
 * before 10机). Not written (null, among the values where some job leaves the
 * feature out) stands where its default does (`blank`: 集中式 listed after
 * 分布式, so are the jobs without 形态), else first. Pure; shared by the Host
 * and the panel.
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

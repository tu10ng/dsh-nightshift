/**
 * The machines and optional card labels a 夜航 makes available. A machine with
 * no entry in `machineCards` is whole; an entry is its complete card whitelist.
 * The same shape on a task narrows its share of the night's pool. Card labels
 * are the server query's labels, not assumed to be GPU device numbers.
 */

/** The machines a value names: 192+194, 192、194, 192 194 all name two. */
export function machineTokens(value) {
  return String(value ?? '').split(/[\s+,，、;；/]+/).map(item => item.trim()).filter(Boolean)
}

/**
 * Strictly normalize `{ machine: [cardLabel, …] }`; null means invalid. Missing
 * machines stay absent (whole), while an explicitly empty card list is invalid:
 * removing the last selected card removes the machine instead.
 */
export function parseMachineCards(input, machines = null) {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const allowed = machines === null ? null : new Set(machines)
  const entries = Object.entries(input)
  if (entries.length > 100) return null
  const result = []
  for (const [rawName, rawCards] of entries) {
    const name = String(rawName ?? '').trim().slice(0, 60)
    if (!name || (allowed && !allowed.has(name)) || !Array.isArray(rawCards) || rawCards.length === 0 || rawCards.length > 64) return null
    const cards = [...new Set(rawCards.map(card => String(card ?? '').trim().slice(0, 20)).filter(Boolean))]
    if (cards.length === 0) return null
    result.push([name, cards])
  }
  // fromEntries defines an own data property even for the valid machine name
  // "__proto__"; assigning that key on `{}` would instead change its prototype.
  return Object.fromEntries(result)
}

/** A new card map with one machine's selection replaced; null removes the machine's entry. */
export function withMachineCards(input, name, cards) {
  const entries = Object.entries(parseMachineCards(input) ?? {}).filter(([machine]) => machine !== name)
  if (cards !== null) entries.push([name, cards])
  return Object.fromEntries(entries)
}

/** Only the entries for machines still selected; used when a pool is narrowed. */
export function filterMachineCards(input, machines) {
  const parsed = parseMachineCards(input) ?? {}
  return Object.fromEntries(machines.filter(name => Object.hasOwn(parsed, name)).map(name => [name, parsed[name]]))
}

/** A stable comparison, ignoring object key and card selection order. */
export function sameMachineCards(left, right) {
  const normalize = input => Object.fromEntries(Object.entries(parseMachineCards(input) ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, cards]) => [name, [...cards].sort()]))
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right))
}

/** `192（仅卡 0、2）；194（整台）`, with every selected machine explicit. */
export function machinePoolText(machines, machineCards = {}) {
  return (machines ?? []).map(name => {
    const cards = Array.isArray(machineCards?.[name]) ? machineCards[name] : null
    return `${name}（${cards ? `仅卡 ${cards.join('、')}` : '整台'}）`
  }).join('；')
}

/**
 * The cards one task may use, after its own optional narrowing: only machines
 * named by its machine input occur. Null for a machine means the whole machine.
 */
export function taskMachineCards(task, night) {
  if (!task || !night) return {}
  const machines = machineTokens(task.inputs?.[night.machineFeature])
  return Object.fromEntries(machines.map(name => {
    const own = Array.isArray(task.machineCards?.[name]) ? task.machineCards[name] : null
    const pool = Array.isArray(night.machineCards?.[name]) ? night.machineCards[name] : null
    return [name, own ?? pool]
  }).filter(([, cards]) => cards !== null))
}

/** The effective per-task whitelist, or an empty string when it names no machines. */
export function taskMachineText(task, night) {
  const machines = machineTokens(task?.inputs?.[night?.machineFeature])
  if (machines.length === 0) return ''
  const cards = taskMachineCards(task, night)
  return machines.map(name => `${name}：${Array.isArray(cards[name]) ? `只能使用卡 ${cards[name].join('、')}` : '整台可用'}`).join('；')
}

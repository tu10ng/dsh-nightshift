/**
 * The machines and optional card labels a 夜航 makes available. A machine with
 * no entry in `machineCards` is whole; an entry is its complete card whitelist.
 * A task says only how many of a machine's cards it takes (`cards`); which
 * ones the Router names when it dispatches it. Card labels are the server
 * query's labels, not assumed to be GPU device numbers.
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
 * Strictly normalize a task's card counts `{ machine: count }`; null means
 * invalid. Counts are whole numbers from 1; the machines, when given, bound
 * the names.
 */
export function parseCardCounts(input, machines = null) {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const allowed = machines === null ? null : new Set(machines)
  const result = []
  for (const [rawName, rawCount] of Object.entries(input).slice(0, 101)) {
    const name = String(rawName ?? '').trim().slice(0, 60)
    const count = Number(rawCount)
    if (!name || (allowed && !allowed.has(name)) || !Number.isInteger(count) || count < 1 || count > 64) return null
    result.push([name, count])
  }
  return result.length > 100 ? null : Object.fromEntries(result)
}

/**
 * How many cards a task takes on each machine it names, where it takes some:
 * its own count, else, on a machine the night lists cards for, all of them.
 * A machine authorized whole with no count is left out: the task takes it whole.
 */
export function taskCardCounts(task, night) {
  if (!task || !night) return {}
  return Object.fromEntries(machineTokens(task.inputs?.[night.machineFeature])
    .filter(name => task.cards?.[name] || Array.isArray(night.machineCards?.[name]))
    .map(name => [name, task.cards?.[name] ?? night.machineCards[name].length]))
}

/**
 * What a task may use, machine by machine, or an empty string when it names
 * none: the cards the Router named at dispatch (`assigned`, `{ machine: [label] }`),
 * else how many it takes, named when it is dispatched.
 */
export function taskMachineText(task, night, assigned = null) {
  const machines = machineTokens(task?.inputs?.[night?.machineFeature])
  if (machines.length === 0) return ''
  const counts = taskCardCounts(task, night)
  return machines.map(name => {
    if (Array.isArray(assigned?.[name])) return `${name}：只能使用卡 ${assigned[name].join('、')}`
    if (name in counts) return `${name}：用 ${counts[name]} 张卡（${Array.isArray(night.machineCards?.[name]) ? `从今晚授权的 ${night.machineCards[name].join('、')} 里，` : ''}哪几张下发时定）`
    return `${name}：整台可用`
  }).join('；')
}

/**
 * What others hold of tonight's machines, as the Router found it on them and
 * recorded it (`night.occupied`, `[{ machine, card | null, reason, at }]`):
 * by machine, `{ whole, cards[], reasons[] }`. Only tonight's machines count,
 * and on one the night lists cards for only those cards.
 */
export function occupiedOf(night) {
  const result = {}
  for (const entry of night?.occupied ?? []) {
    if (!night.machines?.includes(entry.machine)) continue
    const pool = Array.isArray(night.machineCards?.[entry.machine]) ? night.machineCards[entry.machine] : null
    if (entry.card !== null && pool && !pool.includes(entry.card)) continue
    const item = result[entry.machine] ??= { whole: false, cards: [], reasons: [] }
    if (entry.card === null) item.whole = true
    else if (!item.cards.includes(entry.card)) item.cards.push(entry.card)
    if (entry.reason && !item.reasons.includes(entry.reason)) item.reasons.push(entry.reason)
  }
  return result
}

/** One machine's 卡 4、5 / 整台, as recorded occupied. */
export const occupiedText = item => (item.whole ? '整台' : `卡 ${item.cards.join('、')}`)

/** 卡 4、5 被别人占着 / 整台被别人占着. */
export const heldText = item => `${occupiedText(item)}${item.whole ? '' : ' '}被别人占着`

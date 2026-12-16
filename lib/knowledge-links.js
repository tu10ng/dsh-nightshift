import { applies } from './conditions.js'
import { jobLabel } from './ledger.js'
import { fail } from './model.js'

// Never accept a caller's task title, job or lesson text as evidence. The same
// shared-run lookup as the history page excludes runs private to a workstation.
export function sourceFields(source) {
  const { runId, taskId, lesson } = source ?? {}
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/.test(runId) || typeof taskId !== 'string' || !taskId.trim() ||
      (lesson !== undefined && (typeof lesson !== 'string' || !lesson.trim()))) {
    throw fail('invalid-request', '执行来源需要团队执行的 runId、taskId；可选 lesson 为该任务提交的完整经验')
  }
  return { runId, taskId, ...(lesson !== undefined ? { lesson } : {}) }
}

export async function verifySource(source, ledger) {
  const fields = sourceFields(source)
  const run = await ledger('readRun', { id: fields.runId })
  const task = run.plan.tasks.find(item => item.id === fields.taskId)
  if (!task || !Object.hasOwn(run.tasks, fields.taskId)) throw fail('invalid-request', '来源任务不属于这次执行')
  if (fields.lesson && !run.tasks[fields.taskId].results.some(result => result.lessons?.includes(fields.lesson))) {
    throw fail('invalid-request', '来源经验不是该任务实际提交的经验，请核对原文')
  }
  return { ...fields, taskTitle: task.title }
}

// The team service also runs in a dependency-free Node container. Limit this
// scanner to the two internal link spellings, never index example links in code.
function prose(text) {
  let fence = ''
  const lines = []
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = ''
    } else if (marker) fence = marker[1]
    else if (!/^(?: {4}|\t)/.test(line)) lines.push(line.replace(/(`+)[^`\n]*?\1/g, ' '))
  }
  return lines.join('\n')
}

function decode(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

function scriptsIndex(records) {
  const files = new Map()
  const names = new Map()
  for (const item of records) {
    if (!item.script) continue
    const file = item.id.slice(0, item.id.lastIndexOf('/') + 1) + item.title
    files.set(file, item.id)
    files.set(item.id, item.id)
    names.set(item.title, names.has(item.title) ? null : item.id)
  }
  return { files, names }
}

function references(text, scripts) {
  const entries = new Map(), jobs = new Set()
  const add = (id, section) => {
    if (!id || id.length > 403) return
    if (!entries.has(id) || section) entries.set(id, section)
  }
  const links = /(?<![!\\])\[[^\[\]\n]*\]\((knowledge|job):([^\s)]+)\)|(?<!\\)\[\[([^\[\]\n]+)\]\]/gi
  for (const [, kind, target, shorthand] of prose(text).matchAll(links)) {
    const [path, section] = (target ?? shorthand).trim().split(/#(.*)/s)
    const id = decode(path).trim()
    if (kind?.toLowerCase() === 'job') jobs.add(id)
    else add(scripts.files.get(id) ?? id, section ? decode(section) : undefined)
  }
  // Shell examples and script source count too. Require a complete path token
  // or an unambiguous script file name, never a stem or a substring match.
  if (scripts.files.size) {
    for (const token of text.replaceAll('\\', '/').split(/[\s`'"<>()\[\]{}|=,;，。；、：“”「」]+/)) {
      const start = token.lastIndexOf('/scripts/')
      const path = start < 0 ? token : token.slice(start + 1)
      const script = scripts.files.get(path) ?? scripts.names.get(path)
      if (script) add(script)
    }
  }
  return { entries, jobs }
}

export function knowledgeLinks(id, records, { jobs = [], goals = [], runs = [] }) {
  const catalog = new Map(records.map(item => [item.id, item]))
  const page = catalog.get(id)
  if (!page) throw fail('unknown-entry', `知识库里没有「${id}」`)
  const scripts = scriptsIndex(records)
  const refs = references(page.body, scripts)
  const describe = (key, section) => {
    const item = catalog.get(key)
    return { id: key, title: item?.title ?? key, script: !!item?.script || key.startsWith('scripts/'), missing: !item, ...(section ? { section } : {}) }
  }
  const outgoing = [...refs.entries].filter(([key]) => key !== id).map(([key, section]) => describe(key, section))
  const incoming = records.filter(item => item.id !== id && references(item.body, scripts).entries.has(id)).map(item => describe(item.id))
  const mentions = item => references(item.doc ?? '', scripts).entries.has(id)
  const linkedGoals = goals.filter(mentions)
  const sources = page.changes.filter(change => change.source).reverse().map(({ at, author, note, source }) => ({ ...source, version: at, author, note }))
  for (const source of sources) {
    const row = runs.find(item => item.runId === source.runId)
    const jobId = row?.tasks.find(task => task.id === source.taskId)?.jobId
    if (jobId) refs.jobs.add(jobId)
  }
  const related = jobs.filter(job => refs.jobs.has(job.id) || mentions(job) || linkedGoals.some(goal => applies(goal, job.conditions)))
  return { outgoing, incoming, jobs: related.map(job => ({ id: job.id, title: jobLabel(job.conditions) })), sources }
}

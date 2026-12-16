// Legacy Wiki.js page decoders for the offline importer only.
import { splitScript } from './knowledge-store.js'
import { fail } from './model.js'

export const FEATURES = '特性'
export const GOALS = '目标'
export const JOBS = '作业'
export const DECLINED = '不要的组合'
export const EXECUTIONS = '执行记录'

const INPUT_HEADING = '## 每次执行要填'
const WHEN_HEADING = '## 适用于'
const VALUE_WHEN_HEADING = '## 取值只用于'
const IN_GROUP_HEADING = '## 组内对比'
const BLANK_HEADING = '## 可以不写'
const ORDER_HEADING = '## 取值顺序'
const BLANK_LEAD = '没写就是：'
/** The section's text before it said what not written is. */
const OLD_BLANK_TEXT = '作业可以没有这个条件，没写就是没有（如没开这个特性）。'
/** The heading before it was 组内对比, still read off pages not written since. */
const OLD_IN_GROUP_HEADING = '## 相邻对比'
const DOC_HEADING = '## 作业文档'
const HOW_HEADING = '## 怎么测'
const DATA_HEADING = '## 定义（夜班读这一块）'

/** The JSON in a page's last code block; what is wrong with it is the sync's error for the page. */
function readBlock(page, what) {
  const parts = splitScript(page.body)
  if (!parts?.code.trim()) throw fail('invalid-request', `页面最后没有${what}的代码块`)
  try {
    return JSON.parse(parts.code)
  } catch (cause) {
    throw fail('invalid-request', `${what}的代码块不是合法的 JSON：${cause.message}`)
  }
}

/** The lines of a body between the line `from` (exclusive) and the next `## ` heading, or `to`. */
function section(body, from, to = null) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex(line => line.trim() === from)
  if (start === -1) return null
  let end = to ? lines.findLastIndex(line => line.trim() === to) : -1
  if (end <= start) end = to ? lines.length : lines.findIndex((line, index) => index > start && /^##\s/.test(line))
  if (end === -1) end = lines.length
  return lines.slice(start + 1, end).join('\n').trim()
}

// ------------------------------------------------------------ features
/** The 「适用于」 section's lines, `- 形态：分布式、混合` each. */
function parseWhenLines(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = line.match(/^[-*]\s*(.+?)\s*[：:]\s*(.+)$/)
    if (!match) throw fail('invalid-request', `「适用于」一节每行写「- 特性：取值、取值」，这一行不是：${line}`)
    return { name: match[1], values: match[2].split(/[、，,]/).map(value => value.trim()).filter(Boolean) }
  })
}

/** The 「取值只用于」 section's lines, `- xxx 特殊 只用于 服务：订单服务；分支：main` each. */
function parseValueWhenLines(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = line.match(/^[-*]\s*(.+?)\s+只用于\s+(.+)$/)
    if (!match) throw fail('invalid-request', `「取值只用于」一节每行写「- 取值 只用于 特性：取值、取值」，这一行不是：${line}`)
    return { value: match[1], when: parseWhenLines(match[2].split(/[；;]/).map(part => `- ${part.trim()}`).join('\n')) }
  })
}

/** What 「可以不写」 says not written is: `没写就是：关` gives 关; no section, none. */
function blankOf(text) {
  if (text === null) return ''
  const said = text.trim() === OLD_BLANK_TEXT ? '没有' : text.trim().replace(/^没写就是\s*[：:]?\s*/, '').trim()
  if (!said) throw fail('invalid-request', `「可以不写」一节写明没写时是什么，如「${BLANK_LEAD}关」`)
  return said
}

/** The 「取值顺序」 section's values, first to last: 形态b、形态a, or one per line. */
const orderOf = text => String(text ?? '').split(/\n|[、，,]/).map(value => value.trim().replace(/^[-*]\s*/, '').trim()).filter(Boolean)

export function parseFeaturePage(page) {
  const lines = String(page.body ?? '').replace(/\r\n/g, '\n').split('\n')
  while (lines.length && (lines[0].startsWith('>') || !lines[0].trim())) lines.shift()
  const body = lines.join('\n')
  const at = lines.findIndex(line => [INPUT_HEADING, WHEN_HEADING, VALUE_WHEN_HEADING, BLANK_HEADING, ORDER_HEADING, IN_GROUP_HEADING, OLD_IN_GROUP_HEADING].includes(line.trim()))
  const note = (at === -1 ? body : lines.slice(0, at).join('\n')).trim()
  return { name: String(page.title ?? '').trim(), note: note === '（还没有说明）' ? '' : note, input: section(body, INPUT_HEADING) ?? '', when: parseWhenLines(section(body, WHEN_HEADING)), valueWhen: parseValueWhenLines(section(body, VALUE_WHEN_HEADING)), blank: blankOf(section(body, BLANK_HEADING)), order: orderOf(section(body, ORDER_HEADING)), inGroup: section(body, IN_GROUP_HEADING) !== null || section(body, OLD_IN_GROUP_HEADING) !== null }
}

// ---------------------------------------------------------------- goals
export function parseGoalPage(page) {
  const data = readBlock(page, '定义')
  const doc = section(page.body, HOW_HEADING, DATA_HEADING) ?? ''
  return { ...data, name: String(page.title ?? '').trim(), doc: doc === '（空）' ? '' : doc }
}

// ---------------------------------------------------------------- jobs
export function parseJobPage(id, page) {
  const data = readBlock(page, '定义')
  const doc = section(page.body, DOC_HEADING, DATA_HEADING) ?? ''
  return { ...data, id: id.slice(JOBS.length + 1), doc: doc === '（空）' ? '' : doc }
}

// ------------------------------------------------------------ declined
export const parseDeclinedPage = (id, page) => ({ ...readBlock(page, '定义'), id: id.slice(DECLINED.length + 1) })

export function parseExecutionPage(id, page) {
  const { row, run } = readBlock(page, '记录')
  const runId = id.slice(EXECUTIONS.length + 1)
  if (row?.runId !== runId || !Array.isArray(row.tasks)) throw fail('invalid-request', '记录里的 runId 和页面路径对不上')
  if (run && run.id !== runId) throw fail('invalid-request', '记录里的执行和页面路径对不上')
  if (!row.origin?.host) throw fail('invalid-request', '记录里没写是谁跑的（origin）')
  return { row, run: run ?? null }
}

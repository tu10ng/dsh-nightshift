/**
 * How a knowledge entry is read a piece at a time, so a Router or Worker
 * takes in only what it needs: the catalog in the context gives an entry's
 * description; a read gives a short body whole, a long one as its overview
 * (the text before its first section) and the list of its sections with their
 * sizes; the sections it then asks for come one or several at a time. A script
 * entry reads as its notes; its code comes only when asked, a stretch of lines
 * at a time.
 *
 * Sections are the body's headings of one level, outside code blocks: the
 * highest level used at least twice (or the only one used), so a page
 * titled with `#` and sectioned with `##` reads by its `##`. A piece longer
 * than SECTION_LIMIT (a section, or a body with none, as wiki pages written
 * by hand may be) reads in parts cut at blank lines.
 *
 * Saves by the Router are held to the shape that reads well: a body longer
 * than SECTION_LIMIT opens with an overview of at most OVERVIEW_LIMIT and is
 * cut into sections of at most SECTION_LIMIT each. An entry that doesn't fit
 * yet (written on the wiki, or before this) can still be edited in places as
 * long as the edits make no new misfit; written whole, it must fit.
 */

// Also used by the browser editor. Keep this module independent of model.js
// (which imports node:crypto), preserving the tool's coded Error contract.
const invalidRequest = message => Object.assign(new Error(message), { code: 'invalid-request' })

/** A body up to this many characters reads whole; a section is at most this. */
export const SECTION_LIMIT = 3_000
export const OVERVIEW_LIMIT = 500
export const DESCRIPTION_LIMIT = 200
/** Characters of a script's code one read gives at most. */
export const CODE_LIMIT = 6_000

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const HEADING = /^ {0,3}(#{1,3})[ \t]+(.+?)[ \t#]*$/

/** The headings outside code blocks: `{ line, level, title }`. */
function headings(lines) {
  const found = []
  let open = null
  lines.forEach((line, index) => {
    const fence = FENCE.exec(line)
    if (fence) {
      if (!open) open = { char: fence[1][0], length: fence[1].length }
      else if (fence[1][0] === open.char && fence[1].length >= open.length && !fence[2].trim()) open = null
      return
    }
    if (open) return
    const heading = HEADING.exec(line)
    if (heading) found.push({ line: index, level: heading[1].length, title: heading[2].trim() })
  })
  return found
}

/** The text before the first section, and the sections, each with its heading line. */
export function outline(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n')
  const all = headings(lines)
  const levels = [1, 2, 3].filter(level => all.some(item => item.level === level))
  const level = levels.find(item => all.filter(heading => heading.level === item).length >= 2) ?? levels[0]
  const marks = all.filter(item => item.level === level)
  if (marks.length === 0) return { overview: lines.join('\n').trim(), sections: [] }
  return {
    overview: lines.slice(0, marks[0].line).join('\n').trim(),
    sections: marks.map((mark, index) => ({
      title: mark.title,
      text: lines.slice(mark.line, marks[index + 1]?.line ?? lines.length).join('\n').trim(),
    })),
  }
}

/** Text cut into parts of at most `limit`, at a blank line where one is in the second half, else at a line. */
export function cut(text, limit = SECTION_LIMIT) {
  if (text.length <= limit) return [text]
  const parts = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1)
    let at = window.lastIndexOf('\n\n')
    if (at < limit / 2) at = window.lastIndexOf('\n')
    if (at < limit / 2) at = limit
    parts.push(rest.slice(0, at).trim())
    rest = rest.slice(at).replace(/^\n+/, '')
  }
  if (rest.trim()) parts.push(rest.trim())
  return parts
}

/**
 * What a body reads as, in order: `{ name, text, size, overview? }`. The
 * overview is 概要 when there are sections; a body with none is all parts. Names are
 * unique: a repeated title gets （2）, a part 「标题（第 1/3 部分）」.
 */
export function pieces(body) {
  const { overview, sections } = outline(body)
  const result = []
  const taken = new Map()
  const add = (name, text, extra = {}) => {
    const parts = cut(text)
    parts.forEach((part, index) => {
      result.push({ name: parts.length > 1 ? `${name}（第 ${index + 1}/${parts.length} 部分）` : name, text: part, size: part.length, ...extra })
    })
  }
  if (sections.length === 0) {
    if (overview) add('正文', overview)
    return result
  }
  if (overview) add('概要', overview, { overview: true })
  for (const section of sections) {
    const count = (taken.get(section.title) ?? 0) + 1
    taken.set(section.title, count)
    add(count > 1 ? `${section.title}（${count}）` : section.title, section.text)
  }
  return result
}

const plain = value => String(value ?? '').trim().replace(/^#+\s*/, '').replace(/\s+/g, '').toLowerCase()

/**
 * The pieces a read asks for, by name or by number in the list: a name may
 * leave out its leading #s and spaces, and a section's title takes all its
 * parts. 全部 is every piece.
 */
export function pick(list, wanted) {
  const names = (Array.isArray(wanted) ? wanted : [wanted]).map(item => String(item ?? '').trim()).filter(Boolean)
  if (names.length === 0) throw invalidRequest('sections 写要读的节名或目录里的序号，如 ["标准流程", "已知的坑"] 或 ["2", "3"]')
  if (names.some(name => name === '全部')) return list
  const chosen = new Set()
  for (const name of names) {
    const number = /^\d+$/.test(name) ? Number(name) : 0
    const found = number
      ? list.filter((_, index) => index === number - 1)
      : [list.filter(item => item.name === name), list.filter(item => plain(item.name) === plain(name)), list.filter(item => plain(item.name.replace(/（第 \d+\/\d+ 部分）$/, '')) === plain(name))].find(items => items.length) ?? []
    if (found.length === 0) throw invalidRequest(`没有「${name}」这一节。有：${list.map((item, index) => `${index + 1}. ${item.name}`).join('、')}`)
    found.forEach(item => chosen.add(item))
  }
  return list.filter(item => chosen.has(item))
}

/** The ways a body doesn't fit the shape, keyed so an update can tell what it added. */
export function misfits(body) {
  const text = String(body ?? '').trim()
  if (text.length <= SECTION_LIMIT) return []
  const { overview, sections } = outline(text)
  if (sections.length === 0) return [{ key: 'unsectioned', size: text.length, say: `正文 ${text.length} 字，没有分节` }]
  const found = []
  if (!overview) found.push({ key: 'no-overview', size: 0, say: '第一节前面没有概要' })
  else if (overview.length > OVERVIEW_LIMIT) found.push({ key: 'overview', size: overview.length, say: `概要 ${overview.length} 字，超过 ${OVERVIEW_LIMIT} 字` })
  for (const section of sections) {
    if (section.text.length > SECTION_LIMIT) found.push({ key: `section:${section.title}`, size: section.text.length, say: `「${section.title}」一节 ${section.text.length} 字，超过 ${SECTION_LIMIT} 字` })
  }
  return found
}

/** How an entry's body is to be written; the save tool, the Router's text and refusals say the same. */
export const SHAPE = `正文不超过 ${SECTION_LIMIT} 字的不用分节；更长的要分节，读的人先看到概要和目录，再只读要用的节：开头是概要（第一个 ## 之前，不超过 ${OVERVIEW_LIMIT} 字，写适用范围、最要紧的几条、下面各节讲什么），然后按 ## 分节，一节一件事（推荐「适用范围 / 标准流程 / 已知的坑 / 判据」），每节不超过 ${SECTION_LIMIT} 字；大段日志、配置全文不放进正文，做成脚本或另一个条目，正文里写它的路径`

/**
 * Refuse a body (a script's notes) that doesn't fit the shape. With the body
 * it was edited from, only a new misfit counts (one already there may grow).
 */
export function checkShape(body, before = null) {
  const old = before === null ? [] : misfits(before)
  const worse = misfits(body).filter(item => !old.some(was => was.key === item.key))
  if (worse.length === 0) return
  throw invalidRequest(`${worse.map(item => item.say).join('；')}。${SHAPE}。按这个结构改好再保存（整篇重写用 body）`)
}

/** A description for the catalog: one sentence saying when the entry is used. */
export function checkDescription(value, { required }) {
  const text = String(value ?? '').trim()
  if (!text && required) throw invalidRequest('description 不能空：一句话说明这个条目什么时候用（如「订单服务压测的流程、判据和已知的坑」），它列在上下文的知识库目录里，读的人靠它决定要不要读')
  if (text.length > DESCRIPTION_LIMIT) throw invalidRequest(`description 是一句话，不超过 ${DESCRIPTION_LIMIT} 字（现在 ${text.length} 字）：细节写进正文的概要`)
}

/** Lines `from`–`to` of the code (1-based, from a "120-260" string), at most CODE_LIMIT characters from `from` on. */
export function codeLines(code, range) {
  const lines = String(code ?? '').replace(/\n$/, '').split('\n')
  const total = lines.length
  let from = 1
  let to = total
  if (range !== undefined && range !== null && String(range).trim()) {
    const match = /^\s*(\d+)\s*(?:[-–~]\s*(\d+)?)?\s*$/.exec(String(range))
    if (!match) throw invalidRequest(`lines 写成「起-止」，如 "1-200" 或 "201-"，「${range}」不是`)
    from = Math.max(1, Number(match[1]))
    to = match[2] ? Math.min(total, Number(match[2])) : (String(range).includes('-') || String(range).includes('–') || String(range).includes('~') ? total : from)
    if (from > total) throw invalidRequest(`脚本只有 ${total} 行`)
    if (to < from) throw invalidRequest(`lines 的止要不小于起：「${range}」`)
  }
  let size = 0
  let end = from - 1
  while (end < to && (end === from - 1 || size + lines[end].length + 1 <= CODE_LIMIT)) {
    size += lines[end].length + 1
    end += 1
  }
  return { text: lines.slice(from - 1, end).join('\n'), from, to: end, total }
}

/** Shared with the browser and the dependency-free team server. Positions are
 * in the original Markdown so selecting adjacent pieces preserves whitespace. */
const invalidRequest = message => Object.assign(new Error(message), { code: 'invalid-request' })
const SECTION_LIMIT = 3_000
export const CODE_LIMIT = 6_000

// ATX headings outside backtick and tilde fences. A skipped heading level
// still makes just one child, not a chain of empty intermediate headings.
function headings(body) {
  const marks = []
  const stack = [{ level: 0, number: '', name: '', children: 0 }]
  let fence = ''
  for (const { 0: line, index } of body.matchAll(/^.*$/gm)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = ''
      continue
    }
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) fence = marker[1]
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line)
    if (!heading) continue
    const level = heading[1].length
    const title = heading[2].replace(/[ \t]+#+[ \t]*$/, '').trim()
    if (!title) continue
    while (stack.at(-1).level >= level) stack.pop()
    const parent = stack.at(-1)
    const number = `${parent.number ? parent.number + '.' : ''}${++parent.children}`
    const name = parent.name ? `${parent.name} > ${title}` : title
    marks.push({ start: index, depth: stack.length - 1, number, name, title })
    stack.push({ level, number, name, children: 0 })
  }
  return marks
}

// Split long stretches of prose, not the document hierarchy. Prefer paragraph
// and line boundaries. Never split a surrogate pair or a personal marker.
function ranges(body, start, end) {
  const result = []
  while (end - start > SECTION_LIMIT) {
    const chunk = body.slice(start, start + SECTION_LIMIT)
    let length = chunk.lastIndexOf('\n\n') + 2
    if (length < SECTION_LIMIT / 2) length = chunk.lastIndexOf('\n') + 1
    if (length < SECTION_LIMIT / 2) length = SECTION_LIMIT
    if (/[\uD800-\uDBFF]/.test(chunk[length - 1])) length--
    const prefix = chunk.slice(0, length)
    const open = prefix.lastIndexOf('{')
    if (open > 0 && open > prefix.lastIndexOf('}') && /^\{\s*个人\s*:/.test(body.slice(start + open, start + open + 80))) length = open
    result.push([start, start + length])
    start += length
  }
  result.push([start, end])
  return result
}

/** Document order, one row per selectable part. A parent's own text ends
 * before its first child. The selector for a whole branch includes children. */
export function pieces(body) {
  const marks = headings(body)
  if (!marks.length || body.slice(0, marks[0].start).trim()) {
    const title = marks.length ? '前言' : '正文'
    marks.unshift({ start: 0, depth: 0, number: marks.length ? '0' : '1', name: title, title })
  } else marks[0].start = 0
  return marks.flatMap((mark, index) => {
    const parts = ranges(body, mark.start, marks[index + 1]?.start ?? body.length)
    return parts.map(([start, end], i) => {
      const suffix = parts.length > 1 ? `（第 ${i + 1}/${parts.length} 部分）` : ''
      return {
        start, end, depth: mark.depth, branch: mark.number, heading: mark.title, path: mark.name,
        number: parts.length > 1 ? `${mark.number}:${i + 1}` : mark.number,
        title: mark.title + suffix, name: mark.name + suffix, size: end - start, text: body.slice(start, end),
      }
    })
  })
}

const plain = value => value.replace(/^#+\s*/, '').replace(/\s+/g, '').toLowerCase()

export function pick(list, wanted) {
  const names = (Array.isArray(wanted) ? wanted : [wanted]).map(item => String(item ?? '').trim()).filter(Boolean)
  if (!names.length) throw invalidRequest('sections 写要读的节名、标题路径或序号，如 ["1.2", "网络 > 网卡"]')
  if (names.includes('全部')) return list
  const chosen = new Set()
  for (const name of names) {
    const key = plain(name)
    const parts = list.filter(item => item.number !== item.branch &&
      (item.number === name || plain(item.name) === key || plain(item.title) === key))
    if (parts.length === 1) {
      chosen.add(parts[0])
      continue
    }
    const matches = parts.length ? parts : list.filter(item => item.branch === name || plain(item.path) === key || plain(item.heading) === key)
    const branches = new Set(matches.map(item => item.branch))
    if (!branches.has(name) && branches.size !== 1) {
      const choices = matches.length ? matches : list
      throw invalidRequest(`${matches.length ? '同名章节' : '没有该章节'}「${name}」，请按序号选择：${choices.map(item => `${item.number} ${item.name}`).join('、')}`)
    }
    const branch = branches.has(name) ? name : matches[0].branch
    for (const item of list) {
      if (item.branch === branch || item.branch.startsWith(`${branch}.`)) chosen.add(item)
    }
  }
  return list.filter(item => chosen.has(item))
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

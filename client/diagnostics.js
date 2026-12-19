// Pure projections shared by the sidebar and the offline Markdown report.
export const count = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
export const units = '曲线不是窗口占用率。累计用量按助手消息统计，输入含缓存读写；来源是日志文本量（含替换快照），非当前上下文。重复按同类相同片段统计；重试指上次同对象调用失败。阶段按工具推断。— 表示未记录。'

export function knowledgeOverlap(sessions) {
  const entries = new Map()
  for (const session of sessions) {
    for (const call of session.calls ?? []) {
      if (!call.target?.startsWith('知识') || call.failed) continue
      if (!entries.has(call.target)) entries.set(call.target, new Map())
      const reads = entries.get(call.target)
      reads.set(session.label, (reads.get(session.label) ?? 0) + 1)
    }
  }
  const router = sessions.find(item => item.role === 'Router')?.label
  return [...entries].filter(([, reads]) => reads.has(router) && reads.size > 1).map(([name, reads]) => [
    name, reads.get(router), [...reads].filter(([key]) => key !== router).map(([label, n]) => `${label} × ${n}`).join('、'),
  ])
}

export function sessionTables(session) {
  const { calls, compressions, sources, points, usage } = session
  const tools = new Map()
  for (const call of calls) {
    if (!tools.has(call.name)) tools.set(call.name, { total: 0, failed: 0, retries: 0, chars: 0 })
    const row = tools.get(call.name)
    row.total++
    if (call.failed) row.failed++
    if (call.retry) row.retries++
    row.chars += call.chars
  }
  return [
    ['累计用量 · token', ['输入', '输出', '缓存读'], [[usage.input, usage.output, usage.cached].map(count)]],
    ['内容来源 · 字符', ['来源', '字符数', '其中重复'], [...sources].sort((a, b) => b.chars - a.chars).map(item => [item.name, count(item.chars), count(item.duplicateChars)])],
    ['压缩记录', ['序号 / 时间', '阶段', '被压缩 token', '摘要字符', '涉及序号'], compressions.map(item => [
      `#${item.seq} · ${time(item.at)}`, item.phase, count(item.tokens), count(item.chars), item.seqs.join('、'),
    ])],
    ['压缩涉及的内容 · 字符', ['压缩序号', '来源', '字符数'], compressions.flatMap(item => item.sources.map(source => [`#${item.seq}`, source.name, count(source.chars)]))],
    ['无摘要裁剪', ['序号 / 时间', '阶段', '被裁剪 token'], session.prunes.map(item => [`#${item.seq} · ${time(item.at)}`, item.phase, count(item.tokens)])],
    ['工具统计', ['工具', '次数', '失败', '重试', '字符'], [...tools].sort((a, b) => b[1].chars - a[1].chars).map(([name, row]) => [name, row.total, row.failed, row.retries, count(row.chars)])],
    ['调用明细', ['序号 / 时间', '阶段', '工具 / 对象', '字符', '耗时 ms', '标记'], calls.map(call => [
      `#${call.seq} · ${time(call.at)}`, call.phase, [call.name, call.target, call.part].filter(Boolean).join(' · '), count(call.chars), count(call.ms),
      [call.failed && '失败', call.retry && '重试', call.repeatOf != null && `重复 #${call.repeatOf}`, call.afterCompression && '压缩后'].filter(Boolean).join('、'),
    ])],
    ['请求输入', ['序号', '时间', '阶段', '输入 token', '窗口 token'], points.map(point => [`#${point.seq}`, time(point.at), point.phase, count(point.input), count(point.window)])],
  ]
}

export const overlapTitle = 'Router 与 Worker 共同读取的知识'
export const overlapColumns = ['对象', 'Router', 'Worker 读取次数']
export const repeatNote = '同一条目可能读了不同章节；重复读取也可能是复核，不代表浪费。'

function table(columns, rows) {
  const line = cells => `| ${cells.map(value => String(value ?? '').replace(/[\\|`<>\[\]!*_]/g, '\\$&').replace(/\s+/g, ' ')).join(' | ')} |`
  return rows.length ? [line(columns), line(columns.map(() => '---')), ...rows.map(line)].join('\n') : '暂无记录。'
}

export function diagnosticsMarkdown(report) {
  const lines = ['# 夜班诊断', `${time(report.generatedAt)} · 夜班 ${report.pluginVersion ?? '—'} · DSH ${report.hostVersion ?? '—'} · 作业 ${count(report.jobCount)} 项`, units,
    `## ${overlapTitle}`, repeatNote, table(overlapColumns, knowledgeOverlap(report.sessions))]
  for (const session of report.sessions) {
    lines.push(`## ${session.label}`)
    if (session.error) { lines.push(session.error); continue }
    lines.push(`模型：${session.models.join('、') || '—'}`)
    if (session.missing.length) lines.push(`数据限制：${session.missing.join('；')}`)
    for (const [title, columns, rows] of sessionTables(session)) lines.push(`### ${title}`, table(columns, rows))
  }
  return lines.join('\n\n') + '\n'
}

export function downloadDiagnostics(name, text, markdown = false) {
  const type = markdown ? 'text/markdown' : 'application/json'
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }))
  const link = document.createElement('a')
  link.href = url
  link.download = `夜班-${name}.${markdown ? 'md' : 'json'}`
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

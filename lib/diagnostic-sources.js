import { createHash } from 'node:crypto'

// Measure the text DSH recorded, not today's job or knowledge definition. Text sizes
// are UTF-16 lengths, not billed tokens. Fingerprints never leave this request.
export const fingerprint = text => createHash('sha256').update(text).digest('hex')

export function sourceMeter() {
  const totals = new Map()
  const seen = new Set()
  const byEvent = new Map()
  let current
  function begin(seq) { current = seq }
  function breakdown(seqs) {
    const counts = new Map()
    for (const seq of seqs) {
      for (const [name, chars] of byEvent.get(seq) ?? []) counts.set(name, (counts.get(name) ?? 0) + chars)
    }
    return [...counts].sort((a, b) => b[1] - a[1]).map(([name, chars]) => ({ name, chars }))
  }
  function add(name, text) {
    if (!text) return
    if (!totals.has(name)) totals.set(name, { name, chars: 0, duplicateChars: 0 })
    const row = totals.get(name)
    row.chars += text.length
    if (!byEvent.has(current)) byEvent.set(current, new Map())
    const parts = byEvent.get(current)
    parts.set(name, (parts.get(name) ?? 0) + text.length)
    const key = `${name}:${fingerprint(text)}`
    if (seen.has(key)) row.duplicateChars += text.length
    seen.add(key)
  }
  // Split at the labels emitted by jobLines/jobText. Keep unknown lines as
  // metadata rather than consulting a newer definition to explain an old run.
  function job(text) {
    let group = '作业标识与其他'
    for (const line of text.split(/(?<=\n)/)) {
      if (line.startsWith('  条件：') || line.startsWith('  没写的条件：')) group = '作业条件'
      else if (line.startsWith('  目标：')) {
        for (const part of line.split(/(已列出的行：.*?(?=；指标：))/g)) {
          add(part.startsWith('已列出的行：') ? '用例行' : '目标、指标与判据', part)
        }
        continue
      } else if (line.startsWith('  文档：')) {
        add('作业标识与其他', line)
        group = '作业独立文档'
        continue
      } else if (line.startsWith('  各目标怎么测')) group = '团队目标测法'
      else if (/^ {0,2}每次执行/.test(line)) group = '作业输入'
      else if (line.startsWith('更新记录（')) group = '作业更新记录'
      else if (/^(?:这个作业|共执行|还没有执行|  （这是|  迁移前)/.test(line)) group = '作业标识与其他'
      add(group === '作业独立文档' && line.trim() === '（空）' ? '作业标识与其他' : group, line)
    }
  }
  function message(text, fallback) {
    for (const part of text.split(/(?=【夜班·(?:常驻规定|知识库|脚本)】)/)) {
      const label = part.match(/^【夜班·(常驻规定|知识库|脚本)】/)?.[1]
      add(label === '常驻规定' ? label : label ? `${label}目录` : fallback, part)
    }
  }
  function result(name, text, failed) {
    if (failed) return add('失败返回', text)
    if (name === 'nightshift_job_read') return job(text)
    const source = {
      nightshift_knowledge_read: '知识库读取', nightshift_knowledge_search: '知识库检索',
      nightshift_status: '状态查询', nightshift_schedule: '排班返回', nightshift_report: '进度汇报',
      nightshift_plan: '计划与任务保存', nightshift_task_save: '计划与任务保存', nightshift_plan_done: '计划与任务保存',
    }[name]
    add(typeof source === 'string' ? source : name.startsWith('nightshift_') ? '其他夜班工具' : '其他工具返回', text)
  }
  return { begin, breakdown, add, message, result, rows: () => [...totals.values()].sort((a, b) => b.chars - a.chars) }
}

// Only allowlisted text is previewable. Never serialize a full event, headers,
// arbitrary command output, system instructions, reasoning blocks or rawOutput.
export function preview(text, personal) {
  let clean = text
  const values = personal.view([]).items.map(item => item.value).filter(Boolean).sort((a, b) => b.length - a.length)
  for (const value of values) {
    for (const variant of new Set([value, JSON.stringify(value).slice(1, -1)])) clean = clean.split(variant).join('•••')
  }
  clean = clean
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[私钥已隐藏]')
    .replace(/^.*(?:password|passwd|pwd\s*[:=]|authorization|cookie|api[_-]?key|access[_-]?key|secret|token\s*["']?\s*[:=]|bearer\s+|密码|口令|令牌|密钥|--?p\s+|sk-[\w-]{12,}|gh[pousr]_[\w-]+).*$/gim, '[敏感行已隐藏]')
    .replace(/\b(?:https?|ssh):\/\/[^\s<>"']+|\b(?:\d{1,3}\.){3}\d{1,3}\b|[\w.-]+@[\w.-]+|[a-z]:[\\/][^\s"']+|\/(?:home|Users|root)\/[^\s"']+/gi, '[地址已隐藏]')
  const limit = 48_000
  return { text: clean.slice(0, limit), truncated: clean.length > limit }
}

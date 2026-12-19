import { readDiagnosticEvents } from './diagnostic-events.js'
import { fingerprint, preview, sourceMeter } from './diagnostic-sources.js'
import { fail } from './model.js'

const textOf = blocks => Array.isArray(blocks)
  ? blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : typeof blocks === 'string' ? blocks : ''
const safeName = name => typeof name === 'string' && /^[\w.:-]{1,128}$/.test(name) ? name : '其他'
const numeric = value => Number.isFinite(value) && value >= 0 ? value : null
const jobRead = 'nightshift_job_read'
const knowledgeRead = 'nightshift_knowledge_read'
const planning = new Set(['nightshift_plan', 'nightshift_task_save', 'nightshift_plan_done', 'nightshift_schedule'])

function targets() {
  const keys = new Map()
  return (label, value) => {
    if (!value) return ''
    if (!keys.has(label)) keys.set(label, new Map())
    const entries = keys.get(label)
    const key = fingerprint(String(value))
    if (!entries.has(key)) entries.set(key, `${label} ${entries.size + 1}`)
    return entries.get(key)
  }
}

function describe(call, alias) {
  let args = call.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = null }
  }
  if (call.name === knowledgeRead) return {
    target: alias('知识', args?.entry),
    part: args?.code ? '脚本' : args?.sections ? alias('选节', JSON.stringify(args.sections)) : '默认',
  }
  if (call.name === 'nightshift_knowledge_search') return { target: alias('检索', args?.query) }
  return { target: alias('作业', args?.job) }
}

function analyze(events, index, alias, selected) {
  const meter = sourceMeter()
  const usage = { input: null, output: null, cached: null }
  const pending = new Map(), reads = new Map(), results = new Map(), models = new Set()
  const points = [], calls = [], compressions = [], prunes = [], evidence = [], missing = []
  let phase = index ? '执行' : '准备', window = null, detail = null, incomplete = 0
  const offer = (seq, kind, text) => {
    if (!text) return
    evidence.push({ seq, kind })
    if (selected === seq) detail = { seq, kind, text }
  }
  for (const { type, seq, time: at, data = {} } of events) {
    meter.begin(seq)
    const { message } = data
    if (type === 'request/context' || type === 'request/header') {
      const config = data.header?.config ?? data
      if (config.model) models.add(safeName(config.model))
      if (type === 'request/context') window = numeric(data.contextWindow)
      if (data.header?.tools?.length) meter.add('工具定义（日志快照）', JSON.stringify(data.header.tools))
    } else if (type === 'assistant/message') {
      const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = data.usage ?? {}
      // DSH normalizes uncached input, cache hits and writes into disjoint buckets.
      if ([inputTokens, cacheReadTokens, cacheWriteTokens].some(Number.isFinite)) {
        const input = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
        usage.input += input
        points.push({ seq, at, phase, input, window })
      } else incomplete++
      if (Number.isFinite(outputTokens)) usage.output += outputTokens
      if (Number.isFinite(cacheReadTokens)) usage.cached += cacheReadTokens
      meter.add('助手公开文字', textOf(message?.content))
    } else if (type === 'compaction/prune') {
      prunes.push({ seq, at, phase, tokens: numeric(data.shadowedTokenCount) })
    } else if (type === 'compaction/summary') {
      const text = textOf(data.summary)
      const seqs = (data.shadowedSeqs ?? []).filter(Number.isFinite)
      compressions.push({ seq, at, phase, tokens: numeric(data.shadowedTokenCount), chars: text.length, seqs, sources: meter.breakdown(seqs) })
      offer(seq, '压缩摘要', text)
    } else if (type === 'tool/call') {
      const name = safeName(data.name)
      const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
      pending.set(data.callId, { name, at, seq, ...describe(data, alias) })
      meter.add('工具参数', args)
      if (planning.has(name)) offer(seq, '计划工具输入', args)
    } else if (type === 'tool/result') {
      const id = message?.toolCallId
      const call = pending.get(id)
      pending.delete(id)
      const { name = '未知工具', target = '', part } = call ?? {}
      const text = textOf(message?.content)
      const failed = Boolean(data.error || message?.isError || /^失败（[^）]+）：/.test(text))
      const key = `${name}:${target}`
      const previous = target && reads.get(key)
      const signature = text && `${name}:${fingerprint(text)}`
      const repeatOf = signature ? results.get(signature) ?? null : null
      if (signature && repeatOf === null) results.set(signature, seq)
      if (!index && phase !== '执行' && planning.has(name)) phase = name === 'nightshift_schedule' ? '排班' : '写计划'
      calls.push({ seq, at, phase, name, target, part, chars: text.length, failed, repeatOf,
        callSeq: call?.seq ?? null, ms: numeric(at - call?.at), retry: Boolean(previous?.failed),
        afterCompression: Boolean(previous && previous.epoch !== compressions.length) })
      if (target) reads.set(key, { epoch: compressions.length, failed })
      meter.result(name, text, failed)
      if (name === jobRead || name === knowledgeRead) offer(seq, name === jobRead ? '作业读取' : '知识读取', text)
      if (!failed && !index) {
        if (name === 'nightshift_plan_done') phase = '待确认'
        if (name === 'nightshift_begin' || name === 'nightshift_dispatch') phase = '执行'
        if (name === 'nightshift_finish') phase = '收尾'
      }
    } else if (['system/message', 'developer/message', 'user/message'].includes(type)) {
      const text = textOf(type === 'user/message' ? data.content ?? message?.content : message?.content)
      const brief = type === 'user/message' && (index
        ? /(?:^|\n)你是夜班的 Worker，负责任务/.test(text)
        : text.startsWith('【夜班】夜航：'))
      const label = index ? 'Worker 任务说明' : '夜航开场作业单'
      if (brief) offer(seq, label, text)
      const fallback = { 'system/message': '系统提示', 'developer/message': '开发者消息', 'user/message': '用户消息与上下文注入' }
      meter.message(text, brief ? label : fallback[type])
    }
  }
  if (selected != null) return detail
  if (!points.length) missing.push('宿主未记录请求输入量')
  else if (incomplete) missing.push(`${incomplete} 条助手消息缺输入量，用量为部分统计`)
  if (pending.size) missing.push(`${pending.size} 次调用尚无返回，未计入明细`)
  if (calls.some(item => item.callSeq == null)) missing.push('部分结果缺少调用信息')
  if (!events.length) missing.push('没有可读取的会话事件')
  return { models: [...models], usage, points, calls, sources: meter.rows(), compressions, prunes, missing, evidence }
}

// The caller supplies only the local Router id and an ordinal. Never let a
// request choose an arbitrary session path, Worker id or event projection.
export async function diagnostics({ ctx, store, personal, pluginVersion }, body, withEvidence = false) {
  const id = body?.sessionId
  const record = typeof id === 'string' && store.peek(id)
  if (!id || record?.sessionId !== id || !(record.entered || record.plan || record.night)) throw fail('not-found', '请先选择夜班 Router 会话')
  const workers = Object.values(record.plan?.states ?? {}).map(item => item.worker?.sessionId).filter(Boolean)
  const ids = [id]
  const { index, seq } = body
  if (withEvidence && (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(seq))) throw fail('invalid-request', '请选择会话和证据序号')
  const sessions = [], alias = targets()
  let hostVersion = null
  for (const [position, sessionId] of ids.entries()) {
    if (withEvidence && position && index !== position) continue
    const session = { index: position, role: position ? 'Worker' : 'Router', label: position ? `Worker ${position}` : 'Router' }
    let result
    try {
      const { events, version } = await readDiagnosticEvents(ctx, sessionId, position ? id : undefined)
      hostVersion ??= version
      if (!position) {
        // Also recover replaced Workers and earlier runs in this same Router.
        const catalog = events.filter(event => event.type === 'subagent/catalog')
          .map(event => event.data?.childId).filter(child => /^nightshift-[\da-f-]{36}$/i.test(child))
        ids.push(...new Set([...catalog, ...workers]))
        if (withEvidence && index) continue
      }
      result = analyze(events, position, alias, withEvidence ? seq : null)
    } catch {
      if (withEvidence) throw fail('unavailable', '不能读取该会话的历史事件')
      session.error = '宿主未提供可读日志，或会话已不可用。'
    }
    if (withEvidence) {
      if (!result) throw fail('not-found', '找不到该条可预览证据，请刷新统计')
      return { seq, kind: result.kind, ...preview(result.text, personal) }
    }
    sessions.push({ ...session, ...result })
  }
  if (withEvidence) throw fail('not-found', '找不到对应 Worker，请刷新统计')
  const jobs = new Set(record.plan?.tasks.map(item => item.job?.id).filter(Boolean))
  return { pluginVersion, hostVersion, generatedAt: Date.now(), jobCount: record.night?.order?.length ?? record.night?.jobs?.length ?? (jobs.size || null), sessions }
}

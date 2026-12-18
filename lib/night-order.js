import { impactBaselineText, impactBrief, impactWarnings, missingImpactScope } from './impact.js'
import { fail } from './model.js'
import { parseScope, sameScope } from './scope.js'

export function analysisPrompt(list, prs) {
  return [
    '【夜班】按 PR 生成下一次夜航作业单。只分析，不写计划、不排班、不执行。',
    '用 nightshift_job_read 读名单里的作业，结合文档、知识库、服务依赖和分支判断影响。每晚必跑的一定选；有改动才跑的按目标、行判断。拿不准就跑。',
    '只用 nightshift_impact_done 提交整份名单的 decisions，每个作业一项 {job:作业id,run:是否跑,why:具体依据,prNumbers:关联的PR号数组}。只测部分才写 scope。无影响也要逐项说明，可以全部不跑。手动添加和去掉的作业由页面合并。提交成功即结束。',
    ...list.map(({ item, job }) => `- ${job.id} · ${item.mode === 'always' ? '每晚必跑' : '有改动才跑'} · ${job.name} · ${job.conditions.map(c => `${c.name}=${c.value}`).join('，')}`),
    ...impactBrief(list, prs),
  ].join('\n')
}

/** An explicit edit pins the job. Merely reordering it does not change its provenance. */
export function editOrder(before, jobs) {
  const previous = new Map((before?.jobs ?? []).map(item => [item.id, item]))
  const excluded = new Set(before?.excluded ?? before?.analysis?.excluded)
  for (const id of previous.keys()) if (!jobs.some(item => item.id === id)) excluded.add(id)
  for (const item of jobs) {
    excluded.delete(item.id)
    const old = previous.get(item.id)
    if (!old) continue
    const edited = !sameScope(old.scope, item.scope) || JSON.stringify(old.inputs) !== JSON.stringify(item.inputs)
    if (old.automatic && !edited) item.automatic = true
    if (old.pinnedScope || !sameScope(old.scope, item.scope)) item.pinnedScope = true
  }
  return [...excluded]
}

/** Validate against the exact evidence sent to this Router. Never trust a model-supplied job name, mode or baseline. */
export function mergeAnalysis({ at, list, prs }, input, before) {
  const rows = input?.decisions
  if (!Array.isArray(rows) || rows.length !== list.length) throw fail('invalid-request', `请对名单上的 ${list.length} 个作业各提交一次判断`)
  const byJob = new Map(rows.map(row => [row?.job, row]))
  const numbers = new Set(prs.list.map(pr => pr.number))
  const excluded = before?.excluded ?? before?.analysis?.excluded ?? []
  const recommendations = new Map()
  const decisions = list.map(entry => {
    const { job, item } = entry
    const row = byJob.get(job.id)
    const why = String(row?.why ?? '').trim().slice(0, 500)
    if (!why || typeof row?.run !== 'boolean') throw fail('invalid-request', `${job.id} 缺少 run 或 why`)
    const warnings = impactWarnings(entry, prs)
    if (!row.run && (item.mode === 'always' || warnings.length)) throw fail('invalid-request', `${job.id} 必须跑：${warnings.join('；') || '每晚必跑'}`)
    const scope = parseScope(row.scope, job)
    const missing = missingImpactScope(entry, prs, scope)
    if (missing.length) throw fail('invalid-request', `${job.id} 不应漏掉：${missing.join('、')}`)
    const prNumbers = [...new Set(row.prNumbers ?? [])]
    if (prNumbers.some(n => !numbers.has(n))) throw fail('invalid-request', `${job.id} 请引用本次查询中的 PR 号`)
    if (row.run && !excluded.includes(job.id)) recommendations.set(job.id, { id: job.id, inputs: item.inputs, scope, automatic: true })
    return { id: job.id, name: job.name, mode: item.mode, run: row.run, why, baseline: impactBaselineText(entry), prNumbers }
  })
  // Refresh existing recommendations in place. New ones precede the user's picks.
  const retained = []
  for (const old of before?.jobs ?? []) {
    const next = old.automatic ? recommendations.get(old.id) : old
    if (next) retained.push(next)
    recommendations.delete(old.id)
  }
  const jobs = [...recommendations.values(), ...retained]
  const summary = { since: prs.since, error: prs.error, warning: prs.warnings?.join('；') ?? '',
    list: prs.list.map(pr => ({ ...pr, files: pr.files.slice(0, 60) })) }
  return { jobs, analysis: { at, prs: summary, decisions, excluded } }
}

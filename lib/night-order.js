import { fail } from './model.js'
import { parseScope, sameScope } from './scope.js'

export function analysisPrompt(repos) {
  return [
    `【夜班】分析 vLLM（${repos[0]}）和 vLLM-Ascend（${repos[1]}）的代码改动对作业表的影响，给出本轮回归建议。只分析，不出计划、不排班、不执行。`,
    '用 nightshift_jobs 查看作业表，按需读取作业、知识库和各目标与行的历史实测版本。自行查阅 PR 和代码差异，结合分支与依赖确定测试范围。',
    '用 nightshift_impact_done 提交分析摘要和推荐项。缺失版本或网络故障本身不是改动影响的证据；若无法完成调查，提交 error，保留原作业单。',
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
  }
  return [...excluded]
}

/** Validate references, not the Router's judgement. Absence is not an explicit exclusion. */
export function mergeAnalysis({ at, repos }, input, before, jobsById, baseline) {
  const summary = typeof input?.summary === 'string' && input.summary.trim().slice(0, 4000)
  if (!summary || !Array.isArray(input.recommendations)) throw fail('invalid-request', '请提交 summary 和 recommendations；无需回归时提交空数组')
  const excluded = before?.excluded ?? before?.analysis?.excluded ?? []
  const recommendations = new Map()
  const seen = new Set()
  const decisions = input.recommendations.map(row => {
    const job = jobsById.get(row?.job)
    if (!job || seen.has(job.id)) throw fail('invalid-request', `作业不存在、已归档或重复：${row?.job}`)
    seen.add(job.id)
    const why = typeof row.why === 'string' && row.why.trim().slice(0, 1000)
    if (!why) throw fail('invalid-request', `${job.id} 缺少推荐依据`)
    const scope = parseScope(row.scope, job)
    if (row.prs !== undefined && !Array.isArray(row.prs)) throw fail('invalid-request', 'prs 应为数组')
    const prs = (row.prs ?? []).map(ref => {
      const repo = repos.find(name => name.toLowerCase() === String(ref?.repo).toLowerCase())
      if (!repo || !Number.isSafeInteger(ref.number) || ref.number < 1) throw fail('invalid-request', `${job.id} 请引用配置的仓库和正整数 PR 号`)
      return { repo, number: ref.number }
    })
    if (!excluded.includes(job.id)) recommendations.set(job.id, { id: job.id, scope, automatic: true })
    return { id: job.id, name: job.name, why, baseline: baseline(job), prs }
  })
  // Refresh existing recommendations in place. New ones precede the user's picks.
  const retained = []
  for (const old of before?.jobs ?? []) {
    const next = old.automatic ? recommendations.get(old.id) : old
    if (next) retained.push(next)
    recommendations.delete(old.id)
  }
  const jobs = [...recommendations.values(), ...retained]
  return { jobs, analysis: { at, summary, decisions, excluded } }
}

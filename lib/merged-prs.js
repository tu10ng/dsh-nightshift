import { github } from './pr-timeline.js'
import { validPair } from './pr-repositories.js'
import { parseImpactPrs } from './impact.js'

// A merge updates the PR. Walk closed PRs by update time, not creation
// time: an old PR may have merged today. Never infer coverage from a cap.
async function merged(repo, since, signal) {
  const rows = []
  const seen = new Set()
  for (let page = 1; page <= 10; page++) {
    const batch = await github(`${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`, signal)
    if (!Array.isArray(batch)) throw Error('PR 列表格式异常')
    let done = batch.length < 100
    for (const pr of batch) {
      const updated = Date.parse(pr.updated_at)
      if (!Number.isFinite(updated) || !Number.isSafeInteger(pr.number) || pr.number <= 0 || seen.has(pr.number)) throw Error('PR 列表不完整或分页期间发生变化')
      seen.add(pr.number)
      if (updated < since) done = true
      if (pr.merged_at === null) continue
      const time = Date.parse(pr.merged_at)
      if (!Number.isFinite(time) || time > updated) throw Error('PR 合入时间异常')
      if (time < since) continue
      if (!pr.base?.ref || !pr.merge_commit_sha) throw Error(`#${pr.number} 缺少目标分支或合入提交`)
      rows.push({ repo, number: pr.number, title: pr.title, author: pr.user?.login, base: pr.base.ref,
        url: `https://github.com/${repo}/pull/${pr.number}`, mergedAt: pr.merged_at, commit: pr.merge_commit_sha, files: [] })
    }
    if (done) return rows
  }
  throw Error('已查 1000 条关闭记录，仍未覆盖查询起点')
}

async function paths(pr, signal) {
  for (let page = 1; page <= 30; page++) {
    const files = await github(`${pr.repo}/pulls/${pr.number}/files?per_page=100&page=${page}`, signal)
    if (!Array.isArray(files) || files.some(file => !file?.filename)) throw Error('文件列表异常')
    for (const file of files) pr.files.push(file.filename)
    if (files.length < 100) return
  }
  pr.truncated = true // GitHub caps this endpoint at 3000 files.
}

export async function mergedPrs(repos, since, timeoutSeconds, { primaryOnly = false } = {}) {
  const source = { since, repos, command: '' }
  const signal = AbortSignal.timeout(timeoutSeconds * 1000)
  let context = ''
  try {
    if (!validPair(repos)) throw Error('需要两个不同的 GitHub 仓库')
    const rows = []
    for (const repo of primaryOnly ? repos.slice(0, 1) : repos) {
      context = repo
      rows.push(...await merged(repo, since, signal))
    }
    if (rows.length > 300) throw Error('双仓合计超过 300 个 PR，无法完整查询')
    // Cell history only displays PR metadata for the primary revision.
    if (primaryOnly) return { ...source, list: rows.map(pr => ({ ...pr, mergedAt: Date.parse(pr.mergedAt) })).sort((a, b) => b.mergedAt - a.mergedAt), error: '' }
    for (let i = 0; i < rows.length; i += 3) {
      const batch = rows.slice(i, i + 3)
      const results = await Promise.allSettled(batch.map(pr => paths(pr, signal)))
      const failed = results.findIndex(result => result.status === 'rejected')
      if (failed !== -1) {
        context = `${batch[failed].repo}#${batch[failed].number}`
        throw results[failed].reason
      }
    }
    return { ...source, ...parseImpactPrs(JSON.stringify(rows), since), error: '' }
  } catch (cause) {
    return { ...source, list: [], error: `${context} ${signal.aborted ? '查询超时' : cause.message}`.trim() }
  }
}

import { get } from 'node:https'
import { getCACertificates } from 'node:tls'
import { Readable } from 'node:stream'
import { fail } from './model.js'
import { validRepo } from './pr-repositories.js'
const isCommit = value => typeof value === 'string' && /^[0-9a-f]{7,40}$/i.test(value)
const MAX_COMMITS = 100
const MAX_LOOKUPS = 3
const cache = new Map()
const pending = new Map()
let retryAt = 0

// Some enterprise proxies use a CA trusted by the OS but not bundled with
// Node. Keep verification on and scope system trust to GitHub, not the host.
let systemTrust = false
let authorities
async function publicRequest(url, signal) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-nightshift' }
  if (!systemTrust) {
    try { return await fetch(url, { signal, redirect: 'error', credentials: 'omit', headers }) }
    catch (error) {
      if (!['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(error.cause?.code)) throw error
    }
  }
  authorities ??= [...getCACertificates('default'), ...getCACertificates('system')]
  return new Promise((resolve, reject) => {
    get(url, { headers, signal, ca: authorities }, res => {
      systemTrust = true
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers }))
    }).on('error', reject)
  })
}

export async function github(path, signal) {
  if (Date.now() < retryAt) throw fail('unavailable', 'GitHub 请求已限流，请稍后再试')
  const response = await publicRequest(`https://api.github.com/repos/${path}`, signal)
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0'
  if (exhausted || response.status === 429 || response.status === 403) {
    const reset = exhausted ? Number(response.headers.get('x-ratelimit-reset')) * 1000 : 0
    const delay = Number(response.headers.get('retry-after')) * 1000 || 60_000
    retryAt = Math.max(retryAt, reset, Date.now() + delay)
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw fail('unavailable', `GitHub 查询失败（${response.status}）`)
  }
  return response.json()
}

function commitRow(repo, item) {
  const commit = item?.sha
  if (!isCommit(commit)) throw fail('unavailable', 'GitHub 未返回提交号')
  const title = String(item.commit?.message ?? '').split(/\r?\n/, 1)[0].slice(0, 300)
  return { commit, number: null, title, url: `https://github.com/${repo}/commit/${commit}` }
}

async function query(repo, from, to) {
  const signal = AbortSignal.timeout(12_000)
  let commits, truncated = false
  if (from === undefined) {
    commits = [commitRow(repo, await github(`${repo}/commits/${to}`, signal))]
  } else {
    // Unpaginated compare ends at the head even when GitHub caps the list.
    // A rollback is comparable in reverse; divergent histories are not a range.
    let result = await github(`${repo}/compare/${from}...${to}`, signal)
    if (result.status === 'behind') {
      result = await github(`${repo}/compare/${to}...${from}`, signal)
      to = from
    }
    if (result.status === 'identical') return { commits: [], truncated: false }
    if (result.status !== 'ahead' || !result.commits?.at(-1)?.sha?.startsWith(to)) {
      throw fail('unavailable', '无法确定两个提交之间的线性区间')
    }
    const between = result.commits.slice(0, -1).reverse()
    commits = between.slice(0, MAX_COMMITS).map(item => commitRow(repo, item))
    truncated = result.total_commits > commits.length + 1 || between.length > MAX_COMMITS
  }

  // PR metadata is optional. Keep the commit on ambiguous associations or
  // failure, and don't spend an entire anonymous quota on a long interval.
  for (const row of commits.slice(0, MAX_LOOKUPS)) {
    try {
      const pulls = await github(`${repo}/commits/${row.commit}/pulls`, signal)
      const pr = pulls.length === 1 ? pulls[0] : pulls.find(item => item.merge_commit_sha === row.commit)
      if (Number.isSafeInteger(pr?.number) && pr.number > 0) {
        row.number = pr.number
        row.title = pr.title || row.title
        row.url = `https://github.com/${repo}/pull/${pr.number}`
      }
    } catch { break }
  }
  return { commits, truncated }
}

export async function prTimeline(body) {
  const { repo, from, to } = body ?? {}
  if (!validRepo(repo) || !isCommit(to) || (from !== undefined && !isCommit(from))) {
    throw fail('invalid-request', '需要 GitHub 仓库 owner/name 和 7 至 40 位十六进制提交号')
  }
  const key = `${repo}:${from ?? ''}:${to}`.toLowerCase()
  const hit = cache.get(key)
  if (hit?.expires > Date.now()) return hit.data
  if (pending.has(key)) return pending.get(key)
  if (pending.size >= 4) throw fail('unavailable', '正在查询其他提交，请稍后重试')
  const request = query(repo, from?.toLowerCase(), to.toLowerCase()).then(data => {
    if (cache.size >= 128) cache.delete(cache.keys().next().value)
    cache.set(key, { data, expires: Date.now() + 10 * 60_000 })
    return data
  }).catch(error => {
    if (error?.code === 'unavailable') throw error
    throw fail('unavailable', 'GitHub 查询超时或不可用')
  }).finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}

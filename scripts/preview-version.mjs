import { execFileSync } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { isPreview, newer, validVersion } from '../release/verify.mjs'

export function previewVersion(tags, runNumber) {
  let stable = null
  for (const tag of tags) {
    if (!tag.startsWith('v')) continue
    const version = tag.slice(1)
    if (!validVersion(version) || isPreview(version)) continue
    if (!stable || newer(version, stable)) stable = version
  }
  if (!stable) throw new Error('找不到正式版本标签')
  const [major, minor, patch] = stable.split('.')
  const prefix = `${major}.${minor}.${Number(patch) + 1}-preview.`
  let sequence = Number(runNumber)
  for (const tag of tags) {
    if (tag.startsWith(`v${prefix}`) && isPreview(tag.slice(1))) sequence = Math.max(sequence, Number(tag.slice(prefix.length + 1)) + 1)
  }
  const version = `${prefix}${sequence}`
  if (!isPreview(version)) throw new Error('自动预览版本号超出范围')
  return version
}

// Reserve a tag atomically: neither concurrent runs nor reruns may replace an existing tag.
export function reservePreview(listTags, createTag, runNumber, isHead) {
  let collision
  for (let attempt = 0; attempt < 5; attempt++) {
    const tag = `v${previewVersion(listTags(), runNumber)}`
    // Check after listing, including retries: never number a stale build above a newer one.
    if (!isHead()) return null
    try {
      createTag(tag)
      return tag
    } catch (error) {
      if (!listTags().includes(tag)) throw error
      collision = error
    }
  }
  throw collision
}

if (import.meta.main) {
  const { GITHUB_REF, GITHUB_RUN_NUMBER, GITHUB_SHA, GITHUB_OUTPUT } = process.env
  if (GITHUB_REF !== 'refs/heads/main') throw new Error('仅 main 可自动创建预览标签')
  const gh = (...args) => execFileSync('gh', ['api', ...args], { encoding: 'utf8' })
  const tag = reservePreview(
    () => gh('--paginate', 'repos/{owner}/{repo}/tags?per_page=100', '--jq', '.[].name').trim().split(/\r?\n/),
    name => gh('repos/{owner}/{repo}/git/refs', '-f', `ref=refs/tags/${name}`, '-f', `sha=${GITHUB_SHA}`),
    GITHUB_RUN_NUMBER,
    () => gh('repos/{owner}/{repo}/git/ref/heads/main', '--jq', '.object.sha').trim() === GITHUB_SHA,
  )
  if (tag) await appendFile(GITHUB_OUTPUT, `tag=${tag}\n`)
  else console.log('main 已前进，跳过旧提交的自动预览')
}

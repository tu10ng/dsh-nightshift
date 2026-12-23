import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createDownloader, latestPreview } from '../manager/github.mjs'
import { channel, isPreview, newer, validVersion } from '../release/verify.mjs'

import { previewVersion, reservePreview } from './preview-version.mjs'

const tags = ['v0.9.8', 'v0.10.3', 'v0.10.4-preview.4', 'v99.0.0-preview.99', 'v1.0.0-rc.1']
assert.equal(previewVersion(tags, '20'), '0.10.4-preview.20')
assert.equal(previewVersion(tags, '4'), '0.10.4-preview.5')
assert.throws(() => previewVersion(['v0.9.0-preview.2'], '1'), /正式版本/)
let conflict = true
const reserve = () => reservePreview(() => tags, tag => {
  assert.ok(!tags.includes(tag))
  tags.push(tag)
  if (conflict) { conflict = false; throw new Error('Reference already exists') }
}, '20', () => true)
assert.equal(reserve(), 'v0.10.4-preview.21')
assert.equal(reserve(), 'v0.10.4-preview.22')
assert.throws(() => reservePreview(() => tags, () => { throw new Error('403') }, '25', () => true), /403/)
assert.equal(reservePreview(() => tags, () => assert.fail('stale main'), '30', () => false), null)

const preview = '0.8.0-preview.10'
assert.ok(validVersion(preview) && isPreview(preview))
for (const invalid of ['0.8.0-preview.01', '0.8.0-preview.-1', '0.8.0-rc.1', 'v0.8.0', '0.8.0-preview.1+build']) assert.ok(!validVersion(invalid))
assert.ok(newer('0.8.0', preview) && newer(preview, '0.8.0-preview.2') && newer(preview, '0.7.99'))
assert.ok(!newer(preview, preview) && !newer(preview, '0.8.0'))
const api = `https://api.github.com/repos/${channel}/releases?per_page=100&page=`
const item = version => ({ tag_name: `v${version}`, draft: false, prerelease: true })
const releases = [item('0.8.0-preview.2'), item(preview), item('0.9.0'), item('0.9.0-rc.9'),
  { ...item('0.9.0-preview.1'), draft: true }, { ...item('0.9.0-preview.2'), prerelease: false }]
let pages = 0
assert.equal(await latestPreview(async url => {
  assert.equal(url, `${api}${++pages}`)
  return JSON.stringify(pages === 1 ? Array(100).fill(releases[0]) : releases)
}), preview)
assert.equal(pages, 2)
assert.equal(await latestPreview(async () => '[]'), null)

const base = `https://github.com/${channel}/releases`
const latest = `${base}/latest/download/release.json`
const tagged = `${base}/download/v0.7.2/manager.gz`
const original = { spawn: childProcess.spawn, fetch, setTimeout, proxy: process.env.HTTPS_PROXY }
const logs = [], calls = [], requests = []
const downloader = createDownloader(message => logs.push(message))
const { fetchAsset } = downloader
const proxy = 'http://test-user:proxy-secret@127.0.0.1:3199'
let mode = 'ok'
try {
  process.env.HTTPS_PROXY = proxy
  childProcess.spawn = (command, args, options) => {
    assert.equal(command, 'gh')
    assert.equal(options.env.HTTPS_PROXY, proxy)
    assert.equal(options.env.GH_PROMPT_DISABLED, '1')
    assert.equal(options.stdio[0], 'ignore')
    calls.push(args)
    if (mode === 'absent') return original.spawn('nightshift-missing-command-test', [], options)
    const programs = {
      ok: 'process.stdout.write(Buffer.from([0, 27, 128, 255]))',
      list: `process.stdout.write(${JSON.stringify(JSON.stringify(releases))})`,
      hang: 'setInterval(()=>{},10000)',
      auth: 'console.error(process.env.HTTPS_PROXY, "HTTP 407", "SECRET_TOKEN"); process.exitCode=1',
      fail: 'console.error(process.env.HTTPS_PROXY, "SECRET_TOKEN"); process.exitCode=1',
    }
    const child = original.spawn(process.execPath, ['-e', programs[mode]], options)
    if (mode === 'fail') mode = 'ok'
    return child
  }
  globalThis.fetch = async (url, options) => {
    requests.push([url, options.redirect])
    return new Response(url === `${api}1` ? JSON.stringify(releases) : 'fallback')
  }
  assert.deepEqual(await fetchAsset(latest, 4, true), Buffer.from([0, 27, 128, 255]))
  assert.deepEqual(calls[0], ['release', 'download', '--repo', `github.com/${channel}`, '--pattern', 'release.json', '--output', '-'])
  await fetchAsset(tagged, 4, true)
  assert.deepEqual(calls[1], ['release', 'download', 'v0.7.2', '--repo', `github.com/${channel}`, '--pattern', 'manager.gz', '--output', '-'])
  assert.match(downloader.method(), /gh/)
  for (const url of [latest + '?a', tagged + '/invalid', tagged.replace('v0.7.2', 'v1;exec'), tagged.replace(channel, 'other/repo')]) {
    await assert.rejects(fetchAsset(url, 4, true), /不支持/)
  }
  assert.equal(calls.length, 2)
  await assert.rejects(fetchAsset(tagged, 3, true), /大小限制/)
  mode = 'auth'
  await assert.rejects(fetchAsset(latest, 4, true), error => /认证失败/.test(error.message) && !/proxy-secret|SECRET_TOKEN/.test(error.message))
  mode = 'fail'
  await fetchAsset(latest, 4, true)
  assert.equal(calls.length, 6)
  assert.doesNotMatch(logs.join(' '), /proxy-secret|SECRET_TOKEN/)
  assert.match(logs.join(' '), /重试/)
  mode = 'hang'
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (mode === 'hang' && ms === 60_000) { mode = 'ok'; return original.setTimeout(fn, 20, ...args) }
    return original.setTimeout(fn, ms, ...args)
  }
  await fetchAsset(latest, 4, true)
  assert.match(logs.join(' '), /超时/)
  globalThis.setTimeout = original.setTimeout
  assert.equal(requests.length, 0)
  const previewBase = `${base}/download/v${preview}`
  await fetchAsset(`${previewBase}/release.json`, 4, true)
  assert.deepEqual(calls.at(-1), ['release', 'download', `v${preview}`, '--repo', `github.com/${channel}`, '--pattern', 'release.json', '--output', '-'])
  await fetchAsset(`${previewBase}/runtime.gz`, 4, true)
  for (const url of [`${api}1&other=1`, `${previewBase}/manager.gz`, `${previewBase}/plugin.tgz`, `${previewBase}/server.mjs`]) {
    await assert.rejects(fetchAsset(url, 4, true), /不支持/)
  }
  mode = 'list'
  assert.equal(await latestPreview(fetchAsset), preview)
  assert.deepEqual(calls.at(-1), ['api', '--hostname', 'github.com', `/repos/${channel}/releases?per_page=100&page=1`])
  mode = 'absent'
  assert.equal(String(await fetchAsset(latest, 16, true)), 'fallback')
  assert.match(downloader.method(), /fetch/)
  const local = 'http://127.0.0.1:3191/updates/runtime.gz'
  await fetchAsset(local, 16)
  assert.equal(await latestPreview(fetchAsset), preview)
  assert.deepEqual(requests, [[latest, 'follow'], [local, 'error'], [`${api}1`, 'follow']])
  console.log('GitHub transport passed: preview discovery, argv, proxy, binary, limits, timeout, retry, redaction, fallback, intranet isolation')
} finally {
  childProcess.spawn = original.spawn
  globalThis.fetch = original.fetch
  globalThis.setTimeout = original.setTimeout
  if (original.proxy === undefined) delete process.env.HTTPS_PROXY
  else process.env.HTTPS_PROXY = original.proxy
}

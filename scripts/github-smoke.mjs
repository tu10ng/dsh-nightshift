import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createDownloader } from '../manager/github.mjs'
import { channel } from '../release/verify.mjs'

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
    return new Response('fallback')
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
  mode = 'absent'
  assert.equal(String(await fetchAsset(latest, 16, true)), 'fallback')
  assert.match(downloader.method(), /fetch/)
  const local = 'http://127.0.0.1:3191/updates/runtime.gz'
  await fetchAsset(local, 16)
  assert.deepEqual(requests, [[latest, 'follow'], [local, 'error']])
  console.log('GitHub transport passed: argv, proxy, binary, limits, timeout, retry, redaction, fallback, intranet isolation')
} finally {
  childProcess.spawn = original.spawn
  globalThis.fetch = original.fetch
  globalThis.setTimeout = original.setTimeout
  if (original.proxy === undefined) delete process.env.HTTPS_PROXY
  else process.env.HTTPS_PROXY = original.proxy
}

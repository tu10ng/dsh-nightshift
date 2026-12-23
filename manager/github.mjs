import childProcess from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { assets, channel, download, isPreview, newer, validVersion } from '../release/verify.mjs'

const releases = `https://api.github.com/repos/${channel}/releases?per_page=100&page=`
export async function latestPreview(fetchAsset) {
  let latest = null
  for (let page = 1; ; page++) {
    const list = JSON.parse(await fetchAsset(`${releases}${page}`, 8 * 1024 * 1024, true))
    if (!Array.isArray(list)) throw new Error('GitHub 发布列表无效')
    for (const item of list) {
      if (item?.draft !== false || item.prerelease !== true || typeof item.tag_name !== 'string' || !item.tag_name.startsWith('v')) continue
      const version = item.tag_name.slice(1)
      if (isPreview(version) && (!latest || newer(version, latest))) latest = version
    }
    if (list.length < 100) return latest
  }
}

const base = `https://github.com/${channel}/releases/`
const cli = 'GitHub CLI (gh)'
const native = 'HTTPS (fetch)'

function assetSpec(url) {
  if (url === `${base}latest/download/release.json`) return { name: 'release.json', tag: [] }
  if (url.startsWith(releases) && /^[1-9]\d*$/.test(url.slice(releases.length))) {
    return { name: '发布列表', api: url.slice('https://api.github.com'.length) }
  }
  if (url.startsWith(`${base}download/v`)) {
    const parts = url.slice(`${base}download/v`.length).split('/')
    const allowed = isPreview(parts[0]) ? ['release.json', 'runtime.gz'] : [...assets, 'manager.gz']
    if (parts.length === 2 && validVersion(parts[0]) && allowed.includes(parts[1])) {
      return { name: parts[1], tag: [`v${parts[0]}`] }
    }
  }
  throw new Error('不支持的 GitHub 发布地址')
}

// Never forward arbitrary gh diagnostics to the management page: they may
// contain signed URLs, proxy credentials, tokens or terminal control codes.
function explain(stderr, exit) {
  if (/407|proxy authentication/i.test(stderr)) return '代理认证失败，检查代理凭据'
  if (/401|not logged|gh auth login|GH_TOKEN|bad credentials/i.test(stderr) || exit === 4) return 'GitHub 登录失败，请在服务账号下运行 gh auth status'
  if (/403|429|rate limit/i.test(stderr)) return '访问受限或超出 GitHub 请求额度'
  if (/404|release not found|no assets|no matches/i.test(stderr)) return '未找到发布版本或附件'
  if (/certificate|x509|schannel|tls/i.test(stderr)) return 'TLS 连接或证书验证失败'
  if (/proxy|dial tcp|timeout|no such host|connection/i.test(stderr)) return '连接失败，请检查网络和代理设置'
  return `下载失败（退出码 ${exit ?? '未知'}）`
}

function viaCli({ name, tag, api }, max) {
  return new Promise((resolve, reject) => {
    const args = api ? ['api', '--hostname', 'github.com', api]
      : ['release', 'download', ...tag, '--repo', `github.com/${channel}`, '--pattern', name, '--output', '-']
    const child = childProcess.spawn('gh', args, {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' },
    })
    const chunks = []
    let size = 0, stderr = '', error
    function stop(reason) {
      if (error) return
      error = reason
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const timeout = name === 'release.json' ? 60_000 : 180_000
    const timer = setTimeout(() => stop(new Error('下载超时')), timeout)
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > max) return stop(new Error('下载超过大小限制'))
      chunks.push(chunk)
    })
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk.toString('utf8', 0, 4096 - stderr.length) })
    child.stdout.on('error', () => stop(new Error('读取下载内容失败')))
    child.stderr.on('error', () => stop(new Error('读取下载状态失败')))
    child.on('error', e => { error ??= e })
    child.once('close', code => {
      clearTimeout(timer)
      if (error) reject(error)
      else if (code !== 0) reject(new Error(explain(stderr, code)))
      else resolve(Buffer.concat(chunks, size))
    })
  })
}

export function createDownloader(log = () => {}) {
  let method = '尚未检查'
  function using(value) {
    if (method !== value) log(`GitHub 下载方式：${value}`)
    method = value
  }
  async function fetchAsset(url, max = 32 * 1024 * 1024, github = false) {
    if (!github) return download(url, max)
    const spec = assetSpec(url)
    let useCli = true
    for (let attempt = 1; ; attempt++) {
      try {
        if (useCli) {
          using(cli)
          try { return await viaCli(spec, max) } catch (error) {
            if (error.code !== 'ENOENT') throw error
            useCli = false
            log('未找到 gh，改用 HTTPS 下载')
          }
        }
        using(native)
        return await download(url, max, true)
      } catch (error) {
        let reason = error.message
        if (useCli && error.code) reason = `无法启动 gh（${error.code}）`
        if (!useCli && !/^下载(失败 HTTP \d{3}|超过大小限制)$/.test(reason)) {
          reason = error.name === 'TimeoutError' ? '下载超时' : '连接失败，请检查网络和代理设置'
        }
        const message = `${method} · ${spec.name}：${reason}`
        if (attempt === 3 || /大小限制|登录失败|认证失败|未找到发布|访问受限|无法启动/.test(reason)) throw new Error(message)
        log(`${message}，准备第 ${attempt} 次重试`)
        await delay(attempt * 1000)
      }
    }
  }
  return { fetchAsset, method: () => method }
}

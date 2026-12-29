import { randomUUID } from 'node:crypto'
import { chmod, lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renameRetry, writeAtomic } from '../lib/atomic.js'
import { fail } from '../lib/model.js'
import { customVersion } from './custom.js'

const id = 'server.collector'
const limit = 256 * 1024
const defaults = { command: '', intervalSeconds: 30, timeoutSeconds: 20, error: '' }
const template = `// 团队采集脚本（Node.js CommonJS）。请替换为真实查询，不要写入凭证。
// 每台机器返回 {name, cards: [{label, free, owner, note}]}，查询失败返回 {name, error: true}。
// 未实现时不发布空现场，也不要把查询失败当作空闲。
const rows = []
console.log(JSON.stringify(rows))
`
const instructions = '完整 UTF-8 源码，最多 256 KiB，不写凭证。标准输出末行 JSON 数组 [{name,cards:[{label,free,owner,note}]}]，最多 100 台、每台 1–64 张卡。free 必须为布尔值，忙卡可用 owner 标明采集识别的使用者（最多 60 字），note 最多 300 字。失败节点返回 {name,error:true}。至少一台成功。只做只读查询，保存会在 Server 真实试跑并发布，先取得用户对具体改动的确认。'

// Legacy commands keep working verbatim. Only a direct interpreter + exact
// script pair can be staged safely without parsing or rewriting shell syntax.
function interpreter(command, script) {
  const match = /^(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))$/.exec(command.trim())
  if (!match || (match[3] ?? match[4]) !== script) return
  const file = match[1] ?? match[2]
  if (/^(node|python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(path.basename(file))) return file
}

async function source(script) {
  const info = await lstat(script).catch(() => null)
  if (!info?.isFile() || info.size > limit) throw fail('invalid-request', '需要现有的普通采集脚本，最大 256 KiB')
  const bytes = await readFile(script)
  const content = bytes.toString('utf8')
  if (!Buffer.from(content).equals(bytes) || content.includes('\0')) throw fail('invalid-request', '脚本必须是 UTF-8 文本')
  return { content, mode: info.mode & 0o777 }
}

export async function localSettings(dir) {
  try {
    const config = path.join(dir, 'collector.json')
    const raw = await readFile(config, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    let settings
    if (raw === null) {
      const script = path.join(dir, 'team-collector.cjs')
      // Never adopt a same-named local file left by an older deployment.
      const marker = path.join(dir, '.team-collector-managed')
      try { await lstat(script) } catch (error) {
        if (error.code !== 'ENOENT') throw error
        await writeFile(script, template, { flag: 'wx', mode: 0o600 })
        await writeAtomic(marker, 'node-commonjs-v1')
      }
      if (await readFile(marker, 'utf8').catch(() => '') !== 'node-commonjs-v1') {
        return { ...defaults, error: '同名本机脚本未纳入团队管理，未读取或运行' }
      }
      settings = { ...defaults, managed: true, script, executable: process.execPath }
    } else {
      const { command, intervalSeconds = 30, timeoutSeconds = 20, teamScript } = JSON.parse(raw.replace(/^\uFEFF/, ''))
      if (typeof command !== 'string' || !command.trim() || command.includes('\0') ||
        !Number.isInteger(intervalSeconds) || intervalSeconds < 5 || intervalSeconds > 86400 ||
        !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) throw new Error()
      settings = { command, intervalSeconds, timeoutSeconds, error: '' }
      if (typeof teamScript !== 'string' || !path.isAbsolute(teamScript)) return { ...settings, reason: '旧部署使用本机命令，未通过 teamScript 开放脚本；保留本机采集' }
      const executable = interpreter(command, teamScript)
      if (!executable) return { ...settings, reason: '本机命令不是直接运行 teamScript 的 Node 或 Python 命令，保留本机采集' }
      Object.assign(settings, { script: teamScript, executable })
    }
    try {
      const entry = await source(settings.script)
      if (settings.managed && entry.content !== template) settings.command = process.execPath
      const revision = [settings.script, settings.managed ? 'managed' : settings.command, settings.intervalSeconds, settings.timeoutSeconds]
      const target = { ...entry, revision }
      return { ...settings, target, scriptVersion: customVersion(id, target) }
    } catch (error) {
      const reason = error.code === 'invalid-request' ? error.message : '无法读取采集脚本'
      return { ...settings, executable: undefined, reason, error: settings.managed ? reason : '' }
    }
  } catch { return { ...defaults, error: '本机采集配置读取失败，请检查 collector.json' } }
}

export function collectorScripts({ dir }, collector) {
  const backup = path.join(dir, 'collector-previous.json')
  async function open(previous) {
    const settings = await localSettings(dir)
    const { target, script, scriptVersion, managed } = settings
    if (!target) throw fail('forbidden', settings.reason || settings.error)
    if (previous) {
      const saved = await readFile(backup, 'utf8').then(JSON.parse).catch(() => null)
      if (!saved || saved.forVersion !== scriptVersion || typeof saved.content !== 'string') throw fail('not-found', '没有可恢复的上一版')
      return { revision: scriptVersion, content: saved.content }
    }
    return {
      ...target, instructions: (managed ? 'Server 内置 Node.js CommonJS，使用 require，工作目录为服务启动目录。' : '保留原语言和入口。') + instructions,
      async save(text) {
        if (!text.trim() || text.includes('\0') || !text.isWellFormed() || Buffer.byteLength(text) > limit) throw fail('invalid-request', '请提供非空 UTF-8 脚本，最大 256 KiB')
        const temp = path.join(path.dirname(script), `.collector-${randomUUID()}${path.extname(script)}`)
        await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
        try {
          await chmod(temp, target.mode)
          const version = customVersion(id, { revision: target.revision, content: text })
          await collector.publish({ ...settings, script: temp }, async () => {
            if ((await localSettings(dir)).scriptVersion !== scriptVersion || (await source(temp)).content !== text) throw fail('conflict', '采集配置或脚本已变更，请重新读取')
            if (text !== target.content) {
              const prior = settings.command && await readFile(backup, 'utf8').catch(error => {
                if (error.code !== 'ENOENT') throw error
              })
              if (settings.command) await writeAtomic(backup, JSON.stringify({ forVersion: version, content: target.content }))
              try { await renameRetry(temp, script) } catch (error) {
                if (prior) await writeAtomic(backup, prior)
                throw error
              }
            }
            return { ...settings, command: settings.command || process.execPath, scriptVersion: version, target: { ...target, content: text } }
          })
          return { version, message: `已试跑并发布，采集结果版本 ${version}。请用 server_status 核对现场。` }
        } finally { await unlink(temp).catch(() => {}) }
      },
    }
  }
  const item = (previous, metadata) => ({ ...metadata, type: 'script', readOnly: previous, open: () => open(previous),
    async status() {
      try { await open(previous); return '' } catch (error) { return ['forbidden', 'not-found'].includes(error.code) ? error.message : '无法读取采集脚本' }
    },
  })
  return [
    item(false, { id, title: '服务器环境采集脚本', description: '团队共同维护，保存时真实试跑，通过后发布' }),
    item(true, { id: `${id}.previous`, title: '上一版采集脚本', description: '只读；恢复时将其内容保存到当前脚本', instructions: '只读。先重读 server.collector，确认后以当前版本保存这份内容，仍须通过验证。' }),
  ]
}

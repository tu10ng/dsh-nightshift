import { randomUUID } from 'node:crypto'
import { chmod, lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { renameRetry } from '../lib/atomic.js'
import path from 'node:path'
import { fail } from '../lib/model.js'

const limit = 256 * 1024
const denied = () => fail('forbidden', '未开启团队维护，请在 Server 本机采集配置中指定 teamScript 绝对路径')

// The operator selects one existing script. Never infer paths from shell commands.
export function collectorScript({ dir }) {
  return {
    id: 'server.collector', title: '服务器环境采集脚本', type: 'script', description: '团队共同维护；修改后由 Server 定时执行',
    instructions: '完整 UTF-8 源码，最多 256 KiB，保留原语言和入口，不写凭证。标准输出末行 JSON 数组 [{name,cards:[{label,free,note}]}]，最多 100 台、每台 1–64 张卡。free 必须为布尔值，note 最多 300 字，失败节点返回 {name,error:true}。不改变本机命令。保存即发布，须先取得用户对具体改动的确认。',
    saved: '脚本已保存，下一轮采集使用。仅检查文本格式，未试跑，请核对后续现场。',
    async open() {
      let settings
      try {
        settings = JSON.parse((await readFile(path.join(dir, 'collector.json'), 'utf8')).replace(/^\uFEFF/, ''))
      } catch { throw denied() }
      // A previously restricted remote.script must not silently become team-wide.
      const script = settings?.teamScript
      if (typeof script !== 'string' || !path.isAbsolute(script)) throw denied()
      const info = await lstat(script).catch(() => null)
      if (!info?.isFile() || info.size > limit) throw fail('invalid-request', '需指定现有的普通脚本文件，最大 256 KiB')
      const bytes = await readFile(script)
      const content = bytes.toString('utf8')
      if (!Buffer.from(content).equals(bytes) || content.includes('\0')) throw fail('invalid-request', '脚本必须是 UTF-8 文本')
      return {
        revision: [script, settings.command], content,
        async save(text) {
          if (!text.trim() || text.includes('\0') || !text.isWellFormed() || Buffer.byteLength(text) > limit) {
            throw fail('invalid-request', '请提供非空 UTF-8 脚本，最大 256 KiB')
          }
          const temp = `${script}.${randomUUID()}.tmp`
          try {
            await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
            await chmod(temp, info.mode & 0o777)
            if (!(await readFile(script)).equals(bytes)) throw fail('conflict', '本机脚本已修改，请重新读取')
            await renameRetry(temp, script)
          } catch (error) {
            if (error.code !== 'EEXIST') await unlink(temp).catch(() => {})
            throw error
          }
        },
      }
    },
  }
}

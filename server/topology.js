import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { fail } from '../lib/model.js'

function check(condition, message) {
  if (!condition) throw fail('invalid-request', message)
}

function text(value, field, max = 60) {
  check(typeof value === 'string' && value.trim() && value.trim().length <= max && !/[\x00-\x1f\x7f]/.test(value), `${field}需要 1–${max} 个字符的单行文字`)
  return value.trim()
}

const limit = 2000
function positions(items) {
  check(Array.isArray(items) && items.length <= limit, '布局坐标列表无效或过长')
  const result = new Map()
  for (const item of items) {
    const machine = text(item?.machine, '机器名')
    const { x, y } = item
    check(!result.has(machine), `布局中机器 ${machine} 重复`)
    check([x, y].every(v => Number.isFinite(v) && Math.abs(v) <= 1e6), '机器坐标无效或超出范围')
    result.set(machine, { machine, x, y })
  }
  return result
}

function links(items) {
  check(Array.isArray(items) && items.length <= limit, '连线列表无效或过长')
  const result = new Map()
  for (const item of items) {
    const from = text(item?.from, '起点'), to = text(item.to, '终点'), label = text(item.label, '标签', 40)
    const { directed = false } = item
    check(from !== to && typeof directed === 'boolean', '连线需指定两台不同的机器，directed 为布尔值')
    const pair = directed || from < to ? [from, to] : [to, from]
    const key = JSON.stringify([pair, label, directed])
    check(!result.has(key), `重复连线：${from}、${to} ${label}`)
    result.set(key, { from, to, label, directed })
  }
  return result
}

// The servers domain serializes writes. Coordinates and links have separate
// revisions so that a Router edit never invalidates an ongoing drag.
export async function createTopology({ dir }) {
  const file = path.join(dir, 'topology.json')
  let current = { layoutVersion: 0, linksVersion: 0, positions: [], links: [] }
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    check(data?.version === 1 && [data.layoutVersion, data.linksVersion].every(v => Number.isSafeInteger(v) && v >= 0), '拓扑文件版本无效')
    current = { layoutVersion: data.layoutVersion, linksVersion: data.linksVersion,
      positions: [...positions(data.positions).values()], links: [...links(data.links).values()] }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  async function save(version, expected, field, values) {
    check(Number.isSafeInteger(expected) && expected >= 0, `缺少有效的 ${version}`)
    if (expected !== current[version]) throw fail('conflict', `${field === 'links' ? '连线' : '布局'}已更新，请刷新后重试`)
    check(values.size <= limit, `最多保存 ${limit} 项`)
    return commit({ ...current, [version]: expected + 1, [field]: [...values.values()] })
  }
  async function commit(next) {
    await writeAtomic(file, JSON.stringify({ version: 1, ...next }) + '\n')
    current = next
    return current
  }
  function layout(args) {
    const changes = positions(args.positions)
    check(changes.size, '请指定移动后的坐标')
    return save('layoutVersion', args.layoutVersion, 'positions', new Map([...positions(current.positions), ...changes]))
  }
  function update({ linksVersion, add = [], remove = [] }) {
    const before = links(current.links), added = links(add), removed = links(remove)
    check(added.size || removed.size, '请指定要增删的连线')
    for (const key of removed.keys()) {
      check(!added.has(key), '不能同时添加和移除同一条连线')
      before.delete(key)
    }
    for (const [key, item] of added) if (!before.has(key)) before.set(key, item)
    return save('linksVersion', linksVersion, 'links', before)
  }
  const dashboard = {
    id: 'server.dashboard', title: '服务器看板配置', type: 'config', description: '团队共享的拓扑坐标和连线，不含个人显示偏好',
    instructions: '完整 JSON 对象，仅 positions:[{machine,x,y}] 和 links:[{from,to,label,directed}] 两个数组，各最多 2000 项。坐标绝对值不超过 1000000，机器名最多 60 字，标签最多 40 字，directed 为布尔值。先核对服务器名称，保留未要求修改的项。',
    saved: '已保存团队拓扑，刷新看板可见。',
    open() {
      const { positions: points, links: edges, layoutVersion, linksVersion } = current
      return {
        revision: [layoutVersion, linksVersion], content: JSON.stringify({ positions: points, links: edges }, null, 2),
        async save(content) {
          let data
          try { data = JSON.parse(content) } catch { throw fail('invalid-request', '看板配置不是合法 JSON') }
          check(data && Object.keys(data).length === 2, '看板配置仅支持 positions 和 links')
          const next = { ...current, positions: [...positions(data.positions).values()], links: [...links(data.links).values()] }
          if (JSON.stringify(next.positions) !== JSON.stringify(points)) next.layoutVersion++
          if (JSON.stringify(next.links) !== JSON.stringify(edges)) next.linksVersion++
          await commit(next)
        },
      }
    },
  }
  return { read: () => current, layout, update, dashboard }
}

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
    const next = { ...current, [version]: expected + 1, [field]: [...values.values()] }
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
  return { read: () => current, layout, update }
}

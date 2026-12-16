import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { cleanId, composeScript, splitScript, createKnowledgeStore, isShared } from '../lib/knowledge-store.js'
import { legacyWiki } from '../lib/knowledge-sync.js'
import { createLedger } from '../lib/ledger.js'
import { DECLINED, EXECUTIONS, FEATURES, GOALS, JOBS, parseDeclinedPage, parseExecutionPage, parseFeaturePage, parseGoalPage, parseJobPage } from '../lib/ledger-sync.js'
import { createNightly, NIGHTLY_PAGE } from '../lib/nightly.js'
import { createPersonal } from '../lib/personal.js'
import { redactRun } from '../lib/service.js'

const SERVERS_PAGE = '夜班设置/服务器'
const settings = { 'servers-shared.json': SERVERS_PAGE, 'nightly-shared.json': NIGHTLY_PAGE }
const definitions = ['features', 'goals', 'jobs', 'declined']
const counts = () => ({ features: 0, goals: 0, jobs: 0, declined: 0, runs: 0, details: 0, settings: 0, knowledge: 0, scripts: 0, knowledgeVersions: 0, jobVersions: 0 })
const logger = { warn() { throw new Error('读取数据失败，请检查源文件格式') } }
const shared = row => row.tasks.some(task => task.jobId)
const validId = id => typeof id === 'string' && !id.includes('/') && cleanId(id) === id
const exists = file => lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })

async function json(file) {
  const stat = await exists(file)
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error(`需要普通文件：${file}`)
  const content = await readFile(file, 'utf8')
  try { return JSON.parse(content) } catch { throw new Error(`JSON 格式错误：${file}`) }
}

async function write(file, content) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content, { flag: 'wx', mode: 0o600 })
}

async function* files(root, relative = '') {
  const dir = path.join(root, relative)
  const stat = await exists(dir)
  if (!stat) return
  if (!stat.isDirectory()) throw new Error(`需要普通目录：${dir}`)
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.history') continue
    const name = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) yield* files(root, name)
    else if (entry.isFile()) yield name
    else throw new Error(`不支持链接或特殊文件：${name}`)
  }
}

function stores(dir) {
  const ledger = createLedger({ dir, logger, keepAll: true })
  const knowledge = createKnowledgeStore({ dir: path.join(dir, 'knowledge'), logger, materialize: false })
  // Archive legacy query settings for manual review only. Never install them
  // as the server's trusted local collector configuration.
  const file = path.join(dir, 'servers-shared.json')
  const servers = {
    owns: id => id === SERVERS_PAGE,
    async take(id, page) {
      const data = JSON.parse(splitScript(page.body)?.code ?? 'null')
      if (!data || typeof data.command !== 'string') throw new Error('旧服务器查询设置不合法')
      await write(file, JSON.stringify({ command: data.command, timeoutSeconds: data.timeoutSeconds }))
      return true
    },
    async items() { return await exists(file) ? [SERVERS_PAGE] : [] },
  }
  const nightly = createNightly({ dir, ledger, logger })
  return { ledger, knowledge, collections: [servers, nightly.collection] }
}

async function takeSetting(collections, id, page) {
  const collection = collections.find(item => item.owns(id))
  if (!collection || !await collection.take(id, page, '迁移团队设置', null)) throw new Error(`无法迁移设置：${id}`)
}

// Only read the native, already-synchronized files. Opening a legacy DSH store
// directly could upgrade it in place or read personalized runnable scripts.
async function fromLocal(source, knowledgeDir, dir, expected) {
  const personalFile = path.join(source, 'personal.json')
  await json(personalFile)
  const personal = createPersonal({ file: personalFile, logger })
  await personal.load()
  const state = await json(path.join(knowledgeDir, '.sync', 'state.json'))
  if (state?.error || Object.keys(state?.conflicts ?? {}).length) throw new Error('旧副本同步出错或仍有冲突，请先处理')
  const { collections } = stores(dir)
  for (const [file, id] of Object.entries(settings)) {
    const data = await json(path.join(source, file))
    if (data === undefined) continue
    await takeSetting(collections, id, { body: composeScript('', 'data.json', JSON.stringify(data)) })
    expected.settings++
  }
  const jobIds = new Set()
  for (const key of definitions) {
    const file = `${key}.json`
    const data = await json(path.join(source, file))
    if (data === undefined) continue
    if (!Array.isArray(data?.[key])) throw new Error(`无法读取 ${file}`)
    for (const job of key === 'jobs' ? data.jobs : []) {
      if (!validId(job.id) || jobIds.has(job.id)) throw new Error('作业 ID 无效或重复')
      jobIds.add(job.id)
    }
    await write(path.join(dir, file), JSON.stringify({ version: data.version, [key]: data[key] }))
    expected[key] = data[key].length
  }
  const jobs = path.join(source, 'jobs')
  for await (const name of files(jobs)) {
    const match = /^([^/]+)\/(\d+)\.json$/.exec(name)
    if (!match || !jobIds.has(match[1])) continue
    const data = await json(path.join(jobs, name))
    if (data.id !== match[1] || data.version !== Number(match[2])) throw new Error(`作业历史不匹配：${name}`)
    await write(path.join(dir, 'jobs', name), JSON.stringify(data))
    expected.jobVersions++
  }
  const runs = path.join(source, 'runs')
  if (await exists(runs)) {
    if (!(await lstat(runs)).isDirectory()) throw new Error('执行记录目录不能是链接')
    const index = await json(path.join(runs, 'index.json'))
    if (index?.version !== 3 || !Array.isArray(index.runs)) throw new Error('需要完整同步的旧版执行索引（版本 3）')
    const rows = index.runs.filter(shared)
    const seen = new Set()
    for (const row of rows) {
      if (!validId(row.runId) || row.runId.toLowerCase() === 'index' || seen.has(row.runId)) throw new Error('执行 ID 无效或重复')
      seen.add(row.runId)
      const file = `${row.runId}.json`
      const run = await json(path.join(runs, file))
      if (run === undefined) continue // Old Wiki rows can legitimately have no full record.
      if (run.id !== row.runId) throw new Error(`执行记录不匹配：${file}`)
      await write(path.join(dir, 'runs', file), JSON.stringify(redactRun(run, personal)))
      expected.details++
    }
    await write(path.join(dir, 'runs', 'index.json'), JSON.stringify({ version: index.version, runs: redactRun(rows, personal) }))
    expected.runs = rows.length
  }
  for await (const name of files(knowledgeDir)) {
    if (!name.endsWith('.md') || isShared(name)) continue
    const history = /^\.history\/(.+)\/[0-9A-Za-z]+\.md$/.exec(name)
    const id = history ? history[1] : name.slice(0, -3)
    if (cleanId(id) !== id || isShared(id)) throw new Error(`知识库路径无效：${name}`)
    const text = await readFile(path.join(knowledgeDir, name), 'utf8')
    // An executable copy can itself have a Markdown suffix. Only migrate
    // script entries with the legacy store's metadata, never loose scripts.
    if (id.startsWith('scripts/') && !/^\uFEFF?---\r?\ntitle: [^\r\n]+\r?\ndescription: [^\r\n]*\r?\nupdatedAt: /.test(text)) {
      throw new Error(`脚本条目缺少旧版元数据，无法确认是否为落盘副本：${name}`)
    }
    personal.refuseLeaks(text)
    await write(path.join(dir, 'knowledge', name), text)
    if (history) expected.knowledgeVersions++
    else {
      expected.knowledge++
      if (id.startsWith('scripts/')) expected.scripts++
    }
  }
}

async function fromWiki(config, dir, expected) {
  const wiki = legacyWiki((await json(config)) ?? {})
  const { ledger, knowledge, collections } = stores(dir)
  await ledger.load()
  const order = [FEATURES, GOALS, JOBS, DECLINED, EXECUTIONS]
  const pages = await wiki.list()
  const rows = []
  const seen = new Set()
  const note = '从旧 Wiki 导入'
  const options = { note, check: current => !current }
  const rank = item => order.indexOf(item.path.split('/')[0])
  for (const item of [...pages].sort((a, b) => rank(a) - rank(b))) {
    const id = item.path
    if (cleanId(id) !== id || seen.has(id)) throw new Error(`页面路径无效或重复：${id}`)
    seen.add(id)
    const page = await wiki.page(item)
    const [prefix, key] = id.split('/')
    if (order.includes(prefix) && (id.split('/').length !== 2 || !validId(key))) throw new Error(`账本路径无效：${id}`)
    try {
      if (prefix === FEATURES) {
        await ledger.sync.putFeature(parseFeaturePage(page), options)
        expected.features++
      } else if (prefix === GOALS) {
        await ledger.sync.putGoal(parseGoalPage(page), options)
        expected.goals++
      } else if (prefix === JOBS) {
        await ledger.sync.putJob(parseJobPage(id, page), options)
        expected.jobs++
      } else if (prefix === DECLINED) {
        await ledger.sync.putDeclined(parseDeclinedPage(id, page), options)
        expected.declined++
      } else if (prefix === EXECUTIONS) {
        const { row, run } = parseExecutionPage(id, page)
        if (key.toLowerCase() === 'index' || !shared(row)) throw new Error('不是共享执行记录')
        rows.push(row)
        expected.runs++
        if (run) {
          await write(path.join(dir, 'runs', `${key}.json`), JSON.stringify(run))
          expected.details++
        }
      } else if (isShared(id)) {
        await takeSetting(collections, id, page)
        expected.settings++
      } else {
        if (!await knowledge.sync.take(id, page, `${note}（${item.updatedAt}，${page.authorName || '未知'}）`, null)) throw new Error('条目重复')
        expected.knowledge++
        if (id.startsWith('scripts/')) expected.scripts++
      }
    } catch (error) { throw new Error(`旧 Wiki 页面「${id}」导入失败：${error.message}`) }
  }
  if (JSON.stringify(pages) !== JSON.stringify(await wiki.list())) throw new Error('导入期间旧 Wiki 目录发生了变化')
  // Wiki kept every execution. Build the new index once instead of rewriting
  // every preceding record and all definitions for each page.
  if (rows.length) {
    rows.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    const file = path.join(dir, 'runs', 'index.json')
    const index = await json(file)
    if (index.runs.length) throw new Error('迁移暂存区已经有执行记录')
    await writeFile(file, JSON.stringify({ version: index.version, runs: rows }))
  }
}

async function verify(dir, expected) {
  const { ledger, knowledge, collections } = stores(dir)
  await ledger.load()
  const actual = counts()
  for (const key of definitions) actual[key] = ledger.sync[key]().length
  actual.runs = ledger.sync.rows().length
  for (const collection of collections) actual.settings += (await collection.items()).length
  const entries = await knowledge.sync.readAll()
  actual.knowledge = entries.length
  actual.scripts = entries.filter(entry => entry.script).length
  for await (const name of files(dir)) {
    if (name.startsWith('jobs/')) actual.jobVersions++
    if (name.startsWith('knowledge/.history/')) actual.knowledgeVersions++
    if (name.startsWith('runs/') && name !== 'runs/index.json') actual.details++
  }
  for (const key of Object.keys(actual)) {
    if (actual[key] !== expected[key]) throw new Error(`${key} 数量不符：来源 ${expected[key]}，落盘 ${actual[key]}`)
  }
  if (!Object.values(actual).some(Boolean)) throw new Error('没有可导入的团队数据')
  return actual
}

export async function importTeam({ local, wiki, knowledge, dir = process.env.NIGHTWATCH_DIR }) {
  if (!dir || Boolean(local) === Boolean(wiki) || (knowledge && !local)) {
    throw new Error('用法：node server/import.js (--local <原 nightshift 目录> [--knowledge <知识库目录>] | --wiki <原 knowledge.json>) --dir <全新目录>')
  }
  const target = path.resolve(dir)
  const checkTarget = async () => { if (await exists(target)) throw new Error(`目标已经存在，不覆盖：${target}`) }
  await checkTarget()
  const source = local && await realpath(local)
  const knowledgeDir = local && (knowledge ? await realpath(knowledge) : path.join(source, 'knowledge'))
  const parent = await realpath(path.dirname(target))
  for (const root of local ? [source, knowledgeDir] : []) {
    const relative = path.relative(root, parent)
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) throw new Error('目标不能位于原数据目录内')
  }
  const staging = await mkdtemp(path.join(parent, '.nightwatch-import-'))
  try {
    const expected = counts()
    if (local) await fromLocal(source, knowledgeDir, staging, expected)
    else await fromWiki(wiki, staging, expected)
    const actual = await verify(staging, expected)
    await checkTarget()
    await rename(staging, target)
    return { dir: target, expected, actual }
  } catch (error) {
    if (path.dirname(staging) === parent && path.basename(staging).startsWith('.nightwatch-import-')) await rm(staging, { recursive: true, force: true })
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(['dir', 'local', 'wiki', 'knowledge'].map(key => [key, { type: 'string' }])) })
    console.log(JSON.stringify(await importTeam(values), null, 2))
  } catch (error) {
    console.error(`导入失败：${error.message}`)
    process.exitCode = 1
  }
}

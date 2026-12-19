import { registerResources, serverStatusText } from './server-tasks.js'
import { environmentTools } from './environment-preview.js'
import { GOAL_STATUSES, STEP_STATUSES, fail } from './model.js'
import { CODE_LIMIT, DESCRIPTION_LIMIT, SECTION_LIMIT, SHAPE, codeLines, outline, pick, pieces } from './knowledge-sections.js'
import { splitScript } from './knowledge-store.js'
import { markOf, namesIn } from './personal.js'

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, text: { type: 'string' }, reason: { type: 'string' } },
  additionalProperties: true,
}

function tool({ name, description, properties = {}, required = [], concurrent = false, guard, run }) {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    timeoutMs: 60_000,
    isConcurrencySafe: () => concurrent,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : `失败（${value.reason}）：${value.text}` }],
    },
    async execute(args, exec) {
      try {
        const agent = exec?.agent
        if (!agent) throw fail('invalid-request', '夜班工具需要调用方 Agent')
        guard(agent)
        return { ok: true, text: await run(args ?? {}, agent, exec) }
      } catch (cause) {
        return { ok: false, reason: cause?.code ?? 'internal', text: String(cause?.message ?? cause) }
      }
    },
  }
}

const idList = { type: 'array', items: { type: 'string' } }
const serverLinks = {
  type: 'array', maxItems: 2000,
  items: {
    type: 'object', additionalProperties: false, required: ['from', 'to', 'label'],
    properties: {
      from: { type: 'string', maxLength: 60, description: '起点机器名' },
      to: { type: 'string', maxLength: 60, description: '终点机器名' },
      label: { type: 'string', maxLength: 40, description: '知识库支持的简短关系，如 UCX' },
      directed: { type: 'boolean', description: '有方向传 true，默认无向' },
    },
  },
}

const goalResults = {
  type: 'array', maxItems: 100,
  description: '作业目标的结果，测完一项就可以报（progress 也能带）；同名的以最新一次为准。name 照任务说明里的目标名称写。普通目标填 status / value；表格目标改填 rows，前面报过的行会保留。汇报或验收时整表作废传 status=untested 和 note，省略 rows；部分作废只报无效行',
  items: {
    type: 'object', additionalProperties: false, required: ['name'],
    properties: {
      name: { type: 'string' },
      status: { type: 'string', enum: GOAL_STATUSES, description: 'pass 通过 / warn 有问题但不算失败 / fail 失败 / untested 没测成' },
      value: { type: 'string', description: '给人看的结果，带单位，如「1830 tok/s」「412/412」「OOM」' },
      number: { type: 'number', description: '能量化时给数值（画趋势、算变化用），单位按作业文档' },
      note: { type: 'string', description: '依据、条件、异常（Markdown）' },
      rows: {
        type: 'array', maxItems: 100,
        description: '只用于表格目标：这次测了的每一行一项；没测的不写',
        items: {
          type: 'object', additionalProperties: false, required: ['status'],
          properties: {
            key: { type: 'object', additionalProperties: { type: 'string' }, description: '这一行的 key：每个 key 列的值，如 { "并发": "32", "输入长度": "1k" }，照作业定义写' },
            case: { type: 'string', description: '只有一个 key 列时，可以只写它的值代替 key' },
            status: { type: 'string', enum: GOAL_STATUSES },
            values: { type: 'object', additionalProperties: { type: 'number' }, description: '指标名称 → 数值，单位按作业定义' },
            note: { type: 'string' },
          },
        },
      },
    },
  },
}

const revision = {
  type: 'object', additionalProperties: false, required: ['commit'],
  description: '被测代码的版本：历史视图按 commit 对齐各轮结果',
  properties: {
    branch: { type: 'string' },
    commit: { type: 'string', description: '完整 commit hash' },
    committedAt: { type: 'string', description: '提交时间，ISO 格式（git log -1 --format=%cI）' },
  },
}

/** One task of a plan, as `nightshift_task_save` takes it: whole when new, the fields to change when not. */
const TASK = {
  type: 'object', additionalProperties: false,
  required: ['id', 'title', 'goal', 'deliverables'],
  properties: {
    id: { type: 'string', description: '小写字母、数字、连字符，计划内唯一' },
    title: { type: 'string' },
    why: { type: 'string', description: '夜航计划里写：今晚为什么跑这个作业（如「#231 改了 orders/query.js」「每晚必跑」）；别的计划不用填' },
    job: { type: 'string', description: '这项任务执行的作业：作业 id，或照抄它的条件（如「服务 = 订单服务，机器 = xxx 2机，分支 = main」），照 nightshift_jobs 里的写。作业要先存在（新的先和用户商定，再用 nightshift_job_save 新建）。Worker 汇报这个作业的目标（写了 scope 时只汇报范围里的）。临时的零散工作不填，归档到「其他」' },
    inputs: { type: 'object', additionalProperties: { type: 'string' }, description: '作业每次执行要填的输入（nightshift_job_read 的「每次执行要填」），如 { "机器": "192+194" }；要填的都得填。值由用户指定：作业页或对话里给过就照用，没给就先在对话里问，不要自己挑。夜航的机器不在这里写，用 nightshift_schedule 排。零散任务不填' },
    scope: {
      type: 'array', minItems: 1, maxItems: 100,
      description: '这次只测作业的一部分时写：测哪些目标，表格目标测哪些行，如 [{ "goal": "启动" }, { "goal": "性能", "rows": ["1 · 128", "32 · 1k"] }]。rows 只有表格目标有，每行写行名：各 key 列的值按 key 列的顺序用 · 连起来，照 nightshift_job_read 列出的行写；不写 rows 就是全部行。不写 scope 就是作业的全部目标、全部行；改回全部就把每个目标都列上。Worker 只汇报范围里的，范围外的沿用以前的结果',
      items: {
        type: 'object', additionalProperties: false, required: ['goal'],
        properties: {
          goal: { type: 'string', description: '目标名称，照团队目标里的写' },
          rows: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string' }, description: '表格目标这次测的行，每项一个行名' },
        },
      },
    },
    originalPrompt: { type: 'string', description: '这项任务对应的用户原话，尽量逐字引用；拆不开时放完整原始需求。不归入作业的任务必填；归入作业的可以不填（面板显示作业和目标）' },
    goal: { type: 'string', description: 'Worker 要达成的目标和必要背景' },
    deliverables: { ...idList, minItems: 1, description: '验收时必须看到的结果或材料' },
    dependsOn: { ...idList, description: '依赖的任务 id：这些任务成功（验收为完成）是这一项的前提，要用它们的产出或以它们的结论为前提（如先确认能复现，再验证修复）；它们的结果会附进这一项的任务说明。只是先后顺序、共用机器不写，由你下发时安排（夜航按排班表）' },
    limitMinutes: { type: 'number', description: '整个任务的时限（分钟，从下发到提交结果）；有子步骤时可省略，默认为各子步骤时限之和；没有子步骤时必填' },
    limitBasis: { type: 'string', description: '任务时限的依据（同子步骤的 limitBasis）' },
    steps: {
      type: 'array', maxItems: 32,
      description: 'Worker 要汇报进度的子步骤，按执行顺序写，数量按需求定。面板把它们画成一条流程（放不下时折行）：都不写 dependsOn 时按声明顺序连成一条链',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'title', 'limitMinutes'],
        properties: {
          id: { type: 'string', description: '小写字母、数字、连字符，任务内唯一；同一项工作在修改计划和重跑时保持不变' },
          title: { type: 'string' },
          detail: { type: 'string', description: '这一步做什么、怎么判断' },
          dependsOn: { ...idList, description: '同任务内的前置子步骤 id' },
          limitMinutes: { type: 'number', description: '时限（分钟）：正常情况下这一步应在多久内完成，余量由你按这次的机器、用例和过往实测来定；没测过的按工作性质估一个偏紧的值。超过时框架会提醒你' },
          limitBasis: { type: 'string', description: '时限怎么来的，如「知识库：192 上拉起约 5.5 分钟」「以前实测 38 分钟」「估计，没有实测」；会展示给用户，超时提醒里也会带上' },
        },
      },
    },
  },
}

/** A 夜航 plan's jobs that don't run tonight. */
const NOT_RUN = {
  type: 'array', maxItems: 200,
  items: {
    type: 'object', additionalProperties: false, required: ['job', 'reason'],
    properties: {
      job: { type: 'string', description: '作业 id，照夜航名单里的写' },
      reason: { type: 'string', description: '为什么今晚不跑，如「12-04 测过以后没有合入 main 的 PR」「只改了文档」' },
    },
  },
}

/** A table goal's rows as a job lists them. */
const ROWS = {
  type: 'array', maxItems: 200,
  items: { type: 'object', additionalProperties: { type: 'string' } },
}

/** A team goal's definition, as nightshift_goal_save takes it. */
const GOAL_FIELDS = {
  note: { type: 'string', description: '一句话：测什么、指标、判据' },
  doc: { type: 'string', description: '怎么测（Markdown）：怎么测、怎么判、结果怎么填（value 写什么、number 用什么单位）；每个适用作业的 Worker 都按它做。只在某些条件下才有的做法，写进那些作业的作业文档' },
  kind: { type: 'string', enum: ['plain', 'table'], description: '省略为 plain（一个结果）；table 是表格目标：每行由几个 key 列合起来确定，其余列是指标，每次可以只测其中几行。测哪些行（具体参数）是各作业自己列的，不在目标里' },
  keys: {
    type: 'array', maxItems: 10,
    description: '表格目标的 key 列，按显示顺序：合起来确定一行的那几列，如 [{ "name": "并发" }, { "name": "输入长度" }]；只按一个名称区分行时就一列，如「测试集」',
    items: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
  },
  open: { type: 'boolean', description: '表格目标：作业列了自己的行时，是否也接受没列出的行（默认不接受，报了会被拒绝）。没列行的作业总是测了什么就记什么' },
  metrics: {
    type: 'array', maxItems: 20,
    description: '表格目标的指标（列），按显示顺序',
    items: {
      type: 'object', additionalProperties: false, required: ['name'],
      properties: {
        name: { type: 'string', description: '如「p95」「吞吐」' },
        unit: { type: 'string', description: '如「ms」「req/s」' },
        better: { type: 'string', enum: ['lower', 'higher'], description: '越低越好还是越高越好（面板据此标出变好变差）' },
      },
    },
  },
  degradation: {
    type: 'object', additionalProperties: false,
    description: '表格目标的劣化，用户要求时才设：作业表里同一组（别的条件相同、只差组内对比特性的作业）以哪个作业为基准，哪些指标逐行和它比，表格里加一列显示劣化百分比（正值是劣化，负值是优化）。如 { "base": [{ "name": "形态", "value": "集中式" }], "metrics": ["吞吐"] }。base 的特性要是组内对比的，取值照作业里的写法（没写就是默认值的作业也算）；指标要写了 better。threshold 是阈值（百分数，如 5：劣化超过 5% 才标红、优化超过 5% 才标绿，之内的不标色），用户说了才写。只改其中一项（如只改阈值）就只写那一项，别的不变；不要了写 {}',
    properties: {
      base: { type: 'array', maxItems: 20, description: '基准作业的条件', items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } } },
      metrics: { type: 'array', maxItems: 20, items: { type: 'string' }, description: '算劣化的指标名称' },
      threshold: { type: 'number', description: '阈值，百分数（5 就是 5%）；0 是不设，有一点劣化就标红' },
    },
  },
  when: {
    type: 'array', maxItems: 20,
    description: '适用条件：只有某些作业能测时写，如 [{ "name": "机器", "values": ["xxx 2机", "xxx 4机"] }]（多机才有的跨机延迟）。每条是一个特性和它适用的取值，作业的这个条件是其中之一才适用；几条都要满足。不写（或写空数组）就是所有作业都适用，大多数目标都是这样：同一份代码，每个作业都测。取值要和作业的条件一字不差',
    items: {
      type: 'object', additionalProperties: false, required: ['name', 'values'],
      properties: { name: { type: 'string', description: '特性名称，如「机器」' }, values: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string' } } },
    },
  },
}

const resources = {
  type: 'array', minItems: 1, maxItems: 100,
  description: '一次使用的各台机器，如 [{"machine":"194","cards":["0","1"]}]；不写 cards 表示整机。只填已明确使用的资源，不扩大用户授权。',
  items: {
    type: 'object', required: ['machine'], additionalProperties: false,
    properties: {
      machine: { type: 'string' },
      role: { type: 'string', minLength: 1, maxLength: 40, description: '已知时填这台机器在本次服务中的角色，如云、边。不要按连线猜测。' },
      cards: { ...idList, minItems: 1, maxItems: 64 },
    },
  },
}
const confirmIds = { ...idList, description: '仅普通任务：重叠登记的 id。仅在确认可共用后重试时传入，不要自动确认。' }
const environmentCleaned = { type: 'boolean', description: '仅普通任务：已核实本任务环境全部清理完毕、无需保留服务时才传 true，自动释放对应登记；其余情况不填，登记继续保留。' }

export function createTools({ service, knowledge, personal, servers }) {
  const router = agent => {
    if (service.workerOf(agent.id)) throw fail('router-only', 'Worker 只能用 nightshift_report 汇报自己的任务')
    if (!service.isEntered(agent.id)) throw fail('not-entered', '当前 Session 不在夜班模式；请用户输入 /nightshift 进入')
    service.noteRouter(agent.id)
  }
  const worker = agent => {
    if (!service.workerOf(agent.id)) throw fail('worker-only', '只有夜班下发的 Worker 可以调用')
  }
  const reader = agent => {
    if (!service.isEntered(agent.id) && !service.workerOf(agent.id)) throw fail('not-entered', '知识库工具只对夜班的 Router 与 Worker 开放')
  }

  return [
    ...(servers?.environment ? environmentTools(servers.environment, router).map(tool) : []),
    tool({
      name: 'nightshift_server_status',
      description: '查看团队分配时窗、规则、当前现场、登记及最新《服务器注意事项》（原文不按机器过滤）。排班前看预计时段，实际下发前重读。卡可用只表示现场空闲且未登记，过期或未知不能作为空闲依据。',
      properties: {
        force: { type: 'boolean', description: '请求服务端立即刷新现场；仍在刷新时返回的是上次快照' },
        at: { type: 'string', description: '分配窗口起点 ISO 时间含时区，默认现在' },
        until: { type: 'string', description: '窗口结束 ISO 时间含时区，默认 24 小时，最长 7 天' },
        machines: { ...idList, description: '只看指定机器，默认全部' },
      },
      guard: router,
      run: async args => serverStatusText(await servers.read({ force: args.force === true, at: args.at, until: args.until }), args.machines),
    }),
    tool({
      name: 'nightshift_server_links',
      description: '按知识库增删团队拓扑连线，不改布局、登记或分配。先读 nightshift_server_status；更名、改方向时移除原连线并添加新连线。同一对机器可有多种标签。发生冲突要重读核对。',
      properties: {
        connectionId: { type: 'string', description: '服务器状态中的 connectionId' },
        linksVersion: { type: 'integer', minimum: 0, description: '服务器状态中的 linksVersion' },
        add: { ...serverLinks, description: '要添加的连线' },
        remove: { ...serverLinks, description: '要移除的连线，按原标签和方向填写' },
      },
      required: ['connectionId', 'linksVersion'],
      guard: router,
      run: async args => {
        const result = await servers.links(args)
        return `团队拓扑已保存，共 ${result.links.length} 条连线，linksVersion=${result.linksVersion}。`
      },
    }),
    tool({
      name: 'nightshift_server_claim',
      description: '按当前用户名登记环境使用，不是锁、预约或执行授权。仅供 Router 直接登记；Worker 任务下发时自动登记，不要重复申请。',
      properties: { resources, purpose: { type: 'string', maxLength: 500, description: '团队可见的简短用途，不含个人值' }, confirmIds },
      required: ['resources', 'purpose'],
      guard: router,
      run: async ({ resources, purpose, confirmIds }, agent) => {
        const { claim } = await registerResources(servers, { resources, purpose, confirmIds, source: 'router', sessionId: agent.id })
        return `已登记使用，登记 id ${claim.id}。确认清理后用 nightshift_server_release 释放。`
      },
    }),
    tool({
      name: 'nightshift_server_release',
      description: '确认不再使用、已清理环境后释放自己的一条登记，不停止进程。不得释放他人、仍在运行或用户要求保留的环境。',
      properties: { id: { type: 'string', description: 'nightshift_server_status 里的登记 id' } },
      required: ['id'],
      guard: router,
      run: async ({ id }) => {
        await servers.release({ id })
        return `已释放登记 ${id}。`
      },
    }),
    tool({
      name: 'nightshift_status',
      description: '读取夜班当前状态：阶段、计划（编写中、已写好、已确认、执行中）、各任务状态、子步骤、最新结果与待办提示。给 task_id 时返回该任务的完整定义、全部结果、追问与验收记录。结果和此前的对比只在执行中列出；还没开始时每项任务只附各步骤以前顺利完成时的实测耗时，供定时限。',
      properties: { task_id: { type: 'string', description: '可选：只看这一项任务的完整记录' } },
      concurrent: true,
      guard: router,
      run: (args, agent) => service.routerStatus(agent.id, args.task_id || null),
    }),
    tool({
      name: 'nightshift_impact_files',
      description: '仅限夜航 PR 分析会话。按 PR 列表序号查看文件路径，或给 job 读取该作业各目标、行的基线。',
      properties: {
        index: { type: 'integer', minimum: 1, description: '列表序号，从 1 开始，不是 PR 号' },
        offset: { type: 'integer', minimum: 0, description: '文件偏移，从 0 开始，每次最多 100 个' },
        job: { type: 'string', description: '作业 id' },
      },
      guard: router, concurrent: true,
      run: (args, agent) => service.impactFiles(agent.id, args),
    }),
    tool({
      name: 'nightshift_impact_done',
      description: '仅限夜航 PR 分析会话。一次提交整份名单的判断，不排班、不执行。每个作业都写 run 和具体依据；只测部分时写 scope。',
      properties: {
        decisions: { type: 'array', minItems: 1, maxItems: 200, items: {
          type: 'object', additionalProperties: false, required: ['job', 'run', 'why'],
          properties: {
            job: { type: 'string', description: '名单里的作业 id' }, run: { type: 'boolean' },
            why: { type: 'string', minLength: 1, maxLength: 500 }, scope: TASK.properties.scope,
            prNumbers: { type: 'array', items: { type: 'integer' }, description: '关联的 PR 号' },
          },
        } },
      },
      required: ['decisions'], guard: router,
      run: (args, agent) => service.completeAnalysis(agent.id, args),
    }),
    tool({
      name: 'nightshift_plan',
      description: '开始写计划：只写需求和摘要，不带任务；任务接着用 nightshift_task_save 一项一项存，存好就显示在面板上；都存好后用 nightshift_plan_done 说写完了，用户才能在右侧面板（夜航的在作业页的「夜航」里）确认。没有计划或上一份已经执行完时，开始一份新的空计划（要照上一份再跑，就把它的任务重新存一遍）；计划还没执行时，改它的需求和摘要，计划回到编写中。执行中不能用。一项任务就是一个作业的一次执行（或一件不归入作业的零散工作）；一个计划可以同时跑多个作业，同一个作业要在一次里对比（如镜像自带的代码和新代码）就给它几项任务（夜航除外）。',
      required: ['requirement', 'summary'],
      properties: {
        requirement: { type: 'string', description: '讨论后的完整需求与约束（含用户本次的具体指示：分支、机器、测试例等）' },
        summary: { type: 'string', description: '一两句话的计划摘要' },
        knowledge: { ...idList, description: '本计划参考过的知识库条目路径（只填真正读过的，常驻规定不用填）' },
      },
      guard: router,
      run: (args, agent) => service.startPlan(agent.id, args),
    }),
    tool({
      name: 'nightshift_task_save',
      description: '存计划里的一项任务：新的 id 是新任务，要写全；已有的 id 只写要改的字段，其余不变。一次只存一项，存好就显示在面板上；哪一项被拒绝，只改那一项再存。计划写好或用户确认过之后再改，计划回到编写中，改完要再 nightshift_plan_done、用户重新确认。执行中也可以用：追加任务、修改还没下发的任务，直接生效，本次执行接着按它做（用户在面板上看得到改动和原因，可以随时停止）；已下发过的任务不能改，不做就用 nightshift_skip。例如作业 a 意外失败、怀疑和它关联的作业 b 也有问题时，追加一项 b 的任务确认一下。任务只写用户原话、目标、交付物、依赖和子步骤，不写具体命令。',
      required: ['id'],
      properties: {
        ...TASK.properties,
        reason: { type: 'string', description: '执行中追加或修改时必填：为什么（如「订单服务 p95 失败，追加库存服务确认是否同样变慢」），会展示给用户；写计划时不用填' },
      },
      guard: router,
      run: (args, agent) => service.saveTask(agent.id, args),
    }),
    tool({
      name: 'nightshift_schedule',
      description: '夜航排班：给计划里的一项任务定机器和用几张卡。框架把它放在这些机器上卡数够、时长放得下的最早位置（按作业单的顺序算，时长按以往实测，没测过的按时限），回给你整张排班表：每台机器上依次跑什么、各用几张卡、几点到几点、空档在哪（还空几张卡）。按作业单的顺序从上往下一项一项排，排下一项前看空档，能填进空档的就放那里。已排的要换也用它（只能换还没下发的）；计划写好或确认过之后再排，计划回到编写中；执行中排的直接生效。执行时按排班表下发。',
      required: ['task', 'machines'],
      properties: {
        task: { type: 'string', description: '任务 id' },
        machines: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' }, description: '这项任务用的机器，从今晚授权的里选，台数和作业的条件一致，如 ["192"]、["192", "194"]' },
        cards: {
          type: 'object',
          additionalProperties: { type: 'integer', minimum: 1, maximum: 64 },
          description: '可选：只用一台机器的几张卡时写用几张，如 { "194": 1 }（按作业的条件和知识库定），不写卡号：哪几张下发时按现场哪些空着再定（nightshift_dispatch 的 cards）。写了张数的任务同机可以同时跑，今晚列了卡的机器上张数加起来不超过授权的卡数。不写就是占用整台（列了卡的机器是今晚授权的全部卡），这台上同时只跑它',
        },
      },
      guard: router,
      run: (args, agent) => service.schedule(agent.id, args),
    }),
    tool({
      name: 'nightshift_occupied',
      description: '夜航：记下现场被别人占着的机器或卡（按知识库查到的），排班按剩下能用的重算，下发时的可选卡也去掉它们。排班是按环境都可用乐观排的，开跑时、下发前或 Worker 报告卡被占时查到别人占着的，不用、也不要动，用它记下来，再看排班表：排不下的用 nightshift_schedule 换机器或少用几张卡，实在没有就 nightshift_skip。只是记录，不改计划，不用问用户。现场空出来了，用 available=true 标回能用。',
      required: ['machine'],
      properties: {
        machine: { type: 'string', description: '今晚授权的机器，如 "194"' },
        cards: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string' }, description: '被占着的卡号，如 ["4"]；整台被占着就不写' },
        reason: { type: 'string', description: '记下时必填：查到的是什么，如「卡 4 上跑着张三的 serve.py」' },
        available: { type: 'boolean', description: 'true：这些卡（不写 cards 就是这台记下的全部）现场空出来了，标回能用' },
      },
      guard: router,
      run: (args, agent) => service.occupied(agent.id, args),
    }),
    tool({
      name: 'nightshift_task_remove',
      description: '从计划里删掉一项任务。计划写好或确认过之后删，计划回到编写中。执行中只能删还没下发的，要写原因；已下发的不做就用 nightshift_skip。',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '要删的任务 id' },
        reason: { type: 'string', description: '执行中删时必填：为什么，会展示给用户' },
      },
      guard: router,
      run: (args, agent) => service.removeTask(agent.id, args.id, args.reason),
    }),
    tool({
      name: 'nightshift_plan_done',
      description: '说计划写完了：任务都已用 nightshift_task_save 存好。框架检查整份计划（至少一项任务，依赖的任务都在；夜航的还要每个名单上的作业都有着落、用户在页面上的调整都照做了），通过后用户才能确认；不通过就照提示补上再调用。也可以在这里一起改需求、摘要和参考的知识库条目；夜航的计划在这里写 notRun。',
      properties: {
        requirement: { type: 'string', description: '可选：新的完整需求' },
        summary: { type: 'string', description: '可选：新的计划摘要' },
        knowledge: { ...idList, description: '可选：新的参考知识库条目列表（整体替换）' },
        notRun: { ...NOT_RUN, description: '夜航计划：夜航名单上这次不跑的作业，各写为什么不跑（按作业合并进已有的，同一作业以这里的为准；有任务的作业自动不算不跑；用户在页面上去掉的不用写）。别的计划不用填' },
      },
      guard: router,
      run: (args, agent) => service.planDone(agent.id, args),
    }),
    tool({
      name: 'nightshift_jobs',
      description: '列出或搜索作业：开头是特性（条件的名称，以及每次执行要不要填输入）和团队目标（各自适用哪些作业），然后是每个作业的条件、目标（标出还没测过的）、每次执行要填的输入和执行过几次，以及现在所有 Session 里正在执行的轮次。讨论需求时先查，判断这次属于哪个作业。不列以前的结果：出计划时当作新的任务，结果在本轮执行中验收时用来对比。',
      properties: { query: { type: 'string', description: '可选，匹配条件、目标、文档或迁移前的名称' } },
      concurrent: true,
      guard: router,
      run: args => service.jobsText(args.query),
    }),
    tool({
      name: 'nightshift_job_read',
      description: '读一个作业的完整定义：条件、目标（团队目标里适用于它的，各自怎么测；标出这个作业还没测过的）、每次执行要填的输入（和上一次用的值）、作业文档、更新记录。出计划前先读。给 version 读那一版的旧定义。不含以前的结果：本轮执行中 nightshift_status 里有各目标和此前结果的对比。',
      required: ['job'],
      properties: {
        job: { type: 'string', description: '作业 id，或照抄它的条件（如「服务 = 订单服务，机器 = xxx 2机，分支 = main」）' },
        version: { type: 'number', description: '可选：更新记录里的版本号' },
      },
      concurrent: true,
      guard: router,
      run: args => service.jobText(args.job, args.version || null),
    }),
    tool({
      name: 'nightshift_job_save',
      description: '新建作业（省略 job），或修改已有作业（job 给它的 id）。作业就是它的条件：同一份代码在什么服务、什么机器、什么分支上测，条件相同的只能有一个作业，它的名称就是条件的值（如「订单服务 · xxx 2机 · main」）。目标不在作业里：作业的目标就是团队目标里适用于它的全部（用 nightshift_goal_save 增改），作业文档只写这组条件下特有的东西；表格目标测哪些行（具体参数）是作业自己的，写在 cases 里，各作业互不共用。给出的字段整体替换旧的，没给的不变；每次保存定义版本加一，旧版本保留。作业是团队共用的，保存后同事都按它跑。只在用户已在对话里同意这次新建或修改后调用。',
      required: ['note'],
      properties: {
        job: { type: 'string', description: `修改时给${'作业 id，或照抄它的条件（如「服务 = 订单服务，机器 = xxx 2机，分支 = main」）'}；新建时省略` },
        conditions: {
          type: 'array', maxItems: 20,
          description: '条件，按显示顺序：如 服务 = 订单服务、机器 = xxx 2机、分支 = main。条件的名称就是特性（nightshift_jobs 开头列着），同一个维度用同一个名称，同一个值用同一种写法；特性要每次执行填输入的（如具体用哪几台机器），条件只写要什么样的，不写死地址。新建时必填',
          items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } },
        },
        doc: { type: 'string', description: '作业文档（Markdown）：这组条件下特有的东西（环境、约束、注意事项、只在这里才有的测法）。各目标通用的怎么测、怎么填写在团队目标的 doc 里。Router 和 Worker 都会读到' },
        cases: { type: 'object', additionalProperties: ROWS, description: '可选：这个作业在表格目标里测哪些行，{ "表格目标名称": [行, …] }，每行写各 key 列的值，如 { "性能": [{ "并发": "32", "输入长度": "1k" }] }；面板按这里的顺序排行，要调整顺序就按新顺序重写。给出的目标整体替换这个作业原来的行，没给的目标不变；写 [] 就是不再列，测了什么就记什么（新的行排在后面）。行只属于这个作业，别的作业要测同样的参数也各自列' },
        note: { type: 'string', description: '更新记录：这次改了什么、为什么；会展示给用户' },
        attach_runs: { ...idList, description: '可选：要归入这个作业的旧任务，写「runId」（那一轮唯一一项未归入作业的任务）或「runId/任务 id」（见 nightshift_history）' },
      },
      guard: router,
      run: args => service.saveJob(args),
    }),
    tool({
      name: 'nightshift_goal_save',
      description: '新建、修改或删除（delete: true）一个团队目标。目标是团队共用的：同一份代码，每个适用的作业都测它，结果按目标名称跨作业、跨轮对比；新加的目标所有适用的作业下次执行都会测上（返回里列出哪些作业新得到或失去了它）。给出的字段整体替换旧的，没给的不变；表格目标改形状时 keys、metrics 一起给，作业已经列了的行和新的 key 列对不上时，在 job_cases 里一起给出它们的新行。改名会让历史分成两行，少改。团队共用，保存到团队服务。只在用户已在对话里同意后调用。',
      required: ['name', 'reason'],
      properties: {
        name: { type: 'string', description: '目标名称，如「单元测试」「下单接口 p95」；已有的就是修改它' },
        ...GOAL_FIELDS,
        job_cases: { type: 'object', additionalProperties: ROWS, description: '可选，表格目标：同时设定作业自己的行，{ "作业 id": [行, …] }，写法同 nightshift_job_save 的 cases。新建表格目标时用它给各作业列上各自的参数，改 key 列时用它给出对不上的作业的新行' },
        delete: { type: 'boolean', description: '删除这个团队目标（不再有作业测它，各作业列的行一起删，以前的结果留在历史里）' },
        reason: { type: 'string', description: '这次为什么新建、修改或删除；记入目标的更新记录' },
      },
      guard: router,
      run: args => service.saveGoal(args),
    }),
    tool({
      name: 'nightshift_job_merge',
      description: '把一个作业并入另一个：from 的执行历史全部归到 into 下，from 不再有了。条件相同的作业（迁移前的、同事各自建的）要合成一个；合之前先用 nightshift_job_save 把 from 的作业文档里还要的内容合进 into。正在执行的作业不能合。只在用户已在对话里同意后调用。',
      required: ['from', 'into'],
      properties: {
        from: { type: 'string', description: `被并掉的作业：${'作业 id，或照抄它的条件（如「服务 = 订单服务，机器 = xxx 2机，分支 = main」）'}` },
        into: { type: 'string', description: '留下的作业：作业 id' },
        note: { type: 'string', description: '为什么合（如「条件相同，迁移前分成了回归和性能回归」）；记入两边的更新记录' },
      },
      guard: router,
      run: args => service.mergeJob(args.from, args.into, args.note),
    }),
    tool({
      name: 'nightshift_job_archive',
      description: '归档不再测的作业，一次可以很多个；unarchive: true 是取消归档，放回来。归档的作业不再出现在 nightshift_jobs 的作业里，也不能归入任务、加进夜航，作业表默认不显示；定义和历史都保留，它的条件也还占着（不会再建同样的作业，补充作业也不当成缺的）。要归档的写在 jobs 里（作业 id，或照抄条件），或用 match 按条件挑（如「dev 分支的都不测了」写 match [{ name: 分支, values: [dev] }]，没写某个条件的作业按它的默认值算），两个可以一起给。一次调用要么全部归档，要么一个都不动：正在执行的、在进行中的夜航里的作业不能归档，回复会列出它们，不带它们再调一次。调用前把要归档（或放回）的作业列给用户，用户同意后再调用。',
      properties: {
        jobs: { ...idList, maxItems: 500, description: '要归档（或取消归档）的作业：作业 id，或照抄它的条件（如「服务 = 订单服务，机器 = xxx 2机，分支 = main」）' },
        match: {
          type: 'array', maxItems: 20,
          description: '按条件挑作业，写法同团队目标的 when：每条一个特性和它的几个取值，作业每条都对上才算（如 [{ "name": "分支", "values": ["dev"] }, { "name": "服务", "values": ["库存服务"] }]）',
          items: { type: 'object', additionalProperties: false, required: ['name', 'values'], properties: { name: { type: 'string' }, values: { type: 'array', minItems: 1, items: { type: 'string' } } } },
        },
        unarchive: { type: 'boolean', description: 'true：取消归档，把 jobs / match 挑出的已归档作业放回来' },
        note: { type: 'string', description: '为什么归档（如「dev 分支不再维护」），记入每个作业的更新记录；归档时必填' },
      },
      guard: router,
      run: args => (args.unarchive === true
        ? service.unarchiveJobs({ jobs: args.jobs ?? [], match: args.match })
        : service.archiveJobs({ jobs: args.jobs ?? [], match: args.match, note: args.note, noteRequired: true })),
    }),
    tool({
      name: 'nightshift_feature_save',
      description: '新建或修改一个特性，或删除它（delete: true）。特性就是作业条件的名称（如「机器」「分支」），所有有这个名称的条件的作业共用它：说明它是什么，它只对哪些作业有意义（when，适用条件），以及每次执行要不要填一个输入、怎么填。只在某些作业上才有意义的特性写适用条件，如「通信方式」只对 形态 = 分布式 的作业有意义：适用的作业都要有这个条件，别的作业不能有，建作业、补充作业都照这个。例如「机器」的 input 写「填机器编号，用 + 连接，台数和条件一致，如 192+194」，那么条件 机器 = xxx 2机 的作业每次执行都要在任务的 inputs 里填具体哪两台，换台机器还是同一个作业，作业里也不写死地址。改动会影响所有用它的作业（返回里列出）。nightshift_jobs 开头列着现有的特性。特性是团队共用的，保存到团队服务。只在用户已在对话里同意后调用。',
      required: ['name', 'reason'],
      properties: {
        name: { type: 'string', description: '特性名称，就是条件的名称；已有的就是修改它' },
        note: { type: 'string', description: '它是什么、条件的值怎么写（如「跑在什么样的机器上：xxx 单机、xxx 2机」）' },
        input: { type: 'string', description: '每次执行要填的输入怎么填（如「填机器编号，用 + 连接，台数和条件一致，如 192+194」）；写空字符串表示不用每次填' },
        when: { ...GOAL_FIELDS.when, description: '适用条件：这个特性只对哪些作业有意义，如 [{ "name": "形态", "values": ["分布式"] }]（通信方式只有分布式才有）。写法同团队目标的 when，写的是别的特性；适用的作业都要有这个条件，别的作业不能有。写空数组就是所有作业都可以有。已有作业对不上时会被拒绝，先改好作业' },
        value_when: {
          type: 'array', maxItems: 100,
          description: '取值只用于：这个特性的某些取值只用于哪些作业，如 [{ "value": "xxx 特殊", "when": [{ "name": "服务", "values": ["订单服务"] }] }]（xxx 特殊 这种机器只有订单服务用）；「库存服务只用单机」就写在「服务」上：value 库存服务，when 机器 为 xxx 单机。带这个取值的作业都要符合，补充作业不再列出别的组合；那些作业照样可以用别的取值。只写要改的取值，when 写空数组就是取消那个取值的；没写的取值照旧',
          items: { type: 'object', additionalProperties: false, required: ['value', 'when'], properties: { value: { type: 'string' }, when: GOAL_FIELDS.when } },
        },
        blank: { type: 'string', description: '没写时是什么（默认值），新建特性时就和用户定下：如「特性a」写「关」，「形态」写「集中式」。设了以后，是这个值的作业不写这个条件（写着的会去掉；去掉后和别的作业相同的先合并），作业表上空着，执行时告诉 Worker 它就是这个值，补充作业补出的作业也不写它；只有不同于它的才写（特性a = 开）。空字符串：没有默认，只要有作业写了它，每个作业都要写明' },
        value_order: { type: 'array', items: { type: 'string' }, description: '取值顺序，从先到后，如 ["形态b", "形态a"]、["xxx 单机", "xxx 2机", "xxx 4机"]：作业表的默认排序和补充作业列出的组合按这个先后排，没列的取值排在后面、按名称排（数字按大小）；没写这个条件的作业按默认值（blank）所在的位置排，默认值没列就排最前。给了就整个替换，空数组收回（都按名称排）。用户说哪个取值排在前面时设' },
        fill_value: { type: 'string', description: '给还没写这个条件的作业（有适用条件的，只给适用的）一次补上这个值。只用于没有默认（blank）的特性：新加一个维度而它没有「没写就是什么」时，以前的作业的值和用户确认过再补；有默认的用 blank，不要补；补上后和已有作业条件相同的会被拒绝，先用 nightshift_job_merge 合并' },
        in_group: { type: 'boolean', description: '组内对比：true 时作业表里别的条件都相同、只差这类特性的作业是一组，挨在一起对比，可以折叠（如 形态、通信方式都标上，同一服务、同样机器、同一分支的 集中式、分布式 · 通信x、分布式 · 通信y 是一组）；false 取消。用户要求时才设' },
        delete: { type: 'boolean', description: '删除这个特性（用它的作业的条件照旧，只是每次执行不再要填输入）' },
        reason: { type: 'string', description: '这次为什么新建、修改或删除' },
      },
      guard: router,
      run: args => service.saveFeature(args),
    }),
    tool({
      name: 'nightshift_job_gaps',
      description: '补充作业用：按各特性在作业里用到的取值排列组合，按服务列出还没有作业、规则也没排除的组合（以前删掉过的标出来），然后是补充作业的规则（取值只用于、不要的组合）。只在用户要补充作业时用（用户在作业表点「补充作业」，或在对话里要你补），不要自己主动提。',
      concurrent: true,
      guard: router,
      run: () => service.gapsText(),
    }),
    tool({
      name: 'nightshift_job_fill',
      description: '补充作业用：把还没有作业的组合一次建成作业：all: true 是 nightshift_job_gaps 列出的全部，或者在 combinations 里列要补的。每个作业照最接近的作业抄表格目标的行，作业文档留空。只在用户同意补哪些以后调用。',
      properties: {
        all: { type: 'boolean', description: 'true：补上 nightshift_job_gaps 列出的全部组合' },
        combinations: {
          type: 'array', maxItems: 200, description: '要补的组合，每个是一组条件（写法同 nightshift_job_save 的 conditions，连服务一起写全），照 nightshift_job_gaps 列的写',
          items: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } } },
        },
        note: { type: 'string', description: '记在这些作业的更新记录里，如「补充作业：用户同意补上」' },
      },
      guard: router,
      run: args => service.fillGaps(args),
    }),
    tool({
      name: 'nightshift_job_decline',
      description: '记下团队不要的作业组合（add），或撤销（remove）。一条是几个条件加理由：条件写全了是一个作业，少写几个就是一条规则，带着这些条件的组合 nightshift_job_gaps 不再列出，也不能再建成作业（如 服务 = 商城前端、机器 = xxx 2机：前端只有单机部署，哪个分支都不跑 2 机）。能概括成规则的就概括，只写起作用的那几个条件。某个取值只用于某些作业（「xxx 特殊机器只有订单服务用」「库存服务只用单机」）不要在这里逐个排除，用 nightshift_feature_save 的 value_when 记一条。只记这个组合本身没有意义、也做不到的；没跑过、还没跑通、要先验证别的，都不是不要的理由。团队共用，保存到团队服务。只在用户已在对话里同意后调用。',
      properties: {
        add: {
          type: 'array', maxItems: 100,
          items: {
            type: 'object', additionalProperties: false, required: ['conditions', 'reason'],
            properties: {
              conditions: {
                type: 'array', maxItems: 20, description: '条件，写法同 nightshift_job_save 的 conditions，名称和取值照作业里的写',
                items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } },
              },
              reason: { type: 'string', description: '为什么不要，给团队看（如「知识库：商城前端只有单机部署」）' },
            },
          },
        },
        remove: { ...idList, description: '要撤销的不要的组合 id（nightshift_job_gaps 里列着）' },
      },
      guard: router,
      run: args => service.declineJobs({ add: args.add ?? [], remove: args.remove ?? [] }),
    }),
    tool({
      name: 'nightshift_history',
      description: '查看已结束的执行（跨 Session），用于本轮执行中验收和写报告时对比：给 job 列出该作业最近几次执行的代码版本、目标结果、任务和子步骤的结果与耗时；都不给时列出含未归入作业任务的轮次（「其他」）；给 run_id 读那一轮的完整记录（加 task_id 只看一项任务，含结果详情）。还没开始执行时只列出有哪些执行和其中的任务（给 attach_runs 用），不给结果，也不能读 run_id。',
      properties: {
        job: { type: 'string', description: '作业 id，或照抄它的条件（如「服务 = 订单服务，机器 = xxx 2机，分支 = main」）' },
        run_id: { type: 'string' },
        task_id: { type: 'string' },
        limit: { type: 'number', description: '列出几次，默认 5，最多 20' },
      },
      concurrent: true,
      guard: router,
      run: (args, agent) => service.historyText(agent.id, { job: args.job || null, runId: args.run_id || null, taskId: args.task_id || null, limit: args.limit }),
    }),
    tool({
      name: 'nightshift_result_edit',
      description: '改一次已经结束的执行里记下的目标结果或代码版本：记错了、记漏了、写法不对（如作业文档改了 value 的写法，旧结果也照新写法改）。作业表、历史、对照和团队执行记录都跟着变。run_id 从 nightshift_history 里看。普通目标只写要改的字段，没写的（status / value / number / note）保留原来的；表格目标写要改的行，每行写全，没写的行不动。本轮进行中的任务不用它，用 nightshift_accept 的 goals 更正。只在用户要求或已在对话里同意后调用。',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string' },
        task_id: { type: 'string', description: '那一轮里的任务 id；那一轮只有一项任务归入作业时可以省略' },
        goals: { ...goalResults, description: '要改的目标结果，name 照目标名称写' },
        revision: { ...revision, description: '要改的代码版本' },
      },
      guard: router,
      run: args => service.editResults({ runId: args.run_id, taskId: args.task_id || null, goals: args.goals, revision: args.revision }),
    }),
    tool({
      name: 'nightshift_begin',
      description: '开始执行用户确认过的计划（所有任务进入「未下发」）。只开始，不会下发任何任务。计划编写中或写好了还没确认的不能开始。',
      guard: router,
      run: (_args, agent) => service.begin(agent.id),
    }),
    tool({
      name: 'nightshift_dispatch',
      description: '把本轮一项任务下发给一个新的 Worker subagent。任务必须未下发，且依赖都已验收为完成（依赖验收为失败、受阻或被跳过时不能下发，用 nightshift_skip 跳过）。restart=true 仅在原 Worker 已失效（如宿主重启）或你查看现场后确认它卡住时使用：中断旧 Worker 并用新 Worker 重做。',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        restart: { type: 'boolean' },
        previousCardsCleaned: { type: 'boolean', description: '夜航重启换卡时须确认原 Worker 已停用旧卡、旧环境已清理且新卡现场可用，才传 true。' },
        resources: { ...resources, description: '普通任务用到服务器时填写。未填按任务「机器」输入登记整机，重启沿用原登记；夜航不填，不登记。' + resources.description },
        confirmIds,
        roles: { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 40 }, description: '仅普通任务按输入登记时，已知角色请填写，如 {"194":"云","192":"边"}。只标注本次已分配的机器，不扩大授权。' },
        cards: {
          type: 'object',
          additionalProperties: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string' } },
          description: '夜航排班里写了张数的任务必填：每台机器用哪几张卡，张数和排班一致，如 { "194": ["5"] }。先按知识库查现场哪几张空着；今晚列了卡的机器只能从授权的卡里选，今晚别的任务正占着的不能用（可以下发的提示里列了可选的）。重新下发不写就沿用原来的卡',
        },
      },
      concurrent: true,
      guard: router,
      run: (args, agent, exec) => service.dispatch(agent.id, args.task_id, { parent: agent, signal: exec.signal, restart: args.restart === true, cards: args.cards, previousCardsCleaned: args.previousCardsCleaned === true, resources: args.resources, roles: args.roles, confirmIds: args.confirmIds }),
    }),
    tool({
      name: 'nightshift_followup',
      description: '向任务的原 Worker 追问或补充要求（执行中或待验收的任务），保留其上下文；Worker 会提交新的结果版本。默认在下一步送达，不打断前台命令。紧急纠偏用 interrupt=true，用户要求提前结束时自动打断并让原 Worker 收尾。只想了解进展时直接查看现场。',
      required: ['task_id', 'message'],
      properties: {
        task_id: { type: 'string' },
        message: { type: 'string', description: '缺什么、要怎样补充' },
        interrupt: { type: 'boolean', description: '紧急时中断当前前台命令再追问' },
        cards: { type: 'object', additionalProperties: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string' } }, description: '夜航原 Worker 换卡：按 dispatch 的格式填写完整的新分配，保持机器和张数；框架更新本轮分配后通知 Worker。' },
        previousCardsCleaned: { type: 'boolean', description: '换卡时须确认原 Worker 已停用旧卡等待指示、旧环境已清理且新卡现场可用，才传 true。' },
      },
      guard: router,
      run: (args, agent, exec) => service.followup(agent.id, args.task_id, args.message, { parent: agent, signal: exec.signal, interrupt: args.interrupt === true, cards: args.cards, previousCardsCleaned: args.previousCardsCleaned === true }),
    }),
    tool({
      name: 'nightshift_extend',
      description: '查看现场后确认工作只是慢、没有卡住时，给执行中的子步骤（或省略 step_id 给整个任务）一个新的时限：从现在起再给 minutes 分钟，到时仍未完成会再提醒你。',
      required: ['task_id', 'minutes'],
      properties: {
        task_id: { type: 'string' },
        step_id: { type: 'string', description: '执行中的子步骤 id；省略表示整个任务' },
        minutes: { type: 'number', description: '从现在起再给多少分钟' },
        reason: { type: 'string', description: '你看到了什么、为什么判断它只是慢；会展示给用户' },
      },
      guard: router,
      run: (args, agent) => service.extend(agent.id, args.task_id, args.step_id || null, args.minutes, args.reason),
    }),
    tool({
      name: 'nightshift_pause',
      description: '用户在对话里要你暂停时（如「做完这个就停」「跑完第一个先停下来，我看看」）用它暂停执行：之后不再下发新任务（要先下发的先下发再暂停），执行中的照常跑完、照常验收，框架也不催你下发。暂停后把结果和你的看法告诉用户，等用户答复；用户说继续再用 resume: true 恢复，接着下发。夜航不能暂停。',
      properties: {
        note: { type: 'string', description: '用户为什么要停（如「先确认第一个的思路和结果」）；暂停时必填' },
        resume: { type: 'boolean', description: 'true：用户说继续了，恢复执行' },
      },
      guard: router,
      run: (args, agent) => service.pause(agent.id, { resume: args.resume === true, note: args.note }),
    }),
    tool({
      name: 'nightshift_accept',
      description: '验收任务的最新结果。验收表示你审阅过并认可其如实性，失败或阻塞的结果也可以如实验收；证据不足时改用 nightshift_followup。验收过的目标结果会记到作业下；Worker 报的目标结果不对或缺了，可以在这里用 goals / revision 更正（理由写进 notes）。',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        environmentCleaned,
        notes: { type: 'string', description: '验收意见：实际覆盖、跳过的步骤及原因、遗留问题' },
        goals: { ...goalResults, description: '可选：更正或补上的目标结果' },
        revision: { ...revision, description: '可选：更正或补上的代码版本' },
      },
      guard: router,
      run: (args, agent) => service.accept(agent.id, args.task_id, args.notes, { goals: args.goals, revision: args.revision, environmentCleaned: args.environmentCleaned }),
    }),
    tool({
      name: 'nightshift_skip',
      description: '本轮不做某项任务，需要写明原因，会展示给用户。未下发的直接跳过；执行中的会立刻中断 Worker（提前结束时先用 nightshift_followup 让它收尾）。用户要求提前结束后，原 Worker 应收尾追问交来的 done 报告也用它记为跳过，报告留在任务里；别的待验收结果用 nightshift_accept。',
      required: ['task_id', 'reason'],
      properties: { task_id: { type: 'string' }, reason: { type: 'string' }, environmentCleaned },
      guard: router,
      run: (args, agent) => service.skip(agent.id, args.task_id, args.reason, { environmentCleaned: args.environmentCleaned }),
    }),
    tool({
      name: 'nightshift_finish',
      description: '所有任务都已验收或跳过后，保存本轮最终报告（Markdown），本轮结束。返回每项任务本轮与上一次的对照（作业的任务含各目标本轮与此前的结果）、本轮 Worker 提交的经验和实测耗时，供你向用户说明变化、提出作业和知识库的改动。',
      required: ['report'],
      properties: { report: { type: 'string', description: '开头按作业写各目标和此前结果相比的变化（nightshift_status 里有）；然后区分已完成、失败、未验证和遗留问题，并引用各任务结果与产物' } },
      guard: router,
      run: (args, agent) => service.finish(agent.id, args.report),
    }),
    tool({
      name: 'nightshift_report',
      description: 'Worker 汇报进度或结果。kind=progress 只更新进度；done / blocked / failed 提交一个结果版本并通知 Router。每开始、完成一个子步骤都应及时用 steps 更新状态。提交结果时不能留下 pending 或 running；可随结果一起补报，未执行的标 skipped 并说明原因。',
      required: ['kind', 'summary'],
      properties: {
        kind: { type: 'string', enum: ['progress', 'done', 'blocked', 'failed'] },
        summary: { type: 'string', description: 'progress：当前在做什么；结果：结论摘要' },
        details: { type: 'string', description: '结果的完整内容与证据（仅结果需要）' },
        artifacts: {
          type: 'array', maxItems: 50,
          items: {
            type: 'object', additionalProperties: false, required: ['label', 'target'],
            properties: { label: { type: 'string' }, target: { type: 'string', description: '路径、URL 或其他稳定引用' } },
          },
        },
        issues: { ...idList, description: '未解决问题、缺失证据、需要用户决定的事' },
        lessons: { ...idList, description: '以后同类任务也用得上的经验，每条写成「现象 → 原因 → 做法」；只写这次真正验证过的，没有就不填' },
        goals: goalResults,
        revision,
        steps: {
          type: 'array', maxItems: 50,
          description: '本次变化的子步骤状态',
          items: {
            type: 'object', additionalProperties: false, required: ['stepId', 'status'],
            properties: {
              stepId: { type: 'string' },
              status: { type: 'string', enum: STEP_STATUSES },
              summary: { type: 'string', description: '一句话说明（跳过或失败时写原因）' },
            },
          },
        },
      },
      concurrent: true,
      guard: worker,
      run: (args, agent) => service.report(agent.id, args),
    }),
    tool({
      name: 'nightshift_knowledge',
      description: '列出夜班知识库的条目（Router 积累的经验、规定和可复用脚本，由团队服务统一保存）。常驻/ 下的是常驻规定，scripts/ 下的是脚本（带本机路径）。还没按结构写的条目（没有说明、长正文没分节、某节太长）标着［要整理：…］，unfit: true 只列这些，不用读条目就知道要整理哪些。要找某类经验而不知道准确条目路径时，用 nightshift_knowledge_search；这里的 query 只为兼容旧调用保留。',
      properties: {
        query: { type: 'string', description: '可选，匹配路径、标题、说明或正文；新的搜索请用 nightshift_knowledge_search' },
        unfit: { type: 'boolean', description: '只列还要整理的条目（整理知识库时用）' },
      },
      concurrent: true,
      guard: reader,
      run: async args => {
        const all = await knowledge.list({ query: args.query ?? '' })
        const items = args.unfit ? all.filter(item => item.unfit.length) : all
        if (items.length === 0) return args.unfit ? '没有要整理的条目：都有说明，长正文都分了节。' : args.query ? '知识库里没有匹配的条目。' : '知识库还是空的。'
        const shown = items.slice(0, 40)
        return [
          ...(args.unfit ? [`有 ${items.length} 个条目要整理${items.length > shown.length ? '，先列 40 个' : ''}：`] : []),
          ...shown.map(item => `- ${item.id}${item.pinned ? ' [常驻]' : ''}${item.script ? ` [脚本 ${item.file}]` : ''} · ${item.title}${item.description ? ` — ${item.description}` : ''}${item.unfit.length ? `［要整理：${item.unfit.join('；')}］` : ''}`),
        ].join('\n')
      },
    }),
    tool({
      name: 'nightshift_knowledge_search',
      description: '全文搜索夜班知识库：不知道准确条目路径，或需要找某类工作的流程、已知的坑、机器和配置做法时，先用它搜索，再按返回的 entry 用 nightshift_knowledge_read 读。匹配路径、标题、说明和正文，返回匹配位置（正文命中在哪几节）和片段；只要命中的那部分时，用 nightshift_knowledge_read 的 sections 只读那几节。上下文里的知识库目录只是概览，不能代替这个搜索。',
      required: ['query'],
      properties: { query: { type: 'string', description: '要找的内容，如「共享机器」「订单服务压测」「端口冲突」；匹配路径、标题、说明或正文' } },
      concurrent: true,
      guard: reader,
      run: async args => {
        const items = await knowledge.search(args.query)
        if (items.length === 0) return `知识库里没有匹配「${String(args.query ?? '').trim()}」的条目。`
        const shown = items.slice(0, 20)
        return [
          `找到 ${items.length} 条匹配条目${items.length > shown.length ? '，显示前 20 条' : ''}。按 entry 用 nightshift_knowledge_read 读；正文命中的节可以用 sections 直接读：`,
          ...shown.flatMap(item => [
            `- ${item.title}（entry: ${item.id}）${item.pinned ? ' [常驻]' : ''}${item.script ? ` [脚本 ${item.file}]` : ''}`,
            `  ${item.description ? `${item.description}\n  ` : ''}匹配${item.matches.join('、')}：${item.excerpt}`,
          ]),
        ].join('\n')
      },
    }),
    tool({
      name: 'nightshift_knowledge_read',
      description: `按路径（entry，如「订单服务压测」「常驻/共享机器规矩」）渐进读取知识库条目，只读要用的部分，别把整个条目都拉进上下文：正文不超过 ${SECTION_LIMIT} 字的一次给全文；更长的先给说明、概要和目录（各节名称和字数），再用 sections 读要用的节（写节名或目录里的序号，可一次读几节）。脚本条目默认只给说明和本机文件路径：部署或执行前核查相关代码，给 code=true（用 lines 读一段，每次最多 ${CODE_LIMIT} 字）。给 version 时读取那次保存后的旧版本（用户要改回去时用）。`,
      required: ['entry'],
      properties: {
        entry: { type: 'string' },
        sections: { type: 'array', items: { type: 'string' }, description: '要读的节：目录里的节名或序号，如 ["标准流程", "已知的坑"]；["全部"] 读整篇，只在要整篇重写或整理这个条目时用' },
        code: { type: 'boolean', description: '脚本条目：读脚本代码（部署或执行前核查关键实现）' },
        lines: { type: 'string', description: '和 code 一起用：读哪几行，如 "1-200"、"201-"；不给就从第 1 行读，每次最多 ' + CODE_LIMIT + ' 字' },
        version: { type: 'string', description: '可选：版本历史里的时间，读取那次保存后的版本' },
      },
      concurrent: true,
      guard: reader,
      run: async args => {
        const record = await knowledge.read(args.entry, { version: args.version || undefined })
        // Pieces are cut from the entry as saved, its {个人:…} marks in place; what is given has this machine's values.
        const parts = record.script ? splitScript(record.body) : null
        const text = parts ? parts.notes : record.body
        const heading = `# ${record.title}（${record.id}）${record.pinned ? '［常驻］' : ''}${args.version ? `［${args.version} 保存的版本］` : ''}${record.description ? `\n${record.description}` : ''}`
        const own = shown => {
          const names = namesIn(shown)
          if (names.length === 0) return ''
          const missing = personal.missing(shown)
          return `\n个人配置：${names.map(name => `${name}${missing.includes(name) ? '（本机没填，原样保留成 {个人:…}）' : ''}`).join('、')}。下面已换成本机用户填的值；改这个条目时这些地方照样写成 ${names.map(markOf).join('、')}。${missing.length ? '要用到没填的，问用户后用 nightshift_personal_save 存下。' : ''}`
        }
        if (args.code) {
          if (!parts) throw fail('invalid-request', `「${record.id}」不是脚本条目，没有代码；读正文用 sections`)
          const piece = codeLines(parts.code, args.lines)
          const more = piece.to < piece.total ? `还有第 ${piece.to + 1}–${piece.total} 行，用 lines: "${piece.to + 1}-" 接着读。` : '已读到最后一行。'
          return `${heading}\n脚本文件：${record.file ?? record.title}，第 ${piece.from}–${piece.to} 行（共 ${piece.total} 行）。${more}${own(piece.text)}\n\n\`\`\`\n${personal.fill(piece.text)}\n\`\`\``
        }
        const script = parts
          ? `\n脚本文件：${record.file ?? record.title}${record.edited ? '（本机文件被直接改过，以文件为准）' : ''}，共 ${parts.code.replace(/\n$/, '').split('\n').length} 行、${parts.code.length} 字。部署或执行前用 code: true 核查相关代码，运行后核实实际生效条件。`
          : ''
        const list = pieces(text)
        const line = item => `${list.indexOf(item) + 1}. ${item.name}（${item.size} 字）`
        if (args.sections !== undefined && args.sections !== null) {
          const chosen = pick(list, args.sections)
          const shown = chosen.map(item => (/（第 \d+\/\d+ 部分）$/.test(item.name) ? `—— ${item.name} ——\n${item.text}` : item.text)).join('\n\n')
          const rest = list.filter(item => !chosen.includes(item)).map(line)
          return `${heading}${script}${own(shown)}\n\n${personal.fill(shown)}${rest.length ? `\n\n---\n其余各节：${rest.join('、')}` : ''}`
        }
        const recent = record.changes.slice(-5).reverse().map(item => `- ${item.at}${item.author ? ` · ${item.author}` : ''}`).join('\n')
        const changes = recent ? `\n\n---\n最近更新：\n${recent}` : ''
        if (text.trim().length <= SECTION_LIMIT) return `${heading}${script}${own(text)}\n\n${personal.fill(text)}${changes}`
        const overview = list.find(item => item.overview && !/（第 \d+\/\d+ 部分）$/.test(item.name))
        const sectioned = outline(text).sections.length > 0
        return [
          `${heading}${script}${overview ? own(overview.text) : ''}`,
          '',
          sectioned
            ? `正文共 ${text.trim().length} 字，分 ${list.length} 节。先看概要和目录，再用 sections 读要用的节（节名或序号，可一次读几节），用不到的不读：`
            : `正文共 ${text.trim().length} 字，没有分节（还没按「概要 + 分节」写），分成 ${list.length} 部分。用 sections 读要用的部分（序号或名称）：`,
          ...(overview ? ['', personal.fill(overview.text), '', '目录：'] : []),
          ...list.map(item => (item === overview ? `${line(item)}，上面已给出` : line(item))),
        ].join('\n') + changes
      },
    }),
    tool({
      name: 'nightshift_knowledge_save',
      description: `新建知识库条目（给 path、title、description 与 body），或更新已有条目（给 entry，以及要改的 title / description，正文改几处给 edits，整篇重写才给 body）。知识库是渐进读的：上下文的目录里只有各条目的说明，读条目先给概要和目录，再只读要用的节，所以条目要按这个结构写，不合的保存会被拒绝：description 一句话（不超过 ${DESCRIPTION_LIMIT} 字）说明这个条目什么时候用，读的人靠它决定要不要读；${SHAPE}。脚本条目的说明也一样，脚本代码不算在内。path 放在 常驻/ 下就是常驻规定（通用规定）：全文每一轮都放进 Router 和 Worker 的上下文，压缩后也会补回，所有常驻条目合计不超过 8000 字。收可复用脚本时给 file（脚本文件的完整路径）：新建在 scripts/<文件名去掉后缀> 下，标题就是文件名，body 写脚本的说明（用途、参数、输出、部署在哪），脚本全文自动附在说明后面，本机知识库的 scripts/ 里会有一份能直接运行的文件；更新脚本给 entry 和 file（文件名不变）。写出文件的流程和脚本，日志、结果这类文件名要带年月日时分秒的时间戳，不能用每次都一样的固定文件名，保存前检查并改好。每个人不一样的值（各人的账号、密码、目录）写成 {个人:名称}（如 {个人:实验室账号}），各人在夜班页面上填自己的；内容里出现本机用户填的值会被拒绝。保存后团队成员都会看到。只在用户已在对话里同意这次改动后调用。`,
      properties: {
        entry: { type: 'string', description: '更新已有条目时给它的路径；新建时省略' },
        path: { type: 'string', description: '新建时给：条目的路径，如「订单服务压测」，常驻规定写成「常驻/名称」，脚本写成「scripts/名称」（给了 file 可以省略）；最多四层，不能含 \\ : * ? " < > |；空格和点会换成 -，建好后不能改' },
        title: { type: 'string', description: '标题；新建时省略则用路径的最后一段。脚本的标题是它的文件名（如 ns_server_status.py）' },
        description: { type: 'string', description: `一句话（不超过 ${DESCRIPTION_LIMIT} 字）说明这个条目什么时候用，列在上下文的知识库目录里；新建时必须给，已有条目没有说明的，改它时一起补上` },
        body: { type: 'string', description: `Markdown 正文，整篇：新建时给，或整篇重写时给；只改几处用 edits。超过 ${SECTION_LIMIT} 字的要写成开头概要加 ## 分节。脚本条目里是说明，不用贴脚本` },
        edits: {
          type: 'array',
          description: '更新已有条目时只改正文的几处，别的一字不动（和 body 只给一个）：每处 old 是现在正文里的一段原文，照 nightshift_knowledge_read 读到的抄（空格、换行一样，个人配置读到的值照抄就行；只读了要改的那一节也行），在正文里只能出现一次（出现多次就多带几句前后文），换成 new（空字符串就是删掉这段）。要追加就把要接在后面的那一段原文当 old，new 写原文加新内容。几处按顺序改，有一处对不上（条目被别人改过）就都不改，先重读再改。脚本条目也能改脚本那个代码块；给了 file 就以文件为准',
          items: { type: 'object', required: ['old', 'new'], properties: { old: { type: 'string' }, new: { type: 'string' } } },
        },
        file: { type: 'string', description: '可选：收进或更新脚本时，本机脚本文件的完整路径（文本脚本，如 .py / .sh）' },
        source: {
          type: 'object', required: ['runId', 'taskId'], additionalProperties: false,
          description: '从已归档的团队执行沉淀知识时标明本次修改的确切来源；其他来源省略，不要猜。',
          properties: {
            runId: { type: 'string', description: '已同步的团队执行 id' },
            taskId: { type: 'string', description: '那次执行中的任务 id' },
            lesson: { type: 'string', description: '如依据某条 Worker 经验，原样照抄那一条；否则省略' },
          },
        },
      },
      guard: router,
      run: async args => {
        const record = await knowledge.save(args)
        // How it reads now, so the Router sees the shape it saved.
        const saved = record.pinned ? null : await knowledge.read(record.id)
        const notes = saved ? (saved.script ? splitScript(saved.body)?.notes ?? '' : saved.body).trim() : ''
        const readsAs = () => (!saved ? '' : notes.length <= SECTION_LIMIT
          ? `正文 ${notes.length} 字，读时一次给全文。`
          : outline(notes).sections.length
            ? `正文 ${notes.length} 字，读时先给概要和目录：${pieces(notes).map(item => `${item.name}（${item.size} 字）`).join('、')}。`
            : `正文 ${notes.length} 字，还没分节，读时分 ${pieces(notes).length} 部分；沉淀时可以向用户提出整理成概要加分节。`)
        const renamed = args.path && record.id !== String(args.path).trim() ? `路径里的空格和点换成了 -，以后用 ${record.id} 指代它。` : ''
        return `已保存知识库条目「${record.title}」（${record.id}）。${renamed}${record.file ? `脚本文件在 ${record.file}，之后按这个路径用它。` : ''}${readsAs()}`
      },
    }),
    tool({
      name: 'nightshift_knowledge_delete',
      description: '删除一个知识库条目（常驻或按需）。只在用户已在对话里同意后调用。最后一版会保留，需要时可用 nightshift_knowledge_read 加 version 和 sections: ["全部"] 读回再重新保存；删除后它不再出现在列表和上下文里。路径不能改：要换路径就新建一个再删掉旧的。',
      required: ['entry'],
      properties: {
        entry: { type: 'string' },
      },
      guard: router,
      run: async args => {
        const record = await knowledge.remove(args.entry)
        return `已删除知识库条目「${record.title}」（${record.id}）。最后一版已保留：要恢复，用 nightshift_knowledge_read entry=${record.id} version=${record.updatedAt} sections=["全部"] 读回后重新保存（path 传 ${record.id}${record.script ? '，脚本代码用 code: true 读' : ''}）。`
      },
    }),
    tool({
      name: 'nightshift_personal_save',
      description: '把这位用户自己的值存进本机的个人配置：知识库里 {个人:名称} 的地方，读条目、写脚本文件时换成这些值。只存在这台电脑上，不同步给别人，每个人的 Router 存各自的。用户在对话里给了自己的账号、密码这类值，或你把条目里写死的这类值改成 {个人:名称} 时，把原来的值存进来。给空值清掉一项；没给的不变。',
      required: ['values'],
      properties: {
        values: { type: 'object', additionalProperties: { type: 'string' }, description: '{ 名称: 值 }，名称和知识库里 {个人:名称} 的一致，如 { "实验室账号": "wang" }；值照用户给的原样存' },
      },
      guard: router,
      run: async args => {
        let result
        await knowledge.refill(async () => { result = await personal.update(args.values) })
        const used = new Set((await knowledge.usage()).flatMap(entry => entry.names))
        const unused = result.set.filter(name => !used.has(name))
        return [
          result.set.length ? `已存进本机的个人配置：${result.set.join('、')}（只在这台电脑上，不同步）。` : '',
          result.cleared.length ? `清掉了：${result.cleared.join('、')}。` : '',
          unused.length ? `知识库里还没有 ${unused.map(markOf).join('、')}，条目里用到的地方要写成这样才会换成这些值。` : '',
        ].filter(Boolean).join('') || '没有变化。'
      },
    }),
  ]
}

import { STEP_STATUSES, fail } from './model.js'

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

export function createTools({ service, templates }) {
  const router = agent => {
    if (service.workerOf(agent.id)) throw fail('router-only', 'Worker 只能用 nightshift_report 汇报自己的任务')
    if (!service.isEntered(agent.id)) throw fail('not-entered', '当前 Session 不在夜班模式；请用户输入 /nightshift 进入')
    service.noteRouter(agent.id)
  }
  const worker = agent => {
    if (!service.workerOf(agent.id)) throw fail('worker-only', '只有夜班下发的 Worker 可以调用')
  }
  const reader = agent => {
    if (!service.isEntered(agent.id) && !service.workerOf(agent.id)) throw fail('not-entered', '模板只对夜班的 Router 与 Worker 开放')
  }

  return [
    tool({
      name: 'nightshift_status',
      description: '读取夜班当前状态：阶段、计划、本轮各任务状态、子步骤、最新结果与待办提示。给 task_id 时返回该任务的完整定义、全部结果、追问与验收记录。',
      properties: { task_id: { type: 'string', description: '可选：只看这一项任务的完整记录' } },
      concurrent: true,
      guard: router,
      run: (args, agent) => service.routerStatus(agent.id, args.task_id || null),
    }),
    tool({
      name: 'nightshift_plan',
      description: '保存计划草稿（每次保存生成新版本）。用户在右侧面板确认之后才能开始执行。一个需求默认一个任务、过程写成子步骤；彼此独立的事才拆成多个任务。任务只写用户原话、目标、交付物、依赖和子步骤，不写具体命令。',
      required: ['requirement', 'summary', 'tasks'],
      properties: {
        requirement: { type: 'string', description: '讨论后的完整需求与约束（含用户本次的具体指示：分支、机器、测试例等）' },
        summary: { type: 'string', description: '一两句话的计划摘要' },
        templates: { ...idList, description: '本计划参考过的模板 templateId（只填真正读过的）' },
        job: {
          type: 'object', additionalProperties: false, required: ['id'],
          description: '这项工作归入哪个作业（会反复跑的同一项工作，用于跨轮对比）：已有作业只给 id；新建时同时给 name 和 description。临时的零散工作可以不填，归档到「其他」',
          properties: {
            id: { type: 'string', description: '小写字母、数字、连字符' },
            name: { type: 'string', description: '新建时必填，如「192 每晚压测」' },
            description: { type: 'string', description: '这项工作是什么、在哪些机器上' },
          },
        },
        tasks: {
          type: 'array', minItems: 1, maxItems: 64,
          items: {
            type: 'object', additionalProperties: false,
            required: ['id', 'title', 'originalPrompt', 'goal', 'deliverables'],
            properties: {
              id: { type: 'string', description: '小写字母、数字、连字符，计划内唯一' },
              title: { type: 'string' },
              originalPrompt: { type: 'string', description: '这项任务对应的用户原话，尽量逐字引用；拆不开时放完整原始需求' },
              goal: { type: 'string', description: 'Worker 要达成的目标和必要背景' },
              deliverables: { ...idList, minItems: 1, description: '验收时必须看到的结果或材料' },
              dependsOn: { ...idList, description: '前置任务 id' },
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
                    limitBasis: { type: 'string', description: '时限怎么来的，如「模板：192 上拉起约 5.5 分钟」「上一轮实测 38 分钟」「估计，没有实测」；会展示给用户，超时提醒里也会带上' },
                  },
                },
              },
            },
          },
        },
      },
      guard: router,
      run: (args, agent) => service.savePlan(agent.id, args),
    }),
    tool({
      name: 'nightshift_plan_from',
      description: '把以前执行过的计划带进当前 Session，保存成新的草稿：source 给作业 id 时取这个作业最近一次执行（不论在哪个 Session）的计划，给 runId 时取那一轮的。作业、任务和子步骤的 id 原样保留，对比照常对齐。返回完整的计划内容，按这次的情况改好后用 nightshift_plan 整份保存；用户照常在面板确认。用户要重跑以前的工作时用它，不要凭记忆重写计划。',
      required: ['source'],
      properties: { source: { type: 'string', description: '作业 id（如 bench-192）或执行记录的 runId（nightshift_history 里有）' } },
      guard: router,
      run: (args, agent) => service.copyPlan(agent.id, args.source),
    }),
    tool({
      name: 'nightshift_jobs',
      description: '列出或搜索作业（会反复跑的同一项工作），附每个作业最近一轮的结果，以及现在所有 Session 里正在执行的轮次。讨论需求时先查，判断这次属于哪个作业。',
      properties: { query: { type: 'string', description: '可选，匹配 id、名称或说明' } },
      concurrent: true,
      guard: router,
      run: args => service.jobsText(args.query),
    }),
    tool({
      name: 'nightshift_history',
      description: '查看已结束的执行（跨 Session）：给 job_id 列出该作业最近几轮各任务和子步骤的结果与耗时；都不给时列出「其他」；给 run_id 读那一轮的完整记录（加 task_id 只看一项任务，含结果详情）。',
      properties: {
        job_id: { type: 'string' },
        run_id: { type: 'string' },
        task_id: { type: 'string' },
        limit: { type: 'number', description: '列出几轮，默认 5，最多 20' },
      },
      concurrent: true,
      guard: router,
      run: args => service.historyText({ jobId: args.job_id || null, runId: args.run_id || null, taskId: args.task_id || null, limit: args.limit }),
    }),
    tool({
      name: 'nightshift_job_save',
      description: '新建作业或修改已有作业的名称、说明；attach_runs 可以把以前的执行（runId，见 nightshift_history）归入这个作业，让第一次对比就有数据。新建作业通常直接在 nightshift_plan 的 job 里完成。',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string', description: '小写字母、数字、连字符' },
        name: { type: 'string', description: '新建时必填' },
        description: { type: 'string' },
        attach_runs: { ...idList, description: '要归入这个作业的旧执行 runId' },
      },
      guard: router,
      run: args => service.saveJob(args),
    }),
    tool({
      name: 'nightshift_begin',
      description: '为已确认的计划开始新一轮执行（创建本轮的任务记录，所有任务进入「未下发」）。只创建记录，不会下发任何任务。',
      guard: router,
      run: (_args, agent) => service.begin(agent.id),
    }),
    tool({
      name: 'nightshift_dispatch',
      description: '把本轮一项任务下发给一个新的 Worker subagent。任务必须未下发且依赖都已验收。restart=true 仅在原 Worker 已失效（如宿主重启）或你查看现场后确认它卡住时使用：中断旧 Worker 并用新 Worker 重做。',
      required: ['task_id'],
      properties: { task_id: { type: 'string' }, restart: { type: 'boolean' } },
      concurrent: true,
      guard: router,
      run: (args, agent, exec) => service.dispatch(agent.id, args.task_id, { parent: agent, signal: exec.signal, restart: args.restart === true }),
    }),
    tool({
      name: 'nightshift_followup',
      description: '向任务的原 Worker 追问或补充要求，保留其上下文；Worker 会提交新的结果版本。',
      required: ['task_id', 'message'],
      properties: { task_id: { type: 'string' }, message: { type: 'string', description: '缺什么、要怎样补充' } },
      guard: router,
      run: (args, agent, exec) => service.followup(agent.id, args.task_id, args.message, { parent: agent, signal: exec.signal }),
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
      name: 'nightshift_accept',
      description: '验收任务的最新结果。验收表示你审阅过并认可其如实性，失败或阻塞的结果也可以如实验收；证据不足时改用 nightshift_followup。',
      required: ['task_id'],
      properties: { task_id: { type: 'string' }, notes: { type: 'string', description: '验收意见：实际覆盖、跳过的步骤及原因、遗留问题' } },
      guard: router,
      run: (args, agent) => service.accept(agent.id, args.task_id, args.notes),
    }),
    tool({
      name: 'nightshift_skip',
      description: '本轮不做某项任务（未下发或执行中；执行中的 Worker 会被中断）。需要写明原因，会展示给用户。',
      required: ['task_id', 'reason'],
      properties: { task_id: { type: 'string' }, reason: { type: 'string' } },
      guard: router,
      run: (args, agent) => service.skip(agent.id, args.task_id, args.reason),
    }),
    tool({
      name: 'nightshift_finish',
      description: '所有任务都已验收或跳过后，保存本轮最终报告（Markdown），本轮结束。返回本轮 Worker 提交的经验和实测耗时，以及同一作业上一次完成的执行，供你向用户说明变化、提出模板改动。',
      required: ['report'],
      properties: { report: { type: 'string', description: '开头写和同一作业上一次执行相比的变化（nightshift_status 里有对照）；然后区分已完成、失败、未验证和遗留问题，并引用各任务结果与产物' } },
      guard: router,
      run: (args, agent) => service.finish(agent.id, args.report),
    }),
    tool({
      name: 'nightshift_report',
      description: 'Worker 汇报进度或结果。kind=progress 只更新进度；done / blocked / failed 提交一个结果版本并通知 Router。每开始、完成一个子步骤都应及时用 steps 更新状态。',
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
      name: 'nightshift_templates',
      description: '列出或搜索夜班的 Markdown 提示词模板（Router 积累的验证经验）。',
      properties: { query: { type: 'string', description: '可选，匹配名称、说明或正文' } },
      concurrent: true,
      guard: reader,
      run: async args => {
        const items = await templates.list({ query: args.query ?? '' })
        if (items.length === 0) return args.query ? '没有匹配的模板。' : '还没有模板。'
        return items.slice(0, 30).map(item => `- ${item.id} · ${item.pinned ? '[常驻] ' : ''}${item.name}${item.description ? ` — ${item.description}` : ''}`).join('\n')
      },
    }),
    tool({
      name: 'nightshift_template_read',
      description: '按 templateId 读取模板正文，末尾附最近的更新记录。给 version 时读取那次保存后的旧版本（用户要改回去时用）。',
      required: ['templateId'],
      properties: {
        templateId: { type: 'string' },
        version: { type: 'string', description: '可选：更新记录里的时间，读取那次保存后的版本' },
      },
      concurrent: true,
      guard: reader,
      run: async args => {
        const record = await templates.read(args.templateId, { version: args.version || undefined })
        const recent = record.changes.slice(-5).reverse().map(item => `- ${item.at} ${item.note}`).join('\n')
        return `# ${record.name}（${record.id}）${record.pinned ? '［常驻］' : ''}${record.description ? `\n${record.description}` : ''}\n\n${record.body}${recent ? `\n\n---\n最近更新：\n${recent}` : ''}`
      },
    }),
    tool({
      name: 'nightshift_template_save',
      description: '新建模板（省略 templateId，需要 name 与 body），或更新已有模板的 name / description / body / pinned。pinned=true 的是常驻模板（通用规定）：全文每一轮都放进 Router 和 Worker 的上下文，压缩后也会补回，所有常驻模板合计不超过 8000 字。只在用户已在对话里同意这次改动后调用。',
      required: ['note'],
      properties: {
        templateId: { type: 'string', description: '更新已有模板时给；新建时省略' },
        id: { type: 'string', description: '新建时可选：给模板一个有意义的 id（小写字母、数字、连字符，如 bench-192），创建后不能改；省略则按名称自动生成' },
        name: { type: 'string' },
        description: { type: 'string' },
        body: { type: 'string', description: 'Markdown 正文' },
        pinned: { type: 'boolean', description: 'true：常驻（通用规定，每轮注入）；false：按需模板（需要时读取）。更新时省略表示不变' },
        note: { type: 'string', description: '更新记录：这次改了什么、依据是哪一轮的哪条经验；会展示给用户' },
      },
      guard: router,
      run: async args => {
        const record = await templates.save(args)
        return `已保存模板「${record.name}」（templateId: ${record.id}）。`
      },
    }),
    tool({
      name: 'nightshift_template_delete',
      description: '删除一份模板（常驻或按需）。只在用户已在对话里同意后调用。最后一版会保留，需要时可用 nightshift_template_read 加 version 读回再重新保存；删除后它不再出现在列表和上下文里。模板 id 不能改：要换 id 就新建一份再删掉旧的。',
      required: ['templateId', 'note'],
      properties: {
        templateId: { type: 'string' },
        note: { type: 'string', description: '为什么删除（如「已合并进 bench-192」）；记入更新记录，会展示给用户' },
      },
      guard: router,
      run: async args => {
        const record = await templates.remove(args.templateId, args.note)
        return `已删除模板「${record.name}」（${record.id}）。最后一版已保留：要恢复，用 nightshift_template_read templateId=${record.id} version=${record.updatedAt} 读回后重新保存（新建时 id 传 ${record.id}）。`
      },
    }),
  ]
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    reason: { type: 'string' },
    error: { type: 'string' },
    data: {},
    text: { type: 'string' },
  },
  additionalProperties: true,
}

function makeTool({ name, description, parameters = {}, execute, timeoutMs = 60_000, concurrent = false }) {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, ...parameters },
    timeoutMs,
    isConcurrencySafe: () => concurrent,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.ok === false
          ? `${value.reason ?? 'error'}: ${value.error}`
          : value.text ?? JSON.stringify(value.data ?? value, null, 2),
      }],
    },
    async execute(args, exec) {
      try {
        return await execute(args ?? {}, exec)
      } catch (cause) {
        return { ok: false, reason: cause?.code ?? 'internal', error: String(cause?.message ?? cause) }
      }
    },
  }
}

function fail(code, message) {
  const value = new Error(message)
  value.code = code
  return value
}

function requireAgent(exec) {
  if (!exec?.agent) throw fail('invalid-request', 'Nightwatch 工具需要调用方 Agent')
  return exec.agent
}

/**
 * Router-only tool guard: the tools belong to the explicit Router mode the user
 * entered with /nightwatch, not to any Session that merely has Nightwatch state.
 */
function requireRouter(service, exec) {
  const agent = requireAgent(exec)
  if (service.workerFor(agent.id)) {
    throw fail('worker-not-allowed', 'Worker 只通过 nightwatch_report 汇报自己的任务')
  }
  if (!service.isEntered(agent.id)) {
    throw fail('not-entered', '当前 Session 尚未进入夜间巡航（Router 模式）；请由用户输入 /nightwatch 进入后再让 Router 编排')
  }
  return agent
}

/**
 * Template reads are open to the Router and to a bound Worker (the dispatch
 * prompt names template ids), and to nobody else: an unrelated Agent gets no
 * path into the plugin's data.
 */
function requireTemplateReader(service, exec) {
  const agent = requireAgent(exec)
  if (service.isEntered(agent.id)) return agent
  if (service.workerFor(agent.id)) return agent
  throw fail('not-entered', 'Nightwatch 模板工具只对夜间巡航 Router 和它下发的 Worker 开放；请由用户输入 /nightwatch 进入')
}

/** Templates are Router-owned data; a Worker may only read them. */
function requireTemplateWriter(service, exec) {
  const agent = requireTemplateReader(service, exec)
  if (service.workerFor(agent.id)) {
    throw fail('worker-not-allowed', 'Worker 只读模板（nightwatch_template_read）；模板由 Router 维护')
  }
  return agent
}

function renderTemplateList(result) {
  if (result.items.length === 0) {
    return result.total === 0
      ? '还没有模板。用 nightwatch_template_save 新建一份（省略 templateId，需要 name 与 body）。'
      : `共 ${result.total} 份模板，没有匹配的。用 nightwatch_templates 不带 query 列出全部。`
  }
  const head = result.matched === result.total
    ? `共 ${result.total} 份模板：`
    : `共 ${result.total} 份模板，匹配 ${result.matched} 份：`
  const lines = result.items.map(item => [
    `- ${item.id} · ${item.name}`,
    item.description ? ` — ${item.description}` : '',
    `（更新 ${item.updatedAt}）`,
    item.snippet ? `\n  命中：${item.snippet}` : '',
  ].join(''))
  const tail = result.truncated ? `\n（只显示前 ${result.items.length} 份，可加 query 收窄）` : ''
  return `${head}\n${lines.join('\n')}${tail}\n\n用 nightwatch_template_read（templateId）读取正文；nightwatch_template_save 新建、更新或改名。`
}

export function createTools({ service, templates }) {
  const status = makeTool({
    name: 'nightwatch_status',
    description: '读取当前 Router 的需求、已确认计划（含引用的提示词模板）、任务状态、子步骤（槽位）进度、Subagent 报告、追问和验收记录。下发、验收或汇总前必须读取最新状态。',
    concurrent: true,
    parameters: { properties: { task_id: { type: 'string', description: '可选：读取该任务的全部结果版本；省略则各任务只返回最新报告，避免上下文膨胀' } } },
    async execute(_args, exec) {
      const agent = requireRouter(service, exec)
      const data = await service.agentView(agent.id, _args.task_id || null)
      return { ok: true, data }
    },
  })

  const plan = makeTool({
    name: 'nightwatch_plan',
    description: 'Router 保存需求拆解草稿。只有用户能在右侧「夜间巡航」面板确认；确认前不得下发。任务只描述目标、交付物与依赖，不写具体工具、命令或执行方式；steps 是计划子步骤，Worker 自主决定如何执行，框架只保存、展示和编排它们，不解释其含义。templates 只引用你实际读过的插件内部模板（每项只填 templateId），不要填没读过的模板，也不要指望框架实例化模板。',
    parameters: {
      required: ['requirement', 'summary', 'tasks'],
      properties: {
        requirement: { type: 'string', description: '与用户讨论后的完整原始需求和约束；用户的本次直接指示（测试例、分支、机器）也写在这里，不经过模板' },
        summary: { type: 'string', description: '计划摘要和覆盖范围' },
        templates: {
          type: 'array', maxItems: 32,
          description: '本次计划参考的 Markdown 提示词模板（nightwatch_templates 里的内部模板）。每项只填 templateId；Host 保存前会解析它并快照当时的显示名，未知 id 直接报错。省略表示没有引用模板。',
          items: {
            type: 'object', additionalProperties: false,
            required: ['templateId'],
            properties: {
              templateId: { type: 'string', description: '内部模板 id（nightwatch_templates / nightwatch_template_read 返回的稳定 id），例如 perf-ab-1a2b3c4d' },
            },
          },
        },
        tasks: {
          type: 'array', minItems: 1, maxItems: 64,
          items: {
            type: 'object', additionalProperties: false,
            required: ['id', 'title', 'goal', 'deliverables'],
            properties: {
              id: { type: 'string', description: '小写字母/数字/连字符组成、计划内唯一' },
              title: { type: 'string' },
              goal: { type: 'string', description: 'Worker 要独立完成的目标和必要背景' },
              deliverables: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Router 验收时必须看到的结果或材料' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: '前序任务 id；省略为无依赖' },
              steps: {
                type: 'array', maxItems: 32,
                description: '本次针对这个任务拆出的具体子步骤（槽位）。数量由需求决定，不要套固定结构；Worker 之后用 nightwatch_report 的 stepUpdates 汇报进度。省略表示这个任务不拆子步骤。',
                items: {
                  type: 'object', additionalProperties: false,
                  required: ['id', 'title'],
                  properties: {
                    id: { type: 'string', description: '小写字母/数字/连字符组成、任务内唯一（如 check-branch）' },
                    title: { type: 'string' },
                    detail: { type: 'string', description: '这一步具体要做什么、判断依据；省略表示标题已足够' },
                    dependsOn: { type: 'array', items: { type: 'string' }, description: '同一任务内的前置子步骤 id' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async execute(args, exec) {
      const agent = requireRouter(service, exec)
      const data = await service.savePlan(agent.id, args)
      const stepCount = data.plan.tasks.reduce((total, task) => total + (Array.isArray(task.steps) ? task.steps.length : 0), 0)
      const templateCount = Array.isArray(data.plan.templates) ? data.plan.templates.length : 0
      return {
        ok: true,
        text: `已保存计划 v${data.plan.version}（${data.plan.tasks.length} 个任务、${stepCount} 个子步骤${templateCount > 0 ? `、引用 ${templateCount} 份提示词模板` : ''}），等待用户在右侧「夜间巡航」面板确认。`,
        data: { planId: data.plan.id, version: data.plan.version, phase: data.phase },
      }
    },
  })

  const begin = makeTool({
    name: 'nightwatch_begin',
    description: '开始已确认计划，或为已完成的同一确认计划创建新一轮执行。只改变编排状态，不执行 Worker 工作；之后用 nightwatch_dispatch 下发可运行任务。进行中的任务不会重复下发。',
    async execute(_args, exec) {
      const agent = requireRouter(service, exec)
      const data = await service.begin(agent.id)
      return { ok: true, text: `计划 v${data.plan.version} 第 ${data.run} 轮已开始`, data: { phase: data.phase, run: data.run } }
    },
  })

  const dispatch = makeTool({
    name: 'nightwatch_dispatch',
    description: '把一项已确认且依赖已验收的任务下发给新的 DSH Subagent。Router 不得用普通 subagent 工具绕过本框架。可在同一轮调用多次以并行下发独立任务。',
    parameters: { required: ['task_id'], properties: { task_id: { type: 'string' } } },
    concurrent: true,
    async execute(args, exec) {
      const agent = requireRouter(service, exec)
      const data = await service.dispatch(agent.id, args.task_id, agent, exec.signal)
      if (data.stopped) {
        return {
          ok: true,
          text: `任务 ${data.taskId} 在下发过程中被用户停止；Worker ${data.name} 已${data.interrupted ? '' : '未能'}立即中断，不要把它当成已开始的任务`,
          data,
        }
      }
      return { ok: true, text: `任务 ${data.taskId} 已下发给 ${data.name}`, data }
    },
  })

  const followup = makeTool({
    name: 'nightwatch_followup',
    description: '验收发现缺漏时，向原 Worker Session 发送补充要求。保持原任务上下文；Worker 会提交新的结果版本。新工作应另建任务。',
    parameters: {
      required: ['task_id', 'message'],
      properties: { task_id: { type: 'string' }, message: { type: 'string', description: '明确指出缺少什么、需要怎样补充' } },
    },
    async execute(args, exec) {
      const agent = requireRouter(service, exec)
      await service.followup(agent.id, args.task_id, args.message, agent, exec.signal)
      return { ok: true, text: `已向任务 ${args.task_id} 的原 Worker 发送补充要求` }
    },
  })

  const accept = makeTool({
    name: 'nightwatch_accept',
    description: 'Router 根据用户确认的计划验收最新 Worker 结果。accepted 只表示结果已验收，不等于测试通过；blocked/failed 的结果也可在如实呈现后验收。证据不足时用 nightwatch_followup，不要验收。子步骤（槽位）是否全部完成不是验收条件：跳过的步骤与保留 pending 的步骤必须在验收意见里说明原因与依据。',
    parameters: {
      required: ['task_id'],
      properties: { task_id: { type: 'string' }, notes: { type: 'string', description: '验收意见、实际覆盖和保留问题' } },
    },
    async execute(args, exec) {
      const agent = requireRouter(service, exec)
      const data = await service.accept(agent.id, args.task_id, args.notes)
      return { ok: true, text: `任务 ${args.task_id} 已验收`, data: { phase: data.phase } }
    },
  })

  const finish = makeTool({
    name: 'nightwatch_finish',
    description: '所有任务验收后保存 Router 的最终汇总报告。报告必须区分实际完成、未验证、失败和未解决事项，并引用任务结果与产物。',
    parameters: { required: ['report'], properties: { report: { type: 'string', description: '完整最终报告正文，纯文本或 Markdown' } } },
    async execute(args, exec) {
      const agent = requireRouter(service, exec)
      await service.finish(agent.id, args.report)
      return { ok: true, text: '最终报告已保存到右侧「夜间巡航」面板' }
    },
  })

  const report = makeTool({
    name: 'nightwatch_report',
    description: 'Nightwatch Worker 向框架提交结果。progress 只记录进度；ready 提交待验收结果；blocked 表示需要外部条件；failed 表示明确失败。每次非进度报告都会创建新版本并唤醒 Router。若任务声明了子步骤（槽位），用 stepUpdates 汇报这些子步骤的进度；状态只表示该子步骤的执行进度，completed 不等于测试通过，也不等于 Router 验收。',
    parameters: {
      required: ['kind', 'summary'],
      properties: {
        kind: { type: 'string', enum: ['progress', 'ready', 'blocked', 'failed'] },
        summary: { type: 'string', description: '本次结果的结论摘要，区分观察事实、推断与待验证事项' },
        details: { type: 'string', description: '完整结果、实际执行范围、关键数据和证据；大日志放入 artifacts 引用' },
        artifacts: {
          type: 'array', maxItems: 50,
          items: {
            type: 'object', additionalProperties: false, required: ['label', 'target'],
            properties: { label: { type: 'string' }, target: { type: 'string', description: '可读路径、URL 或其他稳定引用' } },
          },
        },
        issues: { type: 'array', maxItems: 50, items: { type: 'string' }, description: '未解决问题、缺失证据或需要用户决策的事项' },
        stepUpdates: {
          type: 'array', maxItems: 50,
          description: '本次报告涉及的子步骤（槽位）进度。stepId 必须是本任务声明过的子步骤；整批非法时不会提交任何一条（报告也不会写入）。',
          items: {
            type: 'object', additionalProperties: false,
            required: ['stepId', 'status'],
            properties: {
              stepId: { type: 'string', description: '任务内的子步骤 id' },
              status: {
                type: 'string',
                enum: ['pending', 'running', 'completed', 'blocked', 'failed', 'skipped', 'cancelled'],
                description: '该子步骤当前进度；用户门控或本轮不需要的步骤用 skipped 或保留 pending',
              },
              summary: { type: 'string', description: '这个子步骤的最新简短进展（槽位卡片上显示的就是它）' },
            },
          },
        },
      },
    },
    concurrent: true,
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const data = await service.report(agent.id, args)
      const task = data.plan?.tasks.find(item => item.workerSessionId === agent.id)
      const latest = task?.reports.at(-1)
      const stepCount = Array.isArray(args.stepUpdates) ? args.stepUpdates.length : 0
      return {
        ok: true,
        text: `已提交结果 v${latest?.version ?? '?'}（${args.kind}）${stepCount > 0 ? `，更新 ${stepCount} 个子步骤` : ''}，Router 将进行验收`,
      }
    },
  })

  const templateList = makeTool({
    name: 'nightwatch_templates',
    description: '列出或搜索 Nightwatch 插件内部维护的 Markdown 提示词模板（返回 templateId、显示名、说明与更新时间）。模板是 AI 自己检索、创建、维护的提示词，不是可执行模板；它保存在插件自己的数据目录里，不读工作区文件，也不依赖任何外部记忆插件。',
    parameters: {
      properties: {
        query: { type: 'string', description: '可选搜索词，匹配显示名、说明或正文；省略则列出全部（按更新时间倒序，最多 20 份）' },
      },
    },
    concurrent: true,
    async execute(args, exec) {
      requireTemplateReader(service, exec)
      const result = await templates.list({ query: args.query ?? '', limit: 20 })
      return { ok: true, text: renderTemplateList(result), data: result }
    },
  })

  const templateRead = makeTool({
    name: 'nightwatch_template_read',
    description: '按 templateId 读取一份内部提示词模板的正文（Markdown）。计划引用的模板在需要时用这个工具读取；返回里也带 updatedAt，更新或改名时原样带回。',
    parameters: {
      required: ['templateId'],
      properties: { templateId: { type: 'string', description: '模板 id，例如 perf-ab-1a2b3c4d' } },
    },
    concurrent: true,
    async execute(args, exec) {
      requireTemplateReader(service, exec)
      const record = await templates.read(args.templateId)
      const meta = [
        `模板「${record.name}」`,
        `id: ${record.id}`,
        `更新: ${record.updatedAt}`,
        record.description ? `说明: ${record.description}` : '',
      ].filter(Boolean).join(' · ')
      // The body is delivered once, as text; `data` keeps the metadata only.
      const { body, ...summary } = record
      return { ok: true, text: `${meta}\n\n${body}`, data: summary }
    },
  })

  const templateSave = makeTool({
    name: 'nightwatch_template_save',
    description: '新建、更新或改名 Nightwatch 内部 Markdown 提示词模板。省略 templateId = 新建（需要 name 与 body）；带 templateId 且给 body = 更新正文（必须带 expectedUpdatedAt）；带 templateId 但省略 body = 只改显示名，正文保留（必须带 expectedUpdatedAt）。id 稳定不变，显示名可随时改；框架不解释模板内容。',
    parameters: {
      properties: {
        templateId: { type: 'string', description: '省略 = 新建；给出 = 更新或改名那个模板' },
        name: { type: 'string', description: '显示名（新建必填；改名必填）。用户可随时改，不影响稳定 id' },
        description: { type: 'string', description: '一句话说明，可省略' },
        body: { type: 'string', description: 'Markdown 提示词正文（新建必填；改正文时提供，省略表示保留正文）' },
        expectedUpdatedAt: { type: 'string', description: '更新/改名必填：最近一次 nightwatch_template_read 或保存返回的 updatedAt，用于防止并发覆盖' },
      },
    },
    async execute(args, exec) {
      requireTemplateWriter(service, exec)
      const templateId = String(args.templateId ?? '').trim()
      if (!templateId) {
        const record = await templates.create({ name: args.name, description: args.description, body: args.body })
        return {
          ok: true,
          text: `已创建模板「${record.name}」（templateId: ${record.id}，updatedAt: ${record.updatedAt}）。写进计划的写法：templates: [{ templateId: "${record.id}" }]`,
          data: record,
        }
      }
      const expectedUpdatedAt = args.expectedUpdatedAt
      if (args.body === undefined) {
        if (!String(args.name ?? '').trim()) {
          throw fail('invalid-request', '带 templateId 的保存需要 body（改正文）或 name（只改名）；改名会保留正文，两者都没给就没有可保存的内容')
        }
        const record = await templates.rename({ templateId, name: args.name, expectedUpdatedAt })
        return {
          ok: true,
          text: `已把模板 ${record.id} 的显示名改为「${record.name}」（正文保留，updatedAt: ${record.updatedAt}；下次更新带上这个值）`,
          data: record,
        }
      }
      const record = await templates.update({ templateId, name: args.name, description: args.description, body: args.body, expectedUpdatedAt })
      return {
        ok: true,
        text: `已更新模板「${record.name}」（templateId: ${record.id}，updatedAt: ${record.updatedAt}；下次更新带上这个值）`,
        data: record,
      }
    },
  })

  return [status, plan, begin, dispatch, followup, accept, finish, report, templateList, templateRead, templateSave]
}

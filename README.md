# dsh-nightshift · 夜班

DSH 插件：把当前 Session 变成 **Router**。你在左侧对话里描述需求，Router 把它写成任务和子步骤、交给 Worker subagent 执行、验收结果，最后写总结报告。右侧栏的「夜班」面板展示计划、实时进度和结果。

典型用途是把一组验证工作（构建、性能 A/B、精度……）交给它在夜里跑，第二天早上看结论。

## 使用

1. 输入 `/nightshift` 进入 Router 模式，或者用 `/nightshift <需求>` 进入并直接发出需求。进入后输入框下方的工具栏（权限控件右边，计划模式开着时在「计划」后面）会出现「夜班」徽章：点文字打开面板，点左边的月亮（悬停变 ×）退出。
2. 和 Router 讨论。它用 `nightshift_plan` 保存计划后，面板为每项任务显示一张卡片：标题、原始 prompt、步骤流（按 `dependsOn` 画箭头；都没写依赖时按声明顺序连成一条链；一行放不下时折成网格，箭头从行尾绕回下一行行首），执行后下方是结果框。一个需求默认就是一个任务，只有彼此独立的事才拆成多个任务。目标和交付物只给 Worker 和 Router 用，面板不显示。
3. 在面板点 **确认计划**。只有用户能确认。
4. 点 **开始执行**，或者设置每日定时。这只是告诉 Router "用户要开始了"，由 Router 开启这一轮，并决定任务的下发顺序（串行或并行）。
5. 每个任务由一个 Worker 执行，并实时汇报子步骤进度。Router 出计划时给每个子步骤定一个时限并注明依据（按模板或上一轮的实测，结合这次的机器和用例判断；没测过的估一个偏紧的值，鼠标悬停在步骤上能看到）；超过时限时框架会提醒 Router，它先直接查看现场，只是慢就延长时限，卡住了就重新下发或跳过。面板上执行中的任务显示已用时间和时限，超时的步骤变成橙色。如果本轮在等 Router（验收、下发或写报告）却很久没有进展，框架也会提醒它，最多三次。结果提交后由 Router 验收或追问。Worker 可以在结果里附上「经验」（以后同类任务用得上的坑和做法），显示在结果框里。全部处理完，Router 写最终报告，并根据本轮经验在对话里提出模板改动；你同意后它才写入模板，下次出计划时先查模板。
6. 执行期间可以随时点 **停止**：进行中的任务会被取消，Worker 和 Router 都会被中断。之后可以重新开始一轮。
7. `/nightshift off`、输入框的「夜班」徽章，或面板右上角「退出夜班」，都能回到普通模式。计划和历史都保留。执行中要先停止才能退出。

面板有四个页：**当前**（计划或本轮进度）、**历史**（每一轮的结果）、**模板**（Router 积累的经验，一类工作一份，只读）、**设置**（每日定时、新建需求）。

## 职责边界

- **Router** 负责全部编排：计划、开始一轮、下发、追问、验收、跳过、汇总。
- **Host / 面板** 只记录进度、呈现给用户，外加两个用户闸门：确认计划、停止执行。它不替 Router 开始或下发任务。
- **Worker** 执行一项任务，用 `nightshift_report` 汇报。

具体约定见 [PROTOCOL.md](PROTOCOL.md)。

## 数据

都在 `$DSH_HOME/nightshift/`（默认 `~/.dsh/nightshift/`）：

- `state.json`：各 Session 当前的计划与本轮执行（格式 v3）。打开时如果发现旧格式，会另存为 `state.json.bak-*`，然后从空状态开始。
- `runs/<runId>.json`：已结束的每一轮，内容完整，按需读取。
- `runs/index.json`：所有 Session 已结束轮次的索引，按作业归档，每个作业（以及「其他」）保留最近 100 轮。第一次启动时会把旧的各 Session 历史并入，归到「其他」。
- `jobs.json`：作业，即 Router 认定的、会反复跑的同一项工作。
- `memory/templates/<id>.md`：Router 维护的 Markdown 模板，文件头里带最近 20 条更新记录；`memory/templates/.history/<id>/` 保留对应的旧版本，要改回去时 Router 能读到。

## 开发

```
lib/            Host 端（Node）
  model.js      领域模型：Plan / Run / Task / Step、状态迁移、阶段推导（纯函数）
  store.js      持久化与变更通知
  host.js       DSH 服务适配（prompt、subagent、schedule）
  service.js    编排操作与视图投影
  tools.js      Router / Worker 工具
  prompt.js     Router / Worker 系统提示词
  routes.js     面板 HTTP / SSE 接口
  client.js     ← 由 client/ 构建生成，不要手改
client/         面板源码（React + JSX）
```

修改 `client/` 后运行 `npm install && npm run build`，重新生成 `lib/client.js`，并把它一起提交。

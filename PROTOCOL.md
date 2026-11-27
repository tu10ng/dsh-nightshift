# Nightwatch Host ↔ Client contract

Two surfaces, one authority:

- **Host** owns everything durable and every role switch: router mode, plans, tasks, reports, acceptance, schedules, history in `$DSH_HOME/nightwatch/state.json`, and the plugin's own Markdown prompt templates in `$DSH_HOME/nightwatch/memory/templates/`.
- **Client** owns two views of that state: the `nightwatch` page type in DSH's native right Sidebar, and the `/nightwatch` command's UI decoration. Neither view can change a role by being opened.

The conversation is never duplicated. DSH Session logs are the authoritative transcript of discussion and execution; records here only hold orchestration facts.

## Role vs state (the invariant)

`state.json` holds one record per Router Session. A record existing means "this Session has Nightwatch state", **not** "this Session is a Router".

- `entered: boolean` is the only Router-mode switch. It is written by exactly three callers: the `/nightwatch` command handler (Host), the `/nightwatch off` branch of that handler, and the panel's explicit `enter`/`exit` action (`POST /action`).
- Every read path is pure. `GET /state`, `GET /stream`, `nightwatch_status`, and rendering the panel never create a record, never set `entered`, and never prompt the Agent.
- `service.isEntered(sessionId)` — not "has a record" — decides the Router system prompt, the tool guard, and whether Nightwatch tools may run.

### v1 → v2 compatibility

v1 had no mode flag and created a record on first view, so "record exists" was used as the role test. On load, a v1 file is migrated once and rewritten as v2:

| v1 field | v2 result |
|---|---|
| `messages` (mirrored user/Router transcript) | dropped — DSH Session logs own the conversation |
| `lastEventSeq` | dropped — the mirror is gone |
| `plan`, `plan.tasks`, `reports`, `followups`, `acceptanceNotes` | kept verbatim |
| `finalReport`, `run`, `schedule`, `history` | kept verbatim |
| `requirement`, `phase` | kept verbatim |
| *(missing)* | `entered` inferred |

Inference rule (a record only counts as really used when it has evidence of use):

```
entered = plan != null
       || requirement is non-empty
       || history.length > 0
       || schedule != null
       || phase != 'discussion'
```

Consequences: a record created by merely opening the old workbench (nothing but a transcript) becomes `entered: false`; a Session with a plan, an active run, a schedule or history stays a Router, so its Worker bindings (`tasks[].workerSessionId`), reports and acceptance notes survive the upgrade untouched. Nothing is deleted except the transcript duplicate.

Reading and writing back are separate failures with separate treatments:

| Situation | Treatment |
|---|---|
| file missing | empty state, marked loaded |
| file unreadable (permissions, I/O) | keep the file, **do not** load, throw, retry allowed |
| invalid JSON / no `routers` / unknown version | move the file to `state.json.broken-<ts>` and start empty; if the rename itself fails, refuse to load and throw |
| v1 read fine, **migration write-back fails** | keep the original v1 file untouched (no rename), restore the pre-migration in-memory state, do **not** mark the store loaded, throw, retry allowed |
| save of an ordinary mutation fails | the mutation is rolled back in memory and throws |

The atomic write (tmp file + rename) is unchanged.

## `/nightwatch` command

Registered by the Host through `ctx.commands.register` with `input: { hint: '[off|需求描述]' }` and `recordInput: false` (the requirement becomes a real user message, so the command log must not duplicate it).

| Invocation | Host behavior | Panel |
|---|---|---|
| `/nightwatch` | `enter(sessionId)`; no task starts, no message is sent | revealed after the Host reports `entered` |
| `/nightwatch <需求>` | `enter(sessionId)`, then the requirement is admitted as a normal **user** message through `sessionController.prompt({ mode: 'queue' })`, so the left Chat shows it and the Agent answers there | revealed after the Host reports `entered` |
| `/nightwatch off` | `exit(sessionId)`; **refused** with an error result while any task is `running` or `reported`; plans, history, reports and the schedule are kept | on success: not revealed, and an open panel refreshes to the idle card. On a refused `off`: `entered` is still `true`, so the ordinary reveal path may open the panel — deliberate, because that is where the refusal reason and the way out are visible |

The command is the role switch in all three cases. The panel is revealed only when the Host's own committed state says `entered === true`.

### Client wiring (one reveal path)

- **Bare invocation** (`/nightwatch` + Enter): a `commandUi.decorate({ name: 'nightwatch', ui: { kind: 'action' } })` action runs the Host command through `ctx.remote.commands.execute(sessionId, '/nightwatch', [])`. The action must then call the reveal helper itself: a direct `ctx.remote.commands.execute` does **not** publish `command/executed` — that event is emitted only by ui-commands' own execute path (`dsh-client-ui-commands/src/client/service.ts`, private `execute()`/`notifyExecuted`).
- **Argued invocation** (`/nightwatch <需求>`, `/nightwatch off`): the Host's `input` claim owns it and the command service executes it, so this browser's `command/executed(sessionId, name)` event is the trigger.
- **One helper, deduplicated**: both call sites call `revealPanel(sessionId)`, which keeps an in-flight map per Session. One invocation reaches it at most once (the two call sites are mutually exclusive), and any overlap collapses into **at most one** `GET /state` and **at most one** `openTab` — never two. Concretely: `/nightwatch` and `/nightwatch <需求>` do one GET then one open; a successful `/nightwatch off` does one GET and **zero** opens.
- **Reveal check**: `sidebarRight.mounted === sessionId` (before the GET), `GET /state` reports `entered === true`, and `sidebarRight.mounted === sessionId` **again after the GET** (the user can switch Sessions while it is in flight; `openTab` acts on the mounted Session, so a stale reveal would land in the wrong one). Only then `ctx.sidebarRight.openTab('nightwatch')`.
- Opening is never an entry mechanism of its own: no read path writes `entered`.

## Right Sidebar registration

Following the current installed contract (`@deepseek-ai/dsh-client-ui-sidebar-right`):

```js
// stage one — the page type and its guide entry
ctx.sidebarRightTabs.register({
  id: 'dsh-nightwatch',
  kind: 'nightwatch',
  keepMounted: true,
  priority: 'extension',
  title: () => '夜间巡航',
  guide: [{ id: 'nightwatch', order: 60, title: () => '夜间巡航', description: () => '计划、任务与验收' }],
})

// stage two — the body, keyed by the same implementation id
ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-nightwatch', inject: (sessionId) => ({ sessionId, services }) }, Panel)
```

- Defaults to a docked pane: nothing calls fullscreen, no mode is set.
- `keepMounted: true` keeps a visited body mounted through hiding, tab switches and Session switches.
- The body reads `useTabInfo()`; while `tab.visible === false` (collapsed column or another Session's foreground) it closes its SSE connection and stops polling, and refetches on the next visible render.
- Coexists with other right-Sidebar tabs (for example `dsh-better-sidebar`'s 任务管理). Nothing is replaced and no other tab type is touched.

## Worker session jump

When a task has `workerSessionId`, the panel offers 打开 Worker 会话. It reuses DSH's own subagent chat resource — no second chat implementation:

```
dsh-resource://subagentchat/session/<encodeURIComponent(childSessionId)>?parent=<parentSessionId>&mode=<one-shot|continuable|unknown>
```

`parent`/`mode` come from `ctx.sessions.subagentAddress(childSessionId)` when available, otherwise from the durable fact that Nightwatch dispatches `continuable` children of the Router Session. The open uses `ctx.sidebarRight.openResource(address, { kind: 'subagentchat', preferNewPane: true })`, which prefers a separate pane and leaves the Nightwatch tab open.

## View model

`GET /api/nightwatch/state?sessionId=<routerSessionId>` returns:

```js
{
  sessionId: string,
  entered: boolean,
  role: 'router' | 'idle' | 'worker',
  workerTask: null | { routerSessionId: string, taskId: string },
  phase: 'discussion' | 'plan-review' | 'ready' | 'running' | 'acceptance' | 'completed',
  requirement: string,
  plan: null | {
    id: string,
    version: number,
    summary: string,
    status: 'draft' | 'confirmed' | 'completed',
    /** Internal prompt templates this version cited: stable id + the display name at save time. */
    templates?: Array<{ templateId: string, name: string }>,
    tasks: Task[],
    createdAt: number,
    confirmedAt: number | null,
    runStartedAt: number | null,
  },
  finalReport: string | null,
  run: number,
  schedule: null | { id: string, time: string, timeZone: string },
  noticePending: boolean,
  noticeError: string | null,
  noticeFailedAt: number | null,
  noticeRevision: number,
  history: Array<{
    /** Per-run identity: `planId::v<version>::r<run>::<completedAt>`. */
    hid: string,
    id: string, version: number, run: number, summary: string, requirement: string,
    completedAt: number,
    hasFinalReport: boolean,
    /** Same citation shape as the plan; a 0.3.0 entry may still carry the legacy fields (read-only). */
    templates?: Array<{ templateId?: string, name: string, memoryName?: string | null, path?: string | null }>,
    taskCount: number,
    tasks: Array<{
      id: string, title: string, status: string, workerName: string | null,
      deliverables: string[], dependsOn: string[],
      reportCount: number,
      steps: Array<{ id: string, title: string, status: string, latestSummary: string, updatedAt: number | null }>,
      latest: null | { version: number, kind: string, summary: string, at: number },
    }>,
  }>,
  updatedAt: number,
}

Task = {
  id: string, title: string, goal: string,
  deliverables: string[], dependsOn: string[],
  /** Substeps of this task. Absent on records written before slots existed — never invented on read. */
  steps?: Step[],
  status: 'ready' | 'running' | 'reported' | 'accepted' | 'blocked' | 'failed' | 'cancelled',
  workerName: string | null, workerSessionId: string | null,
  acceptanceNotes: string | null,
  reports: Array<{ id, version, kind, summary, details, artifacts: Array<{label,target}>, issues: string[], at }>,
  followups: Array<{ id, text, at }>,
  error: string | null,
  updatedAt: number,
}

Step = {
  id: string, title: string,
  detail: string, dependsOn: string[],
  /** Execution progress only: never a test verdict, never acceptance. */
  status: 'pending' | 'running' | 'completed' | 'blocked' | 'failed' | 'skipped' | 'cancelled',
  latestSummary: string,
  updatedAt: number | null,
  /** Bounded log (last 50). The panel view carries only the last 10 plus `updateCount`. */
  updates: Array<{ at: number, status: string, summary: string, reportId: string }>,
  /** View-only: total update count behind the trimmed tail (absent on stored records). */
  updateCount?: number,
}
```

History is compacted in the state payload so the column stays light; **nothing is dropped from disk** — `GET /api/nightwatch/history` returns one entry complete (task goals, every report body, evidence, issues, follow-ups, acceptance notes, final report, the run's template citations and every slot with its update log) and the fold reads it when the reader expands that entry.

### Internal template store (prompt templates)

Prompt templates are the plugin's own data, not a user workspace file and not another plugin's memory. Each template is one Markdown document at

```
$DSH_HOME/nightwatch/memory/templates/<templateId>.md      # DSH_HOME defaults to ~/.dsh
```

with a restricted front matter:

```markdown
---
name: "性能 A/B"
description: "双机 A/B 对比，先对齐基线"
createdAt: "2026-11-27T09:22:06.236Z"
updatedAt: "2026-11-27T09:22:06.240Z"
---
# 步骤
...
```

Values are JSON-encoded on write, so quotes, colons and newlines cannot corrupt the document; the reader also accepts a plain, hand-edited value. A file without front matter stays readable (name falls back to the id, timestamps to mtime).

- **Stable id vs display name.** `templateId` is the file name and never changes; the display name lives in the front matter, so renaming a template never invalidates a plan that cites the id. Ids are generated on create from the name plus a random suffix (`^[a-z0-9][a-z0-9-]{0,63}$`), so `..`, `/`, `\` and absolute paths are rejected before any path is built.
- **Concurrency.** Every mutation is serialized in-process, and an update/rename must carry `expectedUpdatedAt` (the `updatedAt` the caller last read). A mismatch is `stale-template` with the current value — a Router that read a template and then raced another writer can never silently overwrite it. Timestamps are monotonic per file (`updatedAt` always advances, even within one millisecond).
- **Atomic writes.** A mutation writes `.<templateId>.md.<pid>.<uuid>.tmp` in the same directory and renames it over the target; a failed write removes the temp file. Listing ignores anything that is not `<id>.md`.
- **Bounds.** 100 000 characters per body, 200 templates, 50 list results per call.

A plan cites templates as `{ templateId }` only. The Host resolves every id **before** writing the plan and snapshots the display name at that moment (`{ templateId, name }`), so the panel keeps showing what the Router actually read; an unknown id fails the whole save (`unknown-template`), and no body is copied into `state.json`. The `templates` input does not accept `memoryName`/`path` any more: the 0.3.0 `{ name, memoryName, path }` citation is legacy data only. Old plans, history entries and Worker prompts keep rendering it read-only and explicitly labelled as a legacy external reference; nothing resolves, fetches or writes it, and the plugin does not require any memory plugin to exist.

No template is ever parsed into an execution structure: no parameters, no instantiation, no inheritance, no override or composition engine. The plan and the dispatch prompt only carry the id and the display name, and a Worker reads the body with `nightwatch_template_read` when it needs it.

### Slots (substeps)

`Task.steps` is the Router's decomposition of *this run's* task into concrete verification substeps. The count is decided by the requirement; no template fixes the shape, and a task without `steps` is a valid task.

- Definitions are part of the plan version: changing steps means saving a new plan version (old versions and history keep their own). Starting a new run of the same confirmed plan resets every slot to `pending` with an empty update log and keeps the definitions.
- Only a Worker report moves a slot. `nightwatch_report.stepUpdates` carries `{ stepId, status, summary }`; the Host validates the whole batch against the task's own steps (unknown `stepId` → `unknown-step`, illegal status → `invalid-request`) **before** appending the report, so an illegal batch writes neither the updates nor the report. Updates apply in the order sent; the last one wins for the slot's `status`/`latestSummary`.
- Each applied update records `{ at, status, summary, reportId }`; the log is capped at the last 50 per slot. The report body is **not** copied into the slot — the slot names the report, and the panel resolves that report's artifacts and issues when the slot is expanded. The panel view (`GET /state`, SSE frames, mutation responses) carries only the last 10 updates per slot plus `updateCount`, because every state frame is re-sent in full; the stored record and `GET /history` keep all 50.
- `status` is execution progress only: `completed` says the substep's work was done, never "the test passed" and never "the Router accepted it". `skipped` (with a reason in `summary`) and a deliberately retained `pending` are first-class outcomes, because real runs include user gates and out-of-scope steps. Acceptance does not require every slot to be green; the Router must explain skipped/retained steps in its acceptance notes and final report, and cannot substitute exit codes or green slots for a semantic verdict.
- Nothing else rewrites a slot: acceptance, `stop`, cancellation and the synthetic report `settleWorker` writes when a Worker ends silently leave slot state exactly as last reported. An accepted task may therefore still show a slot left `running` — that is the truth of what happened, and the Router explains it in the acceptance notes instead of the framework inventing a completion.
- A task still maps to **one** Worker that advances its slots; no Subagent is spawned per slot.

### Additive state (no version bump)

Templates and slots are additive: readers treat a missing `templates`/`steps` as "none" (`asArray`), writers only add them when the plan declares them, and no migration rewrites an old record. A 0.3.0 plan whose `templates` entries are `{ name, memoryName, path }` is read and rendered verbatim — never rewritten, never resolved — so nothing is lost by upgrading. `STATE_VERSION` therefore stays `2` — a 0.2.0 `state.json` keeps loading as-is with its plans, tasks, reports, acceptance, schedule and history untouched, and simply shows no slot cards for its tasks (the panel renders a compact legacy line instead of inventing steps). Bumping the version would have implied a rewrite pass that could only discard or fabricate data.

### History identity

A plan keeps its id across versions and across repeated runs of the same version, so a plan id identifies a *plan*, not a history entry. Every entry therefore carries

```
hid = `<id>::v<version>::r<run>::<completedAt>`
```

computed from fields v1 already stored, by the same expression in three places: the fold's list item and request (`hid`), `GET /history`'s `historyId` parameter, and the Host's lookup. Legacy histories need no migration and no rewrite — their `hid` is derived from what they already have. A bare plan id is still accepted by the route **only when it matches exactly one entry**; with several runs it is `409 ambiguous-history` instead of silently returning the first (wrong) run. Duplicate `hid`s (which should not exist) are also `409`.

The client keys each list item by `hid`, resets its cached detail/expanded/attempted state when the Session or `hid` changes, and drops any response whose request no longer matches the current target — so a slow read can never render one run's reports under another run's heading.

`noticePending`/`noticeError`/`noticeFailedAt`/`noticeRevision` are the durable "result saved, Router not woken" marker: they survive hiding the panel and restarting the Host, and stay until a notification actually succeeds. `noticeRevision` increases on every failure, and a success (or a retry) clears the marker **only when the revision is still the one it recovered** — a failure that lands during a notification is never erased by the older call. `noticeFailedAt` is the most recent failure, and the panel labels it as such.

A `worker` Session's view carries no plan of its own; it names the Router Session it belongs to.

`role` is derived, never stored. **DSH activity is not acceptance**: the panel reads the Worker Session's `running` flag from the DSH session list purely as "DSH 活动", labels it as such, and keeps the Nightwatch business status (`accepted` and friends) as the only acceptance signal.

## Mutations

All mutations return the same view model as `GET /state`. All accept `sessionId` in the body. Every Router-side write re-checks `entered` **inside its `store.mutate` transaction**, not just before it, so `exit` and any orchestration write are serialized: whichever commits first, the other sees the committed state and refuses.

- `GET /api/nightwatch/history?sessionId=<id>&historyId=<hid>` — read-only; one completed run, complete. `404 unknown-history` when absent, `409 ambiguous-history` when the value names more than one run (see *History identity*).
- `POST /api/nightwatch/confirm` `{ sessionId, planId, version }` — **user-only** confirmation of that exact draft version (no model tool can confirm). Requires `entered` (checked in the transaction); a stale id/version is `409 stale-plan`. Confirmation flips only `plan.status`/`confirmedAt` and the phase: the task definitions, template citations and slot definitions are kept verbatim, and history entries keep them too.
- `POST /api/nightwatch/action` `{ sessionId, action, ... }`:
  - `enter` — set `entered = true` (the panel's 进入巡航 button; same path as the bare command).
  - `exit` — one transaction: check "no `running`/`reported` task" **and** set `entered = false` together, so a concurrent `dispatch` cannot slip a reserved run in between. Refuses with `409 plan-active` and names the reason; nothing else is deleted.
  - `start` — requires an entered Session and a user-confirmed plan; asks the Router to `nightwatch_begin` + dispatch every runnable task. Starting a completed plan creates a new run without changing the confirmed version.
  - `stop` — the way out of a run: cancels **both** `running` and `reported` tasks and interrupts the Router turn. Report bodies, evidence, issues, follow-ups and acceptance notes are kept; only the task status closes. Cancelled tasks are no longer acceptable (`nightwatch_accept` refuses them) — the reports stay readable in the task detail, and continuing means a new plan version. Deliberately allowed in every mode as the safety valve, and it is what makes `off` reachable again.
    Ordering: the cancellation set is decided **inside** the transaction, then every Worker bound to it is interrupted, then a second pass re-reads the record and interrupts any Worker that became cancelled meanwhile. A Worker whose interrupt could not be issued is marked in its task (`中断请求未能发出…`) instead of being reported as stopped. The response carries `stopScope: { cancelledTasks, workersInterrupted, workersNotInterrupted }` so the caller can see the real scope; it is only present on this response.
    A `nightwatch_dispatch` that was already past its reservation when `stop` committed detects the cancelled task the moment its activation returns, interrupts that Worker immediately, and returns `stopped: true` — the tool text then says the task was stopped during dispatch instead of claiming it started.
    `nightwatch_followup` does the same after `sendMessage` resolves: if the task was cancelled while the message was in flight, the Worker is interrupted and the task records it.
  - `new` — clears the current requirement/plan/tasks, keeps history and saved reports (the left Session conversation is not touched). Requires `entered`.
  - `notify` — retry the pending Router notification after a failure. Requires `entered`; goes through this fenced route like every other panel action. It clears only the failure it retried (revision compare), so a newer failure stays pending.
  - `schedule` `{ time: 'HH:mm' }` — creates or updates a DSH daily Schedule for this Session (`Asia/Shanghai`). Requires an entered Session and a confirmed plan; the scheduled prompt tells the Router to `nightwatch_begin` + dispatch and never to create or confirm a plan by itself.
    The host Schedule call cannot run inside the store's write lock, so **both** post-call failures are compensated: the mode changed during the call (`409 not-entered`), or the state write-back itself threw (`500 internal`). In either case the action attempts to deactivate exactly the Schedule it just created or updated — that id is the **existing** Schedule's id when this was an update — and then verifies the returned record (no `code`, same `id`, and a status that is not active). Only a verified deactivation is reported as "已停用"; otherwise the error names the id and tells the user to close it in DSH's schedule list. Deactivation only switches that one job off: the previous time/prompt of an updated Schedule is **not** restored, because it was never snapshotted, and the message says so.
- `GET /api/nightwatch/stream?sessionId=<id>` — SSE. `{ frame: 'hello' }` then `{ frame: 'state', sessionId }`. Any state frame triggers one fresh `GET /state`. Failure falls back to polling every 4 s **while visible**.

Every route passes the host connection fence (`connection.requestRejection`) before running. Reads never create state.

## Tools (11: 8 orchestration + 3 internal-template)

`nightwatch_status`, `nightwatch_plan`, `nightwatch_begin`, `nightwatch_dispatch`, `nightwatch_followup`, `nightwatch_accept`, `nightwatch_finish`, `nightwatch_report`, plus `nightwatch_templates`, `nightwatch_template_read`, `nightwatch_template_save`.

All Router-side tools require `entered` and reject a Worker Session; `nightwatch_report` requires a Worker binding. Dependencies must be `accepted` before a task can be dispatched; independent tasks are dispatched in parallel in one turn; a follow-up reuses the original Worker Session; `blocked`/`failed` are preserved verbatim and may still be accepted with notes.

Template tools (`nightwatch_templates` list/search, `nightwatch_template_read` by id, `nightwatch_template_save` create/update/rename):

- **Who may call them.** An entered Router may use all three. A bound Worker may list and read (the dispatch prompt names template ids, so it must be able to read one), and its write is refused with `worker-not-allowed`. Any other Agent is refused with `not-entered` — no unrelated Agent gets a write path.
- **Contract.** `nightwatch_template_save` with no `templateId` creates (needs `name` + `body`, generates the id); with `templateId` + `body` updates (needs `expectedUpdatedAt`); with `templateId` and no `body` renames only (needs `name` + `expectedUpdatedAt`, body kept). Read returns the body plus `updatedAt`; errors are `invalid-request`, `invalid-template-id`, `unknown-template`, `stale-template`, `template-limit`.
- **No new dependency.** The store uses `node:fs/promises` only; no build step, no template engine.

`nightwatch_plan`'s `templates` is now `Array<{ templateId: string }>` (max 32, duplicates collapse), resolved by the Host as described under *Internal template store*. Extended (not new) inputs:

- `nightwatch_plan` gained optional `templates` (internal template ids) and optional per-task `steps` (`{ id, title, detail?, dependsOn? }`). Both are optional so an older Router prompt cannot break; the Router prompt itself asks for steps and for citations only after a template was read.
- `nightwatch_report` gained optional `stepUpdates` (`{ stepId, status, summary }`). The dispatch prompt lists the task's slot ids, titles and dependencies, and tells the Worker that `completed` is execution-only.
- `nightwatch_accept` is unchanged mechanically; its contract now says explicitly that slot completion is not an acceptance condition.

`nightwatch_status` returns the slot state (status, latest summary, last five updates per slot) and the plan's template citations, so acceptance can be judged against the real coverage.

## Host restart

At apply, a record whose tasks were `running` with a bound Worker is flagged once: if it is still entered, the Router gets one message to `nightwatch_status` and re-check the original Worker before dispatching again. This happens at startup, not on a read.

The result is reported honestly: a failed announcement leaves the durable notice markers set (visible in the panel, retryable with `notify`), logs a warning naming those Sessions, and is never counted as recovered.

## Notification failure

A Worker result that cannot wake the Router is still saved. The record keeps `noticePending`, the exact text that failed, the reason, the latest failure time and a monotonic `noticeRevision`, and the panel shows a persistent warning above the content with a 重试通知 button (`POST /action { action: 'notify' }`). The marker survives hiding the panel and restarting the Host, so the failure cannot become invisible. Because success and retry both compare the revision they recovered, a failure that arrives in the middle of a notification is never cleared by it; the panel keeps showing the newest one and labels the time as 最近失败.

## Presentation rules

- Right Sidebar only; no `conversation.view` registration, no second Router chat, no Composer, no stage bar, no wide two-column layout.
- Compact facts (phase, plan version, run, schedule), plan section (requirement/summary/version/dependency edges/deliverable count/slot count + each cited template as `name` with its `templateId`, labelled as prompt sources + user-only 确认计划), narrow task list, per-task detail (goal, dependencies, deliverables, reports, evidence, issues, follow-ups, acceptance notes), history and daily schedule in folds. A legacy 0.3.0 citation renders its display name with a read-only 旧版外部引用 line and no id; a legacy citation is never looked up.
- A task is a compact title/status head plus its slot cards and a one-line footer (`DSH 活动`, slot/ report/ follow-up counts, Worker name, 打开 Worker 会话). Goal, dependencies and deliverables live in the expanded task region. A task with no steps shows a compact legacy line and its latest report instead of fabricated slots.
- A slot card collapsed shows only title, slot status and a clamped latest summary; expanding it shows the detail, its own dependencies, the update log (time, status, summary, cited report) and the artifacts/issues of the reports it cites. Slot status is never rendered as 通过/已验收.
- A history entry is keyed by its per-run `hid` and reads its full reports/evidence/acceptance/templates/slots through `GET /history` when expanded — the fold stays compact without hiding what was stored.
- A failed Router notification is a persistent, unclosable warning above the content (`role="alert"`) with the reason, the most recent failure time and a fenced 重试通知 action; it is never a toast and never disappears on hide/refresh.
- The 停止执行 control states that it cancels both executing and awaiting-acceptance tasks while keeping reports, because that is what makes the refusal message from 退出巡航 actionable.
- Theme tokens only (`--dsw-alias-*`), focus-visible rings, `aria-expanded`/`aria-controls` on task rows, `role="status"`/`role="alert"` for live feedback, `role="progressbar"` for acceptance progress, and a single-column layout below 420 px.
- No build step: `React.createElement`, no JSX, no new dependencies.

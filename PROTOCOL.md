# Nightshift protocol

## Roles

| | Owns | Never |
|---|---|---|
| Router (the entered Session) | plans, starting runs, dispatch order, follow-ups, acceptance, skips, final report | executes task work itself, uses plain subagent tools (blocked by a tool guard) |
| Worker (one subagent per task) | doing its task, reporting steps and results | talks to the user, edits plans |
| Host + panel | durable record, projection, the two user gates (confirm, stop) | begins runs or dispatches on its own |

`entered` is the only Router-mode switch. Only `/nightshift`, `/nightshift off` and the panel's enter/exit write it. Reads never create records.

## Model

```
Session record
  plan   Plan | null        latest version; draft → confirmed (then immutable)
  run    Run | null         latest run; may belong to an older plan version
  runCount, schedule, notice (undelivered Router notification)

Plan  { id, version, status, requirement, summary, templates[{templateId,name}], job{id,name}|null, tasks[] }
Task  { id, title, originalPrompt, goal, deliverables[], dependsOn[], limitMinutes?, limitBasis?, steps[{id,title,detail,dependsOn,limitMinutes,limitBasis?}] }

Run   { id, number, status: running|finished|stopped, plan (snapshot), tasks{id → TaskRun}, finalReport }
Ledger (shared by every Session)
  jobs.json        Job { id, name, description }: one piece of recurring work, named by a Router
  runs/index.json  one row per ended run { runId, sessionId, jobId|null, planId, number, status,
                   startedAt, endedAt, counts, tasks[{id,title,status,outcome,ms,steps[{id,title,status,ms}]}] }

TaskRun { status, worker{sessionId,name}, steps{id → {status,summary,at,startedAt,endedAt}},
          progress[], results[{version,kind,summary,details,artifacts,issues,lessons,synthetic}],
          followups[], review{notes}, error,
          extensions[{stepId,startedAt,minutes,reason,at,deadline}], alerted{key → at} }
```

Task status: `pending → running → review → accepted`, plus `skipped` (Router) and `cancelled` (user stop). A follow-up moves `review → running`. The latest result's kind (`done | blocked | failed`) is kept apart from the status, so a failure stays visible after it is accepted.

Step status: `pending | running | done | blocked | failed | skipped`. It only records execution progress.

The stage is derived, never stored:

| stage | condition |
|---|---|
| discuss | no plan |
| review | plan is a draft |
| ready | plan confirmed; no run of this version, or its last run was stopped |
| running | current run running with a pending/running task |
| accepting | current run running, every task reviewed, accepted or skipped |
| done | current run finished |

A run that ends (finish or stop) is archived to `runs/<id>.json` and indexed in the ledger under its plan's job (or 其他 when it has none), tagged with the Session that ran it. The Host never guesses a job: the Router names an existing one in the plan, or a new one (id + name, created when the plan is saved). The comparison baseline is the latest finished run of the same job (stopped runs never count), or of the same plan when the run has no job; `nightshift_status` and `nightshift_finish` show it task by task and step by step, aligned by id. Judging what changed is the Router's. Each job, and 其他, keeps its latest 100 runs. On first load, the old per-Session `history` lists are imported under 其他. Running the same plan again starts a new Run.

## Standing rules

Templates marked `pinned: true` hold standing rules. Through `systemPrompt.context` (required, not interpolated), every Router and Worker gets the same user-role snapshot: the pinned bodies whole, then a catalog (id, name, description) of the other templates. DSH re-sends it only when the text changes, and again after compaction removed it; ordinary Sessions get nothing. Pinned bodies together are capped at 8000 characters (a save over the cap is refused). The provider is synchronous, so it reads a cache refreshed at load, after each save and on every full list; a file edited by hand takes effect on restart.

## Tools

Router: `nightshift_status [task_id]`, `nightshift_plan … [job{id[,name,description]}]`, `nightshift_plan_from source` (job id or runId: copy that plan, from any Session, into this one as a draft), jobs `nightshift_jobs [query]`, `nightshift_history [job_id] [run_id [task_id]] [limit]`, `nightshift_job_save job_id [name] [description] [attach_runs]`, `nightshift_begin`, `nightshift_dispatch task_id [restart]`, `nightshift_followup`, `nightshift_extend task_id [step_id] minutes [reason]`, `nightshift_accept`, `nightshift_skip`, `nightshift_finish`, plus templates `nightshift_templates`, `nightshift_template_read templateId [version]`, `nightshift_template_save [templateId|id] … [pinned] note`, `nightshift_template_delete templateId note`.

Worker: `nightshift_report { kind: progress|done|blocked|failed, summary, details?, artifacts?, issues?, lessons?, steps?[{stepId,status,summary?}] }`, plus `nightshift_template_read`.

Rules enforced by the Host:

- `begin` needs a confirmed plan and no running run.
- `dispatch` needs a running run, a `pending` task, and every dependency `accepted`. `restart` replaces a task's Worker that has died.
- A report is validated as a whole: an unknown step id or a bad status rejects all of it.
- A Worker that ends without reporting a result gets a synthetic result made from its final answer.
- Every template save needs a `note`; it is appended to the template's change log (latest 20), and the version it replaces is kept so it can be read back by `version`.
- Every step has a time limit (`limitMinutes`, set by the Router) and the Router's note on where it came from (`limitBasis`: a template, the last run's timing, or a guess for never-measured work, which it keeps tight); a task's own limit defaults to the sum of its steps'. The basis is shown on hover and repeated in the deadline alert. A step's clock runs from the report that marks it running to the one that ends it; a task's from dispatch to its first result. Every 30 s the Host compares that with the deadline (start + limit, or the Router's latest `extend` of this attempt) and tells the Router once per deadline. It never derives limits itself.
- The same check reminds a Router that owes a running run something (a result to review, a task to dispatch while nothing runs, the final report) when neither it nor the run has moved for 10, 20 and 40 minutes. Any Router tool call counts as moving.
- `finish` needs every task `accepted` or `skipped`. It returns the run's distinct Worker lessons; the Router proposes template changes from them in chat and writes them only after the user agrees there.

## Messages to the Router

They are queued into the Router Session as ordinary messages that start with `【夜班】`. Each one states a fact and leaves the response to the Router:

- the user clicked 开始执行 / 再次执行 (plan version and task count);
- the daily schedule fired;
- task X submitted result vN (kind, summary);
- task X's Worker ended without reporting;
- a running step, or a task still without a result, passed its deadline (elapsed, limit, the Worker's latest progress);
- the run has been waiting on the Router for a while (what it owes, for how long);
- the Host restarted while tasks were running.

If delivery fails, the text is stored in `notice`. The panel shows it, and the user can retry the delivery.

## HTTP (panel)

All routes are under `/api/nightshift`, and all go through the Host's connection check.

- `GET /state?sessionId`: the panel view, including `stage`, `plan`, `run`, `history` (this Session's ledger rows) and `can.{confirm,start,stop,fresh,exit,schedule,notify}`.
- `GET /stream?sessionId`: SSE that pushes the same view on every change.
- `GET /run?runId`: one archived run from the ledger, whichever Session ran it.
- `GET /overview` and `GET /overview/stream` (SSE, at most one frame a second): the shared page, `{ jobs[{…job, runs[]}], other[], running[{sessionId, runId, jobId, summary, counts, active[]}] }`, rows newest first with `ordinal` (place within the job).
- `GET /templates` and `GET /template?id`: templates, read-only.
- `POST /action { sessionId, action, … }`, where action is `enter | exit | confirm{planId,version} | start{planId,version} | stop | fresh | notify | schedule{time,timeZone} | unschedule`.

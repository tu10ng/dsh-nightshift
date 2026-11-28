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
  runCount, schedule, notice (undelivered Router notification), history[] (run summaries)

Plan  { id, version, status, requirement, summary, templates[{templateId,name}], tasks[] }
Task  { id, title, originalPrompt, goal, deliverables[], dependsOn[], steps[{id,title,detail,dependsOn}] }

Run   { id, number, status: running|finished|stopped, plan (snapshot), tasks{id → TaskRun}, finalReport }
TaskRun { status, worker{sessionId,name}, steps{id → {status,summary,at}},
          progress[], results[{version,kind,summary,details,artifacts,issues,lessons,synthetic}],
          followups[], review{notes}, error }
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

A run that ends (finish or stop) is archived to `runs/<id>.json`, and a summary is appended to history. Running the same plan again starts a new Run.

## Tools

Router: `nightshift_status [task_id]`, `nightshift_plan`, `nightshift_begin`, `nightshift_dispatch task_id [restart]`, `nightshift_followup`, `nightshift_accept`, `nightshift_skip`, `nightshift_finish`, plus templates `nightshift_templates`, `nightshift_template_read templateId [version]`, `nightshift_template_save … note`.

Worker: `nightshift_report { kind: progress|done|blocked|failed, summary, details?, artifacts?, issues?, lessons?, steps?[{stepId,status,summary?}] }`, plus `nightshift_template_read`.

Rules enforced by the Host:

- `begin` needs a confirmed plan and no running run.
- `dispatch` needs a running run, a `pending` task, and every dependency `accepted`. `restart` replaces a task's Worker that has died.
- A report is validated as a whole: an unknown step id or a bad status rejects all of it.
- A Worker that ends without reporting a result gets a synthetic result made from its final answer.
- Every template save needs a `note`; it is appended to the template's change log (latest 20), and the version it replaces is kept so it can be read back by `version`.
- `finish` needs every task `accepted` or `skipped`. It returns the run's distinct Worker lessons; the Router proposes template changes from them in chat and writes them only after the user agrees there.

## Messages to the Router

They are queued into the Router Session as ordinary messages that start with `【夜班】`. Each one states a fact and leaves the response to the Router:

- the user clicked 开始执行 / 再次执行 (plan version and task count);
- the daily schedule fired;
- task X submitted result vN (kind, summary);
- task X's Worker ended without reporting;
- the Host restarted while tasks were running.

If delivery fails, the text is stored in `notice`. The panel shows it, and the user can retry the delivery.

## HTTP (panel)

All routes are under `/api/nightshift`, and all go through the Host's connection check.

- `GET /state?sessionId`: the panel view, including `stage`, `plan`, `run`, `history` and `can.{confirm,start,stop,fresh,exit,schedule,notify}`.
- `GET /stream?sessionId`: SSE that pushes the same view on every change.
- `GET /run?sessionId&runId`: one archived run.
- `GET /templates` and `GET /template?id`: templates, read-only.
- `POST /action { sessionId, action, … }`, where action is `enter | exit | confirm{planId,version} | start{planId,version} | stop | fresh | notify | schedule{time,timeZone} | unschedule`.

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
  plan   Plan | null        latest version; draft → confirmed (then immutable); a new version replaces it
  run    Run | null         latest run; may belong to an older plan version
  runCount, notice (undelivered Router notification)
  night  { date, machines[], machineFeature, jobs[{id, name, mode}], startAt, user{out[], in[], scope[{id, name, scope}]},
           adjust{drop[], add[], scope[{id, name, scope}], machines|null},
           update{at, from}|null } | null
                            set on a 夜航 Session: what its plans must keep to (see 夜航)

Plan  { id, version, status, requirement, summary, knowledge[{entry,title}], tasks[],
        notRun[{job{id,name}, reason}] (a 夜航 plan's listed jobs that don't run tonight),
        changes{from, added[], changed[], removed[{id,title}], reason, duringRun, at} | null (against the version before) }
Task  { id, title, why (a 夜航 plan: why the job runs tonight), job|null, inputs{name → value}, scope (what of the job this execution tests; null = all),
        originalPrompt (optional for a job's task), goal, deliverables[], dependsOn[],
        limitMinutes?, limitBasis?, steps[{id,title,detail,dependsOn,limitMinutes,limitBasis?}] }
      job is a snapshot of the job's definition when the plan was saved: { id, name, version, service, conditions[], goals[],
      inputs[{name, condition, input}] (what its features asked then) }; a job has at most one task in a plan

Run   { id, number, status: running|finished|stopped, plan (snapshot), tasks{id → TaskRun}, finalReport }
Ledger (shared by every Session)
  jobs.json        Job { id, name, service, conditions[{name,value}], goals[Goal], doc, version,
                   changes[{at,version,note}], deletedAt|null }: the stable description of one piece of recurring work;
                   name + conditions identify it (jobs may share a name); a deleted job keeps everything and can be restored
  jobs/<id>/<v>.json  each earlier version of a job's definition
  features.json    Feature { name, note, input, changes[{at,note}] }: what a condition name stands for, shared by every job
                   with a condition of that name; `input` (how to fill it), when set, is asked at each execution
  servers.json     this machine's part of the server strip: { intervalSeconds (0 = no timed refresh), hidden[], approved }, kept by the page;
                   `approved` is the team command this machine agreed to run; a `command` or `timeoutSeconds` written here by hand overrides the team's
  servers-shared.json  the team's part: { command, timeoutSeconds }, the copy of the wiki page `夜班设置/服务器` (see Shared job table)
  nightly-shared.json  夜航's team settings: { runner (user@host), prepareAt, startAt (HH:MM, the runner's clock), machineFeature,
                   machines[] (the default free machines), prCommand, prTimeoutSeconds, jobs[{id, name, mode: always|changed, inputs}] },
                   the copy of the wiki page `夜班设置/夜航`
  nightly.json     this machine's part: { approved (the PR command agreed to here), nights[{date, sessionId, at, by: auto|page,
                   startAt, startedAt, dropped?, prs{since, list[], error, command}|null, added[{id, inputs, scope}]}] (the
                   nights made here, the latest the one), pending{jobs[{id, inputs, scope}], machines[]|null, startAt|null}|null
                   (what the user set for the next night; null parts follow the team's settings) }
  runs/index.json  one row per ended run { runId, sessionId, planId, number, status, startedAt, endedAt, counts,
                   tasks[{id, title, jobId|null, jobVersion, inputs{name → value}, scope, status, outcome, ms,
                          goals{name → {status,value,number,note,revision, rows?}} (accepted tasks only),
                          revision{branch,commit,committedAt}|null, steps[{id,title,status,ms}]}] }
  A job's execution is its task in one run; its history is read off the rows.

TaskRun { status, amendment{kind: added|changed, reason, at, version} | null, worker{sessionId,name}, steps{id → {status,summary,at,startedAt,endedAt}},
          progress[], results[{version,kind,summary,details,artifacts,issues,lessons,synthetic}],
          followups[], review{notes}, goals{name → {status: pass|warn|fail|untested, value, number|null, note, at, rows?{rowId → {key, status, values{metric → number|null}, note}}}},
          revision{branch,commit,committedAt,at}|null, error,
          extensions[{stepId,startedAt,minutes,reason,at,deadline}], alerted{key → at} }
```

Task status: `pending → running → review → accepted`, plus `skipped` (Router) and `cancelled` (user stop). A follow-up moves `review → running`. A task is dispatchable once every task it `dependsOn` is accepted with a latest result of `done`; a dependency accepted as `failed`/`blocked`, or skipped, refuses its dispatch, and status, the closing hint and the stall reminder list it for the Router to skip. The latest result's kind (`done | blocked | failed`) is kept apart from the status, so a failure stays visible after it is accepted.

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

## Jobs

A job is the stable, normalized description of one piece of recurring work, like an intermediate representation: the service it is about, the conditions it runs under (another machine or branch is another job), its goals, and a Markdown document (criteria, constraints, how each goal's result is filled). It says what to do, never how this time: no user words, no steps. Routers write and grow it with `nightshift_job_save`, after the user agrees in the conversation; every save bumps the version and keeps the old one. The name says what the work is, the conditions where and on what, so the same work on two branches is two jobs of one name. Routers refer to a job by its id, or by its name when no other live job has it, and to goals by name. The Host only checks a reference against what exists and, when it isn't there or is ambiguous, refuses with the jobs there are; matching is the Router's. Deleting a job (`nightshift_job_delete` after the user agrees, or the job page) takes it out of the table and the Routers' reach; its definition and history stay and the job page restores it. A job running now cannot be deleted. The results are a record and can be fixed where they stand: when the user asks, `nightshift_result_edit` changes an ended run's accepted goal results or revision (a plain goal keeps the fields not given, a table goal's given rows replace those rows), in its ledger row and run file, and the wiki page follows at the next sync.

Tasks and jobs are one to one: a task is one execution of one job, or a piece of one-off work filed under no job (其他). A plan may run many jobs, one task each. Each run is the Router lowering the jobs onto this time's situation: it designs tasks and steps afresh. A job's Worker reports the goals of its job in its task's scope (`status`, `value`, optional `number`, `note`) and the revision it tested (`branch`, `commit`, `committedAt`), in progress reports or results; the Router can correct both at acceptance. Only accepted tasks' goal results are filed under their job, so each task of a ledger row carries its own goals and revision. The shared page lines a job's executions up by commit.

A condition's name is a feature (机器, 分支…): one catalogue (`features.json`) says what each stands for, so a dimension has one name across jobs. A feature may take an input at each execution: the condition says what is needed (机器 = xxx 2机, two xxx machines), each execution says which (192+194). So running on other machines of that kind is the same job, and no address is written into a job; what changes the results and is compared apart stays in the condition (单机 and 2机 are two jobs). A job inherits by name: every condition whose feature takes an input is asked (`inputs`, `{ name, condition, input }`). A job's task must fill each one in `inputs`, and nothing else (`nightshift_plan` refuses it, saying how each is filled, for the Router to ask the user); a task under no job takes none. The values come from the user, on the shared page's 重新执行 form (prefilled with the job's last execution) or in the conversation; the Router asks before planning when they are missing, never picks them itself. They are shown on the task card, given to the Worker, and recorded on the ledger row, so the job's executions and history show what each ran on. Features are changed only with the user's agreement (`nightshift_feature_save`); a change reaches every job using the feature, whose definition does not change.

A goal is plain, `{ name, note }`, with one result; or a table, `{ name, note, kind: 'table', keys[{name}], metrics[{name, unit, better: lower|higher|''}], cases[{key → value}], open }`, for a set of tests each measured on the same metrics (such as each 并发 × 请求数 with p95, throughput and error rate). A row is identified by its key columns' values together (as text, so 32 and "32" are one row); its id is those values joined with ` · `. `cases` lists the known rows in the order shown, and the Router reorders them by saving them in a new order; a table with no cases takes whatever rows are reported (open), and `open: true` lets a table with cases take others too. Rows not listed go after the listed ones, in the order they first appeared. Tables from before key columns (cases a list of names, no keys) read as one key column 「测试集」.

A table goal's result is `rows`, by row id, one per row the run tested, each its `key`, a verdict and a number per metric; its own `status` is the worst row's and its `value` says what was tested. A run may test only some rows: reports add rows up, the latest of each row winning, and a job's latest picture (`latestGoals`, the panel's table) takes each row from the latest execution that has it (and `first`, when each row first appeared), so a row not tested this time shows its earlier result, marked as carried over. Comparisons are row by row, each with the latest earlier run that tested it. Key columns and metrics not in the definition are refused, and so are unlisted rows of a closed table; a new row there is a `nightshift_job_save`.

An execution tests the whole job unless its task says otherwise: `scope` (`scope.js`) picks some of the job's goals and, of a table goal, some of its rows, `[{ goal, rows|null }]` in the job's goal order, rows by id (`rows: null` is every row). Given as `[{ goal, rows? }]`, a row by its id (key values joined with ` · `, as listed); a scope that covers everything is stored as null. The Router writes it, taking the user's pick when there is one (the 重新执行 form, the 夜航 page, the conversation) and otherwise deciding from the job's document and the knowledge base (such as which rows check that the function works). The Worker's brief lists only the goals and rows in scope and says the others are not tested; a report naming a goal or row outside it is refused (`out-of-scope`), while the Router may still record more at acceptance. Goals and rows out of scope keep their earlier results, carried over as any row not tested is; comparisons at review and in the final report cover what was in scope and count the rest. The scope is on the task card (the goals in scope, a table's rows as 2/6 行, how many goals are not tested), on the ledger row and the job's runs, and a job's usual time on the 夜航 page is taken over its executions with the same scope.

A run that ends (finish or stop) is archived to `runs/<id>.json` and indexed in the ledger, tagged with the Session that ran it; each task is filed under its job (or 其他 when it has none). The Host never guesses a job: each task names an existing one by name. Each task is compared with its own baseline: the latest finished execution of its job (stopped runs never count), or the same task of the same plan when it has no job; `nightshift_status`, `nightshift_finish` and the panel show it per task, steps aligned by id. Judging what changed is the Router's. Each job, and 其他, keeps its latest 100 runs. On first load, the old per-Session `history` lists are imported under 其他; plans and rows from when a whole plan had one job give that job to each of its tasks. Running the same plan again starts a new Run.

Earlier results are for reviewing a run, not for planning one: a plan is made afresh from the job, the knowledge base, the standing rules and the machines. So until the Router's run is going, the tools show none: `nightshift_jobs` and `nightshift_job_read` give definitions and how often a job ran; `nightshift_status` gives, per task, only how long each step took when it went through (the latest done step of the same id or title among the job's last 10 executions, or the plan's last finished run for a task with no job), for its time limits, and says nothing of an ended run of the same Session but that it ended; `nightshift_history` lists which runs there were and their tasks (for `attach_runs`) and refuses `run_id`. Once the run goes, `nightshift_status` compares each goal with its earlier result and shows each task's baseline, and `nightshift_history` reads everything.

## Standing rules

The knowledge base is a local directory of Markdown files (`$DSH_HOME/nightshift/knowledge/`, or `NIGHTSHIFT_KNOWLEDGE_DIR`), one entry per file, its id the path without `.md` (「订单服务压测」, 「常驻/共享机器规矩」); front matter holds the title, description, updatedAt and the latest 20 change notes. Entries under `常驻/` hold standing rules. Entries under `scripts/` are reusable scripts: the title is the file name (`ns_server_status.py`), the body is notes then the script as its last code block, and `scripts/<title>` next to the entry is the runnable file, written (LF, CRLF for .bat/.cmd) on every save and sync and back from the entry when missing; a file edited by hand reads as the entry's code, so the next sync sends it. Ids have no dots, and a new entry's id has no spaces either: Wiki.js refuses both in a page path, so creating an entry turns each run of them into `-` (the title keeps them); entries already here keep their ids. Through `systemPrompt.context` (required, not interpolated), every Router and Worker gets the same user-role snapshot: the standing bodies whole, then a catalog (id, title, description) of the other entries, then the scripts with their local paths. DSH re-sends it only when the text changes, and again after compaction removed it; ordinary Sessions get nothing. Standing bodies together are capped at 8000 characters (a save over the cap is refused). The provider is synchronous, so it reads a cache refreshed at load, after each change (a save, a sync) and on every full list; a file edited by hand takes effect on the next of those.

Routers and Workers only read and write the local directory. `knowledge-sync.js` lines it up with a shared wiki (Wiki.js 2 over GraphQL, `knowledge.json` = `{ url, apiKey, locale }`) both ways, at set moments: on start, when a Session enters nightshift mode (so a Router plans from the wiki as it is now), before `begin`, when a run ends, after a Router's save or delete (of an entry, a job or a feature), and on the page's 同步 — never while any run is going (a request then waits until the runs end). The job table goes the same way (see Sharing the job table). `.sync/state.json` keeps, per entry, both sides' content hash at the last sync and the page's id and updatedAt, so a sync knows which side changed: only here → it goes to the wiki; only there → it comes here (a change note names the wiki author); both, differently → a conflict, the wiki's copy kept in `.sync/conflicts/` and the entry untouched until the page picks a side. A deletion on one side deletes on the other unless the other changed. On first load the templates of earlier versions (`memory/templates/`) move in, pinned ones under `常驻/`, and old template ids keep resolving to them.

## Sharing the job table

The job table is the team's, like the knowledge base: the same sync lines it up with the wiki, as collections beside the knowledge base (`ledger-sync.js`), each owning the pages under one folder, so `特性/`, `作业/`, `执行记录/` and `夜班设置/` are never knowledge entries:

- `特性/<name>`: a feature in plain Markdown, editable on the wiki: what it stands for, then a `## 每次执行要填` section with how its input is filled (no section: none is asked). The title is the name.
- `作业/<id>`: a job. Its `## 作业文档` section is the document, edited as Markdown on the wiki; its last code block is the rest of the definition as JSON (`name, service, conditions, goals, version, changes, createdAt, deletedAt`); the lines between are drawn from it for people. A definition taken from the wiki is a new version, the one it replaces kept as with any save: the wiki's number when it is ahead, else the next one here (an edit made on the wiki), which then goes back. A deleted job is a flag on its page; a page deleted on the wiki deletes the job here (restorable). A block that isn't valid JSON is the sync's error for that page, the job here left as it was.
- `执行记录/<runId>`: an ended run with a task filed under a job (one-off runs stay local), readable above and its ledger row and whole record (progress and long details trimmed past 300k characters) as JSON in the last code block. Rows carry `origin { user, host }`, who ran them (rows from before were run here). Append-only: a row let go here (each job keeps its newest 100) or a page tidied on the wiki is not a deletion either way. Rows are kept in the order the runs ended, so colleagues' runs count in a job's executions, baselines and latest results like one's own; the page shows who ran each, and only one's own runs open their Session.
- `夜班设置/服务器`: the server strip's team settings (`servers.js`), the query command and its timeout as JSON in the last code block, above it what the command must print. Set from the page's 「设置」 or on the wiki. A command that arrives from the wiki, new or changed, does not run on a machine until someone there agrees on the page (`approved`); one set from the page is agreed to there. Before it was shared, a command lived in servers.json: on start, a machine with one and no team settings yet moves it into servers-shared.json, and the sync takes it to the wiki (a different one already there is a conflict). A page deleted on the wiki removes the team settings.

- `夜班设置/夜航`: 夜航's team settings (`nightly.js`) as JSON in the last code block; above it a summary and the list drawn from it, and what the PR command must print. Set from the 夜航 section's 设置 or on the wiki. The PR command runs on the runner only, and only once agreed to there when it came from the wiki, as the server command does.

A page is drawn from its item alone, so only a real change syncs. A local item written from a page is checked against what the sync read: one changed meanwhile is left for the next sync. Jobs of the same name and conditions made on two machines both arrive; `nightshift_jobs` lists them for the Router to settle with the user.

## 夜航

Jobs run unattended, picked by what changed since each was last tested and by hand (`nightly.js`). A machine has one night at a time; every way of running jobs this way goes through it.

- The next night: before it is made the user adds jobs to it (创建夜航 on the job table, + 加作业 on its card), each with its other inputs (prefilled from its last execution; the machine input is the Router's) and what it tests (选测哪些), and sets the machines (the team's default ones to start with) and when it runs (`startAt` HH:MM, the next one, or none: once confirmed). Kept as `pending` in `nightly.json`, each change saved at once; 清空 goes back to the team's settings.
- Make: 现在生成 on the page, or on the runner at `prepareAt` (between it and `startAt`, when no night is under way and none was made since `prepareAt`). On the runner the PR command is run with `{since}` the earliest point any listed job was last tested (its recorded commit's time, else its last execution; 14 days for one never tested, 30 at most); it prints the merged PRs (`PR_CONTRACT`; `gh pr list --json` works as is). A new Session (in the workspace where the jobs last ran) is made a Router and given the night (`nightBrief`): the machines, the jobs the user added (mode `picked`: each runs, its picked scope in `user` from the start), and on the runner the list (each job's mode, conditions, last tested code, the inputs it asks, the ones fixed in the list) and the PRs (or why there are none, in which case every listed job runs). Another machine has no list, PRs or clock: only the jobs added and 现在生成. `pending` is then cleared.
- One at a time: the latest night is the one under way until it is done, stopped or given up; while it is, nothing makes another. 创建夜航 and + 加作业 add to it: noted as 加上 before the start, or while it runs (refused only while its Router is still writing the first plan); with none under way they go to the next night.
- Plan: the Router plans as usual, a task per job that runs with `why`, every other listed job in `notRun` with a reason (`nightshift_plan_edit`'s `notRun` merges into the plan's by job). In a 夜航 Session `nightshift_plan` / `nightshift_plan_edit` refuse a plan whose machine inputs (the `machineFeature` input, split on + , 、 and spaces) name a machine outside the night's, that leaves a listed job neither planned nor in `notRun`, that leaves out a job that runs every night or one the user added, or that doesn't follow what the user sent: a job they took out still planned, one they added not, a job tested other than they picked (`checkNightPlan`; a job the user took out needs no reason). The Router picks the machines from the night's itself.
- The page: before the start the user adjusts the night: takes jobs out, adds jobs (listed ones left out, or any other job for this night only), picks what a job tests (选测哪些: goals, and a table goal's rows), changes the machines. Each change is only noted on the night (`adjust`), shown and undoable; nothing reaches the Router. 让 Router 按调整更新计划 hands them all over in one message (`submitNight`): the machines change, the jobs taken out and added and the scopes picked join `user` (what the plans are then held to), and the Router updates the plan once, the new version a draft to confirm. Until a newer version arrives (at most 15 minutes) the page shows the Router at work. 撤销调整 forgets what is noted. Noted changes or an update under way hold back confirming and starting. Confirming checks the plan again.
- Adding while it runs: only jobs not in it can be added (and what they test), noted the same way; 交给 Router 加进本轮 hands them over, and the Router appends a task for each with `nightshift_plan_edit` (confirmed at once, as any change during a run), on machines the running tasks leave free. Other changes go through the 夜航 Session.
- Start: at `startAt`, within two hours, a confirmed night with nothing pending is told to begin, as 开始执行 does (`startNight`); 现在开始 does the same. A night without a time, or not confirmed by then, is offered 确认并现在开始.
- Give up: 放弃, before the start, marks the night `dropped`: its Router is told to leave it, it can no longer be confirmed, changed or begun, and the jobs the user added (with it and since) go back to the next night.
- Afterwards the night shows how each job went, its goals against their results from before that night, and the final report, for six hours under the next night's card; then it joins the nights before.

## Tools

Router: `nightshift_status [task_id]`, `nightshift_plan … [knowledge] tasks[{… [job] [inputs] [why]}] [notRun[{job, reason}]] [reason]`, `nightshift_plan_edit [upsert[]] [remove[]] [requirement] [summary] [knowledge] [notRun[]] reason`, jobs `nightshift_jobs [query]` (features first), `nightshift_job_read job [version]`, `nightshift_job_save [job] [name] [service] [conditions] [goals] [doc] note [attach_runs: runId | runId/taskId]`, `nightshift_job_delete job note`, `nightshift_feature_save name [note] [input] [delete] reason`, `nightshift_history [job] [run_id [task_id]] [limit]`, `nightshift_result_edit run_id [task_id] [goals] [revision]`, `nightshift_begin`, `nightshift_dispatch task_id [restart]`, `nightshift_followup`, `nightshift_extend task_id [step_id] minutes [reason]`, `nightshift_accept task_id [notes] [goals] [revision]`, `nightshift_skip`, `nightshift_finish`, plus the knowledge base `nightshift_knowledge [query]`, `nightshift_knowledge_read entry [version]`, `nightshift_knowledge_save [entry | path] [title] [description] [body] [file] note` (`file`: a script file to take in, under `scripts/<its name>`), `nightshift_knowledge_delete entry note`.

Worker: `nightshift_report { kind: progress|done|blocked|failed, summary, details?, artifacts?, issues?, lessons?, steps?[{stepId,status,summary?}], goals?[{name,status,value,number?,note?} | {name, rows[{key{column → value} | case, status, values{metric → number}, note?}], note?}], revision?{branch?,commit,committedAt?} }`, plus `nightshift_knowledge` and `nightshift_knowledge_read`.

Rules enforced by the Host:

- `begin` needs a confirmed plan and no running run.
- `nightshift_plan` replaces the whole plan and is refused while a run is going. `nightshift_plan_edit` changes it task by task: `upsert` adds a task or replaces the fields it gives of one, `remove` drops tasks. With no run going it makes a draft for the user to confirm. While a run is going it may append tasks and change or remove tasks never dispatched; the new version is confirmed at once, the run takes it in (each appended or changed task gets a fresh TaskRun marked with its `amendment`), and the panel shows every change with its reason. Tasks already dispatched cannot change; the Router skips them instead.
- `dispatch` needs a running run, a `pending` task, and every dependency `accepted`. `restart` replaces a task's Worker that has died.
- A report is validated as a whole: an unknown step id or a bad status rejects all of it.
- A Worker that ends without reporting a result gets a synthetic result made from its final answer.
- Every knowledge-base save needs a `note`; it is appended to the entry's change log (latest 20), and the version it replaces is kept in `.history/` so it can be read back by `version`.
- Every step has a time limit (`limitMinutes`, set by the Router) and the Router's note on where it came from (`limitBasis`: a knowledge-base entry, an earlier run's timing, or a guess for never-measured work, which it keeps tight); a task's own limit defaults to the sum of its steps'. The basis is shown on hover and repeated in the deadline alert. A step's clock runs from the report that marks it running to the one that ends it; a task's from dispatch to its first result. Every 30 s the Host compares that with the deadline (start + limit, or the Router's latest `extend` of this attempt) and tells the Router once per deadline. It never derives limits itself.
- The same check reminds a Router that owes a running run something (a result to review, a task to dispatch while nothing runs, the final report) when neither it nor the run has moved for 10, 20 and 40 minutes. Any Router tool call counts as moving.
- `finish` needs every task `accepted` or `skipped`. It returns the run's distinct Worker lessons; the Router proposes knowledge-base changes from them in chat and writes them only after the user agrees there.

## Messages to the Router

They are queued into the Router Session as ordinary messages that start with `【夜班】`. Each one states a fact and leaves the response to the Router:

- the user clicked 开始执行 / 再次执行 (plan version and task count);
- task X submitted result vN (kind, summary);
- task X's Worker ended without reporting;
- a running step, or a task still without a result, passed its deadline (elapsed, limit, the Worker's latest progress);
- the run has been waiting on the Router for a while (what it owes, for how long);
- the Host restarted while tasks were running;
- 夜航: the night's brief (machines, the jobs the user added, on the runner the list and PRs); the user's adjustments from the 夜航 page, all at once (jobs out, jobs in, what jobs test with the scope to write, the machines and the tasks they leave without one), or the jobs added while it runs, to append; it is time to start (or the user clicked 现在开始); the user gave it up.

If delivery fails, the text is stored in `notice`. The panel shows it, and the user can retry the delivery.

## HTTP (panel)

All routes are under `/api/nightshift`, and all go through the Host's connection check.

- `GET /state?sessionId`: the panel view, including `stage`, `plan`, `run`, `history` (this Session's ledger rows), `baselines` (task id → `{runId, endedAt, ordinal, sessionId, task}`), `earlier` (a job task's id → each goal's latest result before this run, table rows each the latest of their case) and `can.{confirm,start,stop,fresh,exit,notify}`.
- `GET /stream?sessionId`: SSE that pushes the same view on every change.
- `GET /run?runId`: one archived run from the ledger, whichever Session ran it.
- `GET /overview` and `GET /overview/stream` (SSE, at most one frame a second): the shared page, `{ jobs[{…job, inputs[], runs[]}], deleted[{id, name, service, conditions, deletedAt, runCount}], features[], other[], me{user, host}, wiki{url, locale}|null, running[{sessionId, runId, jobIds[], summary, counts, active[]}] }`. A job's `runs` are its executions newest first, with `ordinal` (place within the job), `goals`, `revision` and the job's `tasks`; `other` are the rows with a task under no job.
- `POST /rerun { jobs[], inputs? { jobId → { name → value } }, scopes? { jobId → scope } }`: 重新执行 from the shared page (the page sends one job; several are taken too); `inputs` is what the user filled in on the page's form for the inputs the jobs ask, `scopes` what they picked for a job to test (none: all of it). The Host creates a new Session (`sessionController.create`, in the workspace where the most recent of them last ran), makes it a Router and tells it which jobs, the inputs given and the ones still to ask (with the last values used), and the scopes picked with the `scope` to write; the Router plans one task per job, the user confirms there. Returns `{ sessionId, jobIds }`.
- `POST /job { action: delete | restore, job }`: delete or restore a job from the shared page.
- `GET /servers[?force=1]`: the server strip, `{ configured, source: local|shared|null, command, timeoutSeconds, shared{command, timeoutSeconds}|null, approval{command, first}|null, intervalSeconds, pending, error, at, servers[{name, hidden, cards[{free, label, note}]|null, error}], contract, file, page }`. servers.json and servers-shared.json are read again on every request. The command in effect is servers.json's own when it has one (`source: local`), else the team's (`shared`), which runs only once agreed to here; until then `approval` holds it (`first`: none was agreed to before) and nothing runs. `{knowledge}` in the command is replaced with the knowledge base directory (forward slashes). The command runs on the Host's machine only with `force` (the page asks when it opens, on 刷新, and every `intervalSeconds` when that is set) or when there is no result yet since DSH started, and prints a JSON array, one item per server in display order (`servers.js` `CONTRACT`); a request answers at once with the last result, `pending` while a query is out. A failed query keeps the last servers and sets `error`. Nothing here reaches Routers.
- `POST /servers { name, hidden }` hides or shows one server; `POST /servers { intervalSeconds }` sets the page's timed refresh (0 = off). Only that field of servers.json changes. `POST /servers { shared: { command, timeoutSeconds } }` sets the team settings, agrees to the command here and asks for a sync; `POST /servers { approve: command }` agrees to the team command shown, refused when it changed since.
- `GET /nightly`: the 夜航 section, `{ me, runner, isRunner, configured, shared, approval{command, first}|null, contract, page, modes, features[], jobs[{id, name, service, conditions, inputs, last}], next{prepareAt, startAt}, preparing, night|null (under way, or done within six hours), live (it is under way), pending{jobs[{id, inputs, scope}], machines[], startAt, edited} (the next night, the team's settings filling what the user didn't set), nights[] }`; a night is its `nightly.json` entry with its Session's view (`stage`, `machines`, `machineFeature`, `list`, `asks`, `plan{…, tasks[{…, why, limitMinutes, typicalMinutes}], notRun}`, `run{…, tasks{id → {status, outcome, summary, startedAt, endedAt, goals[{name, status, value, number, before}]}}}`, `problems[]`, `adjust`, `pending` (changes noted), `user`, `updating` (the Router on what it was handed)) and `late` / `missed` (its start time passed with nothing started).
- `POST /nightly { shared }` sets the team settings (and agrees to the PR command here), `{ approve: command }` agrees to the team's PR command, `{ action: try, command }` runs a PR command over the last week without keeping anything; `{ action: add, jobs[] }` adds jobs to the night under way (noted as 加上, before the start or while it runs) or else to the next night, replying with the view and `added` (night | next); `{ action: pending, jobs?[{id, inputs?, scope?}], machines?, startAt? }` edits the next night (a part not given stays; `{ reset: true }` clears it); `{ action: prepare, machines? }` makes the night now; on the night under way: `{ action: adjust, job, change: drop | add | undo }`, `{ action: adjust, job, change: scope, scope }` or `{ action: adjust, machines }` (noted only; while it runs only adding), `{ action: submit }` (the noted changes to the Router), `{ action: discard }`, `{ action: confirm, planId, version }`, `{ action: start }`, `{ action: abandon }` (放弃, before the start).
- `GET /knowledge`: `{ entries, sync }` (the sync's state, knowledge base and job table together: configured, url, last sync, pending, conflicts). `POST /knowledge { action: sync | configure{url, apiKey} | resolve{entry, side: wiki|local} }`. `GET /knowledge/entry?id`, `GET /knowledge/conflict?id`.
- `POST /action { sessionId, action, … }`, where action is `enter | exit | confirm{planId,version} | start{planId,version} | stop | fresh | notify`.

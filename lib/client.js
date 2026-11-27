window.__ModuleLoader__.load({
  id: 'dsh-nightwatch',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API_ROOT = '/api/nightwatch';
    /** Implementation id: the tab body and the chip title register under it. */
    const TAB_ID = 'dsh-nightwatch';
    /** Page type opened by kind (`openTab('nightwatch')`). */
    const TAB_KIND = 'nightwatch';
    const GUIDE_ENTRY_ID = 'nightwatch';
    const GUIDE_ORDER = 60;
    const TAB_TITLE = '夜间巡航';
    /** The Host command that owns the Router-mode switch. */
    const COMMAND = 'nightwatch';
    /** Native subagent chat resource, addressed exactly as ui-subagent composes it. */
    const SUBAGENT_CHAT_PREFIX = 'dsh-resource://subagentchat/session/';
    const SUBAGENT_CHAT_KIND = 'subagentchat';

    const PHASE_LABEL = {
      discussion: '需求讨论',
      'plan-review': '计划确认',
      ready: '等待执行',
      running: '任务执行',
      acceptance: '结果验收',
      completed: '汇总交付',
    };
    const PLAN_STATUS = {
      draft: '待确认',
      confirmed: '已确认',
      completed: '已完成',
    };
    const TASK_STATUS = {
      ready: '待执行',
      running: '执行中',
      reported: '待验收',
      accepted: '已验收',
      blocked: '已阻塞',
      failed: '执行失败',
      cancelled: '已取消',
    };
    const REPORT_KIND = {
      progress: '进展',
      ready: '待验收',
      blocked: '阻塞',
      failed: '失败',
      completed: '完成',
    };
    /** Slot (substep) progress only: never a test verdict, never acceptance. */
    const STEP_STATUS = {
      pending: '未开始',
      running: '进行中',
      completed: '已完成',
      blocked: '已阻塞',
      failed: '失败',
      skipped: '已跳过',
      cancelled: '已取消',
    };

    const DATE_FORMAT = new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });

    function asArray(value) {
      return Array.isArray(value) ? value : [];
    }

    function asText(value) {
      return typeof value === 'string' ? value : '';
    }

    function validDate(value) {
      return typeof value === 'number' && Number.isFinite(value) && value > 0;
    }

    function formatTime(value) {
      if (!validDate(value)) return '时间未知';
      try {
        return DATE_FORMAT.format(new Date(value));
      } catch (_error) {
        return '时间未知';
      }
    }

    function dateTimeAttribute(value) {
      if (!validDate(value)) return undefined;
      try {
        return new Date(value).toISOString();
      } catch (_error) {
        return undefined;
      }
    }

    function errorText(error) {
      if (error && typeof error.message === 'string' && error.message) return error.message;
      return typeof error === 'string' && error ? error : '操作失败，请稍后重试';
    }

    function warn(...args) {
      try {
        console.warn('[dsh-nightwatch]', ...args);
      } catch (_error) {
        /* a console without warn must not break the panel */
      }
    }

    async function apiRequest(path, options) {
      const settings = options || {};
      const method = settings.method || 'GET';
      const controller = new AbortController();
      const timeoutMs = method === 'POST' ? 30000 : 15000;
      let timedOut = false;
      const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        const response = await fetch(`${API_ROOT}${path}`, {
          method,
          credentials: 'same-origin',
          headers: {
            Accept: 'application/json',
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          },
          body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
          signal: controller.signal,
        });
        let payload;
        try {
          payload = await response.json();
        } catch (_error) {
          throw new Error('服务返回了无法识别的响应');
        }
        if (!response.ok || !payload || payload.ok !== true) {
          throw new Error(payload && (payload.error || payload.reason) ? String(payload.error || payload.reason) : `请求失败（HTTP ${response.status}）`);
        }
        return payload.data;
      } catch (error) {
        if (timedOut) {
          const timeoutError = new Error(method === 'POST' ? '请求超时，结果未确认，请刷新' : '读取超时，请刷新重试');
          timeoutError.name = 'TimeoutError';
          throw timeoutError;
        }
        throw error;
      } finally {
        window.clearTimeout(timer);
      }
    }

    // ---------------------------------------------------------------- primitives

    function Button(props) {
      const { tone = 'plain', busy = false, className = '', children, disabled, ...rest } = props;
      return h('button', {
        type: 'button',
        ...rest,
        className: `nw-btn nw-btn-${tone}${className ? ` ${className}` : ''}`,
        disabled: Boolean(disabled || busy),
        'aria-busy': busy || undefined,
      }, busy ? h('span', { className: 'nw-spin', 'aria-hidden': true }) : null, h('span', null, children));
    }

    function Badge({ tone = 'plain', children }) {
      return h('span', { className: `nw-badge nw-badge-${tone}` }, children);
    }

    function Time({ value }) {
      return h('time', { dateTime: dateTimeAttribute(value) }, formatTime(value));
    }

    function Muted({ children }) {
      return h('p', { className: 'nw-muted' }, children);
    }

    function Section({ title, badges, children }) {
      return h('section', { className: 'nw-sec', 'aria-label': title },
        h('div', { className: 'nw-sec-head' },
          h('h2', null, title),
          badges ? h('div', { className: 'nw-badges' }, badges) : null),
        children);
    }

    function Field({ label, children }) {
      return h('div', { className: 'nw-field' },
        h('span', { className: 'nw-field-label' }, label),
        h('div', { className: 'nw-text' }, children));
    }

    /**
     * Plan/history template citations. A 0.4.0 citation is `{ templateId, name }`:
     * the stable id plus the display name snapshotted when the plan was saved.
     * A 0.3.0 `{ name, memoryName, path }` citation is legacy data and is shown
     * read-only, explicitly marked as an old external reference — nothing here
     * resolves it or requires the plugin that once produced it.
     */
    function TemplateRefs({ templates, className }) {
      const list = asArray(templates);
      if (list.length === 0) return null;
      return h('div', { className },
        h('h4', null, '引用的提示词模板（插件内部 Markdown 提示词）'),
        h('ul', null, list.map((template, index) => {
          const name = asText(template.name) || '未命名模板';
          const id = asText(template.templateId);
          const legacy = [asText(template.memoryName), asText(template.path)].filter(Boolean).join(' · ');
          return h('li', { key: `${index}-${id || name}` },
            h('strong', null, name),
            id
              ? h('span', { className: 'nw-template-ref nw-mono' }, `templateId: ${id}`)
              : legacy
                ? h('span', { className: 'nw-template-ref nw-mono' }, `旧版外部引用：${legacy}`)
                : null);
        })));
    }

    // ------------------------------------------------------------------ fetching

    /**
     * One panel's data. Reading is read-only end to end: the Host's GET route
     * never creates state and never enters Router mode, so opening the panel,
     * keeping it mounted, or refreshing it cannot change the Agent's role.
     */
    function usePanelState(sessionId, visible) {
      const [model, setModel] = React.useState(null);
      const [loading, setLoading] = React.useState(Boolean(sessionId));
      const [error, setError] = React.useState(null);
      const [backgroundError, setBackgroundError] = React.useState(null);
      const [streamMode, setStreamMode] = React.useState('idle');
      const [pending, setPending] = React.useState(null);
      const aliveRef = React.useRef(0);
      const sessionRef = React.useRef(sessionId);
      const visibleRef = React.useRef(visible);
      // Independent of the read generation: a hide/show cycle must never leave a
      // finished mutation's `pending` behind, and an older mutation must never
      // clear the state of a newer one.
      const mutationSeqRef = React.useRef(0);

      React.useEffect(() => {
        sessionRef.current = sessionId;
      }, [sessionId]);

      React.useEffect(() => {
        visibleRef.current = visible;
      }, [visible]);

      const load = React.useCallback(async (quiet) => {
        if (!sessionId) return null;
        const ticket = aliveRef.current;
        if (!quiet) setLoading(true);
        try {
          const data = await apiRequest(`/state?sessionId=${encodeURIComponent(sessionId)}`);
          if (ticket !== aliveRef.current || sessionRef.current !== sessionId) return null;
          // A snapshot older than what is on screen never wins, so a slow GET
          // cannot undo a mutation this panel already applied.
          setModel((previous) => (previous
            && validDate(previous.updatedAt)
            && validDate(data.updatedAt)
            && data.updatedAt < previous.updatedAt
            ? previous
            : data));
          setError(null);
          setBackgroundError(null);
          return data;
        } catch (requestError) {
          if (ticket !== aliveRef.current || sessionRef.current !== sessionId) return null;
          if (quiet) setBackgroundError('后台刷新失败，将自动重试');
          else setError(errorText(requestError));
          return null;
        } finally {
          if (ticket === aliveRef.current && !quiet) setLoading(false);
        }
      }, [sessionId]);

      // A different Session is a different record: drop what was on screen.
      React.useEffect(() => {
        aliveRef.current += 1;
        mutationSeqRef.current += 1;
        setModel(null);
        setError(null);
        setBackgroundError(null);
        setPending(null);
        setLoading(Boolean(sessionId));
        setStreamMode(sessionId ? 'connecting' : 'idle');
      }, [sessionId]);

      // The live feed. Hidden (collapsed column, another Session in front, tab
      // not selected) parks it: no SSE, no polling, no writes. Becoming visible
      // again refetches through this same effect.
      React.useEffect(() => {
        aliveRef.current += 1;
        const ticket = aliveRef.current;
        if (!sessionId) {
          setLoading(false);
          setStreamMode('idle');
          return undefined;
        }
        if (!visible) {
          setLoading(false);
          setStreamMode('paused');
          return undefined;
        }
        let disposed = false;
        let source = null;
        let pollTimer = null;
        const isCurrent = () => !disposed && ticket === aliveRef.current;
        const stopPolling = () => {
          if (pollTimer !== null) {
            window.clearInterval(pollTimer);
            pollTimer = null;
          }
        };
        const refresh = () => {
          if (isCurrent()) void load(true);
        };
        const startPolling = () => {
          if (disposed || pollTimer !== null) return;
          pollTimer = window.setInterval(refresh, 4000);
        };
        setLoading(true);
        setStreamMode('connecting');
        void load(false);
        if (typeof window.EventSource === 'function') {
          try {
            source = new window.EventSource(`${API_ROOT}/stream?sessionId=${encodeURIComponent(sessionId)}`, { withCredentials: true });
            source.onopen = () => {
              if (!isCurrent()) return;
              stopPolling();
              setStreamMode('live');
            };
            source.onmessage = (event) => {
              if (!isCurrent()) return;
              try {
                const frame = JSON.parse(event.data);
                if (frame && frame.frame === 'state' && (!frame.sessionId || frame.sessionId === sessionId)) refresh();
              } catch (_error) {
                /* a malformed frame is ignored; the next frame refreshes */
              }
            };
            source.onerror = () => {
              if (!isCurrent()) return;
              setStreamMode('polling');
              startPolling();
            };
          } catch (streamError) {
            warn('无法建立实时连接，改用轮询', streamError);
            setStreamMode('polling');
            startPolling();
          }
        } else {
          setStreamMode('polling');
          startPolling();
        }
        return () => {
          disposed = true;
          aliveRef.current += 1;
          stopPolling();
          if (source) {
            source.onopen = null;
            source.onmessage = null;
            source.onerror = null;
            source.close();
          }
        };
      }, [sessionId, visible, load]);

      const mutate = React.useCallback(async (key, path, body) => {
        if (!sessionId) return null;
        const seq = mutationSeqRef.current + 1;
        mutationSeqRef.current = seq;
        const target = sessionId;
        setPending(key);
        setError(null);
        let data = null;
        try {
          data = await apiRequest(path, { method: 'POST', body: { ...body, sessionId } });
        } catch (requestError) {
          if (seq === mutationSeqRef.current && sessionRef.current === target) setError(errorText(requestError));
          data = null;
        } finally {
          // Only the newest mutation owns `pending`; an older one can neither
          // strand it nor clear a newer request's spinner.
          if (seq === mutationSeqRef.current) {
            setPending(null);
            // Trailing refresh: the POST response and an SSE frame may cross, so
            // the committed state is re-read once the mutation settled.
            if (visibleRef.current && sessionRef.current === target) void load(true);
          }
        }
        if (data && sessionRef.current === target) setModel(data);
        return data;
      }, [sessionId, load]);

      return { model, loading, error, backgroundError, streamMode, pending, load, mutate, setError };
    }

    /**
     * DSH activity of a Worker Session, kept strictly apart from acceptance.
     *
     * `running` is the Host's own liveness for that Session; `accepted` is a
     * Nightwatch verdict a human Router recorded. This hook is only ever
     * rendered with the label "DSH 活动" and never as a completion mark.
     */
    function useDshActivity(services, workerSessionId) {
      const sessions = workerSessionId && services && typeof services.sessions === 'function' ? services.sessions() : null;
      const list = sessions && sessions.list ? sessions.list : null;
      const subscribe = React.useCallback(
        (listener) => (list && typeof list.subscribe === 'function' ? list.subscribe(listener) : () => {}),
        [list],
      );
      const read = React.useCallback(() => {
        if (!list || !workerSessionId) return 'unknown';
        let snapshot = null;
        try {
          snapshot = list.getSnapshot();
        } catch (_error) {
          return 'unknown';
        }
        const row = snapshot && snapshot.byId ? snapshot.byId[workerSessionId] : null;
        if (!row) return 'unknown';
        return row.running === true ? 'running' : 'idle';
      }, [list, workerSessionId]);
      return React.useSyncExternalStore(subscribe, read, read);
    }

    /** Compose the native subagent chat address exactly as ui-subagent does. */
    function workerChatAddress(sessions, parentSessionId, childSessionId) {
      let parent = parentSessionId;
      let mode = 'continuable';
      try {
        const resolved = sessions && typeof sessions.subagentAddress === 'function'
          ? sessions.subagentAddress(childSessionId)
          : undefined;
        if (resolved && typeof resolved.parentSessionId === 'string' && resolved.parentSessionId) {
          parent = resolved.parentSessionId;
        }
        if (resolved && (resolved.mode === 'one-shot' || resolved.mode === 'continuable' || resolved.mode === 'unknown')) {
          mode = resolved.mode;
        }
      } catch (_error) {
        /* fall back to the Router as the durable parent */
      }
      const query = new URLSearchParams({ parent, mode });
      return `${SUBAGENT_CHAT_PREFIX}${encodeURIComponent(childSessionId)}?${query}`;
    }

    // ------------------------------------------------------------------- sections

    function ModeCard({ role, workerTask, pending, onEnter }) {
      if (role === 'worker') {
        return h('section', { className: 'nw-sec nw-mode', 'aria-label': 'Worker 会话' },
          h('h2', null, '这是 Worker 会话'),
          h(Muted, null, workerTask
            ? `当前 Session 由 Router 下发，承担任务「${workerTask.taskId}」。进度与验收在 Router 会话的夜间巡航面板中查看。`
            : '当前 Session 由 Router 下发。进度与验收在 Router 会话的夜间巡航面板中查看。'));
      }
      return h('section', { className: 'nw-sec nw-mode', 'aria-label': '进入夜间巡航' },
        h('h2', null, '尚未进入巡航'),
        h('p', { className: 'nw-lead' }, '在左侧对话输入 ',
          h('code', null, '/nightwatch'),
          ' 或 ',
          h('code', null, '/nightwatch 需求'),
          ' 进入 Router 模式；需求会作为你的消息发送给当前 Agent。'),
        h('p', { className: 'nw-note' }, '只打开这个面板不会改变 Agent 角色：读状态、刷新、切换标签都不进入模式。'),
        h(Button, {
          tone: 'primary',
          busy: pending === 'enter',
          onClick: onEnter,
          title: '把当前 Session 切换为夜间巡航 Router 模式',
        }, '进入巡航'));
    }

    function Facts({ phase, plan, run, schedule }) {
      const items = [
        ['阶段', PHASE_LABEL[phase] || '未知'],
        ['计划', plan ? `v${plan.version} · ${PLAN_STATUS[plan.status] || plan.status}` : '未生成'],
        ['轮次', Number.isFinite(run) && run > 0 ? `第 ${run} 轮` : '未开始'],
        ['定时', schedule && schedule.time ? `每日 ${schedule.time}` : '未设置'],
      ];
      return h('dl', { className: 'nw-facts' }, items.map(([label, value]) => h('div', { key: label },
        h('dt', null, label),
        h('dd', null, value))));
    }

    function ActionRow({ canStart, canStop, canNew, pending, onStart, onStop, onNew }) {
      return h('div', { className: 'nw-actions', role: 'group', 'aria-label': '巡航操作' },
        h(Button, {
          tone: 'primary',
          busy: pending === 'start',
          disabled: !canStart,
          onClick: onStart,
          title: canStart ? '按已确认计划下发所有可运行任务' : '计划确认并进入待执行状态后才能开始',
        }, pending === 'start' ? '正在启动…' : '开始执行'),
        h(Button, {
          tone: 'danger',
          busy: pending === 'stop',
          disabled: !canStop,
          onClick: onStop,
          title: '中断当前 Router 回复，并取消执行中与待验收的任务（报告正文、证据与追问都保留）；空闲时也可安全使用',
        }, pending === 'stop' ? '正在停止…' : '停止执行'),
        h(Button, {
          busy: pending === 'new',
          disabled: !canNew,
          onClick: onNew,
          title: canNew ? '开始新的需求讨论并保留历史' : '当前计划完成后才能新建需求',
        }, pending === 'new' ? '正在新建…' : '新建需求'));
    }

    function PlanSection({ plan, requirement, phase, entered, pending, onConfirm }) {
      const canConfirm = Boolean(entered && plan && phase === 'plan-review' && plan.status === 'draft' && !pending);
      const planTasks = plan ? asArray(plan.tasks) : [];
      const templates = plan ? asArray(plan.templates) : [];
      const edges = planTasks
        .filter((task) => asArray(task.dependsOn).length > 0)
        .map((task) => `${task.id} ← ${asArray(task.dependsOn).join('、')}`);
      const deliverableCount = planTasks.reduce((total, task) => total + asArray(task.deliverables).length, 0);
      const stepCount = planTasks.reduce((total, task) => total + asArray(task.steps).length, 0);
      return h(Section, {
        title: '执行计划',
        badges: plan
          ? [h(Badge, { key: 'v', tone: 'plain' }, `第 ${plan.version} 版`), h(Badge, { key: 's', tone: plan.status || 'draft' }, PLAN_STATUS[plan.status] || '状态未知')]
          : null,
      },
      !plan
        ? h(Muted, null, entered ? '尚未生成计划：在左侧对话里讨论需求，Router 会保存可确认的拆解。' : '尚未生成计划。')
        : h(React.Fragment, null,
          h(Field, { label: '任务目标 / 当前需求' }, asText(requirement) || asText(plan.summary) || '（空）'),
          asText(requirement) && asText(plan.summary)
            ? h(Field, { label: '计划摘要' }, asText(plan.summary))
            : null,
          templates.length > 0
            ? h('div', { className: 'nw-templates' },
              h(TemplateRefs, { templates }),
              h('p', { className: 'nw-note' }, '模板保存在插件自己的数据目录里，由 Router 维护；它们是 AI 的提示词来源，不是可执行模板，框架不解释、不实例化、不执行模板。'))
            : null,
          h('div', { className: 'nw-meta' },
            h('span', null, edges.length > 0 ? `依赖：${edges.join('；')}` : '依赖：无（全部可并行）'),
            h('span', null, `交付物：${deliverableCount} 项`),
            h('span', null, templates.length > 0 ? `提示词模板：${templates.length} 份` : '提示词模板：未引用'),
            h('span', null, stepCount > 0 ? `子步骤：${stepCount} 个` : '子步骤：未拆分')),
          h('div', { className: 'nw-meta' },
            h('span', null, '创建 ', h(Time, { value: plan.createdAt })),
            plan.confirmedAt ? h('span', null, '确认 ', h(Time, { value: plan.confirmedAt })) : null),
          h('div', { className: 'nw-plan-actions' },
            h(Button, {
              tone: 'primary',
              busy: pending === 'confirm',
              disabled: !canConfirm,
              onClick: onConfirm,
              title: canConfirm
                ? '确认当前这份草稿计划（只有用户能确认）'
                : entered ? '只有讨论完成的草稿计划可以确认' : '进入巡航后才能确认计划',
            }, pending === 'confirm' ? '确认中…' : '确认计划')),
          plan.status === 'draft'
            ? h('p', { className: 'nw-note' }, '确认只作用于当前版本；确认后 Router 才能下发任务。')
            : null));
    }

    function ReportEntry({ report }) {
      const artifacts = asArray(report.artifacts);
      const issues = asArray(report.issues);
      const summary = asText(report.summary);
      const details = asText(report.details);
      return h('details', { className: 'nw-report' },
        h('summary', null,
          h('span', { className: 'nw-report-head' },
            h('strong', null, `第 ${report.version} 版 · ${REPORT_KIND[report.kind] || '结果'}`),
            h('time', { dateTime: dateTimeAttribute(report.at) }, formatTime(report.at)))),
        h('div', { className: 'nw-report-body' },
          h('div', { className: 'nw-text' }, summary || '（摘要为空）'),
          details && details !== summary ? h('div', { className: 'nw-text nw-details' }, details) : null,
          artifacts.length > 0
            ? h('div', { className: 'nw-group' },
              h('h4', null, '证据 / 交付物'),
              h('ul', null, artifacts.map((artifact, i) => h('li', { key: `${artifact.label || 'a'}-${i}` },
                h('span', { className: 'nw-artifact-label' }, asText(artifact.label) || '未命名'),
                h('span', { className: 'nw-artifact-target' }, asText(artifact.target))))))
            : null,
          issues.length > 0
            ? h('div', { className: 'nw-group nw-issues' },
              h('h4', null, '问题与风险'),
              h('ul', null, issues.map((issue, i) => h('li', { key: `${i}-${issue}` }, issue))))
            : null));
    }

    /**
     * One substep (slot) of a task.
     *
     * Collapsed it shows exactly three things: the title, the slot status and a
     * short latest summary. Expanding it reveals the detail, the slot's own
     * dependencies, the update log and the reports those updates cite, so the
     * evidence is reachable without stacking it on every card.
     *
     * The slot status is execution progress only. It is deliberately painted with
     * its own vocabulary and never labelled 通过/已验收.
     */
    function StepSlot({ step, stepsById, reportsById }) {
      const status = STEP_STATUS[step.status] ? step.status : 'pending';
      const updates = asArray(step.updates);
      const updateTotal = Number.isFinite(step.updateCount) ? step.updateCount : updates.length;
      const titles = asArray(step.dependsOn).map((id) => {
        const dependency = stepsById.get(id);
        return dependency ? asText(dependency.title) || id : id;
      });
      const summary = asText(step.latestSummary);
      const seen = new Set();
      const cited = [];
      updates.forEach((update) => {
        const report = update && reportsById.get(update.reportId);
        if (!report || seen.has(report.id)) return;
        seen.add(report.id);
        cited.push(report);
      });
      return h('details', { className: `nw-step nw-step-${status}` },
        h('summary', null,
          h('span', { className: 'nw-step-row' },
            h('span', { className: `nw-dot nw-dot-${status}`, 'aria-hidden': true }),
            h('span', { className: 'nw-step-title' }, asText(step.title) || step.id),
            h('span', { className: `nw-status nw-step-status-${status}` }, STEP_STATUS[status])),
          h('span', { className: `nw-step-summary nw-clamp${summary ? '' : ' nw-muted'}` }, summary || '还没有进展摘要')),
        h('div', { className: 'nw-step-body' },
          asText(step.detail) ? h(Field, { label: '这一步做什么' }, step.detail) : null,
          titles.length > 0 ? h('p', { className: 'nw-dep-line' }, `依赖子步骤：${titles.join('、')}`) : null,
          h('div', { className: 'nw-group' },
            h('h4', null, `更新记录（${updateTotal}）`),
            updateTotal > updates.length
              ? h('p', { className: 'nw-muted nw-tiny' }, `面板只显示最近 ${updates.length} 条，共 ${updateTotal} 条。`)
              : null,
            updates.length === 0
              ? h('p', { className: 'nw-muted nw-tiny' }, '还没有子步骤进展更新。')
              : h('ol', { className: 'nw-step-updates' }, updates.map((update, index) => {
                const kind = STEP_STATUS[update.status] ? update.status : 'pending';
                const report = update.reportId ? reportsById.get(update.reportId) : null;
                return h('li', { key: `${update.at || 0}-${index}` },
                  h('div', { className: 'nw-step-update-head' },
                    h('span', { className: `nw-status nw-step-status-${kind}` }, STEP_STATUS[kind]),
                    h('time', { dateTime: dateTimeAttribute(update.at) }, formatTime(update.at)),
                    report ? h('span', { className: 'nw-mono nw-tiny' }, `关联报告 v${report.version}`) : null),
                  asText(update.summary) ? h('div', { className: 'nw-text nw-tiny' }, update.summary) : null);
              }))),
          cited.length > 0
            ? h('div', { className: 'nw-group' },
              h('h4', null, '关联报告与证据'),
              cited.map((report) => h('div', { key: report.id, className: 'nw-step-evidence' },
                h('p', { className: 'nw-tiny' }, `报告 v${report.version} · ${REPORT_KIND[report.kind] || '结果'} · `, h(Time, { value: report.at })),
                asArray(report.artifacts).length > 0
                  ? h('ul', null, asArray(report.artifacts).map((artifact, i) => h('li', { key: `${artifact.label || 'a'}-${i}` },
                    h('span', { className: 'nw-artifact-label' }, asText(artifact.label) || '未命名'),
                    h('span', { className: 'nw-artifact-target' }, asText(artifact.target)))))
                  : null,
                asArray(report.issues).length > 0
                  ? h('ul', { className: 'nw-issues nw-tiny' }, asArray(report.issues).map((issue, i) => h('li', { key: `${i}-${issue}` }, issue)))
                  : null)))
            : null));
    }

    /**
     * One task: a compact head (title + business status), its slot cards, and a
     * one-line footer that keeps the Worker entry reachable. The goal, the
     * dependencies, the deliverables, every report and the follow-ups move into
     * the expanded region, which is what keeps the card from stacking four blocks
     * of prose on top of each other.
     */
    function TaskItem({ task, tasksById, open, onToggle, onOpenWorker, services }) {
      const reports = asArray(task.reports);
      const followups = asArray(task.followups);
      const deliverables = asArray(task.deliverables);
      const dependencies = asArray(task.dependsOn);
      const steps = asArray(task.steps);
      const stepsById = new Map(steps.map((step) => [step.id, step]));
      const reportsById = new Map(reports.map((report) => [report.id, report]));
      const latest = reports.length > 0 ? reports[reports.length - 1] : null;
      const status = TASK_STATUS[task.status] ? task.status : 'ready';
      const activity = useDshActivity(services, task.workerSessionId);
      const detailId = `nw-task-${task.id}`;
      const stepDone = steps.filter((step) => step.status === 'completed').length;
      const dependencyNames = dependencies.map((id) => {
        const dependency = tasksById.get(id);
        return dependency ? dependency.title : id;
      });
      return h('li', { className: `nw-task nw-task-${status}` },
        h('button', {
          type: 'button',
          className: 'nw-task-head',
          'aria-expanded': open,
          'aria-controls': detailId,
          onClick: onToggle,
        },
        h('span', { className: `nw-dot nw-dot-${status}`, 'aria-hidden': true }),
        h('span', { className: 'nw-task-title' }, asText(task.title) || '未命名任务'),
        h('span', { className: `nw-status nw-status-${status}` }, TASK_STATUS[status]),
        h('span', { className: 'nw-caret', 'aria-hidden': true }, open ? '▾' : '▸')),
        h('div', { className: 'nw-task-brief' },
          // Slots carry the per-step state; the card itself stays a list, not a
          // second copy of the task goal.
          steps.length > 0
            ? h('ul', { className: 'nw-steps', 'aria-label': `任务 ${asText(task.title) || task.id} 的子步骤` }, steps.map((step) => h('li', { key: step.id },
              h(StepSlot, { step, stepsById, reportsById }))))
            : h(React.Fragment, null,
              h('p', { className: 'nw-muted nw-tiny' }, '这一项没有子步骤记录（旧任务或本轮未拆子步骤）。'),
              latest
                ? h('p', { className: 'nw-latest' },
                  h('span', { className: 'nw-latest-label' }, `最新报告 v${latest.version} · ${REPORT_KIND[latest.kind] || '结果'}`),
                  h('span', { className: 'nw-clamp' }, asText(latest.summary) || '（摘要为空）'))
                : h('p', { className: 'nw-muted nw-tiny' }, '还没有报告')),
          h('div', { className: 'nw-task-foot' },
            h('span', { className: `nw-activity nw-activity-${activity}` }, `DSH 活动：${activity === 'running' ? '运行中' : activity === 'idle' ? '空闲' : '未知'}`),
            steps.length > 0 ? h('span', null, `子步骤 ${stepDone}/${steps.length} 完成`) : null,
            h('span', null, `${reports.length} 份报告`),
            h('span', null, `${followups.length} 次追问`),
            task.workerName ? h('span', { className: 'nw-mono' }, task.workerName) : null),
          task.workerSessionId
            ? h(Button, {
              className: 'nw-btn-inline nw-btn-worker',
              onClick: () => onOpenWorker(task),
              title: '在右侧栏另开分栏，用 DSH 原生子智能体对话打开这个 Worker 会话',
            }, '打开 Worker 会话')
            : null),
        open
          ? h('div', { id: detailId, className: 'nw-task-detail', role: 'region', 'aria-label': `任务 ${asText(task.title) || task.id} 的详情` },
            h('p', { className: 'nw-note' },
              'DSH 活动只表示这个 Worker 会话当前是否在运行，不代表结果已验收；验收状态以上面的业务状态为准。'),
            task.error ? h('p', { className: 'nw-error-text', role: 'alert' }, task.error) : null,
            h(Field, { label: '任务目标' }, asText(task.goal) || '未填写目标'),
            h('p', { className: 'nw-dep-line' }, dependencyNames.length > 0
              ? `依赖任务：${dependencyNames.join('、')}`
              : '依赖任务：无'),
            deliverables.length > 0
              ? h('div', { className: 'nw-field' },
                h('span', { className: 'nw-field-label' }, '交付物'),
                h('ul', { className: 'nw-deliv' }, deliverables.map((item, i) => h('li', { key: `${i}-${item}` }, item))))
              : null,
            reports.length > 0
              ? h('div', { className: 'nw-group' },
                h('h4', null, '报告历史'),
                reports.map((report, i) => h(ReportEntry, { key: report.id || `${report.version}-${i}`, report })))
              : h(Muted, null, '暂无结果报告'),
            followups.length > 0
              ? h('div', { className: 'nw-group' },
                h('h4', null, '追问历史'),
                h('ol', { className: 'nw-followups' }, followups.map((followup, i) => h('li', { key: followup.id || `${followup.at}-${i}` },
                  h('div', { className: 'nw-text' }, asText(followup.text) || '（空追问）'),
                  h('time', { dateTime: dateTimeAttribute(followup.at) }, formatTime(followup.at))))))
              : null,
            task.acceptanceNotes
              ? h(Field, { label: '验收意见' }, task.acceptanceNotes)
              : null,
            h('p', { className: 'nw-meta' }, '状态更新 ', h(Time, { value: task.updatedAt })))
          : null);
    }

    function TaskSection({ tasks, plan, openTaskId, onToggle, onOpenWorker, services }) {
      const tasksById = new Map(tasks.map((task) => [task.id, task]));
      const counts = {
        running: tasks.filter((task) => task.status === 'running').length,
        reported: tasks.filter((task) => task.status === 'reported').length,
        accepted: tasks.filter((task) => task.status === 'accepted').length,
        abnormal: tasks.filter((task) => task.status === 'blocked' || task.status === 'failed' || task.status === 'cancelled').length,
      };
      const allSteps = tasks.reduce((list, task) => list.concat(asArray(task.steps)), []);
      const stepsDone = allSteps.filter((step) => step.status === 'completed').length;
      const stepsSkipped = allSteps.filter((step) => step.status === 'skipped').length;
      const progress = tasks.length > 0 ? Math.round((counts.accepted / tasks.length) * 100) : 0;
      return h(Section, {
        title: '智能体任务',
        badges: tasks.length > 0 ? [h(Badge, { key: 'n', tone: 'plain' }, `共 ${tasks.length} 项`)] : null,
      },
      !plan
        ? h(Muted, null, '计划确认后，任务、依赖与 Worker 报告会显示在这里。')
        : tasks.length === 0
          ? h(Muted, null, '计划中没有任务。')
          : h(React.Fragment, null,
            h('div', { className: 'nw-summary-line' },
              h('span', null, `执行中 ${counts.running}`),
              h('span', null, `待验收 ${counts.reported}`),
              h('span', null, `已验收 ${counts.accepted}`),
              counts.abnormal > 0 ? h('span', { className: 'nw-warn-text' }, `异常 ${counts.abnormal}`) : null,
              allSteps.length > 0 ? h('span', null, `子步骤完成 ${stepsDone}/${allSteps.length}`) : null,
              stepsSkipped > 0 ? h('span', null, `跳过 ${stepsSkipped}`) : null),
            h('div', {
              className: 'nw-progress',
              role: 'progressbar',
              'aria-label': '任务验收进度',
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': progress,
              'aria-valuetext': `已验收 ${counts.accepted} 项，共 ${tasks.length} 项`,
            }, h('span', { style: { width: `${progress}%` } })),
            h('ul', { className: 'nw-tasks' }, tasks.map((task) => h(TaskItem, {
              key: task.id,
              task,
              tasksById,
              open: openTaskId === task.id,
              onToggle: () => onToggle(task.id),
              onOpenWorker,
              services,
            }))),
            allSteps.length > 0
              ? h('p', { className: 'nw-note' }, '子步骤（槽位）状态只表示该子步骤的执行进度：已完成不等于测试通过，也不等于已验收；跳过和保留未开始的步骤会如实显示。验收、停止与取消都不会改写槽位状态，任务已验收后仍可能保留一个停在原处的槽位，原因看验收意见。')
              : null));
    }

    function FinalReportSection({ report, completed }) {
      if (report === null && !completed) return null;
      return h(Section, {
        title: '最终报告',
        badges: report && completed ? [h(Badge, { key: 'd', tone: 'success' }, '已交付')] : null,
      },
      report
        ? h('div', {
          className: 'nw-text nw-final',
          tabIndex: 0,
          role: 'region',
          'aria-label': '最终报告内容，可滚动阅读',
        }, report)
        : h(Muted, null, 'Router 完成汇总后，报告会显示在这里。'));
    }

    /**
     * Identity of one completed run, mirroring the Host's `historyKey`.
     *
     * A plan id repeats across versions and across repeated runs of the same
     * version, so it must never be the request identity. `hid` (already computed
     * by the Host for the exact same fields) wins; this fallback keeps an older
     * payload readable.
     */
    function historyIdOf(item) {
      if (item && typeof item.hid === 'string' && item.hid) return item.hid;
      return `${String(item && item.id !== undefined ? item.id : 'plan')}::v${Number(item && item.version) || 0}::r${Number(item && item.run) || 0}::${Number(item && item.completedAt) || 0}`;
    }

    /**
     * One completed run. Collapsed it shows the facts the state payload carries;
     * expanding it reads the full entry (report bodies, evidence, issues,
     * follow-ups, acceptance notes, final report) on demand from `GET /history`,
     * so the right column stays light without hiding what was stored.
     */
    function HistoryItem({ item, sessionId }) {
      const historyId = historyIdOf(item);
      const [open, setOpen] = React.useState(false);
      const [detail, setDetail] = React.useState(null);
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [attempted, setAttempted] = React.useState(false);
      const targetRef = React.useRef({ sessionId, historyId });
      const seqRef = React.useRef(0);
      const detailId = `nw-history-${historyId}`;
      // A different Session or a different entry is a different target: drop the
      // cached detail so a previous run's reports can never render here, and
      // invalidate any response still in flight for the old target.
      React.useEffect(() => {
        targetRef.current = { sessionId, historyId };
        seqRef.current += 1;
        setOpen(false);
        setDetail(null);
        setError(null);
        setAttempted(false);
        setLoading(false);
      }, [sessionId, historyId]);
      const load = React.useCallback(async () => {
        const target = { sessionId, historyId };
        const seq = seqRef.current + 1;
        seqRef.current = seq;
        setLoading(true);
        setError(null);
        try {
          const data = await apiRequest(`/history?sessionId=${encodeURIComponent(target.sessionId)}&historyId=${encodeURIComponent(target.historyId)}`);
          if (seq !== seqRef.current
            || targetRef.current.sessionId !== target.sessionId
            || targetRef.current.historyId !== target.historyId) return;
          setDetail(data);
        } catch (requestError) {
          if (seq !== seqRef.current) return;
          setError(errorText(requestError));
        } finally {
          if (seq === seqRef.current) {
            setLoading(false);
            setAttempted(true);
          }
        }
      }, [sessionId, historyId]);
      const toggle = () => {
        const next = !open;
        setOpen(next);
        if (next && !attempted && !loading) void load();
      };
      const full = detail || null;
      const tasks = asArray(full ? full.tasks : item.tasks);
      const templates = asArray(full ? full.templates : item.templates);
      return h('article', { className: 'nw-history' },
        h('button', {
          type: 'button',
          className: 'nw-history-head',
          'aria-expanded': open,
          'aria-controls': detailId,
          onClick: toggle,
        },
        h('strong', null, `v${item.version} · 第 ${item.run} 轮`),
        h('time', { dateTime: dateTimeAttribute(item.completedAt) }, formatTime(item.completedAt)),
        h('span', { className: 'nw-caret', 'aria-hidden': true }, open ? '▾' : '▸')),
        h('p', { className: 'nw-text nw-clamp' }, asText(item.summary) || '（无摘要）'),
        open
          ? h('div', { id: detailId, className: 'nw-history-body', role: 'region', 'aria-label': `历史计划 v${item.version} 第 ${item.run} 轮详情` },
            asText(item.requirement) ? h(Field, { label: '历史需求' }, item.requirement) : null,
            templates.length > 0
              ? h(TemplateRefs, { templates, className: 'nw-history-templates' })
              : null,
            loading ? h('p', { className: 'nw-muted nw-tiny', role: 'status' }, '正在读取完整记录…') : null,
            error
              ? h('div', { role: 'alert' },
                h('p', { className: 'nw-error-text' }, error),
                h(Button, { className: 'nw-btn-inline', onClick: () => { void load(); } }, '重试读取'))
              : null,
            tasks.length > 0
              ? h('ul', { className: 'nw-history-tasks' }, tasks.map((task, i) => {
                const steps = asArray(task.steps);
                const done = steps.filter((step) => step.status === 'completed').length;
                const reportCount = task.reportCount ?? asArray(task.reports).length;
                return h('li', { key: task.id || i },
                  h('span', { className: `nw-status nw-status-${TASK_STATUS[task.status] ? task.status : 'ready'}` }, TASK_STATUS[task.status] || task.status),
                  h('span', { className: 'nw-history-task-title' }, asText(task.title) || task.id),
                  h('span', { className: 'nw-muted' }, `${reportCount} 份报告${steps.length > 0 ? ` · 子步骤 ${done}/${steps.length}` : ''}`));
              }))
              : h('p', { className: 'nw-muted nw-tiny' }, '这条历史没有任务。'),
            full
              ? h(React.Fragment, null,
                asArray(full.tasks).map((task) => {
                  const steps = asArray(task.steps);
                  const hasReports = asArray(task.reports).length > 0;
                  if (!hasReports && steps.length === 0) return null;
                  return h('div', { className: 'nw-history-reports', key: `r-${task.id}` },
                    h('h4', null, `报告与子步骤 · ${asText(task.title) || task.id}`),
                    steps.length > 0
                      ? h('ul', { className: 'nw-history-steps' }, steps.map((step) => {
                        const kind = STEP_STATUS[step.status] ? step.status : 'pending';
                        return h('li', { key: step.id },
                          h('span', { className: `nw-status nw-step-status-${kind}` }, STEP_STATUS[kind]),
                          h('span', { className: 'nw-history-task-title' }, asText(step.title) || step.id),
                          asText(step.latestSummary) ? h('span', { className: 'nw-muted nw-clamp' }, step.latestSummary) : null,
                          asArray(step.updates).length > 0 ? h('span', { className: 'nw-muted nw-tiny' }, `${asArray(step.updates).length} 次更新`) : null);
                      }))
                      : null,
                    asArray(task.reports).map((report, i) => h(ReportEntry, { key: report.id || `${task.id}-${i}`, report })),
                    asArray(task.followups).length > 0
                      ? h('ol', { className: 'nw-followups' }, asArray(task.followups).map((followup, i) => h('li', { key: followup.id || `${followup.at}-${i}` },
                        h('div', { className: 'nw-text' }, asText(followup.text) || '（空追问）'),
                        h('time', { dateTime: dateTimeAttribute(followup.at) }, formatTime(followup.at)))))
                      : null,
                    task.acceptanceNotes ? h(Field, { label: '验收意见' }, task.acceptanceNotes) : null,
                    task.error ? h('p', { className: 'nw-error-text' }, task.error) : null);
                }),
                full.finalReport
                  ? h(Field, { label: '最终报告' }, h('div', { className: 'nw-text nw-final', tabIndex: 0, role: 'region', 'aria-label': '历史最终报告，可滚动阅读' }, full.finalReport))
                  : h('p', { className: 'nw-muted nw-tiny' }, '没有最终报告'))
              : null)
          : null);
    }

    function HistoryFold({ history, sessionId }) {
      const items = asArray(history);
      return h('details', { className: 'nw-fold' },
        h('summary', null, `历史记录（${items.length}）`),
        items.length === 0
          ? h(Muted, null, '暂无已交付的历史计划。')
          : h('div', { className: 'nw-fold-body' }, items.slice().reverse().map((item, index) => h(HistoryItem, {
            // The Host's per-run id, not the plan id: one plan legitimately has
            // several runs and each must be its own list item and its own read.
            key: `${historyIdOf(item)}#${index}`,
            item,
            sessionId,
          }))));
    }

    function ScheduleFold({ schedule, allowed, pending, onSchedule }) {
      const savedTime = schedule && typeof schedule.time === 'string' ? schedule.time : '';
      const [time, setTime] = React.useState(savedTime || '01:00');
      React.useEffect(() => {
        setTime(savedTime || '01:00');
      }, [savedTime]);
      const inputId = React.useId();
      const valid = /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
      const busy = pending === 'schedule';
      return h('details', { className: 'nw-fold' },
        h('summary', null, `每日定时（${savedTime ? `${savedTime} 已设置` : '未设置'}）`),
        h('div', { className: 'nw-fold-body' },
          h('label', { className: 'nw-field-label', htmlFor: inputId }, '每日执行时间（HH:mm）'),
          h('div', { className: 'nw-schedule-row' },
            h('input', {
              id: inputId,
              type: 'time',
              value: time,
              step: 60,
              onChange: (event) => setTime(event.target.value),
              disabled: busy,
              'aria-invalid': valid ? undefined : true,
              'aria-describedby': `${inputId}-note`,
            }),
            h(Button, {
              tone: 'primary',
              busy,
              disabled: !allowed || busy || !valid,
              onClick: () => { if (allowed && valid) onSchedule(time); },
              title: !allowed ? '进入巡航并确认计划后才能设置每日定时' : valid ? '创建或更新当前 Router 会话的每日定时' : '请输入有效的 HH:mm 时间',
            }, busy ? '正在设置…' : '保存定时')),
          h('p', { className: 'nw-note', id: `${inputId}-note` },
            savedTime ? `当前：每天 ${savedTime}（Asia/Shanghai）。` : '尚未设置每日定时。',
            ' 需保持 DSH Host 运行，且该 Session 仍处于巡航模式时，定时才会实际编排。'),
          !valid ? h('p', { className: 'nw-error-text', role: 'alert' }, '请输入有效的 00:00 至 23:59 时间（HH:mm）。') : null));
    }

    // -------------------------------------------------------------------- panel

    const NO_TAB_INFO = () => null;

    function NightwatchPanel(props) {
      const useTabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo : NO_TAB_INFO;
      const info = useTabInfo();
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const services = props.services || null;
      const visible = !(info && info.tab && info.tab.visible === false);
      const panel = usePanelState(sessionId, visible);
      const [openTaskId, setOpenTaskId] = React.useState(null);
      const [localError, setLocalError] = React.useState(null);

      const model = panel.model;
      const pending = panel.pending;
      const busy = Boolean(pending);
      const role = model ? model.role : 'idle';
      const entered = Boolean(model && model.entered);
      const plan = model ? model.plan : null;
      const phase = model && PHASE_LABEL[model.phase] ? model.phase : 'discussion';
      const tasks = plan ? asArray(plan.tasks) : [];

      const canConfirm = Boolean(entered && plan && phase === 'plan-review' && plan.status === 'draft' && !busy);
      const canStart = Boolean(entered && plan && !busy
        && ((phase === 'ready' && plan.status === 'confirmed')
          || (phase === 'completed' && (plan.status === 'confirmed' || plan.status === 'completed'))));
      const canNew = Boolean(entered && model && !busy && (!plan || phase === 'completed'));
      const canSchedule = Boolean(entered && plan && (plan.status === 'confirmed' || plan.status === 'completed'));
      const canStop = Boolean(model) && !busy;

      const streamLabel = visible
        ? (panel.streamMode === 'live' ? '实时'
          : panel.streamMode === 'polling' ? '轮询'
            : panel.streamMode === 'connecting' ? '连接中' : '未连接')
        : '已暂停';

      const openWorker = React.useCallback((task) => {
        if (!task || !task.workerSessionId) return;
        setLocalError(null);
        const right = services && typeof services.right === 'function' ? services.right() : null;
        const sessions = services && typeof services.sessions === 'function' ? services.sessions() : null;
        if (!right || typeof right.openResource !== 'function') {
          setLocalError('右侧栏服务不可用，无法打开 Worker 会话');
          return;
        }
        try {
          right.openResource(workerChatAddress(sessions, sessionId, task.workerSessionId), {
            kind: SUBAGENT_CHAT_KIND,
            preferNewPane: true,
          });
        } catch (error) {
          setLocalError(errorText(error));
        }
      }, [services, sessionId]);

      const newRequirement = React.useCallback(() => {
        if (!model || busy) return;
        const hasDiscussion = Boolean(asText(model.requirement).trim()
          || asArray(model.plan && model.plan.tasks).length > 0);
        if (hasDiscussion && !window.confirm('新建需求只清空当前需求、计划与任务（历史与已保存报告保留）。左侧这条 Session 对话不会被删除，仍可回看。确定新建吗？')) return;
        void panel.mutate('new', '/action', { action: 'new' });
      }, [model, busy, panel]);

      const toggleTask = React.useCallback((id) => {
        setOpenTaskId((current) => (current === id ? null : id));
      }, []);

      let body;
      if (!sessionId) {
        body = h('div', { className: 'nw-empty-panel' }, h('p', null, '没有可用的会话。'), h(Muted, null, '打开一个会话后即可使用夜间巡航。'));
      } else if (panel.loading && !model) {
        body = h('div', { className: 'nw-empty-panel', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'nw-spin nw-spin-lg', 'aria-hidden': true }),
          h('p', null, '正在读取巡航状态…'));
      } else if (!model && panel.error) {
        body = h('div', { className: 'nw-empty-panel', role: 'alert' },
          h('p', { className: 'nw-error-text' }, panel.error),
          h(Button, { tone: 'primary', busy: panel.loading, onClick: () => { void panel.load(false); } }, '重新加载'));
      } else if (!model) {
        body = h('div', { className: 'nw-empty-panel' }, h(Muted, null, visible ? '暂时没有状态。' : '面板已隐藏，重新展开会刷新状态。'));
      } else if (role === 'worker') {
        body = h(ModeCard, { role, workerTask: model.workerTask });
      } else {
        body = h(React.Fragment, null,
          entered ? null : h(ModeCard, { role, pending, onEnter: () => { void panel.mutate('enter', '/action', { action: 'enter' }); } }),
          h(Facts, { phase, plan, run: model.run, schedule: model.schedule }),
          h(ActionRow, {
            canStart,
            canStop,
            canNew,
            pending,
            onStart: () => { void panel.mutate('start', '/action', { action: 'start' }); },
            onStop: () => { void panel.mutate('stop', '/action', { action: 'stop' }); },
            onNew: newRequirement,
          }),
          h(PlanSection, {
            plan,
            requirement: model.requirement,
            phase,
            entered,
            pending,
            onConfirm: () => {
              if (!plan) return;
              void panel.mutate('confirm', '/confirm', { planId: plan.id, version: plan.version });
            },
          }),
          h(TaskSection, {
            tasks,
            plan,
            openTaskId,
            onToggle: toggleTask,
            onOpenWorker: openWorker,
            services,
          }),
          h(FinalReportSection, { report: model.finalReport, completed: phase === 'completed' }),
          h(HistoryFold, { history: model.history, sessionId }),
          h(ScheduleFold, {
            schedule: model.schedule,
            allowed: canSchedule && !busy,
            pending,
            onSchedule: (time) => { void panel.mutate('schedule', '/action', { action: 'schedule', time }); },
          }),
          entered
            ? h('div', { className: 'nw-foot' },
              h(Button, {
                className: 'nw-btn-quiet',
                busy: pending === 'exit',
                onClick: () => { void panel.mutate('exit', '/action', { action: 'exit' }); },
                title: '退出 Router 模式；仍有执行中或待验收任务时会被拒绝，请先用「停止执行」取消它们（报告保留）',
              }, '退出巡航'),
              h('span', { className: 'nw-muted nw-tiny' }, '等价于 /nightwatch off；退出不删除计划、历史或报告'))
            : null);
      }

      const message = localError || panel.error;
      return h('div', {
        className: 'nw-root',
        role: 'region',
        'data-nw-role': role,
        'data-nw-entered': entered ? 'true' : 'false',
        'data-nw-visible': visible ? 'true' : 'false',
        'aria-label': TAB_TITLE,
        'aria-busy': panel.loading || undefined,
      },
      h('style', null, STYLE),
      h('header', { className: 'nw-bar' },
        h('div', { className: 'nw-bar-title' },
          h('span', { className: `nw-dot nw-dot-${entered ? 'running' : 'ready'}`, 'aria-hidden': true }),
          h('strong', null, TAB_TITLE),
          h('span', { className: 'nw-chip' }, role === 'worker' ? 'Worker' : entered ? 'Router 模式' : '未进入')),
        h('div', { className: 'nw-bar-actions' },
          h('span', {
            className: `nw-live nw-live-${panel.streamMode}`,
            role: 'status',
            'aria-live': 'polite',
          }, streamLabel),
          h(Button, {
            className: 'nw-btn-quiet',
            busy: panel.loading,
            disabled: !sessionId || busy,
            onClick: () => { void panel.load(false); },
            title: '重新读取最新状态（只读，不改变模式）',
          }, '刷新'))),
      message
        ? h('div', { className: 'nw-banner', role: 'alert' },
          h('span', null, message),
          h('button', {
            type: 'button',
            className: 'nw-dismiss',
            onClick: () => { setLocalError(null); panel.setError(null); },
            'aria-label': '关闭错误提示',
          }, '×'))
        : null,
      // Persistent until a notification actually succeeds: the record keeps the
      // marker, so hiding the panel or restarting the Host does not hide it.
      model && model.noticePending === true
        ? h('div', { className: 'nw-notice', role: 'alert' },
          h('strong', null, '结果已保存，但 Router 没有被唤醒'),
          h('p', null, model.noticeError ? `原因：${model.noticeError}` : '原因未记录。'),
          h('p', null, '报告与验收记录都已经落盘，不会丢。可重试通知，或直接在左侧对话里让 Router 用 nightwatch_status 继续处理。'),
          model.noticeFailedAt ? h('p', { className: 'nw-tiny' }, '最近失败：', h(Time, { value: model.noticeFailedAt })) : null,
          h(Button, {
            tone: 'primary',
            className: 'nw-btn-inline',
            busy: pending === 'notify',
            disabled: busy || !entered,
            onClick: () => { void panel.mutate('notify', '/action', { action: 'notify' }); },
            title: entered ? '让 Host 再次唤醒 Router' : '进入巡航后才能重试唤醒',
          }, pending === 'notify' ? '正在重试…' : '重试通知'))
        : null,
      panel.backgroundError && !message
        ? h('p', { className: 'nw-muted nw-tiny', role: 'status' }, panel.backgroundError)
        : null,
      h('div', { className: 'nw-body' }, body));
    }

    // -------------------------------------------------------------------- styles

    const STYLE = `
      /* The seat this body gets (ui-sidebar-right SidebarRight.module.css .tabBody) is exactly
         the pane's height with overflow: hidden, and the pane's own scroller (dockkit
         .paneBody, overflow: auto) sits ABOVE it: a root that grows with its content is clipped
         by the seat, and nothing below the seat scrolls. So fill that box exactly — height: 100%
         plus min-height: 0, the native tab-body convention (SidebarChat .root, FilesBody
         .page) — and scroll one inner region instead. */
      .nw-root { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; width: 100%; min-width: 0; height: 100%; min-height: 0; padding: 10px 12px 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
      .nw-root *, .nw-root *::before, .nw-root *::after { box-sizing: border-box; }
      /* Deliberately no color here: ".nw-root button" is specificity (0,1,1) and
         would beat every single-class variant (0,1,0), which is what made the
         primary label inherit the page colour on top of the brand fill. Controls
         set their own colour; variants below are scoped for the same reason. */
      .nw-root button, .nw-root input { font: inherit; }
      .nw-root input { color: inherit; }
      .nw-root :focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .nw-root button:disabled { cursor: not-allowed; opacity: 0.5; }
      .nw-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding-bottom: 6px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .nw-bar-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .nw-bar-title strong { font-size: 13px; letter-spacing: 0.02em; }
      .nw-bar-actions { display: flex; align-items: center; gap: 6px; }
      .nw-chip { padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; }
      .nw-live { color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; }
      .nw-live-live { color: var(--dsw-alias-state-success-primary); }
      .nw-live-polling { color: var(--dsw-alias-state-warn-primary); }
      .nw-live-paused { color: var(--dsw-alias-label-secondary); }
      /* The one scroll region of the panel: the bar, the error banner and the wake-up notice stay
         pinned above it. min-height: 0 is what lets it be shorter than its content inside the
         column flex, and overscroll-behavior: contain keeps a wheel at either end from chaining
         to the conversation behind the sidebar. The sheet's bottom gap lives inside the scroller,
         so the last card is not flushed against the panel's edge while scrolling to the end. */
      .nw-body { display: flex; flex: 1 1 auto; flex-direction: column; gap: 8px; min-width: 0; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; padding-bottom: 20px; }
      .nw-sec { min-width: 0; padding: 9px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
      .nw-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 7px; }
      .nw-sec-head h2, .nw-mode h2 { margin: 0; font-size: 13px; }
      .nw-badges { display: inline-flex; flex-wrap: wrap; gap: 4px; }
      .nw-badge { padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; }
      .nw-badge-draft { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
      .nw-badge-confirmed { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .nw-badge-completed, .nw-badge-success { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
      .nw-mode .nw-lead { margin: 4px 0 6px; font-size: 12px; }
      .nw-mode code { padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 4px; background: var(--dsw-alias-bg-layer-2); font-size: 11px; }
      .nw-mode .nw-btn { margin-top: 4px; }
      .nw-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px 10px; margin: 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
      .nw-facts div { min-width: 0; }
      .nw-facts dt { color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .nw-facts dd { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
      .nw-actions { display: flex; flex-wrap: wrap; gap: 6px; }
      .nw-actions .nw-btn { flex: 1 1 84px; }
      .nw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 28px; padding: 3px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); cursor: pointer; font-size: 12px; }
      .nw-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-brand-primary); }
      /* Primary uses the product's own pair (button-primary-fill + label-primary-foreground),
         the same tokens the shared Button primitive uses, so it stays readable in both
         themes and on every hover/disabled state. Scoped under .nw-root so no
         element-level rule can re-inherit the label colour over it. */
      .nw-root .nw-btn-primary {
        background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
        border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
        color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base));
        font-weight: 600;
      }
      .nw-root .nw-btn-primary:hover:not(:disabled) {
        background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary));
        border-color: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary));
        color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base));
      }
      .nw-root .nw-btn-primary:disabled {
        background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
        border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
        color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base));
      }
      .nw-root .nw-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
      .nw-root .nw-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-layer-2)); border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
      .nw-root .nw-btn-quiet { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); }
      .nw-root .nw-btn-quiet:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
      .nw-btn-inline { align-self: flex-start; margin-top: 6px; min-height: 26px; font-size: 11.5px; }
      .nw-spin { display: inline-block; flex: none; width: 11px; height: 11px; border: 2px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; animation: nw-spin 800ms linear infinite; }
      /* On the brand fill, brand-primary IS the background: the spinner must take
         the on-fill foreground or the arc disappears while a primary action runs. */
      .nw-root .nw-btn-primary .nw-spin { border-color: transparent; border-top-color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base)); }
      .nw-spin-lg { width: 22px; height: 22px; }
      .nw-field { margin-top: 6px; }
      .nw-field-label { display: block; margin-bottom: 2px; color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 600; }
      .nw-text { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; font-size: 12px; }
      .nw-muted { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .nw-tiny { font-size: 11px; }
      .nw-note { margin: 6px 0 0; color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .nw-meta { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 6px 0 0; color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .nw-plan-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
      .nw-plan-actions .nw-btn { flex: 1 1 120px; }
      /* Template citations: a display name plus its stable internal templateId
         (or, for a 0.3.0 record, the old external memory it once named). No
         buttons, no fields — the framework never interprets or instantiates them. */
      .nw-templates { margin-top: 6px; padding: 6px 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-2); }
      .nw-templates h4 { margin: 0 0 3px; font-size: 11px; }
      .nw-templates ul { list-style: none; display: flex; flex-direction: column; gap: 3px; margin: 0; padding: 0; font-size: 11.5px; }
      .nw-templates li { min-width: 0; overflow-wrap: anywhere; }
      .nw-template-ref { display: block; color: var(--dsw-alias-label-secondary); font-size: 10.5px; overflow-wrap: anywhere; }
      .nw-templates .nw-note { margin-top: 4px; }
      .nw-summary-line { display: flex; flex-wrap: wrap; gap: 4px 10px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .nw-warn-text { color: var(--dsw-alias-state-warn-primary); }
      .nw-progress { height: 4px; margin: 6px 0 8px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); }
      .nw-progress > span { display: block; height: 100%; border-radius: 999px; background: var(--dsw-alias-state-success-primary); transition: width 160ms ease; }
      .nw-tasks { list-style: none; display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; }
      .nw-task { min-width: 0; border: 1px solid var(--dsw-alias-border-l2); border-left-width: 3px; border-radius: 8px; background: var(--dsw-alias-bg-base); }
      .nw-task-running { border-left-color: var(--dsw-alias-brand-primary); }
      .nw-task-reported { border-left-color: var(--dsw-alias-state-warn-primary); }
      .nw-task-accepted { border-left-color: var(--dsw-alias-state-success-primary); }
      .nw-task-blocked, .nw-task-failed, .nw-task-cancelled { border-left-color: var(--dsw-alias-state-error-primary); }
      .nw-task-ready { border-left-color: var(--dsw-alias-border-l2); }
      .nw-root .nw-task-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 8px; border: 0; border-radius: 8px 8px 0 0; background: transparent; color: inherit; cursor: pointer; text-align: left; }
      .nw-task-head:hover { background: var(--dsw-alias-bg-layer-2); }
      .nw-task-title { flex: 1 1 auto; min-width: 0; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
      .nw-caret { flex: none; color: var(--dsw-alias-label-secondary); font-size: 10px; }
      .nw-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-border-l2); }
      .nw-dot-running { background: var(--dsw-alias-brand-primary); }
      .nw-dot-reported { background: var(--dsw-alias-state-warn-primary); }
      .nw-dot-accepted { background: var(--dsw-alias-state-success-primary); }
      .nw-dot-blocked, .nw-dot-failed, .nw-dot-cancelled { background: var(--dsw-alias-state-error-primary); }
      .nw-status { flex: none; padding: 0 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; white-space: nowrap; }
      .nw-status-running { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .nw-status-reported { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
      .nw-status-accepted { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
      .nw-status-blocked, .nw-status-failed { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
      .nw-task-brief { padding: 0 8px 8px; }
      .nw-dep-line { color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }
      .nw-deliv { margin: 4px 0 0; padding-left: 16px; font-size: 11.5px; overflow-wrap: anywhere; }
      .nw-latest { display: flex; flex-direction: column; gap: 1px; margin: 6px 0 0; padding: 5px 6px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); }
      .nw-latest-label { color: var(--dsw-alias-label-secondary); font-size: 10.5px; }
      .nw-clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
      /* Slot cards: the visible unit inside a task. Collapsed they carry only the
         title, the slot status and a short latest summary; detail, dependencies,
         the update log and the cited reports sit behind <details>. Deliberately
         quieter than the task head so eight slots still read as one task. */
      .nw-steps { list-style: none; display: flex; flex-direction: column; gap: 4px; margin: 2px 0 0; padding: 0; }
      .nw-step { min-width: 0; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-1); }
      .nw-step > summary { padding: 5px 7px; cursor: pointer; }
      .nw-step-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .nw-step-title { flex: 1 1 auto; min-width: 0; font-size: 11.5px; font-weight: 600; overflow-wrap: anywhere; }
      .nw-step-summary { margin-top: 2px; font-size: 11px; overflow-wrap: anywhere; }
      .nw-step-body { padding: 0 7px 7px; }
      .nw-step-status-pending, .nw-step-status-skipped, .nw-step-status-cancelled { color: var(--dsw-alias-label-secondary); }
      .nw-step-status-running { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .nw-step-status-completed { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
      .nw-step-status-blocked, .nw-step-status-failed { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
      .nw-step-updates { list-style: none; display: flex; flex-direction: column; gap: 5px; margin: 0; padding: 0; }
      .nw-step-updates li { padding-left: 6px; border-left: 2px solid var(--dsw-alias-border-l2); }
      .nw-step-update-head { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 6px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; }
      .nw-step-evidence { margin-top: 5px; }
      .nw-step-evidence p { margin: 0 0 2px; color: var(--dsw-alias-label-secondary); }
      .nw-task-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 8px; margin-top: 6px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; }
      .nw-task-foot .nw-btn-worker { margin-top: 0; }
      .nw-activity-running { color: var(--dsw-alias-brand-primary); }
      .nw-activity-idle { color: var(--dsw-alias-label-secondary); }
      .nw-mono { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
      .nw-task-detail { padding: 6px 8px 8px; border-top: 1px solid var(--dsw-alias-border-l1); }
      .nw-report { margin-top: 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-1); }
      .nw-report > summary { padding: 5px 7px; cursor: pointer; }
      .nw-report-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .nw-report-head strong { color: var(--dsw-alias-label-primary); font-size: 11.5px; }
      .nw-report-body { padding: 0 7px 7px; }
      .nw-details { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }
      .nw-group { margin-top: 8px; }
      .nw-group h4 { margin: 0 0 3px; font-size: 11px; }
      .nw-group ul { margin: 0; padding-left: 15px; font-size: 11.5px; overflow-wrap: anywhere; }
      .nw-group li { margin-top: 3px; }
      .nw-artifact-label { display: block; font-weight: 600; }
      .nw-artifact-target { display: block; color: var(--dsw-alias-label-secondary); font-family: ui-monospace, monospace; font-size: 11px; }
      .nw-issues { color: var(--dsw-alias-state-warn-primary); }
      .nw-followups { margin: 0; padding-left: 15px; font-size: 11.5px; }
      .nw-followups li { margin-top: 4px; }
      .nw-followups time { display: block; color: var(--dsw-alias-label-secondary); font-size: 10.5px; }
      .nw-final { max-height: 300px; overflow: auto; margin-top: 2px; padding: 7px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); }
      .nw-fold { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
      .nw-fold > summary { padding: 7px 10px; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .nw-fold-body { padding: 0 10px 10px; }
      .nw-history { margin-top: 8px; padding: 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-base); }
      .nw-root .nw-history-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; padding: 0 0 2px; border: 0; background: none; color: var(--dsw-alias-label-secondary); font-size: 11px; cursor: pointer; text-align: left; }
      .nw-history-head:hover strong { text-decoration: underline; }
      .nw-history-head strong { color: var(--dsw-alias-label-primary); font-size: 11.5px; }
      .nw-history-body { padding-top: 4px; }
      .nw-history-reports { margin-top: 7px; }
      .nw-history-reports h4 { margin: 0 0 3px; font-size: 11px; }
      .nw-history-tasks { list-style: none; display: flex; flex-direction: column; gap: 3px; margin: 4px 0 0; padding: 0; font-size: 11px; }
      .nw-history-tasks li { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .nw-history-task-title { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
      .nw-history-templates { margin-top: 6px; }
      .nw-history-templates h4 { margin: 0 0 3px; font-size: 11px; }
      .nw-history-templates ul { list-style: none; display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; font-size: 11px; }
      .nw-history-steps { list-style: none; display: flex; flex-direction: column; gap: 3px; margin: 4px 0 0; padding: 0; font-size: 11px; }
      .nw-history-steps li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; }
      .nw-history-steps .nw-clamp { -webkit-line-clamp: 2; }
      .nw-schedule-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
      .nw-schedule-row input { min-height: 28px; padding: 2px 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; background: var(--dsw-alias-bg-base); color: inherit; font-size: 12px; }
      .nw-foot { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding-top: 2px; }
      .nw-banner { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 6px 8px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; color: var(--dsw-alias-state-error-primary); font-size: 11.5px; }
      .nw-notice { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 7px 9px; border: 1px solid var(--dsw-alias-state-warn-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-state-warn-primary); font-size: 11.5px; }
      .nw-notice strong { font-size: 12px; }
      .nw-notice p { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .nw-notice .nw-btn { margin-top: 3px; }
      .nw-root .nw-dismiss { flex: none; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 5px; background: none; color: inherit; cursor: pointer; font-size: 15px; line-height: 1; }
      .nw-dismiss:hover { background: var(--dsw-alias-bg-layer-2); }
      .nw-error-text { margin: 4px 0 0; color: var(--dsw-alias-state-error-primary); font-size: 11.5px; overflow-wrap: anywhere; }
      .nw-empty-panel { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-height: 180px; padding: 16px 12px; text-align: center; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
      .nw-empty-panel p { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
      @keyframes nw-spin { to { transform: rotate(360deg); } }
      @media (max-width: 420px) {
        .nw-root { padding: 8px 9px 0; }
        .nw-body { padding-bottom: 16px; }
        .nw-facts { grid-template-columns: minmax(0, 1fr); }
        .nw-actions .nw-btn { flex: 1 1 100%; }
      }
      @media (prefers-reduced-motion: reduce) {
        .nw-root *, .nw-root *::before, .nw-root *::after { transition: none; }
        .nw-spin { animation-duration: 1800ms; }
      }
    `;

    // --------------------------------------------------------------- registration

    /**
     * Sessions whose reveal is already in flight.
     *
     * One command invocation reaches the helper at most once (bare → decoration
     * action, argued → `command/executed`), so this is insurance against a
     * duplicate gesture: concurrent reveals of one Session collapse into a
     * single `GET /state` and a single `openTab`.
     */
    const revealInFlight = new Map();

    /** The Session the right column is currently drawing, or undefined. */
    function mountedSession(right) {
      if (!right || !right.mounted || typeof right.mounted.getSnapshot !== 'function') return undefined;
      try {
        return right.mounted.getSnapshot();
      } catch (_error) {
        return undefined;
      }
    }

    /**
     * The one reveal path: open the panel for `sessionId` only when the Host
     * still reports Router mode AND that Session is still the one on screen.
     *
     * The mounted check runs again after the GET, because the user can switch
     * Sessions while it is in flight and `openTab` acts on the mounted Session —
     * revealing then would put this Session's panel into another Session.
     */
    function revealPanel(scope, sessionId) {
      const pendingReveal = revealInFlight.get(sessionId);
      if (pendingReveal) return pendingReveal;
      const run = (async () => {
        const right = scope.get('sidebarRight');
        if (!right || typeof right.openTab !== 'function') return;
        if (mountedSession(right) !== sessionId) return;
        let data = null;
        try {
          data = await apiRequest(`/state?sessionId=${encodeURIComponent(sessionId)}`);
        } catch (error) {
          warn('读取巡航状态失败，未打开面板', error);
          return;
        }
        if (!data || data.entered !== true) return;
        if (mountedSession(right) !== sessionId) return;
        try {
          right.openTab(TAB_KIND, {});
        } catch (error) {
          warn('打开右侧夜间巡航面板失败', error);
        }
      })().finally(() => {
        revealInFlight.delete(sessionId);
      });
      revealInFlight.set(sessionId, run);
      return run;
    }

    return {
      // Slots are the only hard requirement: the Sidebar services may appear
      // later, so they are awaited inside apply instead of gating the plugin.
      inject: ['slots'],
      apply(ctx) {
        /** Stable accessors handed to every panel body (a body cannot use ctx). */
        const services = {
          right: () => ctx.get('sidebarRight'),
          sessions: () => ctx.get('sessions'),
        };

        // Stage two: the tab body, found under the type's own implementation id.
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          inject: (sessionId) => ({ sessionId, services }),
        }, NightwatchPanel)), 'nightwatch: sidebar body');

        // Stage one: the page type and its guide entry. `keepMounted` keeps a
        // visited panel mounted; the body itself pauses its feed while hidden.
        ctx.inject(['sidebarRightTabs'], (scope) => {
          const tabs = scope.get('sidebarRightTabs');
          if (!tabs || typeof tabs.register !== 'function') return undefined;
          let dispose;
          try {
            dispose = tabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              keepMounted: true,
              priority: 'extension',
              title: () => TAB_TITLE,
              guide: [{
                id: GUIDE_ENTRY_ID,
                order: GUIDE_ORDER,
                title: () => TAB_TITLE,
                description: () => '计划、任务与验收',
              }],
            });
          } catch (error) {
            warn('右侧栏 tab 类型注册失败', error);
            return undefined;
          }
          return () => {
            try {
              dispose();
            } catch (error) {
              warn('右侧栏 tab 类型释放失败', error);
            }
          };
        });

        // Bare `/nightwatch`: the decoration action runs the Host command. It has
        // to call the reveal itself, because a direct `ctx.remote.commands.execute`
        // does NOT publish `command/executed` — that event is emitted only by
        // ui-commands' own execute path (`src/client/service.ts`, the private
        // `execute()` around `notifyExecuted`). The two call sites are mutually
        // exclusive per invocation, and revealPanel() collapses any overlap.
        ctx.inject(['commandUi', 'remote', 'sidebarRight', 'sessions'], (scope) => {
          const commandUi = scope.get('commandUi');
          if (!commandUi || typeof commandUi.decorate !== 'function') return undefined;
          let dispose;
          try {
            dispose = commandUi.decorate({
              name: COMMAND,
              available: (session) => Boolean(session && typeof session.sessionId === 'string' && session.sessionId),
              ui: {
                kind: 'action',
                run: (session) => {
                  void (async () => {
                    const remote = scope.get('remote');
                    try {
                      const result = await remote.commands.execute(session.sessionId, `/${COMMAND}`, []);
                      if (!result || result.ok !== true) {
                        warn('执行 /nightwatch 失败', result && result.error);
                        return;
                      }
                    } catch (error) {
                      warn('执行 /nightwatch 失败', error);
                      return;
                    }
                    await revealPanel(scope, session.sessionId);
                  })();
                },
              },
            });
          } catch (error) {
            warn('命令装饰注册失败', error);
            return undefined;
          }
          return () => {
            try {
              dispose();
            } catch (error) {
              warn('命令装饰释放失败', error);
            }
          };
        });

        // Argued `/nightwatch <需求>` and `/nightwatch off` are claimed and run by
        // the command service, which publishes `command/executed` for this
        // browser; that is the single reveal trigger for them.
        ctx.effect(() => ctx.on('command/executed', (sessionId, name) => {
          if (name !== COMMAND || typeof sessionId !== 'string' || !sessionId) return undefined;
          void revealPanel(ctx, sessionId);
          return undefined;
        }), 'nightwatch: command reveal');
      },
    };
  },
});

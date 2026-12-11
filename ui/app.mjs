import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

const state = {
  snapshot: null,
  agentFilter: 'all',
  cwdFilter: '',
  selectedSessionId: '',
  stepFilter: 'all', // all | tool | message
  newestFirst: true,
  searchQuery: '',
  autoRefresh: true,
  inFlight: false,
  lastPollError: '',
  expandedSteps: new Set(),
  hostCaps: {},
  pollTimer: null,
};

const rootEl = document.getElementById('root');
const toastEl = document.getElementById('toast');
let toastTimeout = null;

function showToast(message) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.add('show');
  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function formatAge(sec) {
  const s = Math.max(0, Number(sec || 0));
  if (s < 5) return '刚刚';
  if (s < 60) return `${s}s 前`;
  if (s < 3600) return `${Math.floor(s / 60)}m 前`;
  if (s < 86400) return `${Math.floor(s / 3600)}h 前`;
  return `${Math.floor(s / 86400)}d 前`;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function statusMeta(status) {
  switch (status) {
    case 'tool':
      return { label: '执行工具中', cls: 'status-tool' };
    case 'running':
      return { label: '运行中', cls: 'status-running' };
    case 'completed':
      return { label: '已完成', cls: 'status-completed' };
    case 'aborted':
      return { label: '已中断', cls: 'status-aborted' };
    default:
      return { label: '空闲', cls: 'status-idle' };
  }
}

function toFileUri(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  if (normalized.startsWith('file://')) return normalized;
  if (/^[A-Za-z]:\//.test(normalized)) return `file:///${encodeURI(normalized)}`;
  if (normalized.startsWith('/')) return `file://${encodeURI(normalized)}`;
  return `file:///${encodeURI(normalized)}`;
}

function shortFileName(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function applySnapshot(snapshot, preserveSelection = true) {
  if (!snapshot || typeof snapshot !== 'object') return;
  state.snapshot = snapshot;
  if (!preserveSelection || !state.selectedSessionId) {
    state.selectedSessionId = snapshot.selectedSession?.id || snapshot.sessions?.[0]?.id || '';
  } else if (snapshot.selectedSession?.id) {
    state.selectedSessionId = snapshot.selectedSession.id;
  }
  render();
  scheduleNextPoll();
}

const app = new App({ name: 'Codex / DSH 监视器', version: '1.0.0' }, {});

// Register handlers BEFORE connect() per MCP App spec
app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof args === 'object') {
    if (args.agent && ['all', 'codex', 'dsh'].includes(args.agent)) {
      state.agentFilter = args.agent;
    }
    if (typeof args.cwd === 'string') {
      state.cwdFilter = args.cwd;
    }
    if (typeof args.sessionId === 'string' && args.sessionId) {
      state.selectedSessionId = args.sessionId;
    }
  }
  if (!state.snapshot) {
    rootEl.innerHTML = '<div class="empty-state">正在读取 Codex / DSH 会话流…</div>';
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc && typeof sc === 'object') {
    if (sc.filter?.agent) state.agentFilter = sc.filter.agent;
    if (typeof sc.filter?.cwd === 'string') state.cwdFilter = sc.filter.cwd;
    applySnapshot(sc, false);
  }
};

app.ontoolcancelled = () => {
  showToast('监视器工具调用已取消');
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function pollNow(manual = false) {
  if (state.inFlight) return;
  state.inFlight = true;
  if (manual) renderFooterOnly();
  try {
    const res = await app.callServerTool({
      name: 'poll_agent_sessions',
      arguments: {
        agent: state.agentFilter,
        cwd: state.cwdFilter || undefined,
        sessionId: state.selectedSessionId || undefined,
        limit: 20,
        timelineLimit: 150,
      },
    });
    state.lastPollError = '';
    if (res?.structuredContent) {
      applySnapshot(res.structuredContent, true);
    }
  } catch (err) {
    state.lastPollError = String(err?.message || err || 'poll failed');
    renderFooterOnly();
  } finally {
    state.inFlight = false;
    scheduleNextPoll();
  }
}

function scheduleNextPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (!state.autoRefresh) return;
  const hasLive = (state.snapshot?.counts?.active || 0) > 0;
  const interval = hasLive ? 2000 : 4000;
  state.pollTimer = setTimeout(() => {
    pollNow(false);
  }, interval);
}

async function openWorkspaceFile(filePath) {
  const uri = toFileUri(filePath);
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      ToggleAuxPaneResultSchema,
    );
    if (res?.isError) {
      showToast('当前视图不支持侧栏打开文件（可在对话侧边栏打开）');
    }
  } catch {
    showToast(`文件路径：${filePath}`);
  }
}

async function attachProgressToContext() {
  const s = state.snapshot?.selectedSession;
  if (!s) return;
  const recentTools = (s.timeline || [])
    .filter((e) => e.kind === 'tool')
    .slice(-5)
    .map((e) => `- [${e.status}] ${e.title}: ${e.detail}`)
    .join('\n');
  const summary = [
    `外部子代理状态摘要 (${s.agent.toUpperCase()} / ${s.project})`,
    `Session: ${s.id}`,
    `状态: ${statusMeta(s.status).label} | 模型: ${s.model} | 工具调用: ${s.toolCallCount} (失败 ${s.failedToolCount})`,
    s.activeTool ? `当前工具: ${s.activeTool.name} — ${s.activeTool.detail}` : '',
    recentTools ? `最近工具步骤:\n${recentTools}` : '',
    s.lastAssistantMessage ? `最新结论:\n${s.lastAssistantMessage.slice(0, 360)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    await app.updateModelContext({
      content: [{ type: 'text', text: summary }],
    });
    showToast('已将当前子代理进度附加到下一条对话上下文');
  } catch (err) {
    showToast(`附加上下文失败：${err?.message || err}`);
  }
}

function renderFooterOnly() {
  const el = document.getElementById('footer-status');
  if (!el) return;
  if (state.lastPollError) {
    el.textContent = `轮询异常：${state.lastPollError}`;
  } else if (state.inFlight) {
    el.textContent = '正在刷新…';
  } else if (state.snapshot?.generatedAt) {
    el.textContent = `更新于 ${formatTime(state.snapshot.generatedAt)} · ${state.autoRefresh ? '自动轮询中' : '已暂停'}`;
  }
}

function render() {
  const snap = state.snapshot;
  const activeCount = snap?.counts?.active || 0;
  const sessions = snap?.sessions || [];
  const selected = snap?.selectedSession || null;
  const trigger = snap?.trigger || null;
  const showTrigger = trigger && trigger.ageSeconds != null && trigger.ageSeconds < 600;

  const detailPaneEl = rootEl.querySelector('.detail-pane');
  const prevDetailScroll = detailPaneEl ? detailPaneEl.scrollTop : 0;

  // Build filtered timeline
  let steps = selected?.timeline ? [...selected.timeline] : [];
  if (state.stepFilter === 'tool') {
    steps = steps.filter((e) => e.kind === 'tool');
  } else if (state.stepFilter === 'message') {
    steps = steps.filter((e) => ['user', 'assistant', 'complete', 'abort', 'reasoning'].includes(e.kind));
  }
  const q = state.searchQuery.trim().toLowerCase();
  if (q) {
    steps = steps.filter(
      (e) =>
        String(e.title || '').toLowerCase().includes(q) ||
        String(e.detail || '').toLowerCase().includes(q) ||
        String(e.output || '').toLowerCase().includes(q),
    );
  }
  if (state.newestFirst) {
    steps.reverse();
  }

  const sessionsHtml =
    sessions.length === 0
      ? '<div class="empty-state" style="padding:14px;width:100%;">暂无 Codex / DSH 会话记录</div>'
      : sessions
          .map((s) => {
            const st = statusMeta(s.status);
            const isSel = selected && selected.id === s.id;
            const isLive = s.status === 'tool' || s.status === 'running';
            return `
              <button class="session-card ${isSel ? 'selected' : ''}" data-action="select-session" data-id="${escapeHtml(s.id)}">
                <div class="session-row">
                  <span class="session-project" title="${escapeHtml(s.cwd || s.project)}">${escapeHtml(s.project || s.id)}</span>
                  <span class="badge ${escapeHtml(s.agent)}">${s.agent === 'dsh' ? 'DSH' : 'Codex'}</span>
                </div>
                <div class="session-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title || s.id)}</div>
                <div class="session-meta">
                  <span style="display:inline-flex;align-items:center;gap:5px;">
                    <span class="pulse-dot ${isLive ? 'live' : ''}"></span>
                    <span>${escapeHtml(st.label)}</span>
                  </span>
                  <span>工具 ${s.toolCallCount} · ${escapeHtml(formatAge(s.ageSeconds))}</span>
                </div>
              </button>
            `;
          })
          .join('');

  let detailHtml = '<div class="empty-state">请选择左侧或上方的会话查看实时执行流程</div>';
  if (selected) {
    const st = statusMeta(selected.status);
    const isLive = selected.status === 'tool' || selected.status === 'running';
    const ctxPct =
      selected.tokens?.contextWindow > 0 && selected.tokens?.total > 0
        ? Math.min(100, Math.round((selected.tokens.input / selected.tokens.contextWindow) * 100))
        : null;

    const spotlightHtml = isLive
      ? `
        <div class="spotlight">
          <span class="pulse-dot live" style="margin-top:4px;"></span>
          <div style="min-width:0;flex:1;">
            <div class="spotlight-title">${
              selected.activeTool
                ? `正在执行工具：${escapeHtml(selected.activeTool.name)}`
                : selected.reasoningSteps > 0
                  ? `模型推理中（已推进 ${selected.reasoningSteps} 步）`
                  : '子代理正在执行任务…'
            }</div>
            ${selected.activeTool?.detail ? `<div class="spotlight-detail">${escapeHtml(selected.activeTool.detail)}</div>` : ''}
          </div>
        </div>
      `
      : '';

    const todosHtml =
      selected.todos && selected.todos.length > 0
        ? `
          <div class="card">
            <div class="section-header">
              <span class="section-title">DSH 任务清单 (${selected.todoSummary.done}/${selected.todoSummary.total})</span>
            </div>
            <div class="todo-list">
              ${selected.todos
                .map((t) => {
                  const icon = t.status === 'completed' || t.status === 'done' ? '✓' : t.status === 'in_progress' ? '◉' : '○';
                  const cls = t.status === 'completed' || t.status === 'done' ? 'done' : t.status === 'in_progress' ? 'in_progress' : '';
                  return `<div class="todo-item ${cls}"><span>${icon}</span><span>${escapeHtml(t.content)}</span></div>`;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const filesHtml =
      selected.touchedFiles && selected.touchedFiles.length > 0
        ? `
          <div class="card">
            <div class="section-header">
              <span class="section-title">涉及文件 (${selected.touchedFiles.length})</span>
              <span style="font-size:11px;color:var(--text-tertiary);">点击在侧边栏打开</span>
            </div>
            <div class="chips">
              ${selected.touchedFiles
                .slice(-16)
                .reverse()
                .map(
                  (fp) =>
                    `<button class="file-chip" data-action="open-file" data-path="${escapeHtml(fp)}" title="${escapeHtml(fp)}">${escapeHtml(shortFileName(fp))}</button>`,
                )
                .join('')}
            </div>
          </div>
        `
        : '';

    const timelineHtml =
      steps.length === 0
        ? '<div class="empty-state" style="padding:18px;">当前筛选条件下暂无执行步骤</div>'
        : steps
            .map((step) => {
              const key = `${selected.id}:${step.seq}`;
              const isExpanded = state.expandedSteps.has(key);
              const hasOutput = Boolean(step.output);
              const dur = formatDuration(step.durationMs);
              const statusBadge =
                step.kind === 'tool'
                  ? step.status === 'running'
                    ? '<span class="badge status-tool">运行中</span>'
                    : step.status === 'error'
                      ? '<span class="badge status-aborted">异常</span>'
                      : '<span class="badge status-completed">完成</span>'
                  : '';
              const fileBtns =
                Array.isArray(step.files) && step.files.length > 0
                  ? `<div class="chips" style="margin-top:6px;">${step.files
                      .slice(0, 4)
                      .map(
                        (fp) =>
                          `<button class="file-chip" data-action="open-file" data-path="${escapeHtml(fp)}" title="${escapeHtml(fp)}">${escapeHtml(shortFileName(fp))}</button>`,
                      )
                      .join('')}</div>`
                  : '';

              return `
                <div class="step kind-${escapeHtml(step.kind)} status-${escapeHtml(step.status)}">
                  <div class="step-head" data-action="toggle-step" data-key="${escapeHtml(key)}">
                    <div class="step-left">
                      <span class="step-title">#${step.seq} ${escapeHtml(step.title)}</span>
                      ${statusBadge}
                    </div>
                    <span class="step-time">${dur ? `${escapeHtml(dur)} · ` : ''}${escapeHtml(formatTime(step.ts))}${hasOutput ? (isExpanded ? ' ▾' : ' ▸') : ''}</span>
                  </div>
                  ${step.detail ? `<div class="step-detail">${escapeHtml(step.detail)}</div>` : ''}
                  ${isExpanded && hasOutput ? `<div class="step-output">${escapeHtml(step.output)}</div>` : ''}
                  ${fileBtns}
                </div>
              `;
            })
            .join('');

    detailHtml = `
      <div class="card">
        <div class="hero-top">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="badge ${escapeHtml(selected.agent)}">${selected.agent === 'dsh' ? 'DeepSeek Harness' : 'Codex'}</span>
            <span class="badge ${st.cls}">${escapeHtml(st.label)}</span>
            ${selected.model ? `<span class="badge status-completed">${escapeHtml(selected.model)}</span>` : ''}
            ${selected.branch ? `<span class="badge status-completed">git:${escapeHtml(selected.branch)}</span>` : ''}
          </div>
          ${
            state.hostCaps?.updateModelContext
              ? '<button class="btn primary" data-action="attach-context">附加进度到对话</button>'
              : ''
          }
        </div>
        <div class="hero-title">${escapeHtml(selected.title || selected.project)}</div>
        ${selected.cwd ? `<div class="hero-sub">${escapeHtml(selected.cwd)}</div>` : ''}
        ${spotlightHtml}
        <div class="metrics">
          <div class="metric">
            <div class="metric-label">工具调用</div>
            <div class="metric-val">${selected.toolCallCount}${selected.failedToolCount ? ` <span style="color:var(--text-danger);font-size:11px;">(${selected.failedToolCount} 异常)</span>` : ''}</div>
          </div>
          <div class="metric">
            <div class="metric-label">推理 / 步数</div>
            <div class="metric-val">${selected.reasoningSteps || selected.timelineCount}</div>
          </div>
          <div class="metric">
            <div class="metric-label">累计 Token</div>
            <div class="metric-val">${selected.tokens?.total ? formatNum(selected.tokens.total) : '—'}</div>
          </div>
          <div class="metric">
            <div class="metric-label">${selected.tokens?.rateLimitPrimaryPct != null ? '窗口 / 限额' : '上下文窗口'}</div>
            <div class="metric-val">${
              ctxPct != null
                ? `${ctxPct}%`
                : selected.tokens?.contextWindow
                  ? formatNum(selected.tokens.contextWindow)
                  : '—'
            }${selected.tokens?.rateLimitPrimaryPct != null ? ` / ${selected.tokens.rateLimitPrimaryPct}%` : ''}</div>
          </div>
        </div>
      </div>

      ${todosHtml}
      ${filesHtml}

      <div class="card">
        <div class="section-header">
          <span class="section-title">执行流程时间线 (${steps.length}${selected.timelineTruncated ? '+' : ''})</span>
          <div class="toolbar-group">
            <div class="segmented">
              <button class="seg-btn ${state.stepFilter === 'all' ? 'active' : ''}" data-action="step-filter" data-val="all">全部</button>
              <button class="seg-btn ${state.stepFilter === 'tool' ? 'active' : ''}" data-action="step-filter" data-val="tool">工具</button>
              <button class="seg-btn ${state.stepFilter === 'message' ? 'active' : ''}" data-action="step-filter" data-val="message">输出</button>
            </div>
            <button class="btn subtle" data-action="toggle-order">${state.newestFirst ? '最新优先' : '时间正序'}</button>
            <input class="search-input" id="timeline-search" type="search" placeholder="筛选命令/输出…" value="${escapeHtml(state.searchQuery)}" />
          </div>
        </div>
        <div class="timeline">${timelineHtml}</div>
      </div>
    `;
  }

  rootEl.innerHTML = `
    <div class="topbar">
      <div class="brand">
        <span class="pulse-dot ${activeCount > 0 ? 'live' : ''}"></span>
        <span class="brand-title">Codex / DSH 监视器</span>
        <span class="badge ${activeCount > 0 ? 'status-tool' : 'status-idle'}">${activeCount > 0 ? `运行中 ${activeCount}` : `共 ${snap?.counts?.total || 0}`}</span>
      </div>
      <div class="toolbar-group">
        <div class="segmented">
          <button class="seg-btn ${state.agentFilter === 'all' ? 'active' : ''}" data-action="agent-filter" data-val="all">全部</button>
          <button class="seg-btn ${state.agentFilter === 'codex' ? 'active' : ''}" data-action="agent-filter" data-val="codex">Codex</button>
          <button class="seg-btn ${state.agentFilter === 'dsh' ? 'active' : ''}" data-action="agent-filter" data-val="dsh">DSH</button>
        </div>
        <button class="btn subtle" data-action="toggle-auto">${state.autoRefresh ? '暂停轮询' : '恢复轮询'}</button>
        <button class="btn" data-action="refresh">刷新</button>
      </div>
    </div>
    ${
      showTrigger
        ? `
          <div class="trigger-banner">
            <div style="min-width:0;flex:1;">
              <strong>Hook 最近捕获 (${escapeHtml(String(trigger.agent || '').toUpperCase())} · ${escapeHtml(formatAge(trigger.ageSeconds))})</strong>
              <code>${escapeHtml(trigger.command || trigger.cwd)}</code>
            </div>
          </div>
        `
        : ''
    }
    <div class="workspace">
      <aside class="session-pane">${sessionsHtml}</aside>
      <main class="detail-pane">${detailHtml}</main>
    </div>
    <div class="footer-bar">
      <span id="footer-status">${
        state.lastPollError
          ? `轮询异常：${escapeHtml(state.lastPollError)}`
          : snap?.generatedAt
            ? `更新于 ${escapeHtml(formatTime(snap.generatedAt))} · ${state.autoRefresh ? '自动轮询中' : '已暂停'}`
            : '等待数据…'
      }</span>
      <span>AGY 内嵌实时视图</span>
    </div>
  `;

  const newDetailPane = rootEl.querySelector('.detail-pane');
  if (newDetailPane && prevDetailScroll > 0) {
    newDetailPane.scrollTop = prevDetailScroll;
  }

  const searchInput = document.getElementById('timeline-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const restored = document.getElementById('timeline-search');
      if (restored) {
        restored.focus();
        if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
      }
    });
  }
}

rootEl.addEventListener('click', (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const action = target.getAttribute('data-action');
  if (action === 'select-session') {
    const id = target.getAttribute('data-id') || '';
    if (id && id !== state.selectedSessionId) {
      state.selectedSessionId = id;
      pollNow(true);
    }
  } else if (action === 'agent-filter') {
    const val = target.getAttribute('data-val') || 'all';
    state.agentFilter = val;
    state.selectedSessionId = '';
    pollNow(true);
  } else if (action === 'step-filter') {
    state.stepFilter = target.getAttribute('data-val') || 'all';
    render();
  } else if (action === 'toggle-order') {
    state.newestFirst = !state.newestFirst;
    render();
  } else if (action === 'toggle-auto') {
    state.autoRefresh = !state.autoRefresh;
    scheduleNextPoll();
    render();
  } else if (action === 'refresh') {
    pollNow(true);
  } else if (action === 'toggle-step') {
    const key = target.getAttribute('data-key');
    if (key) {
      if (state.expandedSteps.has(key)) state.expandedSteps.delete(key);
      else state.expandedSteps.add(key);
      render();
    }
  } else if (action === 'open-file') {
    e.stopPropagation();
    const fp = target.getAttribute('data-path');
    if (fp) openWorkspaceFile(fp);
  } else if (action === 'attach-context') {
    attachProgressToContext();
  }
});

async function boot() {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    state.hostCaps = app.getHostCapabilities() || {};
    // If launched via global/aux_pane entrypoint before toolresult arrives, poll immediately after a brief tick
    setTimeout(() => {
      if (!state.snapshot) pollNow(false);
    }, 350);
  } catch (err) {
    rootEl.innerHTML = `<div class="empty-state">初始化 MCP App 失败：${escapeHtml(err?.message || err)}</div>`;
  }
}

boot();

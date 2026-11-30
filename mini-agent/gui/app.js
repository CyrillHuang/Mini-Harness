import { renderMarkdown } from '/markdown.js';

const $ = (id) => document.getElementById(id);

let state = null;
let connected = false;
let lastSessionId;
let actionPending = false;
let lastActionRunning = null;
let lastSidebarKey = '';

const expanded = new Set();
let workspaceList = [];
let sessionLists = new Map();
let sidebarRequest = 0;
let collapsedWorkspaces = new Set();
try {
  collapsedWorkspaces = new Set(JSON.parse(localStorage.getItem('collapsed-workspaces') || '[]'));
} catch {
  // ignore storage errors
}

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

async function api(path, data) {
  const response = await fetch(
    '/api/' + path,
    data === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        },
  );
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    throw new Error(parsed?.error || text || response.statusText);
  }
  return parsed;
}

function task(fn, errorEl = $('error')) {
  return async () => {
    try {
      errorEl.textContent = '';
      await fn();
    } catch (error) {
      errorEl.textContent = error instanceof Error ? error.message : String(error);
    }
  };
}

async function command(path, data) {
  const next = await api(path, data);
  render(next);
}

// Settings panel
function setSettingsOpen(open) {
  $('settingsPanel').hidden = !open;
  $('settingsToggle').setAttribute('aria-expanded', String(open));
}

$('settingsToggle').onclick = () => setSettingsOpen($('settingsPanel').hidden);
document.addEventListener('click', (event) => {
  if (!$('settingsPanel').contains(event.target) && !$('settingsToggle').contains(event.target)) {
    setSettingsOpen(false);
  }
  for (const menu of document.querySelectorAll('.session-menu[open]')) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('settingsPanel').hidden) {
    setSettingsOpen(false);
    $('settingsToggle').focus();
  }
  for (const menu of document.querySelectorAll('.session-menu[open]')) {
    const restoreFocus = menu.contains(document.activeElement);
    menu.open = false;
    if (restoreFocus) menu.querySelector('summary')?.focus();
  }
});

// Input autosize & composer observer
function resizeInput() {
  const input = $('input');
  const limit = Math.max(34, Math.min(220, window.innerHeight * 0.3));
  input.style.height = '34px';
  const height = Math.max(34, input.scrollHeight);
  input.style.height = Math.min(height, limit) + 'px';
  input.style.overflowY = height > limit ? 'auto' : 'hidden';
}

$('input').addEventListener('input', () => {
  resizeInput();
  updateAction();
});
window.addEventListener('resize', resizeInput);

function setSidebarCollapsed(collapsed) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  $('sidebar').inert = collapsed;
  $('sidebar').setAttribute('aria-hidden', String(collapsed));
  const button = $('sidebarToggle');
  const label = collapsed ? '展开侧边栏' : '收起侧边栏';
  button.setAttribute('aria-expanded', String(!collapsed));
  button.setAttribute('aria-label', label);
  button.title = label;
  $('sidebarChevron').setAttribute('d', collapsed ? 'm13 9 3 3-3 3' : 'm16 9-3 3 3 3');
  resizeInput();
}

$('sidebarToggle').onclick = () => {
  const collapsed = !document.body.classList.contains('sidebar-collapsed');
  setSidebarCollapsed(collapsed);
  try {
    localStorage.setItem('mini-harness.sidebar-collapsed', String(collapsed));
  } catch {
    // ignore storage errors
  }
};
try {
  setSidebarCollapsed(localStorage.getItem('mini-harness.sidebar-collapsed') === 'true');
} catch {
  // ignore storage errors
}
resizeInput();

const footerObserver = new ResizeObserver(() => {
  const chat = $('chat');
  const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 90;
  document.querySelector('main').style.setProperty(
    '--composer-height',
    document.querySelector('footer').getBoundingClientRect().height + 'px',
  );
  if (atBottom) chat.scrollTop = chat.scrollHeight;
});
footerObserver.observe(document.querySelector('footer'));

// Workspaces & Sessions sidebar
function sidebarSignature() {
  return JSON.stringify({
    connected,
    canSwitch: state?.canSwitch,
    sessionId: state?.session?.id,
    unread: state?.unreadSessions || [],
    collapsed: [...collapsedWorkspaces].sort(),
    workspaces: workspaceList.map((w) => [w.path, w.title, w.available]),
    sessions: [...sessionLists.entries()].map(([k, list]) => [k, list.map((s) => [s.id, s.name])]),
  });
}

function drawWorkspaces(force = false) {
  const key = sidebarSignature();
  if (!force && key === lastSidebarKey) return;
  lastSidebarKey = key;

  $('workspaces').replaceChildren(...workspaceList.map((w) => {
    const group = el('section');
    const head = el('div', undefined, 'workspace-heading');
    const label = el('button');
    label.type = 'button';
    const folder = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    folder.setAttribute('viewBox', '0 0 24 24');
    folder.setAttribute('aria-hidden', 'true');
    folder.classList.add('workspace-folder');
    const outline = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    outline.setAttribute(
      'd',
      collapsedWorkspaces.has(w.path)
        ? 'M3 9V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9Zm0 0h18'
        : 'M3 17V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2M3 19l3-9h16l-3 9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    );
    folder.append(outline);
    label.append(folder, el('span', w.title + (w.available ? '' : ' · 不可用')));
    label.title = w.path;
    label.setAttribute('aria-expanded', String(!collapsedWorkspaces.has(w.path)));
    label.onclick = () => {
      if (collapsedWorkspaces.has(w.path)) collapsedWorkspaces.delete(w.path);
      else collapsedWorkspaces.add(w.path);
      try {
        localStorage.setItem('collapsed-workspaces', JSON.stringify([...collapsedWorkspaces]));
      } catch {
        // ignore storage errors
      }
      drawWorkspaces(true);
    };

    const add = el('button', '+');
    add.type = 'button';
    add.title = '新建会话';
    add.setAttribute('aria-label', '在 ' + w.title + ' 新建会话');
    add.disabled = !connected || !state?.canSwitch || !w.available;
    add.onclick = task(async () => {
      const name = prompt('会话名称', 'New session');
      if (name === null) return;
      collapsedWorkspaces.delete(w.path);
      await command('create', { cwd: w.path, name });
      await loadSessions();
    });

    head.append(label, add);
    group.append(head);

    if (!collapsedWorkspaces.has(w.path)) {
      const list = el('div', undefined, 'sessions');
      for (const item of sessionLists.get(w.path) || []) {
        const button = el('button', item.name, item.id === state?.session?.id ? 'selected' : '');
        button.type = 'button';
        button.disabled = !connected || !w.available;
        const isUnread = Boolean(state?.unreadSessions?.includes(item.id));
        button.classList.toggle('unread', isUnread);
        button.title = isUnread ? '有新的状态变化' : '';
        button.onclick = task(() => command('view', { id: item.id }));

        const row = el('div', undefined, 'session-row');
        const menu = el('details', undefined, 'session-menu');
        const summary = el('summary', '⋯');
        summary.title = '会话操作';

        const actions = el('div', undefined, 'session-actions');
        const rename = el('button', '重命名');
        rename.type = 'button';
        const archive = el('button', '归档会话');
        archive.type = 'button';
        rename.disabled = archive.disabled = !connected;

        rename.onclick = task(async () => {
          menu.open = false;
          const name = prompt('会话名称', item.name);
          if (name === null) return;
          await command('rename', { id: item.id, name });
          await loadSessions();
        });
        archive.onclick = task(async () => {
          if (!confirm(`归档“${item.name}”？可在设置中恢复，不会删除工作区文件。`)) return;
          const archivingActive = item.id === state?.session?.id;
          await command('archive', { id: item.id });
          if (archivingActive) {
            $('input').value = '';
            resizeInput();
          }
          await loadSessions();
        });

        actions.append(rename, archive);
        menu.append(summary, actions);
        row.append(button, menu);
        list.append(row);
      }
      group.append(list);
    }
    return group;
  }));
}

async function loadSessions() {
  const request = ++sidebarRequest;
  const workspaces = await api('workspaces');
  const lists = await Promise.all(
    workspaces.map(async (w) => [
      w.path,
      w.available ? await api('sessions?cwd=' + encodeURIComponent(w.path)) : [],
    ]),
  );
  if (request !== sidebarRequest) return;
  workspaceList = workspaces;
  sessionLists = new Map(lists);
  drawWorkspaces(true);
}

// Header background jobs bar
function renderJobsBar(s) {
  const bar = $('jobsBar');
  const activeJobs = (s.jobs || []).filter((j) => j.status === 'running' || j.status === 'stopping');
  if (activeJobs.length === 0) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  bar.replaceChildren(...activeJobs.map((job) => {
    const pill = el('span', undefined, 'job-pill');
    const text = el('span', `${job.id}: ${job.label.slice(0, 32)}`);
    const stopBtn = el('button', job.status === 'stopping' ? '停止中' : '停止');
    stopBtn.type = 'button';
    stopBtn.disabled = !connected || job.status === 'stopping';
    stopBtn.onclick = task(() => command('job-kill', { id: job.id }));
    pill.append(text, stopBtn);
    return pill;
  }));
}

// Main chat renderer
function render(s) {
  state = s;
  const chat = $('chat');
  const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 90;
  const prevScroll = chat.scrollTop;
  const changed = lastSessionId !== s.session?.id;

  if (changed) {
    expanded.clear();
    lastSessionId = s.session?.id;
    loadSessions().catch((error) => { $('error').textContent = error.message; });
  }

  $('title').textContent = s.session?.name || '选择工作区，开始对话';
  $('connectionStatus').hidden = connected;
  $('notice').textContent = s.notice || '';
  renderJobsBar(s);
  updateAction();
  drawWorkspaces();

  const nodes = [];
  const messages = s.session?.messages || [];
  const results = new Map(messages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, m]));
  const decisions = new Map((s.decisions || []).map((d) => [d.callId, d.outcome]));

  function appendMessage(role, text) {
    const section = el('section', undefined, 'message ' + role);
    const body = el('div', undefined, 'text');
    if (role === 'assistant') renderMarkdown(body, (text ?? '').trimEnd());
    else body.textContent = text ?? '';
    section.append(el('div', role === 'user' ? '你' : 'Assistant', 'label'), body);
    nodes.push(section);
    return section;
  }

  for (const m of messages) {
    if (m.role === 'tool') continue;
    const section = appendMessage(m.role, m.text);
    if (m.role === 'assistant' && m.reasoning) {
      const reasoningDetails = el('details', undefined, 'reasoning-block');
      reasoningDetails.append(el('summary', '思考过程'), el('pre', m.reasoning));
      section.insertBefore(reasoningDetails, section.querySelector('.text'));
    }
    for (const c of m.toolCalls || []) {
      const details = el('details');
      const result = results.get(c.id);
      const decision = decisions.get(c.id);
      details.open = expanded.has(c.id);
      details.addEventListener('toggle', () => {
        if (details.open) expanded.add(c.id);
        else expanded.delete(c.id);
      });
      const statusLabel = decision && decision !== 'allowed-once'
        ? decision
        : result
          ? (result.isError ? '失败' : '完成')
          : (s.status === 'running' ? '等待 / 执行中' : '未完成');
      details.append(el('summary', `${c.name} · ${statusLabel}`), el('pre', c.arguments));
      if (result) details.append(el('pre', result.text));
      section.append(details);
    }
    if (m.usage) {
      const parts = [
        `input ${m.usage.inputTokens ?? '—'}`,
        ...(m.usage.cachedInputTokens !== undefined ? [`cached ${m.usage.cachedInputTokens}`] : []),
        `output ${m.usage.outputTokens ?? '—'}`,
      ];
      section.append(el('small', `Tokens: ${parts.join(' · ')}`));
    }
  }

  if (s.pendingUserText) appendMessage('user', s.pendingUserText);
  if (s.pendingText) appendMessage('assistant', s.pendingText);

  for (const approval of s.approvals || []) {
    const card = el('section', undefined, 'approval');
    const origin = approval.subagentName ? ` [${approval.subagentName}]` : '';
    card.append(
      el('strong', `需要审批${origin} · ${approval.toolName}`),
      el('p', approval.reason),
      el('pre', approval.arguments || '未提供参数'),
    );
    const row = el('div', undefined, 'row');
    for (const [label, outcome] of [['允许一次', 'allowed-once'], ['拒绝', 'rejected'], ['取消审批', 'cancelled']]) {
      const button = el('button', label);
      button.type = 'button';
      button.disabled = !connected;
      button.onclick = task(() => command('approval', { id: approval.id, outcome }));
      row.append(button);
    }
    card.append(row);
    nodes.push(card);
  }

  if (nodes.length === 0 && !s.session) {
    nodes.push(el('p', '选择或创建一个会话。运行环境为 WSL 时，请使用 /mnt/d/... 路径。', 'muted'));
  }

  chat.replaceChildren(...nodes);
  if (atBottom || changed) chat.scrollTop = chat.scrollHeight;
  else chat.scrollTop = prevScroll;
}

// Archives dialog
async function loadArchives() {
  $('archiveError').textContent = '';
  const items = await api('archives');
  $('archiveList').replaceChildren();
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.cwd)) groups.set(item.cwd, []);
    groups.get(item.cwd).push(item);
  }
  if (!items.length) {
    $('archiveList').append(el('p', '暂无已归档会话', 'muted'));
    return;
  }
  for (const [cwd, list] of groups) {
    $('archiveList').append(el('h4', cwd));
    for (const item of list) {
      const row = el('div', undefined, 'archive-row');
      const info = el('div', `${item.name} · ${new Date(item.archivedAt).toLocaleString()}`);
      const view = el('button', '查看');
      const restore = el('button', '恢复');
      const remove = el('button', '永久删除', 'danger');
      view.type = restore.type = remove.type = 'button';

      view.onclick = task(async () => {
        await command('view', { id: item.id });
        $('archiveDialog').close();
      }, $('archiveError'));
      restore.onclick = task(async () => {
        await command('unarchive', { id: item.id });
        await loadArchives();
        await loadSessions();
      }, $('archiveError'));
      remove.disabled = !state?.canSwitch;
      remove.title = remove.disabled ? '有工作正在运行' : '';
      remove.onclick = task(async () => {
        if (!confirm(`永久删除“${item.name}”及其子会话历史？无法恢复。不会删除工作区文件，也不会撤销已做的修改。`)) return;
        remove.disabled = true;
        try {
          await command('delete-archived', { id: item.id });
          await loadArchives();
          await loadSessions();
        } finally {
          remove.disabled = false;
        }
      }, $('archiveError'));

      row.append(info, view, restore, remove);
      $('archiveList').append(row);
    }
  }
}

$('showArchives').onclick = task(async () => {
  setSettingsOpen(false);
  await loadArchives();
  $('archiveDialog').showModal();
});
$('closeArchives').onclick = () => $('archiveDialog').close();

// Action button (send / stop)
function isRunning() {
  return state?.status === 'running' || Boolean(state?.approvals?.length);
}

function updateAction() {
  const button = $('send');
  const running = isRunning();
  const hasText = Boolean($('input').value.trim());
  button.classList.toggle('running', running);
  button.classList.toggle('ready', !running && hasText && !state?.archived && !state?.backgroundBusy);
  button.disabled = Boolean(state?.archived) || Boolean(state?.backgroundBusy) || actionPending || !connected
    || (!running && (!hasText || !state?.session || state.status !== 'idle' || state.switchingSession));
  button.setAttribute('aria-label', running ? '停止' : '发送');
  button.title = state?.archived
    ? '已归档会话，只读'
    : state?.backgroundBusy
      ? '有工作正在运行'
      : running
        ? '停止'
        : '发送';

  if (lastActionRunning !== running) {
    lastActionRunning = running;
    button.innerHTML = running
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg>';
  }
}

async function send() {
  const text = $('input').value;
  if (isRunning() || !text.trim() || $('send').disabled) return;
  actionPending = true;
  updateAction();
  try {
    await command('send', { text });
    if ($('input').value === text) $('input').value = '';
    resizeInput();
  } finally {
    actionPending = false;
    updateAction();
  }
}

$('send').onclick = task(async () => {
  if ($('send').disabled) return;
  if (!isRunning()) return send();
  actionPending = true;
  updateAction();
  try {
    await command('cancel', {});
  } finally {
    actionPending = false;
    updateAction();
  }
});

$('input').onkeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void task(send)();
  }
};

// Workspace directory picker dialog
let directoryRequest = 0;
let directoryTimer;

async function loadDirs(path, complete = false) {
  const request = ++directoryRequest;
  try {
    const result = await api('directories?path=' + encodeURIComponent(path || '') + (complete ? '&complete=1' : ''));
    if (request !== directoryRequest) return;
    if (!complete) $('dirpath').value = result.path.replace(/[\\/]$/, '') + result.separator;
    $('dirs').replaceChildren(...result.directories.map((name) => {
      const button = el('button', name + '/');
      button.type = 'button';
      button.onclick = () => loadDirs(result.path + result.separator + name);
      return button;
    }));
    if (!result.directories.length) $('dirs').append(el('p', '没有匹配的子目录', 'muted'));
  } catch (error) {
    if (request !== directoryRequest) return;
    $('dirs').replaceChildren(el('p', '无法读取目录：' + error.message, 'muted'));
  }
}

$('dirpath').addEventListener('input', () => {
  clearTimeout(directoryTimer);
  ++directoryRequest;
  directoryTimer = setTimeout(() => loadDirs($('dirpath').value, true), 120);
});
$('dirpath').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    clearTimeout(directoryTimer);
    void loadDirs($('dirpath').value);
  }
});
$('addWorkspace').onclick = task(async () => {
  clearTimeout(directoryTimer);
  $('picker').showModal();
  await loadDirs();
  $('dirpath').focus();
});
$('choose').onclick = async () => {
  if ($('choose').disabled) return;
  clearTimeout(directoryTimer);
  ++directoryRequest;
  $('choose').disabled = true;
  try {
    await api('workspaces', { path: $('dirpath').value });
    $('picker').close();
    await loadSessions();
  } catch (error) {
    $('dirs').replaceChildren(el('p', error.message, 'muted'));
  } finally {
    $('choose').disabled = false;
  }
};
$('closePicker').onclick = () => $('picker').close();
$('picker').addEventListener('close', () => {
  clearTimeout(directoryTimer);
  ++directoryRequest;
});

// Event-driven SSE connection
const events = new EventSource('/api/events');
events.onopen = () => {
  connected = true;
  $('connectionStatus').hidden = true;
  updateAction();
  loadSessions().catch((error) => { $('error').textContent = error.message; });
};
events.onmessage = (event) => render(JSON.parse(event.data));
events.onerror = () => {
  connected = false;
  $('connectionStatus').hidden = false;
  if (state) render(state);
};
window.addEventListener('pagehide', () => {
  events.close();
  footerObserver.disconnect();
});

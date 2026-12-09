// web/src/understanding.js
// Thread-based Code Understanding workspace:
// Ask a question -> AI traces the codebase -> interactive left-to-right flow diagram
// with syntax-highlighted pseudocode directly beneath each box.
import { $, esc, api, apiPost, apiPostJson } from './state.js';
import { thrMd } from './thread.js';
import { onStream, watchThread, setStreamTopic } from './stream.js';
import { showToast, copyToClipboard } from './ui.js';
import { registerAgentPicker } from './agent.js';
import { FlowGraphView, extractFlowGraph } from './flowgraph.js';

let cuThreads = [];          // saved kind="understanding" thread summaries
let cuActive = null;         // { id, t, release }
let cuFlowView = null;       // FlowGraphView instance
let cuLastGraphSig = '';     // signature of last rendered flow JSON
let cuRailCollapsed = false;
let cuPendingTarget = null;  // queued from right-click "Understand" in Code mode
let cuCompact = false;

let cuHooks = {
  jumpToCode: () => {},
};

export function setUnderstandingHooks(h) {
  cuHooks = { ...cuHooks, ...h };
}

export function queueUnderstandingTarget(target) {
  if (!target?.path) return;
  cuPendingTarget = target;
}

export function disconnectUnderstandingStream() {
  if (cuActive?.release) {
    cuActive.release();
    cuActive.release = null;
  }
}

export function initCodeUnderstanding() {
  const toggleRail = $('#cu-toggle-rail');
  if (toggleRail) {
    toggleRail.onclick = () => {
      cuRailCollapsed = !cuRailCollapsed;
      syncRailVisibility();
    };
  }

  const newBtn = $('#cu-new-thread');
  if (newBtn) {
    newBtn.onclick = () => showAskPrompt({ focus: true });
  }

  const askForm = $('#cu-ask-form');
  const askHarness = $('#cu-ask-harness');
  const askModel = $('#cu-ask-model');
  if (askForm && askHarness && askModel) {
    registerAgentPicker({ el: askForm, harnessSelect: askHarness, modelSelect: askModel });
  }

  const askInput = $('#cu-ask-input');
  const askSend = $('#cu-ask-send');
  if (askInput && askSend) {
    askSend.onclick = () => submitAsk();
    askInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitAsk();
      }
    });
  }

  const cancelBtn = $('#cu-cancel-run');
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      if (!cuActive?.id) return;
      apiPost('/api/threads/cancel', { id: cuActive.id }).catch(err => {
        showToast('!', err.message || 'Could not cancel');
      });
    };
  }

  const closeProseBtn = $('#cu-prose-close');
  if (closeProseBtn) {
    closeProseBtn.onclick = () => {
      const box = $('#cu-prose-note');
      if (box) box.hidden = true;
    };
  }

  // Canvas toolbar controls
  $('#cu-zoom-in')?.addEventListener('click', () => cuFlowView?.zoomBy(1.2));
  $('#cu-zoom-out')?.addEventListener('click', () => cuFlowView?.zoomBy(1 / 1.2));
  $('#cu-zoom-fit')?.addEventListener('click', () => cuFlowView?.fit());
  const compactBtn = $('#cu-toggle-compact');
  if (compactBtn) {
    compactBtn.onclick = () => {
      cuCompact = !cuCompact;
      compactBtn.classList.toggle('active', cuCompact);
      compactBtn.setAttribute('aria-pressed', String(cuCompact));
      compactBtn.textContent = cuCompact ? 'Expanded' : 'Compact';
      cuFlowView?.setCompact(cuCompact);
    };
  }

  // Arrow-key stepping through nodes while viewing a flow
  document.addEventListener('keydown', (e) => {
    if (!document.body.classList.contains('in-understanding-mode')) return;
    if (!cuFlowView || !cuActive) return;
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); cuFlowView.stepSelection('right'); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); cuFlowView.stepSelection('left'); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); cuFlowView.stepSelection('down'); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cuFlowView.stepSelection('up'); }
  });

  // Clicking file:line links inside prose follow-up notes jumps to Code mode
  document.addEventListener('click', (e) => {
    const link = e.target?.closest?.('a.thr-link');
    if (!link || !link.dataset.path) return;
    if (!link.closest('#understanding-view')) return;
    e.preventDefault();
    cuHooks.jumpToCode(link.dataset.path, parseInt(link.dataset.line, 10) || 1, 'Code Understanding');
  });

  // Live SSE updates for understanding threads list + active thread turns
  let paintRAF = 0;
  const paint = () => {
    if (paintRAF) return;
    paintRAF = requestAnimationFrame(() => {
      paintRAF = 0;
      if (cuActive?.t) renderActiveThread(cuActive.t);
    });
  };
  const turnOf = (d) => {
    const turns = cuActive?.t?.turns || cuActive?.t?.Turns || [];
    return turns.find(x => (x.id || x.ID) === d.turn);
  };

  onStream('threads:summary', (sm) => {
    if (sm?.kind !== 'understanding') return;
    cuThreads = cuThreads.filter(t => t.id !== sm.id);
    cuThreads.push(sm);
    cuThreads.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    renderThreadRail();
  });
  onStream('threads:deleted', ({ id }) => {
    cuThreads = cuThreads.filter(t => t.id !== id);
    renderThreadRail();
    if (cuActive?.id === id) {
      showAskPrompt({ focus: false });
    }
  });
  onStream('thread:thread', ({ id, data }) => {
    if (cuActive?.id !== id) return;
    cuActive.t = data;
    paint();
  });
  onStream('thread:delta', ({ id, data: d }) => {
    if (cuActive?.id !== id) return;
    const turn = turnOf(d);
    if (!turn) return;
    turn.reply = (turn.reply || '') + d.text;
    paint();
  });
  onStream('thread:tool', ({ id, data: d }) => {
    if (cuActive?.id !== id) return;
    const turn = turnOf(d);
    if (!turn) return;
    (turn.tools = turn.tools || []).push(d.text);
    paint();
  });

  setStreamTopic('threads', true);
}

function ensureFlowView() {
  if (cuFlowView) return cuFlowView;
  const vp = $('#cu-flow-viewport');
  if (!vp) return null;
  cuFlowView = new FlowGraphView(vp, {
    onJumpToCode: (file, line) => {
      cuHooks.jumpToCode(file, line || 1, 'Code Understanding');
    },
    onTraceDeeper: (node) => {
      if (!cuActive?.id || !node?.id) return;
      sendFollowup({ nodeId: node.id, nodeTitle: node.title });
    },
    onAskNode: (node, message) => {
      if (!cuActive?.id || !node?.id || !message) return;
      sendFollowup({ nodeId: node.id, nodeTitle: node.title, message });
    },
    onCopyPseudocode: (node) => {
      if (!node?.pseudocode) return;
      copyToClipboard(node.pseudocode, 'Copied pseudocode');
    },
  });
  return cuFlowView;
}

function syncRailVisibility() {
  const rail = $('#cu-thread-rail');
  if (rail) rail.classList.toggle('collapsed', cuRailCollapsed);
}

export async function loadCodeUnderstanding() {
  syncRailVisibility();
  await refreshThreadList();

  if (cuPendingTarget) {
    const tgt = cuPendingTarget;
    cuPendingTarget = null;
    const loc = tgt.startLine > 0 && tgt.endLine >= tgt.startLine
      ? `${tgt.path}:L${tgt.startLine}-L${tgt.endLine}`
      : tgt.path;
    const question = `Explain how ${loc} works end-to-end`;
    await startUnderstandingQuestion(question, tgt);
    return;
  }

  if (cuActive?.id) {
    // Re-attach watcher if we left and came back to Code Understanding mode
    if (!cuActive.release) {
      cuActive.release = watchThread(cuActive.id);
    }
    try {
      const t = await api('/api/threads/get', { id: cuActive.id });
      cuActive.t = t;
      renderActiveThread(t);
    } catch {
      showAskPrompt({ focus: true });
    }
    return;
  }

  // Default to the clean centered Ask prompt (saved threads are one click away in the left rail)
  showAskPrompt({ focus: true });
}

async function refreshThreadList() {
  try {
    const res = await api('/api/threads', { kind: 'understanding' });
    cuThreads = Array.isArray(res?.threads) ? res.threads : [];
  } catch {
    cuThreads = [];
  }
  renderThreadRail();
}

function showAskPrompt({ focus = false } = {}) {
  disconnectUnderstandingStream();
  cuActive = null;
  cuLastGraphSig = '';
  renderThreadRail();

  const emptyEl = $('#cu-empty');
  const stageWrap = $('#cu-flow-wrap');
  const followupEl = $('#cu-followup');
  const proseEl = $('#cu-prose-note');
  if (emptyEl) emptyEl.hidden = false;
  if (stageWrap) stageWrap.hidden = true;
  if (followupEl) followupEl.hidden = true;
  if (proseEl) proseEl.hidden = true;

  setHeaderTitle('Ask a question', '');
  setStatusBadge('', '');
  const cancelBtn = $('#cu-cancel-run');
  if (cancelBtn) cancelBtn.hidden = true;

  if (focus) {
    const input = $('#cu-ask-input');
    if (input) setTimeout(() => input.focus(), 20);
  }
}

async function submitAsk() {
  const input = $('#cu-ask-input');
  if (!input) return;
  const q = input.value.trim();
  if (!q) return;
  input.value = '';
  await startUnderstandingQuestion(q, null);
}

async function startUnderstandingQuestion(question, anchor) {
  disconnectUnderstandingStream();
  cuLastGraphSig = '';

  const emptyEl = $('#cu-empty');
  const stageWrap = $('#cu-flow-wrap');
  const tracingEl = $('#cu-tracing');
  const vpEl = $('#cu-flow-viewport');
  const toolbarEl = $('#cu-canvas-toolbar');
  const followupEl = $('#cu-followup');
  const proseEl = $('#cu-prose-note');

  if (emptyEl) emptyEl.hidden = true;
  if (stageWrap) stageWrap.hidden = false;
  if (tracingEl) {
    tracingEl.hidden = false;
    renderTracingCard(question, []);
  }
  if (vpEl) vpEl.hidden = true;
  if (toolbarEl) toolbarEl.hidden = true;
  if (followupEl) followupEl.hidden = true;
  if (proseEl) proseEl.hidden = true;

  setHeaderTitle(question, '');
  setStatusBadge('Tracing…', 'loading');

  try {
    const payload = { question };
    if (anchor?.path) {
      payload.path = anchor.path;
      payload.startLine = anchor.startLine || 0;
      payload.endLine = anchor.endLine || 0;
    }
    const res = await apiPostJson('/api/understanding/ask', payload);
    const t = res?.thread;
    if (!t) throw new Error('No thread returned');
    const id = t.id || t.ID;
    cuActive = { id, t, release: watchThread(id) };
    await refreshThreadList();
    renderActiveThread(t);
  } catch (err) {
    setStatusBadge('Error', 'error');
    if (tracingEl) {
      tracingEl.hidden = false;
      tracingEl.innerHTML = `<div class="cu-trace-error"><strong>Could not start flow trace</strong><p>${esc(err.message || String(err))}</p><p class="cu-err-hint">Configure a coding harness in Agent / Threads settings to enable Code Understanding.</p></div>`;
    }
  }
}

async function openThread(id) {
  if (!id) return;
  disconnectUnderstandingStream();
  cuLastGraphSig = '';

  try {
    const t = await api('/api/threads/get', { id });
    cuActive = { id, t, release: watchThread(id) };
    renderThreadRail();
    renderActiveThread(t);
  } catch (err) {
    showToast('!', 'Could not load thread: ' + (err.message || ''));
  }
}

async function deleteThread(id) {
  if (!id) return;
  try {
    await apiPost('/api/threads/delete', { id });
    cuThreads = cuThreads.filter(t => t.id !== id);
    renderThreadRail();
    if (cuActive?.id === id) {
      showAskPrompt({ focus: false });
    }
  } catch (err) {
    showToast('!', err.message || 'Delete failed');
  }
}

async function sendFollowup({ nodeId = '', nodeTitle = '', message = '' } = {}) {
  if (!cuActive?.id) return;
  const msg = String(message || '').trim();
  if (!msg && !nodeId) return;

  setStatusBadge(nodeId ? `Tracing ${nodeTitle || nodeId}…` : 'Updating flow…', 'loading');
  try {
    const res = await apiPostJson('/api/understanding/followup', {
      id: cuActive.id,
      message: msg,
      nodeId,
      nodeTitle,
    });
    const t = res?.thread || res;
    if (t) {
      cuActive.t = t;
      renderActiveThread(t);
    }
  } catch (err) {
    setStatusBadge('Error', 'error');
    showToast('!', err.message || 'Follow-up failed');
  }
}

function renderActiveThread(t) {
  if (!t) return;
  const turns = t.turns || t.Turns || [];
  const title = t.title || t.Title || 'Code Understanding';

  const emptyEl = $('#cu-empty');
  const stageWrap = $('#cu-flow-wrap');
  const tracingEl = $('#cu-tracing');
  const vpEl = $('#cu-flow-viewport');
  const toolbarEl = $('#cu-canvas-toolbar');
  const followupEl = $('#cu-followup');
  const proseEl = $('#cu-prose-note');
  const cancelBtn = $('#cu-cancel-run');

  if (emptyEl) emptyEl.hidden = true;
  if (stageWrap) stageWrap.hidden = false;

  const lastTurn = turns[turns.length - 1];
  const anyRunning = turns.some(x => x.running || x.Running);
  const lastErr = lastTurn?.error || lastTurn?.Error || '';
  if (cancelBtn) cancelBtn.hidden = !anyRunning;

  // Find the most recent turn with a valid parsed flow graph
  let latestGraph = null;
  let latestGraphIdx = -1;
  let latestGraphSig = '';
  for (let i = turns.length - 1; i >= 0; i--) {
    const reply = turns[i].reply || turns[i].Reply || '';
    const g = extractFlowGraph(reply);
    if (g) {
      latestGraph = g;
      latestGraphIdx = i;
      latestGraphSig = `${t.id || t.ID}:${i}:${reply.length}`;
      break;
    }
  }

  if (latestGraph) {
    if (tracingEl) tracingEl.hidden = true;
    if (vpEl) vpEl.hidden = false;
    if (toolbarEl) toolbarEl.hidden = false;
    setHeaderTitle(latestGraph.title || title, latestGraph.summary || '');

    const view = ensureFlowView();
    if (view && latestGraphSig !== cuLastGraphSig) {
      cuLastGraphSig = latestGraphSig;
      view.setGraph(latestGraph, { focusFirst: true });
    }

    // If a newer completed follow-up turn returned prose (not a new graph), show it cleanly
    if (proseEl) {
      const newerProseTurn = latestGraphIdx < turns.length - 1 ? lastTurn : null;
      const proseReply = newerProseTurn ? (newerProseTurn.reply || newerProseTurn.Reply || '').trim() : '';
      if (proseReply && !extractFlowGraph(proseReply)) {
        const body = $('#cu-prose-body');
        if (body) body.innerHTML = thrMd(proseReply);
        proseEl.hidden = false;
      } else {
        proseEl.hidden = true;
      }
    }
  } else {
    // Still tracing or no flow JSON produced
    if (vpEl) vpEl.hidden = true;
    if (toolbarEl) toolbarEl.hidden = true;
    if (proseEl) proseEl.hidden = true;
    setHeaderTitle(title, '');

    if (tracingEl) {
      tracingEl.hidden = false;
      const tools = lastTurn?.tools || lastTurn?.Tools || [];
      const reply = (lastTurn?.reply || lastTurn?.Reply || '').trim();
      if (anyRunning) {
        renderTracingCard(title, tools);
      } else if (lastErr) {
        tracingEl.innerHTML = `<div class="cu-trace-error"><strong>Flow trace failed</strong><p>${esc(lastErr)}</p></div>`;
      } else if (reply) {
        tracingEl.innerHTML = `<div class="cu-trace-fallback"><div class="cu-trace-fallback-note">Response did not include a flow diagram:</div><div class="cu-trace-fallback-body">${thrMd(reply)}</div></div>`;
      } else {
        renderTracingCard(title, tools);
      }
    }
  }

  if (anyRunning) {
    const tools = lastTurn?.tools || lastTurn?.Tools || [];
    const lastTool = tools[tools.length - 1];
    setStatusBadge(lastTool ? `Tracing: ${truncate(lastTool, 40)}` : 'Tracing…', 'loading');
  } else if (lastErr) {
    setStatusBadge('Error', 'error');
  } else if (latestGraph) {
    setStatusBadge(`${latestGraph.nodes.length} steps`, 'ready');
  } else {
    setStatusBadge('', '');
  }

  if (followupEl) {
    followupEl.hidden = anyRunning || turns.length === 0;
  }
}

function renderTracingCard(question, tools) {
  const tracingEl = $('#cu-tracing');
  if (!tracingEl) return;
  const all = tools || [];
  const total = all.length;
  const maxShown = 10;
  const startIdx = Math.max(0, total - maxShown);
  const recent = all.slice(startIdx);
  const stepsHtml = recent.length
    ? `<ol class="cu-trace-tools" start="${startIdx + 1}">${recent.map((t, i) => `<li><span class="cu-trace-num">#${startIdx + i + 1}</span><span class="cu-trace-text" title="${esc(t)}">${esc(truncate(t, 110))}</span></li>`).join('')}</ol>`
    : '<p class="cu-trace-sub">Reading relevant files and tracing the execution flow…</p>';
  const countLabel = total > 0 ? ` · ${total} ${total === 1 ? 'step' : 'steps'}` : '';
  tracingEl.innerHTML = `
    <div class="cu-trace-card">
      <div class="cu-trace-head">
        <span class="review-spinner"></span>
        <span class="cu-trace-title">Tracing flow${countLabel}</span>
      </div>
      <div class="cu-trace-q">${esc(question)}</div>
      ${stepsHtml}
    </div>
  `;
  const listEl = tracingEl.querySelector('.cu-trace-tools');
  if (listEl) listEl.scrollTop = listEl.scrollHeight;
}

function renderThreadRail() {
  const list = $('#cu-thread-list');
  if (!list) return;
  const items = cuThreads;

  if (items.length === 0) {
    list.innerHTML = '<div class="cu-rail-empty">No flows yet. Ask a question to start.</div>';
    return;
  }

  list.innerHTML = items.map(t => {
    const active = cuActive?.id === t.id;
    const dot = t.running
      ? '<span class="thr-spin" title="Tracing"></span>'
      : t.failed
        ? '<span class="thr-fail" title="Failed">!</span>'
        : '';
    return `
      <div class="cu-thread-item${active ? ' active' : ''}" data-cu-thread="${esc(t.id)}" role="button" tabindex="0" title="${esc(t.title || '')}">
        <div class="cu-thread-row">
          ${dot}
          <span class="cu-thread-title">${esc(t.title || 'Untitled flow')}</span>
          <button type="button" class="cu-thread-del mini" data-cu-del="${esc(t.id)}" title="Delete thread" aria-label="Delete thread">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
          </button>
        </div>
        <div class="cu-thread-meta">${t.turns || 1} ${(t.turns || 1) === 1 ? 'turn' : 'turns'} · ${formatAgo(t.updated)}</div>
      </div>
    `;
  }).join('');

  list.querySelectorAll('[data-cu-thread]').forEach(el => {
    el.onclick = (e) => {
      const del = e.target.closest('[data-cu-del]');
      if (del) {
        e.stopPropagation();
        deleteThread(del.dataset.cuDel);
        return;
      }
      openThread(el.dataset.cuThread);
    };
  });
}

function setHeaderTitle(title, summary) {
  const titleEl = $('#cu-active-title');
  const summaryEl = $('#cu-active-summary');
  if (titleEl) {
    titleEl.textContent = title || 'Code Understanding';
    titleEl.title = title || '';
  }
  if (summaryEl) {
    summaryEl.textContent = summary || '';
    summaryEl.hidden = !summary;
    summaryEl.title = summary || '';
  }
}

function setStatusBadge(text, state) {
  const el = $('#cu-status-badge');
  if (!el) return;
  el.textContent = text;
  el.dataset.state = state || '';
  el.hidden = !text;
}

function truncate(s, max) {
  if (!s || s.length <= max) return s || '';
  return s.slice(0, max - 1) + '…';
}

function formatAgo(ms) {
  if (!ms) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

// Preserved helpers (used by reviewflow.test.js and pseudocode parsing utilities)
export function extractCleanPseudocodeText(raw) {
  if (!raw) return '';
  const fenceStart = raw.indexOf('```');
  if (fenceStart === -1) return raw.trim();
  const afterOpen = raw.indexOf('\n', fenceStart);
  if (afterOpen === -1) return '';
  const body = raw.slice(afterOpen + 1);
  const fenceEnd = body.indexOf('```');
  return (fenceEnd === -1 ? body : body.slice(0, fenceEnd)).trimEnd();
}

export function parsePseudocodeLines(raw) {
  const clean = extractCleanPseudocodeText(raw);
  if (!clean) return [];
  const rawLines = clean.split('\n');
  const anchorRe = /\s*#\s*(?:\[([+\-~])\]\s*)?L(\d+)(?:\s*[-–]\s*L?(\d+))?\s*$/;

  return rawLines.map((line, index) => {
    let code = line;
    let diffTag = '';
    let startLine = 0;
    let endLine = 0;

    const m = line.match(anchorRe);
    if (m) {
      diffTag = m[1] || '';
      startLine = parseInt(m[2], 10) || 0;
      endLine = m[3] ? parseInt(m[3], 10) : startLine;
      if (endLine < startLine) endLine = startLine;
      code = line.slice(0, m.index);
    }

    const trimmed = code.trim();
    const isBlank = trimmed === '';
    const isDef = /^def\s+/.test(trimmed);
    const isComment = trimmed.startsWith('#');
    return { index, raw: line, code, diffTag, startLine, endLine, isBlank, isDef, isComment };
  });
}

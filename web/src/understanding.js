// web/src/understanding.js
// Thread-based Code Understanding workspace:
// Ask a question -> AI traces the codebase -> interactive left-to-right flow diagram
// with syntax-highlighted pseudocode directly beneath each box.
import { $, esc, api, apiPost, apiPostJson } from './state.js';
import { thrMd } from './thread.js';
import { onStream, watchThread, setStreamTopic } from './stream.js';
import { showToast, copyToClipboard } from './ui.js';
import { registerAgentPicker } from './agent.js';
import { FlowGraphView, extractFlowGraph, extractWalkthrough } from './flowgraph.js';

let cuThreads = [];          // saved kind="understanding" thread summaries
let cuActive = null;         // { id, t, release }
let cuFlowView = null;       // FlowGraphView instance
let cuLastGraphSig = '';     // signature of last rendered flow/walkthrough JSON
let cuRailCollapsed = false;
let cuPendingTarget = null;  // queued from right-click "Understand" in Code mode
let cuPendingPrompt = null;  // queued from CI failure or external trigger { question, scope }
let cuCompact = false;
let cuVerifyMap = {};        // nodeId -> { verified, totalLines, hash, reason }
let cuPeekNode = null;       // currently peeked flow node or walkthrough hunk
let cuPeekMode = 'source';   // 'diff' | 'source'
let cuOverviewLoaded = false;
let cuReviewedThemes = new Set(); // theme IDs checked off in active walkthrough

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

export function queueUnderstandingPrompt(question, scope = '') {
  if (!question) return;
  cuPendingPrompt = { question, scope };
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

  const startWtBtn = $('#cu-start-walkthrough');
  if (startWtBtn) {
    startWtBtn.onclick = () => startChangeWalkthrough();
  }

  $('#cu-peek-mode')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-peek-mode]');
    if (!btn || !cuPeekNode) return;
    const mode = btn.dataset.peekMode;
    if (mode !== 'diff' && mode !== 'source') return;
    cuPeekMode = mode;
    openCodePeek(cuPeekNode, { mode });
  });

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
  $('#cu-peek-close')?.addEventListener('click', () => closeCodePeek());
  $('#cu-peek-open')?.addEventListener('click', () => {
    if (!cuPeekNode?.file) return;
    cuHooks.jumpToCode(cuPeekNode.file, cuPeekNode.startLine || 1, cuPeekNode.title || 'Understand');
  });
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
    else if (e.key === 'Escape' && cuPeekNode) { e.preventDefault(); closeCodePeek(); }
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
    onSelectNode: (node) => {
      if (node && node.file) {
        openCodePeek(node);
      } else {
        closeCodePeek();
      }
    },
    onJumpToCode: (file, line) => {
      cuHooks.jumpToCode(file, line || 1, 'Understand');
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
  await Promise.all([refreshThreadList(), loadSuggestions()]);

  if (cuPendingPrompt) {
    const p = cuPendingPrompt;
    cuPendingPrompt = null;
    await startUnderstandingQuestion(p.question, null, p.scope || '');
    return;
  }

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

async function loadSuggestions() {
  const sumEl = $('#cu-repo-summary');
  const changesSec = $('#cu-ov-changes');
  const changedList = $('#cu-ov-changed-list');
  const wtKicker = $('#cu-wt-cta-kicker');
  const wtTitle = $('#cu-wt-cta-title');
  const langsEl = $('#cu-ov-langs');
  const epEl = $('#cu-ov-entrypoints');
  const modEl = $('#cu-ov-modules');

  try {
    // Always fetch fresh codebase overview + active changes (static <10ms on server)
    const [baseData, chgData] = await Promise.all([
      api('/api/understanding', { scope: 'codebase' }),
      api('/api/understanding', { scope: 'changes' }),
    ]);
    cuOverviewLoaded = true;
    const data = baseData || {};
    const changed = Array.isArray(chgData?.changed) ? chgData.changed : [];
    const hasChanges = !!(chgData?.hasChanges || changed.length > 0);

    if (sumEl && data.summary) {
      sumEl.textContent = data.summary;
    }

    // 1. Active Changes section (instant file + symbol diff map + explicit Generate Walkthrough button)
    if (changesSec) {
      changesSec.hidden = !hasChanges;
      if (hasChanges) {
        const totalAdd = changed.reduce((acc, c) => acc + (c.additions || 0), 0);
        const totalDel = changed.reduce((acc, c) => acc + (c.deletions || 0), 0);
        if (wtKicker) {
          wtKicker.textContent = chgData.prMode
            ? `PULL REQUEST · ${changed.length} FILES · +${totalAdd} / -${totalDel}`
            : `LOCAL CHANGES · ${changed.length} FILE${changed.length === 1 ? '' : 'S'} · +${totalAdd} / -${totalDel}`;
        }
        if (wtTitle) {
          wtTitle.textContent = chgData.prMode ? 'Pull Request Changes' : 'Active Local Changes';
        }
        if (changedList) {
          changedList.innerHTML = changed.slice(0, 18).map((c, idx) => {
            const st = (c.status || 'M').toUpperCase();
            const syms = Array.isArray(c.symbols) ? c.symbols.slice(0, 4) : [];
            const symHtml = syms.length
              ? `<div class="cu-ov-syms">${syms.map(s => `<span class="cu-ov-sym is-${esc(s.action || 'modified')}" data-sym-line="${s.line || 1}" title="${esc(s.action || '')} ${esc(s.name)}">${esc(s.name)}</span>`).join('')}</div>`
              : (c.summary ? `<div class="cu-ov-file-sum">${esc(c.summary)}</div>` : '');
            return `
              <div class="cu-ov-chg-row" data-chg-idx="${idx}" role="button" tabindex="0">
                <div class="cu-ov-chg-top">
                  <span class="cu-ov-st is-${esc(st)}">${esc(st)}</span>
                  <span class="cu-ov-path">${esc(c.path)}</span>
                  <span class="cu-ov-stat"><span class="is-add">+${c.additions || 0}</span> <span class="is-del">-${c.deletions || 0}</span></span>
                </div>
                ${symHtml}
              </div>
            `;
          }).join('');
          changedList.querySelectorAll('.cu-ov-chg-row').forEach(row => {
            row.onclick = (e) => {
              const c = changed[parseInt(row.dataset.chgIdx, 10)];
              if (!c) return;
              changedList.querySelectorAll('.cu-ov-chg-row.is-active').forEach(r => r.classList.remove('is-active'));
              row.classList.add('is-active');
              const symEl = e.target.closest('[data-sym-line]');
              const ln = symEl ? (parseInt(symEl.dataset.symLine, 10) || 1) : (c.symbols?.[0]?.line || 1);
              openCodePeek({
                id: `ov-chg:${c.path}`,
                file: c.path,
                startLine: ln,
                endLine: ln + 24,
                change: c.status === 'A' ? 'added' : c.status === 'D' ? 'removed' : 'modified',
                title: c.path,
                note: c.summary || '',
                preferDiff: true,
              }, { mode: 'diff' });
            };
          });
        }
      }
    }

    // 2. Language pills
    if (langsEl) {
      const langs = Array.isArray(data.languages) ? data.languages.slice(0, 5) : [];
      langsEl.innerHTML = langs.map(l => `<span class="cu-ov-lang">${esc(l.language)} <b>${l.percent}%</b></span>`).join('');
    }

    // 3. Entrypoints cards (click -> Code Peek, hover action -> Trace Flow)
    if (epEl) {
      const eps = Array.isArray(data.entrypoints) ? data.entrypoints.slice(0, 6) : [];
      epEl.innerHTML = eps.map((ep, idx) => {
        const syms = Array.isArray(ep.symbols) ? ep.symbols.slice(0, 3) : [];
        return `
          <div class="cu-ov-card" data-ep-idx="${idx}" role="button" tabindex="0">
            <div class="cu-ov-card-head">
              <span class="cu-ov-card-path">${esc(ep.path)}</span>
              <button type="button" class="cu-ov-trace-mini" data-ep-trace="${idx}" title="Trace execution flow from ${esc(ep.path)}">Trace →</button>
            </div>
            <div class="cu-ov-card-role">${esc(ep.role || 'Entrypoint')}</div>
            ${syms.length ? `<div class="cu-ov-syms">${syms.map(s => `<span class="cu-ov-sym">${esc(s)}</span>`).join('')}</div>` : ''}
          </div>
        `;
      }).join('');
      epEl.querySelectorAll('.cu-ov-card').forEach(card => {
        card.onclick = (e) => {
          const traceBtn = e.target.closest('[data-ep-trace]');
          const ep = eps[parseInt(card.dataset.epIdx, 10)];
          if (!ep) return;
          if (traceBtn) {
            e.stopPropagation();
            startUnderstandingQuestion(`Trace how ${ep.path} (${ep.role}) works end-to-end from entry to exit.`, { path: ep.path });
            return;
          }
          openCodePeek({ id: `ov-ep:${ep.path}`, file: ep.path, startLine: 1, endLine: 45, title: ep.path }, { mode: 'source' });
        };
      });
    }

    // 4. Subsystems & Modules cards
    if (modEl) {
      const mods = (Array.isArray(data.modules) ? data.modules : []).slice(0, 9);
      modEl.innerHTML = mods.map((m, idx) => {
        const touched = m.touched > 0 ? `<span class="cu-ov-touched">${m.touched} changed</span>` : '';
        const files = (m.files || []).slice(0, 3);
        return `
          <div class="cu-ov-card" data-mod-idx="${idx}">
            <div class="cu-ov-card-head">
              <span class="cu-ov-card-path">${esc(m.name)}</span>
              ${touched}
              <button type="button" class="cu-ov-trace-mini" data-mod-trace="${idx}" title="Trace ${esc(m.name)} subsystem">Trace →</button>
            </div>
            <div class="cu-ov-card-role">${esc(m.role || '')} · ${m.fileCount} ${m.fileCount === 1 ? 'file' : 'files'}${m.primaryLang ? ` · ${esc(m.primaryLang)}` : ''}</div>
            ${files.length ? `<div class="cu-ov-mod-files">${files.map(f => `<button type="button" class="cu-wt-file-pill" data-mod-file="${esc(f.path)}">${esc(f.path.split('/').pop())}</button>`).join('')}</div>` : ''}
          </div>
        `;
      }).join('');
      modEl.querySelectorAll('[data-mod-trace]').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const m = mods[parseInt(btn.dataset.modTrace, 10)];
          if (!m) return;
          startUnderstandingQuestion(`Explain how the ${m.name} subsystem works end-to-end and how data moves through it.`, m.files?.[0]?.path ? { path: m.files[0].path } : null);
        };
      });
      modEl.querySelectorAll('[data-mod-file]').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const p = btn.dataset.modFile;
          if (!p) return;
          openCodePeek({ id: `ov-f:${p}`, file: p, startLine: 1, endLine: 45, title: p }, { mode: 'source' });
        };
      });
    }
  } catch {
    // Best-effort
  }
}

export async function startChangeWalkthrough() {
  disconnectUnderstandingStream();
  closeCodePeek();
  cuLastGraphSig = '';
  cuVerifyMap = {};
  cuReviewedThemes.clear();

  const emptyEl = $('#cu-empty');
  const stageWrap = $('#cu-flow-wrap');
  const tracingEl = $('#cu-tracing');
  const wtEl = $('#cu-walkthrough');
  const vpEl = $('#cu-flow-viewport');
  const toolbarEl = $('#cu-canvas-toolbar');
  const proseEl = $('#cu-prose-note');

  if (emptyEl) emptyEl.hidden = true;
  if (stageWrap) stageWrap.hidden = false;
  if (wtEl) wtEl.hidden = true;
  if (vpEl) vpEl.hidden = true;
  if (toolbarEl) toolbarEl.hidden = true;
  if (proseEl) proseEl.hidden = true;
  if (tracingEl) {
    tracingEl.hidden = false;
    renderTracingCard('Building Change Walkthrough…', []);
  }

  setHeaderTitle('Change Walkthrough', '');
  setStatusBadge('Analyzing diff…', 'loading');

  try {
    const res = await apiPostJson('/api/understanding/walkthrough', {});
    const t = res?.thread;
    if (!t) throw new Error('No walkthrough thread returned');
    const id = t.id || t.ID;
    cuActive = { id, t, release: watchThread(id) };
    await refreshThreadList();
    renderActiveThread(t);
  } catch (err) {
    setStatusBadge('Error', 'error');
    if (tracingEl) {
      tracingEl.hidden = false;
      tracingEl.innerHTML = `<div class="cu-trace-error"><strong>Could not build Change Walkthrough</strong><p>${esc(err.message || String(err))}</p><p class="cu-err-hint">Configure a coding harness in Settings to enable walkthroughs.</p></div>`;
    }
  }
}

function closeCodePeek() {
  cuPeekNode = null;
  const el = $('#cu-peek');
  if (el) el.hidden = true;
}

async function openCodePeek(node, { mode = '' } = {}) {
  const el = $('#cu-peek');
  const body = $('#cu-peek-body');
  const fileEl = $('#cu-peek-file');
  const badgeEl = $('#cu-peek-badge');
  const verifyEl = $('#cu-peek-verify');
  const deltaEl = $('#cu-peek-delta');
  const modeWrap = $('#cu-peek-mode');
  if (!el || !body || !node?.file) return;

  cuPeekNode = node;
  cuPeekMode = mode || (node.preferDiff ? 'diff' : 'source');
  el.hidden = false;

  if (modeWrap) {
    modeWrap.hidden = !node.preferDiff && !node.change;
    modeWrap.querySelectorAll('[data-peek-mode]').forEach(b => {
      b.classList.toggle('active', b.dataset.peekMode === cuPeekMode);
    });
  }

  const lineSuffix = node.startLine > 0
    ? (node.endLine > node.startLine ? `:${node.startLine}-${node.endLine}` : `:${node.startLine}`)
    : '';
  if (fileEl) {
    fileEl.textContent = `${node.file}${lineSuffix}`;
    fileEl.title = `${node.file}${lineSuffix}`;
  }
  if (badgeEl) {
    if (node.change && node.change !== 'unchanged') {
      badgeEl.textContent = node.change;
      badgeEl.className = `cu-peek-badge cu-peek-badge-${node.change}`;
      badgeEl.hidden = false;
    } else {
      badgeEl.hidden = true;
    }
  }
  if (verifyEl) {
    const v = cuVerifyMap[node.id];
    if (v) {
      verifyEl.textContent = v.verified ? '✓ Verified' : '⚠ Unverified';
      verifyEl.className = `cu-peek-verify ${v.verified ? 'is-ok' : 'is-warn'}`;
      verifyEl.title = v.verified ? 'Anchor verified on disk' : (v.reason || '');
      verifyEl.hidden = false;
    } else {
      verifyEl.hidden = true;
    }
  }
  if (deltaEl) {
    if (node.before || node.after) {
      deltaEl.innerHTML =
        (node.before ? `<div class="cu-peek-delta-row is-before"><span>Before</span>${esc(node.before)}</div>` : '') +
        (node.after ? `<div class="cu-peek-delta-row is-after"><span>After</span>${esc(node.after)}</div>` : '');
      deltaEl.hidden = false;
    } else if (node.note) {
      deltaEl.innerHTML = `<div class="cu-peek-delta-row">${esc(node.note)}</div>`;
      deltaEl.hidden = false;
    } else {
      deltaEl.hidden = true;
    }
  }

  body.innerHTML = `<div class="cu-peek-loading">Loading ${cuPeekMode === 'diff' ? 'diff' : 'source'}…</div>`;
  const targetStart = Math.max(1, node.startLine || 1);
  const targetEnd = Math.max(targetStart, node.endLine || targetStart + 18);

  if (!node.preferDiff) {
    requestAnimationFrame(() => cuFlowView?.centerOnNode(node.id));
  }

  if (cuPeekMode === 'diff') {
    try {
      const diffRes = await api('/api/diff', { path: node.file });
      if (cuPeekNode !== node) return;
      const hunks = Array.isArray(diffRes?.hunks) ? diffRes.hunks : [];
      if (hunks.length > 0) {
        body.innerHTML = `<div class="cu-peek-diff">${hunks.map(h => {
          const rows = Array.isArray(h.rows) ? h.rows : (Array.isArray(h.Rows) ? h.Rows : []);
          const header = h.header || h.Header || '';
          const rowsHtml = rows.map(r => {
            const typ = r.type || r.Type || 'ctx';
            const oldLn = r.oldLine || r.OldLine || '';
            const newLn = r.newLine || r.NewLine || '';
            const html = r.html || r.HTML || esc(r.text || r.Text || '');
            const inRange = node.startLine > 0 && newLn >= targetStart && newLn <= targetEnd;
            const sign = typ === 'add' ? '+' : typ === 'del' ? '-' : ' ';
            return `<div class="cu-peek-line is-diff-${esc(typ)}${inRange ? ' is-target' : ''}" data-ln="${newLn || oldLn}"><span class="cu-peek-ln">${newLn || oldLn}</span><span class="cu-peek-sign">${sign}</span><span class="cu-peek-src diff-code">${html || '&nbsp;'}</span></div>`;
          }).join('');
          return `<div class="cu-peek-hunk-hdr">${esc(header)}</div>${rowsHtml}`;
        }).join('')}</div>`;
        const targetEl = body.querySelector('.cu-peek-line.is-target') || body.querySelector('.cu-peek-line.is-diff-add');
        if (targetEl) targetEl.scrollIntoView({ block: 'center', behavior: 'instant' });
        return;
      }
      // Fall back cleanly to source view if file has no working diff
      cuPeekMode = 'source';
      modeWrap?.querySelectorAll('[data-peek-mode]').forEach(b => b.classList.toggle('active', b.dataset.peekMode === 'source'));
    } catch {
      cuPeekMode = 'source';
    }
  }

  const pad = 8;
  const fetchStart = Math.max(1, targetStart - pad);
  const fetchCount = Math.min(140, (targetEnd + pad) - fetchStart + 1);

  try {
    const res = await api('/api/file', { path: node.file, start: fetchStart - 1, count: fetchCount });
    if (cuPeekNode !== node) return; // stale request
    const lines = Array.isArray(res?.lines) ? res.lines : [];
    const baseLine = (typeof res?.start === 'number' ? res.start : (fetchStart - 1)) + 1;
    if (!lines.length) {
      body.innerHTML = '<div class="cu-peek-empty">No lines available in this range.</div>';
      return;
    }
    body.innerHTML = `<div class="cu-peek-code">${lines.map((html, idx) => {
      const ln = baseLine + idx;
      const active = node.startLine > 0 && ln >= targetStart && ln <= targetEnd;
      return `<div class="cu-peek-line${active ? ' is-hl' : ''}" data-ln="${ln}"><span class="cu-peek-ln">${ln}</span><span class="cu-peek-src diff-code">${html || '&nbsp;'}</span></div>`;
    }).join('')}</div>`;
    const firstHl = body.querySelector('.cu-peek-line.is-hl');
    if (firstHl) firstHl.scrollIntoView({ block: 'center', behavior: 'instant' });
  } catch (err) {
    if (cuPeekNode !== node) return;
    body.innerHTML = `<div class="cu-peek-empty">Could not load ${esc(node.file)}: ${esc(err.message || '')}</div>`;
  }
}

function renderWalkthrough(wt) {
  const wtEl = $('#cu-walkthrough');
  if (!wtEl || !wt) return;

  const totalThemes = wt.themes.length;
  const doneCount = wt.themes.filter(th => cuReviewedThemes.has(th.id)).length;
  const pct = totalThemes > 0 ? Math.round((doneCount / totalThemes) * 100) : 0;

  const watchoutsHtml = wt.watchouts?.length
    ? `<section class="cu-wt-watchouts">
        <div class="cu-wt-sec-label">Watch-outs &amp; Risks</div>
        ${wt.watchouts.map((w, idx) => `
          <div class="cu-wt-wo is-sev-${esc(w.severity)}">
            <span class="cu-wt-wo-dot"></span>
            <div class="cu-wt-wo-body">
              <strong>${esc(w.title)}</strong>
              <span>${esc(w.detail)}</span>
            </div>
            ${w.file ? `<button type="button" class="cu-wt-file-pill" data-wo-idx="${idx}">${esc(w.file)}${w.line ? ':' + w.line : ''}</button>` : ''}
          </div>
        `).join('')}
      </section>`
    : '';

  const themesHtml = wt.themes.map((th, ti) => {
    const checked = cuReviewedThemes.has(th.id);
    const num = String(ti + 1).padStart(2, '0');
    const hunksHtml = th.hunks?.length
      ? `<div class="cu-wt-hunks">${th.hunks.map((h, hi) => {
          const lineSuffix = h.startLine > 0 ? (h.endLine > h.startLine ? `:${h.startLine}-${h.endLine}` : `:${h.startLine}`) : '';
          return `
            <button type="button" class="cu-wt-hunk" data-ti="${ti}" data-hi="${hi}">
              <span class="fg-change-pill fg-change-pill-${esc(h.change)}">${esc(h.change)}</span>
              <span class="cu-wt-hunk-loc">${esc(h.file)}${esc(lineSuffix)}</span>
              ${h.symbol ? `<span class="cu-wt-hunk-sym">${esc(h.symbol)}</span>` : ''}
              ${h.note ? `<span class="cu-wt-hunk-note">${esc(h.note)}</span>` : ''}
            </button>
          `;
        }).join('')}</div>`
      : '';
    const extraFiles = (th.files || []).filter(f => !(th.hunks || []).some(h => h.file === f));
    const filesHtml = extraFiles.length
      ? `<div class="cu-wt-files">${extraFiles.map(f => `<button type="button" class="cu-wt-file-pill" data-wt-file="${esc(f)}">${esc(f)}</button>`).join('')}</div>`
      : '';

    return `
      <article class="cu-wt-theme${checked ? ' is-reviewed' : ''}" data-theme-id="${esc(th.id)}">
        <header class="cu-wt-theme-head">
          <button type="button" class="cu-wt-check${checked ? ' is-checked' : ''}" data-toggle-theme="${esc(th.id)}" title="${checked ? 'Mark unreviewed' : 'Mark theme reviewed'}">${checked ? '✓' : ''}</button>
          <span class="cu-wt-num">${num}</span>
          <h3 class="cu-wt-theme-title">${esc(th.title)}</h3>
          <span class="cu-wt-file-count">${th.files.length} ${th.files.length === 1 ? 'file' : 'files'}</span>
          <button type="button" class="cu-wt-trace-btn" data-trace-theme="${ti}" title="Trace execution flow for this theme">Trace flow →</button>
        </header>
        ${th.summary ? `<p class="cu-wt-theme-summary">${esc(th.summary)}</p>` : ''}
        ${(th.before || th.after) ? `
          <div class="fg-delta-strip">
            ${th.before ? `<div class="fg-delta-row fg-delta-before"><span class="fg-delta-tag">Before</span><span>${esc(th.before)}</span></div>` : ''}
            ${th.after ? `<div class="fg-delta-row fg-delta-after"><span class="fg-delta-tag">After</span><span>${esc(th.after)}</span></div>` : ''}
          </div>
        ` : ''}
        ${hunksHtml}
        ${filesHtml}
      </article>
    `;
  }).join('');

  wtEl.innerHTML = `
    <div class="cu-wt-inner">
      <section class="cu-wt-brief">
        <div class="cu-wt-brief-top">
          <div>
            <div class="cu-wt-sec-label">Change Brief</div>
            <h2 class="cu-wt-title">${esc(wt.title)}</h2>
          </div>
          <div class="cu-wt-progress">
            <span>${doneCount} / ${totalThemes} reviewed</span>
            <div class="cu-wt-progress-bar"><div style="width:${pct}%"></div></div>
          </div>
        </div>
        ${wt.summary ? `<p class="cu-wt-summary">${esc(wt.summary)}</p>` : ''}
      </section>
      ${watchoutsHtml}
      <section class="cu-wt-themes">
        <div class="cu-wt-sec-label">Logical Change Themes</div>
        ${themesHtml}
      </section>
    </div>
  `;

  wtEl.querySelectorAll('[data-toggle-theme]').forEach(btn => {
    btn.onclick = () => {
      const tid = btn.dataset.toggleTheme;
      if (cuReviewedThemes.has(tid)) cuReviewedThemes.delete(tid);
      else cuReviewedThemes.add(tid);
      renderWalkthrough(wt);
    };
  });

  wtEl.querySelectorAll('.cu-wt-hunk').forEach(btn => {
    btn.onclick = () => {
      wtEl.querySelectorAll('.cu-wt-hunk.is-active').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      const th = wt.themes[parseInt(btn.dataset.ti, 10)];
      const h = th?.hunks?.[parseInt(btn.dataset.hi, 10)];
      if (!h) return;
      openCodePeek({
        id: `${th.id}:${h.file}:${h.startLine}`,
        file: h.file,
        startLine: h.startLine,
        endLine: h.endLine,
        change: h.change,
        title: h.symbol || th.title,
        note: h.note,
        preferDiff: true,
      }, { mode: 'diff' });
    };
  });

  wtEl.querySelectorAll('[data-wo-idx]').forEach(btn => {
    btn.onclick = () => {
      const w = wt.watchouts[parseInt(btn.dataset.woIdx, 10)];
      if (!w?.file) return;
      openCodePeek({
        id: `wo:${w.file}:${w.line}`,
        file: w.file,
        startLine: w.line || 1,
        endLine: (w.line || 1) + 20,
        title: w.title,
        note: w.detail,
        preferDiff: true,
      }, { mode: 'diff' });
    };
  });

  wtEl.querySelectorAll('[data-wt-file]').forEach(btn => {
    btn.onclick = () => {
      const f = btn.dataset.wtFile;
      if (!f) return;
      openCodePeek({ id: `f:${f}`, file: f, startLine: 1, endLine: 40, title: f, preferDiff: true }, { mode: 'diff' });
    };
  });

  wtEl.querySelectorAll('[data-trace-theme]').forEach(btn => {
    btn.onclick = () => {
      const th = wt.themes[parseInt(btn.dataset.traceTheme, 10)];
      if (!th) return;
      const filesList = th.files?.length ? ` focusing on ${th.files.slice(0, 5).join(', ')}` : '';
      startUnderstandingQuestion(`Trace the execution flow for "${th.title}"${filesList}`, th.files?.[0] ? { path: th.files[0] } : null, 'changes');
    };
  });
}

async function verifyActiveFlow(graph) {
  if (!graph?.nodes?.length) return;
  try {
    const payload = {
      nodes: graph.nodes.map(n => ({
        id: n.id,
        file: n.file || '',
        startLine: n.startLine || 0,
        endLine: n.endLine || 0,
      })),
    };
    const res = await apiPostJson('/api/understanding/verify', payload);
    cuVerifyMap = res?.results || {};
    cuFlowView?.setVerification(cuVerifyMap);
    if (cuPeekNode) {
      const v = cuVerifyMap[cuPeekNode.id];
      const verifyEl = $('#cu-peek-verify');
      if (v && verifyEl) {
        verifyEl.textContent = v.verified ? '✓ Verified' : '⚠ Unverified';
        verifyEl.className = `cu-peek-verify ${v.verified ? 'is-ok' : 'is-warn'}`;
        verifyEl.hidden = false;
      }
    }
  } catch {
    // Best-effort verification
  }
}

function showAskPrompt({ focus = false } = {}) {
  disconnectUnderstandingStream();
  closeCodePeek();
  cuActive = null;
  cuLastGraphSig = '';
  cuVerifyMap = {};
  renderThreadRail();

  const emptyEl = $('#cu-empty');
  const tracingEl = $('#cu-tracing');
  const wtEl = $('#cu-walkthrough');
  const vpEl = $('#cu-flow-viewport');
  const toolbarEl = $('#cu-canvas-toolbar');
  const proseEl = $('#cu-prose-note');
  if (emptyEl) emptyEl.hidden = false;
  if (tracingEl) tracingEl.hidden = true;
  if (wtEl) wtEl.hidden = true;
  if (vpEl) vpEl.hidden = true;
  if (toolbarEl) toolbarEl.hidden = true;
  if (proseEl) proseEl.hidden = true;

  $('#cu-new-thread')?.classList.add('active');
  setHeaderTitle('Overview', 'Architecture & active changes');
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

async function startUnderstandingQuestion(question, anchor, scope = '') {
  disconnectUnderstandingStream();
  closeCodePeek();
  cuLastGraphSig = '';
  cuVerifyMap = {};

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
    if (scope) payload.scope = scope;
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
  const wtEl = $('#cu-walkthrough');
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

  // Check if this thread contains a structured Change Walkthrough
  let latestWalkthrough = null;
  let latestWtSig = '';
  for (let i = turns.length - 1; i >= 0; i--) {
    const reply = turns[i].reply || turns[i].Reply || '';
    const wt = extractWalkthrough(reply);
    if (wt) {
      latestWalkthrough = wt;
      latestWtSig = `wt:${t.id || t.ID}:${i}:${reply.length}`;
      break;
    }
  }

  if (latestWalkthrough) {
    if (tracingEl) tracingEl.hidden = true;
    if (vpEl) vpEl.hidden = true;
    if (toolbarEl) toolbarEl.hidden = true;
    if (proseEl) proseEl.hidden = true;
    if (wtEl) wtEl.hidden = false;
    setHeaderTitle(latestWalkthrough.title || title, `${latestWalkthrough.themes.length} themes`);
    if (latestWtSig !== cuLastGraphSig) {
      cuLastGraphSig = latestWtSig;
      renderWalkthrough(latestWalkthrough);
    }
    setStatusBadge(`${latestWalkthrough.themes.length} themes`, 'ready');
    return;
  }

  if (wtEl) wtEl.hidden = true;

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
      cuVerifyMap = {};
      view.setGraph(latestGraph, { focusFirst: true });
      if (!anyRunning) {
        verifyActiveFlow(latestGraph);
      }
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
        <span class="cu-spinner"></span>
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
  $('#cu-new-thread')?.classList.toggle('active', !cuActive);

  if (items.length === 0) {
    list.innerHTML = '<div class="cu-rail-empty">Saved walkthroughs and traced flows appear here.</div>';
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

// Pseudocode parsing utilities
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

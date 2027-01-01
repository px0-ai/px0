// web/src/understanding.js
// Thread-based Code Understanding workspace:
// Ask a question -> AI traces the codebase -> interactive left-to-right flow diagram
// with syntax-highlighted pseudocode directly beneath each box.
import { $, esc, api, apiPost, apiPostJson } from './state.js';
import { thrMd } from './thread.js';
import { onStream, watchThread, setStreamTopic } from './stream.js';
import { showToast, copyToClipboard } from './ui.js';
import { openSettings } from './settings.js';
import { triggerRefresh } from './gitstream.js';
import { registerAgentPicker } from './agent.js';
import { FlowGraphView, extractFlowGraph, extractWalkthrough } from './flowgraph.js';

let cuThreads = [];          // saved kind="understanding" thread summaries
let cuActive = null;         // { id, t, release }

export function isViewingOverview() {
  return !cuActive;
}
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
let cuTraceExamples = [];         // clickable example flows derived from repo overview
let cuReviewedThemes = new Set(); // theme IDs checked off in active walkthrough
let cuLastFollowupNodeId = '';    // node ID targeted by the most recent inline card follow-up
let cuLastFollowupQuestion = '';  // user's follow-up text for that node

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

  const startWtBtn = $('#cu-start-walkthrough');
  if (startWtBtn) {
    startWtBtn.onclick = () => startChangeWalkthrough();
  }

  const blindCommitBtn = $('#cu-blind-commit');
  if (blindCommitBtn) {
    blindCommitBtn.onclick = () => runBlindCommit(blindCommitBtn);
  }

  const instrLink = $('#cu-commit-instructions');
  if (instrLink) {
    instrLink.onclick = (e) => {
      e.preventDefault();
      openSettings('ui', 'Git & Diff', 'git.commitMessageInstruction');
    };
  }

  $('#cu-exp-files')?.addEventListener('click', () => {
    $('#footer-actions [data-action="quick-open"]')?.click();
  });
  $('#cu-exp-search')?.addEventListener('click', () => {
    $('#footer-actions [data-action="search"]')?.click();
  });
  $('#cu-exp-browse')?.addEventListener('click', () => {
    const first = cuTraceExamples[0]?.path || '';
    cuHooks.jumpToCode(first, 1, 'Browse code');
  });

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
    askInput.addEventListener('input', () => clearTraceNudge());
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
  const toggleAllPseudocode = () => {
    cuCompact = !cuCompact;
    if (compactBtn) {
      compactBtn.classList.toggle('active', cuCompact);
      compactBtn.setAttribute('aria-pressed', String(cuCompact));
      compactBtn.textContent = cuCompact ? 'Show pseudocode' : 'Hide pseudocode';
    }
    cuFlowView?.setCompact(cuCompact);
  };
  if (compactBtn) {
    compactBtn.onclick = toggleAllPseudocode;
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
    else if (e.key === 'p' || e.key === 'P') { e.preventDefault(); toggleAllPseudocode(); }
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

  onStream('git:status', () => {
    if (!cuActive && document.body.classList.contains('in-understanding-mode')) {
      loadSuggestions();
    }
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
  const repoNameEl = $('#cu-ov-repo-name');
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

    const isUnpushed = !!chgData?.isUnpushed;
    const isPR = !!chgData?.prMode;
    const hasUncommitted = hasChanges && !isUnpushed && !isPR;

    if (repoNameEl) {
      repoNameEl.textContent = data.repoName || 'Overview';
    }
    if (sumEl) {
      const topLangs = (data.languages || []).slice(0, 2).map(l => l.language).join(' & ');
      const chgSuffix = hasUncommitted
        ? ` · ${changed.length} file${changed.length === 1 ? '' : 's'} modified`
        : isUnpushed
          ? ` · ${changed.length} file${changed.length === 1 ? '' : 's'} in unpushed commits`
          : isPR
            ? ` · ${changed.length} file${changed.length === 1 ? '' : 's'} in pull request`
            : ' · working tree clean';
      sumEl.textContent = `${data.totalFiles || 0} files${topLangs ? ` in ${topLangs}` : ''}${chgSuffix}`;
    }

    // 1. Clean-repo Explore section (shown when there are no active changes)
    const exploreSec = $('#cu-ov-explore');
    const rpathEl = $('#cu-ov-reading-path');
    if (exploreSec) {
      exploreSec.hidden = hasChanges;
      if (!hasChanges && rpathEl) {
        const steps = Array.isArray(data.readingPath) ? data.readingPath : [];
        if (steps.length) {
          rpathEl.hidden = false;
          rpathEl.innerHTML = steps.map((st, idx) => `
            <div class="cu-rpath-step">
              <div class="cu-rpath-head">
                <span class="cu-rpath-num">${String(idx + 1).padStart(2, '0')}</span>
                <strong>${esc(st.title)}</strong>
                <span class="cu-rpath-desc">${esc(st.description)}</span>
              </div>
              <div class="cu-rpath-files">
                ${(st.files || []).map(f => `<button type="button" class="cu-wt-file-pill" data-rpath-file="${esc(f)}" title="Peek ${esc(f)} (double-click to open full tab)">${esc(f)}</button>`).join('')}
              </div>
            </div>
          `).join('');
          rpathEl.querySelectorAll('[data-rpath-file]').forEach(btn => {
            btn.onclick = () => {
              const f = btn.dataset.rpathFile;
              if (f) openCodePeek({ id: `rp:${f}`, file: f, startLine: 0, endLine: 0, title: f }, { mode: 'source' });
            };
            btn.ondblclick = () => {
              const f = btn.dataset.rpathFile;
              if (f) cuHooks.jumpToCode(f, 1, 'Reading path');
            };
          });
        } else {
          rpathEl.hidden = true;
        }
      }
    }

    // 2. Active Changes: hidden completely when clean; adapts cleanly for uncommitted vs unpushed vs PR
    if (changesSec) {
      changesSec.hidden = !hasChanges;
      const blindBtn = $('#cu-blind-commit');
      const instrLink = $('#cu-commit-instructions');
      if (blindBtn) blindBtn.hidden = !hasUncommitted;
      if (instrLink) instrLink.hidden = !hasUncommitted;
      if (!hasChanges && changedList) {
        changedList.innerHTML = '';
        if (cuPeekNode?.id?.startsWith('ov-chg:')) closeCodePeek();
      }
      if (hasChanges) {
        const totalAdd = changed.reduce((acc, c) => acc + (c.additions || 0), 0);
        const totalDel = changed.reduce((acc, c) => acc + (c.deletions || 0), 0);
        if (wtKicker) {
          wtKicker.textContent = isPR
            ? `Pull request · ${changed.length} files · +${totalAdd} / -${totalDel}`
            : isUnpushed
              ? `Unpushed commits · ${changed.length} file${changed.length === 1 ? '' : 's'} · +${totalAdd} / -${totalDel}`
              : `${changed.length} file${changed.length === 1 ? '' : 's'} changed · +${totalAdd} / -${totalDel}`;
        }
        if (wtTitle) {
          wtTitle.textContent = isPR
            ? 'Pull request changes'
            : isUnpushed
              ? 'Unpushed commits'
              : 'Uncommitted changes';
        }
        if (changedList) {
          const describeChange = (c) => {
            const syms = (c.symbols || []).filter(s => s.kind !== 'selector' && !String(s.name || '').startsWith('#')).slice(0, 3);
            if (syms.length) {
              const verb = syms.every(s => s.action === 'added') ? 'Added' : syms.every(s => s.action === 'deleted') ? 'Removed' : 'Updated';
              return `${verb} ${syms.map(s => s.name).join(', ')}`;
            }
            const low = (c.path || '').toLowerCase();
            if (low.endsWith('.css')) return 'Updated styles and layout rules';
            if (low.endsWith('.html')) return 'Updated page layout and controls';
            if (low.endsWith('.md')) return 'Updated documentation';
            return c.status === 'A' ? 'New file' : c.status === 'D' ? 'Deleted file' : 'Modified implementation';
          };
          changedList.innerHTML = changed.slice(0, 20).map((c, idx) => {
            const st = (c.status || 'M').toUpperCase();
            const desc = describeChange(c);
            return `
              <div class="cu-ov-chg-line" data-chg-idx="${idx}" role="button" tabindex="0">
                <span class="cu-ov-st is-${esc(st)}">${esc(st)}</span>
                <span class="cu-ov-path">${esc(c.path)}</span>
                <span class="cu-ov-chg-desc">${esc(desc)}</span>
                <span class="cu-ov-stat"><span class="is-add">+${c.additions || 0}</span> <span class="is-del">-${c.deletions || 0}</span></span>
              </div>
            `;
          }).join('');
          changedList.querySelectorAll('.cu-ov-chg-line').forEach(row => {
            row.onclick = () => {
              const c = changed[parseInt(row.dataset.chgIdx, 10)];
              if (!c) return;
              changedList.querySelectorAll('.cu-ov-chg-line.is-active').forEach(r => r.classList.remove('is-active'));
              row.classList.add('is-active');
              const ln = c.symbols?.[0]?.line || 1;
              openCodePeek({
                id: `ov-chg:${c.path}`,
                file: c.path,
                startLine: ln,
                endLine: ln + 24,
                change: c.status === 'A' ? 'added' : c.status === 'D' ? 'removed' : 'modified',
                title: c.path,
                note: describeChange(c),
                preferDiff: true,
              }, { mode: 'diff' });
            };
          });
        }
      }
    }

    // 2. Language pills
    if (langsEl) {
      const langs = Array.isArray(data.languages) ? data.languages.slice(0, 4) : [];
      langsEl.innerHTML = langs.map(l => `<span class="cu-ov-lang">${esc(l.language)} <b>${l.percent}%</b></span>`).join('');
    }

    // 3. Key Entrypoints (strictly real code entrypoints—filter out README/manifests)
    if (epEl) {
      const skipEp = new Set(['readme.md', 'go.mod', 'package.json', 'cargo.toml', 'pyproject.toml', 'makefile', 'dockerfile']);
      const eps = (Array.isArray(data.entrypoints) ? data.entrypoints : [])
        .filter(ep => !skipEp.has((ep.path || '').split('/').pop().toLowerCase()))
        .slice(0, 5);
      cuTraceExamples = eps.slice(0, 3).map(ep => ({
        label: `How ${ep.path.split('/').pop()} works`,
        question: `Trace how ${ep.path} (${ep.role || 'entrypoint'}) works end-to-end from entry to exit.`,
        path: ep.path,
      }));
      epEl.innerHTML = eps.map((ep, idx) => `
        <div class="cu-ov-row-card" data-ep-idx="${idx}" role="button" tabindex="0">
          <div class="cu-ov-row-main">
            <div class="cu-ov-card-path">${esc(ep.path)}</div>
            <div class="cu-ov-card-role">${esc(ep.role || 'Entrypoint')}</div>
          </div>
          <button type="button" class="cu-ov-trace-mini" data-ep-trace="${idx}" title="Trace execution flow from ${esc(ep.path)}">Trace</button>
        </div>
      `).join('');
      epEl.querySelectorAll('.cu-ov-row-card').forEach(card => {
        card.onclick = (e) => {
          const traceBtn = e.target.closest('[data-ep-trace]');
          const ep = eps[parseInt(card.dataset.epIdx, 10)];
          if (!ep) return;
          if (traceBtn) {
            e.stopPropagation();
            startUnderstandingQuestion(`Trace how ${ep.path} (${ep.role}) works end-to-end from entry to exit.`, { path: ep.path });
            return;
          }
          openCodePeek({ id: `ov-ep:${ep.path}`, file: ep.path, startLine: 0, endLine: 0, title: ep.path }, { mode: 'source' });
        };
      });
    }

    // 4. Core Subsystems (filter out non-code noise like .github, docs, dist, scripts)
    if (modEl) {
      const skipMod = new Set(['.github', 'docs', 'dist', 'scripts']);
      const mods = (Array.isArray(data.modules) ? data.modules : [])
        .filter(m => !skipMod.has((m.name || '').toLowerCase()) && !String(m.name || '').startsWith('.'))
        .slice(0, 6);
      modEl.innerHTML = mods.map((m, idx) => {
        const label = m.name === '(root)' ? 'Core Server & CLI' : m.name;
        const touched = m.touched > 0 ? `<span class="cu-ov-touched">${m.touched} changed</span>` : '';
        return `
          <div class="cu-ov-row-card" data-mod-idx="${idx}" role="button" tabindex="0">
            <div class="cu-ov-row-main">
              <div class="cu-ov-row-title-line">
                <span class="cu-ov-card-path">${esc(label)}</span>
                ${touched}
              </div>
              <div class="cu-ov-card-role">${esc(m.role || '')} · ${m.fileCount} files</div>
            </div>
            <button type="button" class="cu-ov-trace-mini" data-mod-trace="${idx}" title="Trace ${esc(label)}">Trace</button>
          </div>
        `;
      }).join('');
      modEl.querySelectorAll('.cu-ov-row-card').forEach(card => {
        card.onclick = (e) => {
          const m = mods[parseInt(card.dataset.modIdx, 10)];
          if (!m) return;
          if (e.target.closest('[data-mod-trace]')) {
            e.stopPropagation();
            startUnderstandingQuestion(`Explain how ${m.name === '(root)' ? 'the core server and CLI' : m.name} works end-to-end and how data moves through it.`, m.files?.[0]?.path ? { path: m.files[0].path } : null);
            return;
          }
          const firstFile = m.files?.[0]?.path;
          if (firstFile) openCodePeek({ id: `ov-f:${firstFile}`, file: firstFile, startLine: 0, endLine: 0, title: firstFile }, { mode: 'source' });
        };
      });
    }
  } catch {
    // Best-effort
  }
}

let blindCommitJobId = 0;

async function runBlindCommit(btn) {
  if (!btn) return;
  // Clicking while running cancels the active commit-message job
  if (blindCommitJobId) {
    const id = blindCommitJobId;
    blindCommitJobId = 0;
    try { await apiPost('/api/agent/cancel', { id }); } catch {}
    btn.disabled = false;
    btn.textContent = 'Blind Commit & Push';
    showToast('×', 'Cancelled Blind Commit & Push');
    return;
  }
  const reset = () => {
    blindCommitJobId = 0;
    btn.disabled = false;
    btn.textContent = 'Blind Commit & Push';
    btn.title = 'Stage all changes, generate a commit message with AI, commit, and push immediately';
  };
  btn.disabled = true;
  btn.textContent = 'Staging…';

  try {
    await apiPostJson('/api/git/stage', { path: '.' });
  } catch (e) {
    reset();
    showToast('!', 'Could not stage changes: ' + (e.message || ''));
    return;
  }

  btn.textContent = 'Writing message…';
  let job;
  try {
    job = await apiPostJson('/api/git/commit-message', {});
  } catch (e) {
    reset();
    showToast('!', 'Could not write commit message: ' + (e.message || ''));
    return;
  }

  blindCommitJobId = job.id;
  btn.disabled = false; // allow clicking to cancel while running
  btn.title = 'Click to cancel';

  const poll = async () => {
    if (blindCommitJobId !== job.id) return;
    try {
      const j = await api('/api/agent/job', { id: job.id });
      if (blindCommitJobId !== job.id) return;
      if (j.running) {
        const sec = Math.round((j.ms || 0) / 1000);
        btn.textContent = sec >= 2 ? `Writing (${sec}s) · Cancel` : 'Writing message…';
        setTimeout(poll, 500);
        return;
      }
      if (j.error) {
        reset();
        showToast('!', j.error);
        return;
      }
      const msg = String(j.stdout || j.log || '').trim().replace(/^```[^\n]*\n?|\n?```$/g, '').trim();
      if (!msg) {
        reset();
        showToast('!', 'Agent returned an empty commit message');
        return;
      }
      blindCommitJobId = 0;
      btn.disabled = true;
      btn.textContent = 'Committing…';
      await apiPostJson('/api/git/commit', { message: msg });
      const subject = msg.split('\n')[0].slice(0, 56);
      btn.textContent = 'Pushing…';
      try {
        await apiPostJson('/api/git/push', {});
        reset();
        showToast('✓', 'Committed & pushed: ' + subject);
      } catch (pushErr) {
        reset();
        showToast('!', 'Committed, but push failed: ' + (pushErr.message || ''));
      }
      triggerRefresh();
      loadSuggestions();
    } catch (e) {
      reset();
      showToast('!', 'Commit failed: ' + (e.message || ''));
    }
  };
  poll();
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
  cuHooks.onViewChange?.();

  try {
    const res = await apiPostJson('/api/understanding/walkthrough', {});
    const t = res?.thread;
    if (!t) throw new Error('No walkthrough thread returned');
    const id = t.id || t.ID;
    cuActive = { id, t, release: watchThread(id) };
    cuHooks.onViewChange?.();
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

  const hasRange = node.startLine > 0;
  const srcStart = hasRange ? node.startLine : 1;
  const srcEnd = hasRange ? Math.max(srcStart, node.endLine || srcStart + 18) : 120;
  const pad = hasRange ? 8 : 0;
  const fetchStart = Math.max(1, srcStart - pad);
  const fetchCount = Math.min(140, (srcEnd + pad) - fetchStart + 1);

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
      const active = hasRange && ln >= srcStart && ln <= srcEnd;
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
      openCodePeek({ id: `f:${f}`, file: f, startLine: 0, endLine: 0, title: f, preferDiff: true }, { mode: 'diff' });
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

export function showOverview() {
  showAskPrompt({ focus: false });
  loadSuggestions();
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

  setStatusBadge('', '');
  cuHooks.onViewChange?.();
  const cancelBtn = $('#cu-cancel-run');
  if (cancelBtn) cancelBtn.hidden = true;

  if (focus) {
    const input = $('#cu-ask-input');
    if (input) setTimeout(() => input.focus(), 20);
  }
}

function clearTraceNudge() {
  const nudge = $('#cu-trace-nudge');
  const bar = $('#cu-trace-bar');
  if (nudge) nudge.hidden = true;
  if (bar) bar.classList.remove('is-error');
}

function showTraceNudge() {
  const nudge = $('#cu-trace-nudge');
  const bar = $('#cu-trace-bar');
  const exEl = $('#cu-trace-examples');
  const input = $('#cu-ask-input');
  if (bar) bar.classList.add('is-error');
  if (nudge) nudge.hidden = false;
  if (exEl) {
    const items = cuTraceExamples.length ? cuTraceExamples : [
      { label: 'App startup flow', question: 'Trace how the application boots and initializes end-to-end.' },
      { label: 'Request lifecycle', question: 'Trace how an incoming request is routed, handled, and returned.' },
      { label: 'State & data flow', question: 'Trace how state updates propagate from backend to UI.' },
    ];
    exEl.innerHTML = items.map((ex, i) => `<button type="button" class="cu-trace-ex-btn" data-ex-idx="${i}">${esc(ex.label)}</button>`).join('');
    exEl.querySelectorAll('[data-ex-idx]').forEach(btn => {
      btn.onclick = () => {
        const ex = items[parseInt(btn.dataset.exIdx, 10)];
        if (!ex) return;
        clearTraceNudge();
        startUnderstandingQuestion(ex.question, ex.path ? { path: ex.path } : null);
      };
    });
  }
  if (input) input.focus();
}

async function submitAsk() {
  const input = $('#cu-ask-input');
  if (!input) return;
  const q = input.value.trim();
  if (!q) {
    showTraceNudge();
    return;
  }
  clearTraceNudge();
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
    cuHooks.onViewChange?.();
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

async function openUnderstandingThread(id) {
  if (!id) return;
  disconnectUnderstandingStream();
  cuLastGraphSig = '';

  try {
    const t = await api('/api/threads/get', { id });
    cuActive = { id, t, release: watchThread(id) };
    cuHooks.onViewChange?.();
    renderThreadRail();
    renderActiveThread(t);
  } catch (err) {
    showToast('!', 'Could not load thread: ' + (err.message || ''));
  }
}

async function deleteUnderstandingThread(id) {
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

  cuLastFollowupNodeId = nodeId || '';
  cuLastFollowupQuestion = msg;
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

    // Attach all prose follow-up turns after latestGraphIdx directly above each card's input box
    const byNode = new Map();
    let fallbackProse = '';
    for (let i = latestGraphIdx + 1; i < turns.length; i++) {
      const tr = turns[i];
      const rep = (tr.reply || tr.Reply || '').trim();
      const running = !!(tr.running || tr.Running);
      const pr = tr.prompt || tr.Prompt || '';
      const isProse = rep && !extractFlowGraph(rep);
      if (!isProse && !running) continue;
      const nid = (pr.match(/node `([^`]+)`/) || [])[1] || (i === turns.length - 1 ? cuLastFollowupNodeId : '');
      const qMatch = pr.match(/of the current flow:\n([\s\S]*?)\n\n/);
      const qText = qMatch ? qMatch[1].trim() : (i === turns.length - 1 && nid === cuLastFollowupNodeId ? cuLastFollowupQuestion : '');
      if (nid) {
        if (!byNode.has(nid)) byNode.set(nid, []);
        byNode.get(nid).push({ question: qText, html: isProse ? thrMd(rep) : '', loading: running && !isProse });
      } else if (isProse) {
        fallbackProse = rep;
      }
    }

    let anyUnattached = '';
    for (const [nid, entries] of byNode.entries()) {
      const attached = view ? view.setNodeFollowup(nid, entries) : false;
      if (!attached) {
        const lastWithHtml = [...entries].reverse().find(e => e.html);
        if (lastWithHtml) anyUnattached = lastWithHtml.html;
      }
    }

    if (proseEl) {
      if (fallbackProse) {
        const body = $('#cu-prose-body');
        if (body) body.innerHTML = thrMd(fallbackProse);
        proseEl.hidden = false;
      } else if (anyUnattached) {
        const body = $('#cu-prose-body');
        if (body) body.innerHTML = anyUnattached;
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
  const countLabel = total > 0 ? ` · ${total} ${total === 1 ? 'step' : 'steps'}` : '';

  // Keep the card + spinner mounted in place so CSS spin animation never resets on delta frames
  let card = tracingEl.querySelector('.cu-trace-card');
  if (!card) {
    tracingEl.innerHTML = `
      <div class="cu-trace-card">
        <div class="cu-trace-head">
          <span class="cu-spinner"></span>
          <span class="cu-trace-title"></span>
        </div>
        <div class="cu-trace-q"></div>
        <div class="cu-trace-body"></div>
      </div>
    `;
    card = tracingEl.querySelector('.cu-trace-card');
  }
  const titleEl = card.querySelector('.cu-trace-title');
  const nextTitle = `Tracing flow${countLabel}`;
  if (titleEl && titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle;

  const qEl = card.querySelector('.cu-trace-q');
  if (qEl && qEl.textContent !== (question || '')) qEl.textContent = question || '';

  const bodyEl = card.querySelector('.cu-trace-body');
  const sig = `${total}:${total > 0 ? all[total - 1] : ''}`;
  if (bodyEl && bodyEl.dataset.sig !== sig) {
    bodyEl.dataset.sig = sig;
    const maxShown = 10;
    const startIdx = Math.max(0, total - maxShown);
    const recent = all.slice(startIdx);
    bodyEl.innerHTML = recent.length
      ? `<ol class="cu-trace-tools" start="${startIdx + 1}">${recent.map((t, i) => `<li><span class="cu-trace-num">#${startIdx + i + 1}</span><span class="cu-trace-text" title="${esc(t)}">${esc(truncate(t, 110))}</span></li>`).join('')}</ol>`
      : '<p class="cu-trace-sub">Reading relevant files and tracing the execution flow…</p>';
    const listEl = bodyEl.querySelector('.cu-trace-tools');
    if (listEl) listEl.scrollTop = listEl.scrollHeight;
  }
}

function renderThreadRail() {
  const list = $('#cu-thread-list');
  if (!list) return;
  const items = cuThreads;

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
        deleteUnderstandingThread(del.dataset.cuDel);
        return;
      }
      openUnderstandingThread(el.dataset.cuThread);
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

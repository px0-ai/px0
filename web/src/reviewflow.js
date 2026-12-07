// web/src/reviewflow.js
import { $, $$, S, esc, api, apiPostJson, keyLabel } from './state.js';
import { openFile } from './tabs.js';
import { showToast } from './ui.js';
import { layout } from './renderer.js';
import { thrMd } from './thread.js';
import { onStream, setStreamTopic, watchThread } from './stream.js';
import { initReviewWalkthrough, loadReviewWalkthrough, setWalkthroughHooks, refreshOverviewAuditCards } from './reviewwalkthrough.js';
import { initCodeUnderstanding, loadCodeUnderstanding, disconnectUnderstandingStream, setUnderstandingHooks, queueUnderstandingTarget } from './understanding.js';
import { setUnderstandHandler } from './selbar.js';
import { queueAgentFix } from './agent.js';

let currentMode = 'code'; // 'code' | 'review' | 'understanding'
let auditDrawerOpen = false;
let currentLayout = (typeof localStorage !== 'undefined' && localStorage.getItem('px0-review-layout')) || 'vertical';
let lastKnownHeadSha = '';
let reviewConfig = {
  name: 'PR Review Workflow',
  stages: [
    {
      id: 'summary',
      title: 'What this PR does',
      question: 'What does this PR do and what problem does it solve?',
      prompt: 'Analyze this pull request\'s diff and description. Provide a concise explanation of what this PR accomplishes, what problem it solves, and list the key components and files changed. Cite file paths and line ranges where relevant.',
      passPreviousContext: false
    },
    {
      id: 'performance',
      title: 'Performance Impact',
      question: 'Are there any performance bottlenecks, lock contentions, or leaks?',
      prompt: 'Review the changes for performance implications: computational complexity, memory allocations, potential blocking I/O operations, database/network bottlenecks, or mutex/lock contention. Identify any hotspots with exact file:line references.',
      passPreviousContext: true
    },
    {
      id: 'architecture',
      title: 'Architecture & Quality',
      question: 'How does this impact design modularity, edge cases, and maintainability?',
      prompt: 'Evaluate the software architecture, design modularity, readability, maintainability, and error handling. Note any anti-patterns, edge cases that might fail silently, or breaking API changes.',
      passPreviousContext: true
    },
    {
      id: 'testing',
      title: 'Testing & Edge Cases',
      question: 'Are there missing tests or verification steps?',
      prompt: 'Check test coverage for the changes. Are new code paths, error states, and edge conditions tested? Suggest specific tests or verification checks if coverage is incomplete.',
      passPreviousContext: true
    }
  ]
};
let currentRun = null;
let activeStageIdx = 0;
let stageThread = null; // { id, t, release }: the stage thread shown, and its live feed
let lastJumpContext = null; // { path, line, stageTitle }

const statusIcons = {
  pending: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  running: '<svg class="spin" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="2" x2="12" y2="6"/><line x1="12" y1="18" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"/><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="6" y2="12"/><line x1="18" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"/><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"/></svg>',
  completed: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="9 12 11 14 15 10"/></svg>',
  failed: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  stopped: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><rect x="9" y="9" width="6" height="6"/></svg>'
};

// Safe property getters supporting both lower and upper case keys from Go JSON
function getDef(st) {
  return st?.def || st?.Def || st || {};
}
function getTitle(d) {
  return d?.title || d?.Title || '';
}
function getQuestion(d) {
  return d?.question || d?.Question || '';
}
function getPrompt(d) {
  return d?.prompt || d?.Prompt || '';
}
function getStatus(st) {
  return (st?.status || st?.Status || 'pending').toLowerCase();
}
function getThreadId(st) {
  return st?.threadId || st?.ThreadID || '';
}
function getStages(obj) {
  return obj?.stages || obj?.Stages || [];
}

function getWorkflowStages() {
  if (reviewConfig.stages && Array.isArray(reviewConfig.stages) && reviewConfig.stages.length > 0) {
    return reviewConfig.stages;
  }
  const wf = reviewConfig.workflows?.[0] || reviewConfig.Workflows?.[0];
  if (wf) {
    return getStages(wf);
  }
  return [];
}

function getWorkflowName() {
  return reviewConfig.name || reviewConfig.workflows?.[0]?.name || reviewConfig.Workflows?.[0]?.Name || 'PR Review Workflow';
}

export function getMode() {
  return currentMode;
}

export function getLayout() {
  return currentLayout;
}

export function setLayout(l) {
  currentLayout = l === 'horizontal' ? 'horizontal' : 'vertical';
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('px0-review-layout', currentLayout);
  }

  const reviewView = $('#review-view');
  if (reviewView) {
    reviewView.classList.remove('layout-vertical', 'layout-horizontal');
    reviewView.classList.add(`layout-${currentLayout}`);
  }

  const iconVert = $('#icon-layout-vert');
  const iconHoriz = $('#icon-layout-horiz');
  if (iconVert && iconHoriz) {
    iconVert.hidden = currentLayout === 'horizontal';
    iconHoriz.hidden = currentLayout !== 'horizontal';
  }
}

export function setMode(mode) {
  if (mode !== 'code' && mode !== 'review' && mode !== 'understanding') mode = 'code';
  if (mode === currentMode) return;
  currentMode = mode;

  const btnCode = $('#btn-mode-code');
  const btnReview = $('#btn-mode-review');
  const btnUnderstanding = $('#btn-mode-understanding');
  const reviewView = $('#review-view');
  const understandingView = $('#understanding-view');
  const editor = $('#editor');
  const returnPill = $('#review-return-pill');

  document.body.classList.toggle('in-review-mode', mode === 'review');
  document.body.classList.toggle('in-understanding-mode', mode === 'understanding');

  if (btnCode) btnCode.classList.toggle('active', mode === 'code');
  if (btnReview) btnReview.classList.toggle('active', mode === 'review');
  if (btnUnderstanding) btnUnderstanding.classList.toggle('active', mode === 'understanding');

  if (mode === 'review') {
    // Keep right sidebars closed when entering Review Mode
    document.body.classList.add('threads-hidden', 'right-hidden');
    $('#btn-top-threads')?.classList.remove('active');
    $('#btn-open-right')?.classList.remove('active');
    if (editor) editor.hidden = true;
    if (understandingView) understandingView.hidden = true;
    if (reviewView) reviewView.hidden = false;
    if (returnPill) returnPill.hidden = true;
    disconnectUnderstandingStream();
    setLayout(currentLayout);
    loadReviewWalkthrough(false);
    renderPipeline();
    renderActiveStage();
    loadWorkflowStatus();
    connectWorkflowStream();
  } else if (mode === 'understanding') {
    document.body.classList.add('threads-hidden', 'right-hidden');
    $('#btn-top-threads')?.classList.remove('active');
    $('#btn-open-right')?.classList.remove('active');
    if (editor) editor.hidden = true;
    if (reviewView) reviewView.hidden = true;
    if (understandingView) understandingView.hidden = false;
    if (returnPill) returnPill.hidden = true;
    disconnectWorkflowStream();
    loadCodeUnderstanding(false);
  } else {
    if (reviewView) reviewView.hidden = true;
    if (understandingView) understandingView.hidden = true;
    if (editor) editor.hidden = false;
    disconnectWorkflowStream();
    disconnectUnderstandingStream();
    layout();
    if (lastJumpContext && returnPill) {
      returnPill.hidden = false;
      const lbl = $('#review-return-label');
      if (lbl) lbl.textContent = `Jumped from: ${lastJumpContext.stageTitle || 'Review'}`;
    }
  }
}

export function hasReviewMode() {
  return !!(S.meta?.git && ((S.meta.gitChanges > 0) || (S.unpushedCount > 0) || S.meta?.pr));
}

export function updateReviewModeVisibility() {
  // Always keep the top mode switch visible so users can open Review (which
  // shows "Nothing to review" when clean) or Code Understanding anytime.
  const modeSwitch = $('#mode-switch');
  if (modeSwitch) modeSwitch.hidden = false;
  return hasReviewMode();
}

export function refreshReviewWorkspace() {
  if (currentMode === 'review') {
    loadReviewWalkthrough(false);
    loadWorkflowStatus();
  } else if (currentMode === 'understanding') {
    loadCodeUnderstanding(false);
  }
}

export function onGitStateChanged(data) {
  const newHead = data?.head || data?.headSha || data?.headCommit || '';
  if (newHead) lastKnownHeadSha = newHead;
  if (currentMode === 'review') {
    loadReviewWalkthrough(false);
    loadWorkflowStatus();
  } else if (currentRun) {
    loadWorkflowStatus();
  }
  if (currentMode === 'understanding') {
    loadCodeUnderstanding(false);
  }
}

export function isRunStale(run = currentRun) {
  if (!run) return false;
  if (run.stale || run.Stale) return true;
  const runHead = run.headSha || run.HeadSHA || '';
  const liveHead = run.currentHead || run.CurrentHead || lastKnownHeadSha || '';
  return !!(runHead && liveHead && runHead !== liveHead);
}

export function getStaleReason(run = currentRun) {
  if (!run) return '';
  if (run.staleReason || run.StaleReason) return run.staleReason || run.StaleReason;
  const runHead = run.headSha || run.HeadSHA || '';
  const liveHead = run.currentHead || run.CurrentHead || lastKnownHeadSha || '';
  if (runHead && liveHead && runHead !== liveHead) {
    return `Commit changed (${runHead.slice(0, 7)} → ${liveHead.slice(0, 7)}) since this analysis ran.`;
  }
  return 'Commit or working tree changed since this analysis ran.';
}

export function setAuditDrawer(open, stageIdx = null) {
  auditDrawerOpen = !!open;
  const drawer = $('#rv-drawer');
  const btn = $('#btn-rv-audit-drawer');
  if (drawer) drawer.hidden = !auditDrawerOpen;
  if (btn) {
    btn.classList.toggle('active', auditDrawerOpen);
    if (btn.setAttribute) btn.setAttribute('aria-expanded', String(auditDrawerOpen));
  }
  if (auditDrawerOpen && typeof stageIdx === 'number') {
    activeStageIdx = stageIdx;
    renderPipeline();
    renderActiveStage();
  }
}

export function isAuditDrawerOpen() {
  return auditDrawerOpen;
}

export function disconnectWorkflowStream() {
  setStreamTopic('review', false);
  releaseStageThread();
}

function followStageThread(st) {
  st.release = watchThread(st.id);
  st.live = true;
}

function releaseStageThread() {
  stageThread?.release();
  stageThread = null;
}

export function initReviewFlow() {
  setWalkthroughHooks({
    getAuditState: () => {
      const stagesList = getWorkflowStages();
      const runStages = currentRun ? getStages(currentRun) : null;
      const stages = (runStages && runStages.length === stagesList.length)
        ? runStages
        : stagesList.map(s => ({ def: s, status: 'pending' }));
      return {
        stages,
        run: currentRun,
        findings: currentRun?.findings || currentRun?.Findings || [],
        stale: isRunStale(currentRun),
        staleReason: getStaleReason(currentRun)
      };
    },
    dismissFinding: async (id, dismissed) => {
      try {
        const res = await apiPostJson('/api/review-workflow/finding/dismiss', { id, dismissed: !!dismissed });
        if (res.run) {
          currentRun = res.run;
          renderPipeline();
          refreshOverviewAuditCards();
        }
      } catch (err) {
        showToast('!', err.message || 'Failed to update finding');
      }
    },
    fixWithAI: ({ path, line, instruction, applyNow }) => {
      queueAgentFix({ path, l1: line || 1, l2: line || 1, instruction, applyNow: !!applyNow });
    },
    openAuditStage: (idx) => setAuditDrawer(true, idx),
    runAudit: () => runWorkflow(0),
    stopAudit: () => stopWorkflow(),
    jumpToCode: (path, line, stageTitle) => {
      lastJumpContext = { path, line, stageTitle: stageTitle || 'Review' };
      setMode('code');
      if (path) openFile(path, { line: line || 1 });
    },
    openUnderstanding: () => setMode('understanding'),
    onHeadSha: (sha) => {
      if (sha && sha !== lastKnownHeadSha) {
        lastKnownHeadSha = sha;
        renderPipeline();
      }
    },
    isInReviewMode: () => currentMode === 'review',
    toggleAuditDrawer: () => setAuditDrawer(!auditDrawerOpen),
    isAuditDrawerOpen: () => auditDrawerOpen,
    closeAuditDrawer: () => setAuditDrawer(false)
  });

  setUnderstandingHooks({
    jumpToCode: (path, line, label) => {
      lastJumpContext = { path, line, stageTitle: label || 'Code Understanding' };
      setMode('code');
      if (path) openFile(path, { line: line || 1 });
    },
    openReview: () => setMode('review')
  });

  setUnderstandHandler((info) => {
    if (!info?.path) return;
    queueUnderstandingTarget({
      path: info.path,
      mode: info.l1 && info.l2 ? 'selection' : 'file',
      startLine: info.l1 || 0,
      endLine: info.l2 || 0,
      force: false
    });
    if (currentMode === 'understanding') {
      loadCodeUnderstanding(false);
    } else {
      setMode('understanding');
    }
  });

  initReviewWalkthrough();
  initCodeUnderstanding();
  wireModeControls();
  wireAuditDrawerControls();
  wireLayoutControls();
  wirePipelineActions();
  wireComposeActions();
  wireHyperlinks();
  wireInlineStageEditor();
  wireAddStageModal();
  wireConfigDialog();
  wireWorkflowNameEditor();
  wireStreams();
  updateStagesCountBadge();
}

function wireAuditDrawerControls() {
  const btnToggle = $('#btn-rv-audit-drawer');
  const btnClose = $('#btn-rv-drawer-close');
  if (btnToggle) btnToggle.onclick = () => setAuditDrawer(!auditDrawerOpen);
  if (btnClose) btnClose.onclick = () => setAuditDrawer(false);
}

function wireModeControls() {
  const btnCode = $('#btn-mode-code');
  const btnReview = $('#btn-mode-review');
  const btnUnderstanding = $('#btn-mode-understanding');
  if (btnCode) btnCode.onclick = () => setMode('code');
  if (btnReview) btnReview.onclick = () => setMode('review');
  if (btnUnderstanding) btnUnderstanding.onclick = () => setMode('understanding');

  const returnBtn = $('#btn-return-to-review');
  if (returnBtn) {
    returnBtn.onclick = () => {
      const target = lastJumpContext?.stageTitle === 'Code Understanding' ? 'understanding' : 'review';
      setMode(target);
    };
  }
  const dismissBtn = $('#btn-dismiss-review-return');
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      lastJumpContext = null;
      const pill = $('#review-return-pill');
      if (pill) pill.hidden = true;
    };
  }

  // Keyboard shortcuts: Mod+Shift+V (Review), Mod+Shift+U (Code Understanding), Mod+Shift+C (Code)
  document.addEventListener('keydown', (e) => {
    const isEditable = (el) => {
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
    };
    if (isEditable(document.activeElement) || isEditable(e.target)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && (e.key === 'V' || e.key === 'v')) {
      e.preventDefault();
      setMode(currentMode === 'review' ? 'code' : 'review');
    } else if (mod && e.shiftKey && (e.key === 'U' || e.key === 'u')) {
      e.preventDefault();
      setMode(currentMode === 'understanding' ? 'code' : 'understanding');
    } else if (mod && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
      e.preventDefault();
      setMode('code');
    }
  });
}

function wireLayoutControls() {
  const btnToggle = $('#btn-toggle-review-layout');
  if (btnToggle) {
    btnToggle.onclick = () => {
      setLayout(currentLayout === 'vertical' ? 'horizontal' : 'vertical');
    };
  }
  setLayout(currentLayout);
}

function wireWorkflowNameEditor() {
  const nameEl = $('#review-workflow-name');
  if (!nameEl) return;
  nameEl.title = 'Click to edit workflow name';
  nameEl.onclick = () => {
    const currentName = getWorkflowName();
    const newName = prompt('Enter workflow name:', currentName);
    if (newName && newName.trim() && newName.trim() !== currentName) {
      reviewConfig.name = newName.trim();
      if (reviewConfig.workflows?.[0]) {
        reviewConfig.workflows[0].name = reviewConfig.name;
      }
      nameEl.textContent = reviewConfig.name;
      saveConfigToServer();
    }
  };
}

async function loadWorkflowStatus() {
  try {
    const data = await api('/api/review-workflow/status');
    if (data.config) {
      reviewConfig = data.config;
      // Ensure reviewConfig.stages is always populated
      if (!reviewConfig.stages || !Array.isArray(reviewConfig.stages) || reviewConfig.stages.length === 0) {
        reviewConfig.stages = getWorkflowStages();
      }
    }
    if (data.run) {
      currentRun = data.run;
      const runIdx = typeof currentRun.activeStage === 'number' ? currentRun.activeStage : currentRun.ActiveStage;
      if (typeof runIdx === 'number') {
        activeStageIdx = runIdx;
      }
    }
    renderPipeline();
    renderActiveStage();
    updateBackgroundStatusDot();
  } catch (err) {
    console.error('Failed to load review workflow status:', err);
  }
}

function connectWorkflowStream() {
  if (currentMode !== 'review') return;
  setStreamTopic('review', true);
}

// Workflow and stage-thread events arrive on the tab's shared event stream
// (stream.js); these handlers stay registered and the topics turn them on.
function wireStreams() {
  onStream('review:snapshot', (run) => {
    if (!run) return;
    currentRun = run;
    renderPipeline();
    renderActiveStage();
    updateBackgroundStatusDot();
  });

  const handleUpdate = (data) => {
    if (!data) return;
    if (data.stages || data.Stages) {
      currentRun = data;
    } else if (data.stage && currentRun) {
      const runStages = currentRun.stages || currentRun.Stages;
      if (runStages && runStages[data.stageIndex]) {
        runStages[data.stageIndex] = data.stage;
      }
      if (Array.isArray(data.findings)) {
        currentRun.findings = data.findings;
      }
      currentRun.activeStage = data.stageIndex;
    }
    renderPipeline();
    renderActiveStage();
    updateBackgroundStatusDot();
  };
  for (const name of ['run_started', 'stage_started', 'stage_updated', 'stage_completed', 'stage_failed', 'findings_updated', 'run_completed', 'run_stopped']) {
    onStream('review:' + name, handleUpdate);
  }

  // The stage transcript is patched from the events themselves: refetching
  // the whole thread per delta sent a request per streamed token.
  let paintRAF = 0;
  const paint = () => {
    if (paintRAF) return;
    paintRAF = requestAnimationFrame(() => {
      paintRAF = 0;
      if (stageThread?.t) renderThreadTranscript(stageThread.t);
    });
  };
  const turnOf = (d) => {
    const turns = stageThread?.t?.turns || stageThread?.t?.Turns || [];
    return turns.find(x => (x.id || x.ID) === d.turn);
  };
  onStream('thread:thread', ({ id, data }) => {
    if (stageThread?.id !== id) return;
    stageThread.t = data;
    paint();
  });
  onStream('thread:delta', ({ id, data: d }) => {
    if (stageThread?.id !== id) return;
    const turn = turnOf(d);
    if (!turn) return;
    turn.reply = (turn.reply || '') + d.text;
    paint();
  });
  onStream('thread:tool', ({ id, data: d }) => {
    if (stageThread?.id !== id) return;
    const turn = turnOf(d);
    if (!turn) return;
    (turn.tools = turn.tools || []).push(d.text);
    paint();
  });
}

function updateBackgroundStatusDot() {
  const dot = $('#review-badge-status');
  if (!dot) return;
  const status = currentRun?.status || currentRun?.Status;
  const isRunning = status === 'running';
  dot.hidden = !isRunning;
  if (isRunning) {
    dot.classList.add('pulse');
  } else {
    dot.classList.remove('pulse');
  }
}

function updateStagesCountBadge() {
  const badge = $('#review-stages-count-badge');
  if (badge) badge.textContent = String(getWorkflowStages().length);
}

function renderPipeline() {
  updateStagesCountBadge();
  const container = $('#review-stages-container');
  if (!container) return;

  const stagesList = getWorkflowStages();
  if (stagesList.length === 0) {
    container.innerHTML = '<div class="review-empty">No stages in review workflow</div>';
    return;
  }

  const nameEl = $('#review-workflow-name');
  if (nameEl) nameEl.textContent = getWorkflowName();

  const runStages = currentRun ? getStages(currentRun) : null;
  const items = (runStages && runStages.length === stagesList.length)
    ? runStages
    : stagesList.map(s => ({ def: s, status: 'pending' }));

  const stale = isRunStale(currentRun);
  const auditBtn = $('#btn-rv-audit-drawer');
  if (auditBtn) {
    auditBtn.classList.toggle('running', currentRun?.status === 'running');
    auditBtn.classList.toggle('stale', stale);
  }

  const staleBanner = $('#rv-stale-banner');
  const staleReasonEl = $('#rv-stale-reason');
  if (staleBanner) {
    staleBanner.hidden = !stale;
    if (stale && staleReasonEl) {
      staleReasonEl.textContent = getStaleReason(currentRun);
    }
  }

  container.innerHTML = '';
  items.forEach((st, idx) => {
    const def = getDef(st);
    const title = getTitle(def) || `Stage ${idx + 1}`;
    const status = getStatus(st);
    const isActive = idx === activeStageIdx;

    const card = document.createElement('div');
    card.className = `review-stage-card status-${status} ${isActive ? 'active' : ''}`;
    card.dataset.index = String(idx);

    const iconHtml = statusIcons[status] || statusIcons.pending;

    card.innerHTML = `
      <span class="review-stage-icon">${iconHtml}</span>
      <span class="review-stage-card-title">${esc(title)}</span>
    `;

    card.onclick = () => {
      activeStageIdx = idx;
      renderPipeline();
      renderActiveStage();
    };
    container.appendChild(card);
  });

  // Update Run / Stop buttons
  const isRunning = (currentRun?.status || currentRun?.Status) === 'running';
  const hasPreviousRun = !!currentRun && !isRunning;
  const btnRun = $('#btn-run-review-flow');
  const btnRunLabel = $('#btn-run-review-label');
  const btnStop = $('#btn-stop-review-flow');
  if (btnRun) {
    btnRun.hidden = isRunning;
    btnRun.disabled = false;
    btnRun.classList.toggle('stale-alive', stale);
    btnRun.title = stale
      ? 'Commit changed — click to rerun all AI audit stages'
      : (hasPreviousRun ? 'Rerun all AI audit stages' : 'Run all AI audit stages');
  }
  if (btnRunLabel) {
    btnRunLabel.textContent = (stale || hasPreviousRun) ? 'Rerun' : 'Run';
  }
  if (btnStop) btnStop.hidden = !isRunning;

  refreshOverviewAuditCards();
}

async function removeStage(idx) {
  const stages = getWorkflowStages();
  if (stages.length <= 1) {
    showToast('Workflow', 'Workflow must have at least one stage');
    return;
  }
  const def = stages[idx];
  const removedTitle = getTitle(def) || `Stage ${idx + 1}`;
  stages.splice(idx, 1);
  reviewConfig.stages = stages;
  if (reviewConfig.workflows?.[0]) {
    reviewConfig.workflows[0].stages = stages;
  }

  if (activeStageIdx >= stages.length) {
    activeStageIdx = Math.max(0, stages.length - 1);
  }
  try {
    await saveConfigToServer();
    showToast('Stage removed', removedTitle, 2000);
    renderPipeline();
    renderActiveStage();
  } catch (err) {
    showToast('!', err.message);
  }
}

async function saveConfigToServer() {
  const stages = getWorkflowStages();
  const payload = {
    name: getWorkflowName(),
    stages: stages,
    workflows: [
      {
        id: 'standard',
        name: getWorkflowName(),
        stages: stages
      }
    ],
    activeId: 'standard'
  };
  await apiPostJson('/api/review-workflow/config', payload);
}

function renderActiveStage() {
  const stages = getWorkflowStages();
  if (stages.length === 0) return;

  if (activeStageIdx >= stages.length) {
    activeStageIdx = 0;
  }

  const runStages = currentRun ? getStages(currentRun) : null;
  const currentStageState = runStages ? runStages[activeStageIdx] : null;
  const def = currentStageState ? getDef(currentStageState) : (stages[activeStageIdx] || {});

  const badge = $('#review-stage-badge');
  const title = $('#review-stage-title');
  const tag = $('#review-stage-status-tag');
  const question = $('#review-question-text');

  const titleText = getTitle(def) || `Stage ${activeStageIdx + 1}`;
  const questionText = getQuestion(def) || getPrompt(def) || '';

  if (badge) badge.textContent = `Stage ${activeStageIdx + 1} of ${stages.length}`;
  if (title) title.textContent = titleText;
  if (question) question.textContent = questionText;

  const status = currentStageState ? getStatus(currentStageState) : 'pending';
  if (tag) {
    tag.textContent = status;
    tag.className = `review-status-tag ${status}`;
  }

  // Hide inline editor when changing stages
  const inlineEditor = $('#review-stage-inline-editor');
  const questionBanner = $('#review-question-banner');
  if (inlineEditor) inlineEditor.hidden = true;
  if (questionBanner) questionBanner.hidden = false;

  const threadId = currentStageState ? getThreadId(currentStageState) : '';
  const msgsEl = $('#review-thread-msgs');
  if (!msgsEl) return;

  if (!threadId) {
    msgsEl.innerHTML = `
      <div class="review-thread-placeholder">
        <p>This stage has not been executed yet.</p>
        <button id="btn-start-single-stage" class="footer-btn">Run Stage ${activeStageIdx + 1} Now</button>
      </div>
    `;
    const startSingle = $('#btn-start-single-stage');
    if (startSingle) {
      startSingle.onclick = () => runWorkflow(activeStageIdx);
    }
    return;
  }

  loadAndStreamStageThread(threadId);
}

function openInlineStageEditor() {
  const inlineEditor = $('#review-stage-inline-editor');
  const questionBanner = $('#review-question-banner');
  if (!inlineEditor) return;

  const stages = getWorkflowStages();
  const def = stages[activeStageIdx] || {};

  const titleIn = $('#inline-edit-stage-title');
  const qIn = $('#inline-edit-stage-q');
  const promptIn = $('#inline-edit-stage-prompt');

  if (titleIn) titleIn.value = getTitle(def);
  if (qIn) qIn.value = getQuestion(def);
  if (promptIn) promptIn.value = getPrompt(def);

  inlineEditor.hidden = false;
  if (questionBanner) questionBanner.hidden = true;
  if (qIn) qIn.focus();
}

function wireInlineStageEditor() {
  const btnEditInline = $('#btn-edit-stage-inline');
  const btnQuickEditQ = $('#btn-quick-edit-q');
  const btnSave = $('#btn-save-stage-inline');
  const btnCancel = $('#btn-cancel-stage-inline');

  if (btnEditInline) btnEditInline.onclick = openInlineStageEditor;
  if (btnQuickEditQ) btnQuickEditQ.onclick = openInlineStageEditor;

  if (btnCancel) {
    btnCancel.onclick = () => {
      const inlineEditor = $('#review-stage-inline-editor');
      const questionBanner = $('#review-question-banner');
      if (inlineEditor) inlineEditor.hidden = true;
      if (questionBanner) questionBanner.hidden = false;
    };
  }

  if (btnSave) {
    btnSave.onclick = async () => {
      const stages = getWorkflowStages();
      const def = stages[activeStageIdx];
      if (!def) return;

      const titleIn = $('#inline-edit-stage-title');
      const qIn = $('#inline-edit-stage-q');
      const promptIn = $('#inline-edit-stage-prompt');

      const newTitle = (titleIn?.value || '').trim() || getTitle(def);
      const newQ = (qIn?.value || '').trim();
      const newPrompt = (promptIn?.value || '').trim();

      def.title = newTitle;
      def.Title = newTitle;
      def.question = newQ;
      def.Question = newQ;
      def.prompt = newPrompt;
      def.Prompt = newPrompt;

      const runStages = currentRun ? getStages(currentRun) : null;
      if (runStages && runStages[activeStageIdx]) {
        const st = runStages[activeStageIdx];
        const stDef = st.def || st.Def;
        if (stDef) {
          stDef.title = newTitle;
          stDef.Title = newTitle;
          stDef.question = newQ;
          stDef.Question = newQ;
          stDef.prompt = newPrompt;
          stDef.Prompt = newPrompt;
        } else {
          st.def = { ...def };
        }
      }

      try {
        await saveConfigToServer();
        showToast('Stage updated', newTitle, 2000);
        const inlineEditor = $('#review-stage-inline-editor');
        const questionBanner = $('#review-question-banner');
        if (inlineEditor) inlineEditor.hidden = true;
        if (questionBanner) questionBanner.hidden = false;
        renderPipeline();
        renderActiveStage();
      } catch (err) {
        showToast('!', err.message);
      }
    };
  }
}

async function loadAndStreamStageThread(threadId) {
  const msgsEl = $('#review-thread-msgs');
  if (!msgsEl) return;

  // Workflow updates re-render the active stage often; the same thread is
  // already followed, so just repaint what we have.
  if (stageThread?.id === threadId && stageThread.t) {
    if (currentMode === 'review' && !stageThread.live) followStageThread(stageThread);
    renderThreadTranscript(stageThread.t);
    return;
  }

  releaseStageThread();
  const cur = stageThread = { id: threadId, t: null, live: false, release: () => {} };
  // Follow the thread only while actively viewing it in review mode.
  if (currentMode === 'review') followStageThread(cur);

  try {
    const t = await api(`/api/threads/get?id=${encodeURIComponent(threadId)}`);
    if (stageThread !== cur) return;
    if (!cur.t) cur.t = t; // a stream snapshot may already have landed
    renderThreadTranscript(cur.t);
  } catch (err) {
    if (stageThread !== cur) return;
    msgsEl.innerHTML = `<div class="review-err">Failed to load stage thread: ${esc(err.message)}</div>`;
  }
}

function renderThreadTranscript(t) {
  const msgsEl = $('#review-thread-msgs');
  if (!msgsEl || !t) return;

  let html = '';
  const turns = t.turns || t.Turns || [];
  turns.forEach((turn, i) => {
    const prompt = turn.prompt || turn.Prompt || '';
    const reply = turn.reply || turn.Reply || '';
    const running = turn.running || turn.Running;
    const model = turn.model || turn.Model || '';
    const error = turn.error || turn.Error;
    const tools = turn.tools || turn.Tools || [];

    html += `
      <div class="thr-msg user">
        <div class="thr-role">${i === 0 ? 'Review Question' : 'Follow-up'}</div>
        <div class="thr-body">${thrMd(prompt)}</div>
      </div>
    `;

    if (tools.length > 0) {
      html += `
        <div class="thr-tools">
          <div class="thr-tools-title">Analysis Steps (${tools.length})</div>
          <div class="thr-tools-list">
            ${tools.map(tl => `<div class="thr-tool-item">• ${esc(tl)}</div>`).join('')}
          </div>
        </div>
      `;
    }

    if (reply || running) {
      html += `
        <div class="thr-msg assistant ${running ? 'running' : ''}">
          <div class="thr-role">Review Analysis ${model ? `(${esc(model)})` : ''}</div>
          <div class="thr-body">${reply ? thrMd(reply) : '<span class="thr-loading">Analyzing changes...</span>'}</div>
        </div>
      `;
    }

    if (error) {
      html += `<div class="thr-err">Error: ${esc(error)}</div>`;
    }
  });

  msgsEl.innerHTML = html;
  msgsEl.scrollTop = msgsEl.scrollHeight;
}

function wirePipelineActions() {
  const btnRun = $('#btn-run-review-flow');
  if (btnRun) btnRun.onclick = () => runWorkflow(0);

  const btnRerunStale = $('#btn-rerun-stale-audit');
  if (btnRerunStale) btnRerunStale.onclick = () => runWorkflow(0);

  const btnStop = $('#btn-stop-review-flow');
  if (btnStop) btnStop.onclick = stopWorkflow;

  const btnRerun = $('#btn-rerun-stage');
  if (btnRerun) btnRerun.onclick = () => runWorkflow(activeStageIdx);
}

function wireComposeActions() {
  const input = $('#review-compose-input');
  const sendBtn = $('#review-compose-send');

  const send = async () => {
    if (!input) return;
    const msg = input.value.trim();
    if (!msg) return;

    const runStages = currentRun ? getStages(currentRun) : null;
    const currentStageState = runStages ? runStages[activeStageIdx] : null;
    const threadId = currentStageState ? getThreadId(currentStageState) : '';
    if (!threadId) {
      showToast('Workflow', 'Run the stage first before asking follow-up questions.');
      return;
    }

    input.value = '';
    sendBtn.disabled = true;
    try {
      await apiPostJson('/api/threads/send', { id: threadId, message: msg });
    } catch (err) {
      showToast('!', err.message);
    } finally {
      sendBtn.disabled = false;
    }
  };

  if (sendBtn) sendBtn.onclick = send;
  if (input) {
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        send();
      }
    };
  }
}

async function runWorkflow(stageIndex = 0) {
  try {
    const res = await apiPostJson('/api/review-workflow/run', {
      workflowId: 'standard',
      stageIndex: stageIndex
    });
    if (res.run) {
      currentRun = res.run;
      activeStageIdx = stageIndex;
      if (currentMode === 'review') {
        connectWorkflowStream();
      }
      renderPipeline();
      renderActiveStage();
      updateBackgroundStatusDot();
    }
  } catch (err) {
    showToast('!', 'Failed to start review workflow: ' + err.message);
  }
}

async function stopWorkflow() {
  try {
    const res = await apiPostJson('/api/review-workflow/stop', {});
    if (res.run) {
      currentRun = res.run;
      renderPipeline();
      renderActiveStage();
      updateBackgroundStatusDot();
    }
  } catch (err) {
    showToast('!', err.message);
  }
}

function wireHyperlinks() {
  document.addEventListener('click', (e) => {
    const link = e.target?.closest?.('a.thr-link, .review-code-ref');
    if (!link || !link.dataset.path) return;
    if (!link.closest('#review-view')) return;

    e.preventDefault();
    const path = link.dataset.path;
    const line = parseInt(link.dataset.line, 10) || 1;

    const stages = getWorkflowStages();
    const def = stages[activeStageIdx];
    const stageTitle = def ? getTitle(def) : 'Review';
    lastJumpContext = { path, line, stageTitle };

    setMode('code');
    openFile(path, { line });

    const pill = $('#review-return-pill');
    if (pill) {
      pill.hidden = false;
      const lbl = $('#review-return-label');
      if (lbl) lbl.textContent = `Jumped from: ${stageTitle}`;
    }
  });
}

function wireAddStageModal() {
  const modal = $('#review-add-stage-modal');
  const addBtn = $('#btn-add-review-stage');
  const closeBtn = $('#add-stage-close');
  const cancelBtn = $('#add-stage-cancel');
  const submitBtn = $('#add-stage-submit');

  const titleIn = $('#add-stage-title-input');
  const qIn = $('#add-stage-q-input');
  const promptIn = $('#add-stage-prompt-input');

  const openAddModal = () => {
    if (!modal) return;
    if (titleIn) titleIn.value = '';
    if (qIn) qIn.value = '';
    if (promptIn) promptIn.value = '';
    modal.hidden = false;
    if (titleIn) titleIn.focus();
  };

  const closeAddModal = () => {
    if (modal) modal.hidden = true;
  };

  if (addBtn) addBtn.onclick = openAddModal;
  if (closeBtn) closeBtn.onclick = closeAddModal;
  if (cancelBtn) cancelBtn.onclick = closeAddModal;

  if (submitBtn) {
    submitBtn.onclick = async () => {
      const title = (titleIn?.value || '').trim();
      const q = (qIn?.value || '').trim();
      const prompt = (promptIn?.value || '').trim();

      if (!title) {
        showToast('Add Stage', 'Please provide a stage title');
        return;
      }

      const stages = getWorkflowStages();
      const newStage = {
        id: `stage-${Date.now()}`,
        title: title,
        question: q || title,
        prompt: prompt || (q ? `Analyze the PR changes specifically for: ${q}. Highlight affected lines.` : `Review the PR for ${title}.`),
        passPreviousContext: true
      };

      stages.push(newStage);
      reviewConfig.stages = stages;
      if (reviewConfig.workflows?.[0]) {
        reviewConfig.workflows[0].stages = stages;
      }
      activeStageIdx = stages.length - 1;

      try {
        await saveConfigToServer();
        showToast('Stage added', title, 2000);
        closeAddModal();
        renderPipeline();
        renderActiveStage();
      } catch (err) {
        showToast('!', err.message);
      }
    };
  }
}

function wireConfigDialog() {
  const btnSettings = $('#btn-review-settings');
  const dialog = $('#review-config-dialog');
  const closeBtn = $('#review-config-close');
  const nameIn = $('#review-config-wf-name');
  const stagesEl = $('#review-config-stages');
  const saveBtn = $('#review-config-save');

  let draftStages = [];

  const renderDraftStages = () => {
    if (!stagesEl) return;
    stagesEl.innerHTML = '';
    draftStages.forEach((st, idx) => {
      const row = document.createElement('div');
      row.className = 'review-config-stage-row';
      row.dataset.index = String(idx);

      row.innerHTML = `
        <div class="review-config-stage-head">
          <span class="review-config-stage-num">Stage ${idx + 1}</span>
          <button type="button" class="mini review-config-del" title="Remove stage" aria-label="Remove stage">&times;</button>
        </div>
        <div class="review-config-field">
          <label>Title</label>
          <input type="text" class="cfg-stage-title" value="${esc(getTitle(st))}" placeholder="Stage title">
        </div>
        <div class="review-config-field">
          <label>Question</label>
          <input type="text" class="cfg-stage-q" value="${esc(getQuestion(st))}" placeholder="Review question">
        </div>
        <div class="review-config-field">
          <label>Prompt</label>
          <textarea rows="2" class="cfg-stage-prompt" placeholder="Detailed instructions for the AI reviewer...">${esc(getPrompt(st))}</textarea>
        </div>
      `;

      const titleField = row.querySelector('.cfg-stage-title');
      const qField = row.querySelector('.cfg-stage-q');
      const promptField = row.querySelector('.cfg-stage-prompt');
      if (titleField) titleField.oninput = () => { st.title = titleField.value; st.Title = titleField.value; };
      if (qField) qField.oninput = () => { st.question = qField.value; st.Question = qField.value; };
      if (promptField) promptField.oninput = () => { st.prompt = promptField.value; st.Prompt = promptField.value; };

      const delBtn = row.querySelector('.review-config-del');
      if (delBtn) {
        delBtn.onclick = () => {
          if (draftStages.length <= 1) {
            showToast('Workflow', 'Workflow must have at least one stage');
            return;
          }
          draftStages.splice(idx, 1);
          renderDraftStages();
        };
      }

      stagesEl.appendChild(row);
    });
  };

  const openConfigDialog = () => {
    if (!dialog) return;
    if (nameIn) nameIn.value = getWorkflowName();
    draftStages = getWorkflowStages().map(s => ({
      ...s,
      id: s.id || s.ID || `stage-${Date.now()}`,
      title: getTitle(s),
      question: getQuestion(s),
      prompt: getPrompt(s),
      passPreviousContext: s.passPreviousContext ?? s.PassPreviousContext ?? true
    }));
    renderDraftStages();
    dialog.hidden = false;
    if (nameIn) nameIn.focus();
  };

  const closeConfigDialog = () => {
    if (dialog) dialog.hidden = true;
  };

  if (btnSettings) btnSettings.onclick = openConfigDialog;
  if (closeBtn) closeBtn.onclick = closeConfigDialog;
  if (dialog) {
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) closeConfigDialog();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dialog && !dialog.hidden) {
      e.preventDefault();
      closeConfigDialog();
    }
  });

  if (saveBtn) {
    saveBtn.onclick = async () => {
      if (draftStages.length === 0) {
        showToast('Workflow', 'Workflow must have at least one stage');
        return;
      }

      // Read latest values from DOM in case oninput wasn't fired
      const rows = stagesEl ? $$('.review-config-stage-row', stagesEl) : [];
      const updatedStages = draftStages.map((st, idx) => {
        const row = rows[idx];
        const titleVal = (row?.querySelector('.cfg-stage-title')?.value ?? getTitle(st)).trim() || `Stage ${idx + 1}`;
        const qVal = (row?.querySelector('.cfg-stage-q')?.value ?? getQuestion(st)).trim();
        const promptVal = (row?.querySelector('.cfg-stage-prompt')?.value ?? getPrompt(st)).trim();
        return {
          ...st,
          title: titleVal,
          Title: titleVal,
          question: qVal,
          Question: qVal,
          prompt: promptVal,
          Prompt: promptVal
        };
      });

      const newName = (nameIn?.value || '').trim() || getWorkflowName();
      reviewConfig.name = newName;
      reviewConfig.stages = updatedStages;
      if (reviewConfig.workflows?.[0]) {
        reviewConfig.workflows[0].name = newName;
        reviewConfig.workflows[0].stages = updatedStages;
      }

      const runStages = currentRun ? getStages(currentRun) : null;
      if (runStages && runStages.length === updatedStages.length) {
        updatedStages.forEach((def, idx) => {
          const st = runStages[idx];
          if (st) st.def = { ...def };
        });
      }

      if (activeStageIdx >= updatedStages.length) {
        activeStageIdx = Math.max(0, updatedStages.length - 1);
      }

      try {
        await saveConfigToServer();
        showToast('Workflow saved', newName, 2000);
        closeConfigDialog();
        renderPipeline();
        renderActiveStage();
      } catch (err) {
        showToast('!', err.message);
      }
    };
  }
}

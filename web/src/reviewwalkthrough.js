// web/src/reviewwalkthrough.js
import { $, $$, S, esc, api, apiPostJson } from './state.js';
import { showToast } from './ui.js';
import { refreshPRMeta } from './pr.js';

let walkthroughData = null;
let activeLens = 'guided'; // 'guided' | 'risk' | 'files'
let diffMode = (typeof localStorage !== 'undefined' && localStorage.getItem('px0-rv-diff-mode')) || 'unified';
let activeView = 'overview'; // 'overview' | 'chapter:<id>' | 'file:<path>' | 'housekeeping'
let reviewedFiles = new Set();
let expandedReviewed = new Set();
let housekeepingOpen = false;
let focusedFileIdx = 0;

// Inline PR comments state (both posted forge review comments and local drafts)
let prDraftComments = [];
let prReviewComments = [];
let activeComposer = null; // { path, line, side } | null
let activeReplyTo = null;  // commentId | null

// Callbacks injected by reviewflow.js to avoid circular imports
let hooks = {
  getAuditState: () => ({ stages: [], run: null, stale: false, staleReason: '' }),
  openAuditStage: () => {},
  runAudit: () => {},
  stopAudit: () => {},
  jumpToCode: () => {},
  openUnderstanding: () => {},
  onHeadSha: () => {},
  isInReviewMode: () => false,
  toggleAuditDrawer: () => {},
  isAuditDrawerOpen: () => false,
  closeAuditDrawer: () => {}
};

export function setWalkthroughHooks(h) {
  hooks = { ...hooks, ...h };
}

// Backward-compatible exports used by older callers/tests
export function getWalkthroughSubTab() { return 'walkthrough'; }
export function setWalkthroughSubTab() {
  if (!walkthroughData) loadReviewWalkthrough();
}

// ---------- Pure classification & Story Map helpers (exported for tests) ----------

const HOUSEKEEPING_NAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'go.sum',
  'cargo.lock', 'poetry.lock', 'composer.lock', 'gemfile.lock', 'bun.lockb', 'bun.lock'
]);

export function isHousekeepingFile(path) {
  if (!path) return false;
  const lower = path.toLowerCase();
  const base = lower.split('/').pop() || lower;
  if (HOUSEKEEPING_NAMES.has(base)) return true;
  if (lower.endsWith('.min.js') || lower.endsWith('.min.css') || lower.endsWith('.map')) return true;
  if (lower.endsWith('.pb.go') || lower.endsWith('_gen.go') || lower.endsWith('.generated.ts')) return true;
  if (lower.endsWith('.snap') || lower.includes('/vendor/') || lower.startsWith('vendor/')) return true;
  if (lower === 'web/app.js' || lower === 'web/workbench.js') return true;
  return false;
}

export function classifyFileRole(path) {
  const lower = (path || '').toLowerCase();
  const base = lower.split('/').pop() || lower;

  if (
    base.includes('_test.') || base.includes('.test.') || base.includes('.spec.') ||
    lower.startsWith('test/') || lower.startsWith('tests/') || lower.includes('/__tests__/')
  ) {
    return 'tests';
  }
  if (
    lower.endsWith('.sql') || lower.endsWith('.proto') || lower.endsWith('.graphql') ||
    lower.includes('schema') || lower.includes('migration') || lower.includes('model') ||
    base === 'types.ts' || base === 'types.go' || base === 'state.js'
  ) {
    return 'types';
  }
  if (
    lower.endsWith('.html') || lower.endsWith('.css') || lower.endsWith('.scss') ||
    lower.endsWith('.jsx') || lower.endsWith('.tsx') || lower.endsWith('.vue') ||
    lower.endsWith('.svelte') || lower.startsWith('web/')
  ) {
    return 'ui';
  }
  if (
    lower.endsWith('.md') || lower.endsWith('.json') || lower.endsWith('.yaml') ||
    lower.endsWith('.yml') || lower.endsWith('.toml') || base === 'makefile' ||
    base === 'dockerfile' || lower.startsWith('.github/') || lower.startsWith('docs/')
  ) {
    return 'config';
  }
  return 'core';
}

export function computeFileRisk(file) {
  const und = file?.understanding || {};
  const edge = und.edgeCases || [];
  const guards = und.fastReturns || [];
  const totalLines = (file?.additions || 0) + (file?.deletions || 0);

  let score = 0;
  const tags = [];

  const hasAuth = guards.some(g => g.kind === 'auth');
  const hasPanic = edge.some(e => e.kind === 'panic');
  const hasTimeout = edge.some(e => e.kind === 'timeout');

  if (hasAuth) { score += 5; tags.push({ label: 'Auth', level: 'high' }); }
  if (hasPanic) { score += 4; tags.push({ label: 'Panic', level: 'high' }); }
  if (hasTimeout) { score += 3; tags.push({ label: 'Timeout', level: 'med' }); }
  if (edge.length > 0) { score += Math.min(4, edge.length); }
  if (guards.length > 0) { score += Math.min(3, guards.length); }
  if (totalLines >= 150) { score += 2; tags.push({ label: 'Large diff', level: 'med' }); }

  const level = score >= 6 ? 'high' : score >= 3 ? 'med' : 'low';
  return { score, level, tags };
}

const ROLE_META = {
  types:  { title: 'Types, Schema & State',    order: 1 },
  core:   { title: 'Core Logic & Backend',     order: 2 },
  ui:     { title: 'UI & Presentation',        order: 3 },
  tests:  { title: 'Tests & Verification',     order: 4 },
  config: { title: 'Docs & Configuration',     order: 5 }
};

export function buildStoryChapters(files) {
  const mainFiles = [];
  const housekeeping = [];
  for (const f of (files || [])) {
    if (isHousekeepingFile(f.path)) housekeeping.push(f);
    else mainFiles.push(f);
  }

  const buckets = new Map();
  for (const f of mainFiles) {
    const role = classifyFileRole(f.path);
    if (!buckets.has(role)) buckets.set(role, []);
    buckets.get(role).push(f);
  }

  const chapters = [];
  const sortedRoles = [...buckets.keys()].sort((a, b) => (ROLE_META[a]?.order || 99) - (ROLE_META[b]?.order || 99));
  for (const role of sortedRoles) {
    const list = buckets.get(role);
    const additions = list.reduce((s, f) => s + (f.additions || 0), 0);
    const deletions = list.reduce((s, f) => s + (f.deletions || 0), 0);
    const symNames = [];
    for (const f of list) {
      for (const sym of (f.symbols || [])) {
        if (symNames.length < 4 && !symNames.includes(sym.name)) {
          symNames.push(sym.name);
        }
      }
    }
    const maxRisk = list.reduce((best, f) => {
      const r = computeFileRisk(f);
      return r.score > best.score ? r : best;
    }, { score: 0, level: 'low' });

    let brief = `${list.length} file${list.length === 1 ? '' : 's'} (+${additions} -${deletions})`;
    if (symNames.length > 0) {
      brief += ` · Touches ${symNames.join(', ')}`;
    }

    chapters.push({
      id: role,
      title: ROLE_META[role]?.title || role,
      files: list,
      additions,
      deletions,
      riskLevel: maxRisk.level,
      brief
    });
  }

  return { chapters, housekeeping };
}

// ---------- Persistence for reviewed files ----------

function reviewedStorageKey() {
  const prNum = S.meta?.pr?.number;
  const scope = prNum ? `pr-${prNum}` : `${walkthroughData?.baseRef || 'base'}..${walkthroughData?.headRef || 'head'}`;
  return `px0-rv-reviewed:${S.meta?.name || 'repo'}:${scope}`;
}

function loadReviewedState() {
  reviewedFiles = new Set();
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(reviewedStorageKey());
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) arr.forEach(p => reviewedFiles.add(p));
    }
  } catch {}
}

function saveReviewedState() {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(reviewedStorageKey(), JSON.stringify([...reviewedFiles]));
  } catch {}
}

export function toggleFileReviewed(path, advanceFocus = false) {
  if (!path) return;
  if (reviewedFiles.has(path)) {
    reviewedFiles.delete(path);
    expandedReviewed.delete(path);
  } else {
    reviewedFiles.add(path);
    expandedReviewed.delete(path);
  }
  saveReviewedState();
  updateHeaderStats();
  renderRail();
  renderCanvas();

  if (advanceFocus) {
    const files = getVisibleFiles();
    const nextIdx = files.findIndex((f, i) => i > focusedFileIdx && !reviewedFiles.has(f.path));
    if (nextIdx >= 0) {
      focusedFileIdx = nextIdx;
      focusFileCard(focusedFileIdx);
    }
  }
}

// ---------- PR Inline Comments ----------

async function loadPRCommentsForReview() {
  if (!S.meta?.pr && !walkthroughData?.prMode) {
    prDraftComments = [];
    prReviewComments = [];
    return;
  }
  try {
    const [draftsRes, existingRes] = await Promise.all([
      api('/api/pr/comments').catch(() => ({ comments: [] })),
      api('/api/pr/existing-comments').catch(() => ({ review: [], issue: [] }))
    ]);
    prDraftComments = draftsRes?.comments || [];
    prReviewComments = existingRes?.review || [];
  } catch {
    prDraftComments = [];
    prReviewComments = [];
  }
}

function getLineComments(path, line, side) {
  if (!line || line <= 0) return { existing: [], drafts: [] };
  const s = side || 'RIGHT';
  const existing = prReviewComments.filter(c => c.path === path && c.line === line && (c.side || 'RIGHT') === s);
  const drafts = prDraftComments.filter(c => c.path === path && c.line === line && (c.side || 'RIGHT') === s);
  return { existing, drafts };
}

function countFileComments(path) {
  return prReviewComments.filter(c => c.path === path).length +
         prDraftComments.filter(c => c.path === path).length;
}

// ---------- Lifecycle & Wiring ----------

export function initReviewWalkthrough() {
  const btnRefresh = $('#btn-refresh-walkthrough');
  if (btnRefresh) btnRefresh.onclick = () => loadReviewWalkthrough(true);

  $$('.rv-lens-btn').forEach(btn => {
    btn.onclick = () => setLens(btn.dataset.lens || 'guided');
  });

  $$('.rv-diff-btn').forEach(btn => {
    btn.onclick = () => setDiffMode(btn.dataset.diffMode || 'unified');
  });

  const narrowNav = $('#rv-narrow-nav');
  if (narrowNav) {
    narrowNav.onchange = () => {
      activeView = narrowNav.value || 'overview';
      focusedFileIdx = 0;
      renderRail();
      renderCanvas();
    };
  }

  syncDiffModeButtons();
  wireKeyboardShortcuts();
}

function setLens(lens) {
  if (!['guided', 'risk', 'files'].includes(lens)) return;
  activeLens = lens;
  $$('.rv-lens-btn').forEach(b => b.classList.toggle('active', b.dataset.lens === lens));

  if (lens !== 'guided' && activeView.startsWith('chapter:')) {
    const files = getSortedFilesForLens();
    activeView = files.length > 0 ? `file:${files[0].path}` : 'overview';
  }
  focusedFileIdx = 0;
  renderRail();
  renderCanvas();
}

function setDiffMode(mode) {
  diffMode = mode === 'split' ? 'split' : 'unified';
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('px0-rv-diff-mode', diffMode);
  }
  syncDiffModeButtons();
  renderCanvas();
}

function syncDiffModeButtons() {
  $$('.rv-diff-btn').forEach(b => b.classList.toggle('active', b.dataset.diffMode === diffMode));
}

export async function loadReviewWalkthrough(showFeedback = false) {
  const canvasInner = $('#rv-canvas-inner');
  if (showFeedback && showToast) {
    showToast('Review', 'Refreshing diff & comments...', 1500);
  }
  if (canvasInner && (!walkthroughData || showFeedback)) {
    canvasInner.innerHTML = '<div class="review-empty-state"><div class="review-spinner"></div><p>Loading diff...</p></div>';
  }

  try {
    const data = await api('/api/review/walkthrough');
    walkthroughData = data;
    if (data.headSha && hooks.onHeadSha) hooks.onHeadSha(data.headSha);
    loadReviewedState();
    await loadPRCommentsForReview();

    const totalLines = (data.totalAdditions || 0) + (data.totalDeletions || 0);
    const isTiny = (data.files?.length || 0) === 1 && totalLines <= 40;
    const bodyEl = $('#rv-body');
    if (bodyEl) bodyEl.classList.toggle('tiny-diff', isTiny);

    if (isTiny && data.files?.[0]) {
      activeView = `file:${data.files[0].path}`;
    } else if (!activeView || (activeView !== 'overview' && !viewStillExists(activeView))) {
      activeView = 'overview';
    }

    updateHeaderStats();
    renderRail();
    renderCanvas();

    if (showFeedback && showToast) {
      showToast('Review', `Updated: ${data.totalFiles || 0} files.`, 1800);
    }
  } catch (err) {
    if (typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || process.env?.BUN_TEST)) {
      return;
    }
    if (canvasInner) {
      canvasInner.innerHTML = `<div class="review-empty-state"><h3>Could not load review</h3><p class="review-err-text">${esc(err.message || String(err))}</p></div>`;
    }
  }
}

export function refreshOverviewAuditCards() {
  if (activeView === 'overview' && walkthroughData) {
    renderCanvas();
  }
}

function viewStillExists(view) {
  if (!walkthroughData?.files) return false;
  if (view === 'overview') return true;
  if (view === 'housekeeping') return buildStoryChapters(walkthroughData.files).housekeeping.length > 0;
  if (view.startsWith('chapter:')) {
    const id = view.slice('chapter:'.length);
    return buildStoryChapters(walkthroughData.files).chapters.some(c => c.id === id);
  }
  if (view.startsWith('file:')) {
    const p = view.slice('file:'.length);
    return walkthroughData.files.some(f => f.path === p);
  }
  return false;
}

// ---------- Header & Story Map Rail ----------

function updateHeaderStats() {
  if (!walkthroughData) return;
  const files = walkthroughData.files || [];
  const total = files.length;
  const done = files.filter(f => reviewedFiles.has(f.path)).length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  const scopePill = $('#rv-scope-pill');
  if (scopePill) {
    if (S.meta?.pr?.number) {
      scopePill.textContent = `PR #${S.meta.pr.number}`;
      scopePill.title = S.meta.pr.title || `Pull Request #${S.meta.pr.number}`;
    } else {
      const b = (walkthroughData.baseRef || 'HEAD').slice(0, 12);
      const h = (walkthroughData.headRef || 'working-tree').slice(0, 12);
      scopePill.textContent = `${b} → ${h}`;
    }
  }

  const statsEl = $('#rv-stats');
  if (statsEl) {
    statsEl.innerHTML = `${total} file${total === 1 ? '' : 's'} · <span class="rv-add">+${walkthroughData.totalAdditions || 0}</span> <span class="rv-del">-${walkthroughData.totalDeletions || 0}</span>`;
  }

  const fillEl = $('#rv-progress-fill');
  const labelEl = $('#rv-progress-label');
  if (fillEl) fillEl.style.width = `${pct}%`;
  if (labelEl) labelEl.textContent = `${done} / ${total} reviewed`;
}

function getSortedFilesForLens() {
  const files = walkthroughData?.files || [];
  if (activeLens === 'risk') {
    return [...files].sort((a, b) => computeFileRisk(b).score - computeFileRisk(a).score);
  }
  return files;
}

function renderRail() {
  const railEl = $('#rv-rail-content');
  const narrowNav = $('#rv-narrow-nav');
  if (!railEl || !walkthroughData) return;

  const files = walkthroughData.files || [];
  if (files.length === 0) {
    railEl.innerHTML = '<div class="rv-empty-rail" style="padding:12px;color:var(--faint);font-size:12px;">No changed files.</div>';
    if (narrowNav) narrowNav.innerHTML = '';
    return;
  }

  const { chapters, housekeeping } = buildStoryChapters(files);
  const narrowOpts = [`<option value="overview"${activeView === 'overview' ? ' selected' : ''}>Overview & What Changed</option>`];

  let html = `
    <div class="rv-rail-section">
      <div class="rv-rail-heading"><span>Overview</span></div>
      <button type="button" class="rv-rail-item${activeView === 'overview' ? ' active' : ''}" data-view="overview">
        <span class="rv-rail-icon">●</span>
        <span class="rv-rail-label">Summary &amp; Symbols</span>
      </button>
    </div>
  `;

  if (activeLens === 'guided') {
    html += `<div class="rv-rail-section"><div class="rv-rail-heading"><span>Story Chapters</span><span>${chapters.length}</span></div>`;
    chapters.forEach((ch, idx) => {
      const viewId = `chapter:${ch.id}`;
      const allReviewed = ch.files.every(f => reviewedFiles.has(f.path));
      const revCount = ch.files.filter(f => reviewedFiles.has(f.path)).length;
      const riskDot = ch.riskLevel === 'high'
        ? '<span class="rv-risk-dot high" title="High risk signals"></span>'
        : '';
      html += `
        <button type="button" class="rv-rail-item${activeView === viewId ? ' active' : ''}${allReviewed ? ' reviewed' : ''}" data-view="${esc(viewId)}">
          <span class="rv-rail-icon">${allReviewed ? '✓' : (idx + 1)}</span>
          <span class="rv-rail-label">${esc(ch.title)}</span>
          <span class="rv-rail-meta">${riskDot}<span>${revCount}/${ch.files.length}</span></span>
        </button>
      `;
      narrowOpts.push(`<option value="${esc(viewId)}"${activeView === viewId ? ' selected' : ''}>${idx + 1}. ${esc(ch.title)} (${ch.files.length})</option>`);
    });
    html += `</div>`;

    if (housekeeping.length > 0) {
      const allHkReviewed = housekeeping.every(f => reviewedFiles.has(f.path));
      html += `
        <div class="rv-rail-section">
          <button type="button" class="rv-housekeeping-toggle" id="rv-hk-toggle" aria-expanded="${housekeepingOpen}">
            <span>Housekeeping (${housekeeping.length})</span>
            <span>${housekeepingOpen ? '▾' : '▸'}</span>
          </button>
          <div class="rv-housekeeping-list" ${housekeepingOpen ? '' : 'hidden'}>
            <button type="button" class="rv-rail-item${activeView === 'housekeeping' ? ' active' : ''}${allHkReviewed ? ' reviewed' : ''}" data-view="housekeeping">
              <span class="rv-rail-icon">${allHkReviewed ? '✓' : '◦'}</span>
              <span class="rv-rail-label">Lockfiles &amp; Generated</span>
              <span class="rv-rail-meta">${housekeeping.length}</span>
            </button>
          </div>
        </div>
      `;
      narrowOpts.push(`<option value="housekeeping"${activeView === 'housekeeping' ? ' selected' : ''}>Housekeeping (${housekeeping.length})</option>`);
    }
  } else {
    const sorted = getSortedFilesForLens();
    const heading = activeLens === 'risk' ? 'By Risk & Size' : 'All Changed Files';
    html += `<div class="rv-rail-section"><div class="rv-rail-heading"><span>${heading}</span><span>${sorted.length}</span></div>`;
    for (const f of sorted) {
      const viewId = `file:${f.path}`;
      const isRev = reviewedFiles.has(f.path);
      const cCount = countFileComments(f.path);
      const shortName = f.path.split('/').pop() || f.path;
      html += `
        <button type="button" class="rv-rail-item${activeView === viewId ? ' active' : ''}${isRev ? ' reviewed' : ''}" data-view="${esc(viewId)}" title="${esc(f.path)}">
          <span class="rv-rail-icon">${isRev ? '✓' : '○'}</span>
          <span class="rv-rail-label">${esc(shortName)}</span>
          <span class="rv-rail-meta">${cCount > 0 ? `<span>💬${cCount}</span>` : ''}<span>+${f.additions || 0}</span></span>
        </button>
      `;
      narrowOpts.push(`<option value="${esc(viewId)}"${activeView === viewId ? ' selected' : ''}>${esc(f.path)}</option>`);
    }
    html += `</div>`;
  }

  railEl.innerHTML = html;
  if (narrowNav) narrowNav.innerHTML = narrowOpts.join('');

  railEl.querySelectorAll('.rv-rail-item').forEach(btn => {
    btn.onclick = () => {
      activeView = btn.dataset.view || 'overview';
      focusedFileIdx = 0;
      renderRail();
      renderCanvas();
      const canvas = $('#rv-canvas');
      if (canvas) canvas.scrollTop = 0;
    };
  });

  const hkToggle = railEl.querySelector('#rv-hk-toggle');
  if (hkToggle) {
    hkToggle.onclick = () => {
      housekeepingOpen = !housekeepingOpen;
      renderRail();
    };
  }
}

// ---------- Center Canvas Rendering ----------

function getVisibleFiles() {
  if (!walkthroughData?.files) return [];
  const files = walkthroughData.files;
  if (activeView === 'overview') return [];
  if (activeView === 'housekeeping') return buildStoryChapters(files).housekeeping;
  if (activeView.startsWith('chapter:')) {
    const id = activeView.slice('chapter:'.length);
    const ch = buildStoryChapters(files).chapters.find(c => c.id === id);
    return ch ? ch.files : [];
  }
  if (activeView.startsWith('file:')) {
    const p = activeView.slice('file:'.length);
    const f = files.find(x => x.path === p);
    return f ? [f] : [];
  }
  return [];
}

function renderCanvas() {
  const inner = $('#rv-canvas-inner');
  if (!inner || !walkthroughData) return;

  const files = walkthroughData.files || [];
  if (files.length === 0) {
    const notGit = S.meta && S.meta.git === false;
    inner.innerHTML = `
      <div class="review-empty-state">
        <h3>Nothing to review</h3>
        <p>${notGit
          ? 'This workspace is not a Git repository, so there are no local diffs to review.'
          : 'Your working tree is clean with no local changes, unpushed commits, or active pull request.'}</p>
        <div class="rv-empty-actions">
          <button type="button" class="rv-btn-primary" id="rv-empty-open-understanding">Open Code Understanding</button>
          <button type="button" class="rv-btn-secondary" id="rv-empty-open-code">Open Code Navigator</button>
        </div>
      </div>
    `;
    const btnCode = inner.querySelector('#rv-empty-open-code');
    if (btnCode) btnCode.onclick = () => hooks.jumpToCode(null, null, 'Review');
    const btnUnd = inner.querySelector('#rv-empty-open-understanding');
    if (btnUnd) btnUnd.onclick = () => hooks.openUnderstanding();
    return;
  }

  if (activeView === 'overview') {
    renderOverview(inner, files);
    return;
  }

  renderFilesView(inner, files);
}

function renderOverview(inner, files) {
  const { chapters } = buildStoryChapters(files);
  const doneCount = files.filter(f => reviewedFiles.has(f.path)).length;
  const totalComments = prReviewComments.length + prDraftComments.length;

  // Gather concrete changed symbols across non-housekeeping files
  const allSymbols = [];
  for (const f of files) {
    if (isHousekeepingFile(f.path)) continue;
    for (const sym of (f.symbols || [])) {
      allSymbols.push({ ...sym, path: f.path });
    }
  }
  const addedSyms = allSymbols.filter(s => s.action === 'added').length;
  const modSyms = allSymbols.filter(s => s.action === 'modified').length;
  const delSyms = allSymbols.filter(s => s.action === 'deleted').length;

  const pr = S.meta?.pr;
  const eyebrow = pr?.number
    ? `Pull Request #${pr.number} · ${walkthroughData.baseRef || 'base'} → ${walkthroughData.headRef || 'head'}`
    : `${walkthroughData.baseRef || 'HEAD'} → ${walkthroughData.headRef || 'working-tree'}`;
  const title = pr?.title || walkthroughData.title || `Reviewing ${files.length} changed file${files.length === 1 ? '' : 's'}`;
  const firstChapter = chapters[0];
  const commits = walkthroughData.commits || [];

  const { stages, run, stale, staleReason } = hooks.getAuditState();
  const isRunning = run?.status === 'running';
  const hasPrevRun = !!run && !isRunning;
  const auditBtnLabel = isRunning ? 'Stop AI Audit' : (stale || hasPrevRun ? 'Rerun Analysis' : 'Run AI Audit');

  const staleOverviewHtml = stale ? `
    <div class="rv-stale-banner rv-stale-overview" role="status">
      <div class="rv-stale-text">
        <strong>Analysis is stale</strong>
        <span>${esc(staleReason || 'Commit changed since this analysis ran.')}</span>
      </div>
      <button type="button" class="rv-stale-rerun-btn" id="rv-overview-rerun-stale">Rerun Analysis</button>
    </div>
  ` : '';

  const commitsHtml = commits.length > 0 ? `
    <div class="rv-commits-list">
      ${commits.slice(0, 5).map(c => `
        <div class="rv-commit-row">
          <span class="rv-commit-sha">${esc(c.sha)}</span>
          <span>${esc(c.subject)}</span>
        </div>
      `).join('')}
    </div>
  ` : '';

  const symbolsOverviewHtml = allSymbols.length > 0 ? `
    <section class="rv-section-block">
      <div class="rv-section-head">
        <h2 class="rv-section-title">What Changed (${allSymbols.length} symbols)</h2>
      </div>
      <div class="rv-symbol-overview-list">
        ${allSymbols.slice(0, 18).map(s => {
          const sign = s.action === 'added' ? '+' : s.action === 'deleted' ? '−' : '~';
          const shortFile = s.path.split('/').pop() || s.path;
          return `
            <button type="button" class="rv-symbol-overview-item" data-jump-file="${esc(s.path)}" data-jump-line="${s.line || 1}" title="${esc(s.path)}:${s.line || 1}">
              <span class="rv-symbol-overview-left">
                <span class="rv-sym-action" style="color:${s.action === 'added' ? 'var(--gi)' : s.action === 'deleted' ? 'var(--gd)' : 'var(--accent-fg)'}">${sign}</span>
                <span class="rv-symbol-overview-name">${esc(s.name)}</span>
              </span>
              <span class="rv-symbol-overview-file">${esc(shortFile)}</span>
            </button>
          `;
        }).join('')}
      </div>
    </section>
  ` : '';

  const chapterCardsHtml = chapters.map((ch, idx) => {
    const rev = ch.files.filter(f => reviewedFiles.has(f.path)).length;
    return `
      <button type="button" class="rv-chapter-card" data-view="chapter:${esc(ch.id)}">
        <div class="rv-chapter-card-top">
          <span class="rv-chapter-card-title">${idx + 1}. ${esc(ch.title)}</span>
          <span class="rv-chapter-card-stat">${rev}/${ch.files.length} reviewed</span>
        </div>
        <div class="rv-chapter-card-brief">${esc(ch.brief)}</div>
      </button>
    `;
  }).join('');

  const auditCardsHtml = (stages || []).map((st, idx) => {
    const def = st.def || st.Def || st;
    const stStatus = (st.status || st.Status || 'pending').toLowerCase();
    const stTitle = def.title || def.Title || `Stage ${idx + 1}`;
    const stQ = def.question || def.Question || '';
    return `
      <button type="button" class="rv-audit-stage-card" data-stage-idx="${idx}">
        <div class="rv-audit-stage-top">
          <span class="rv-audit-stage-name">${esc(stTitle)}</span>
          <span class="review-status-tag ${esc(stStatus)}">${esc(stStatus)}</span>
        </div>
        <div class="rv-audit-stage-q">${esc(stQ)}</div>
      </button>
    `;
  }).join('');

  inner.innerHTML = `
    <section class="rv-overview-hero">
      <div class="rv-overview-eyebrow">${esc(eyebrow)}</div>
      <h1 class="rv-overview-title">${esc(title)}</h1>
      ${commitsHtml}
      <div class="rv-overview-actions">
        ${firstChapter ? `<button type="button" class="rv-btn-primary" id="rv-start-walkthrough">Start Guided Walkthrough →</button>` : ''}
        <button type="button" class="rv-btn-secondary ${stale ? 'stale-alive' : ''}" id="rv-overview-run-audit">${auditBtnLabel}</button>
        <button type="button" class="rv-btn-secondary" id="rv-overview-open-code">Switch to Code Navigator</button>
      </div>
    </section>

    ${staleOverviewHtml}

    <section class="rv-signal-grid">
      <div class="rv-signal-card">
        <span class="rv-signal-label">Diff Scope</span>
        <span class="rv-signal-value">${files.length} files</span>
        <span class="rv-signal-sub">+${walkthroughData.totalAdditions || 0} / -${walkthroughData.totalDeletions || 0} lines</span>
      </div>
      <div class="rv-signal-card">
        <span class="rv-signal-label">Symbols Touched</span>
        <span class="rv-signal-value">${allSymbols.length}</span>
        <span class="rv-signal-sub">+${addedSyms} added · ~${modSyms} modified · -${delSyms} removed</span>
      </div>
      <div class="rv-signal-card">
        <span class="rv-signal-label">Inline Comments</span>
        <span class="rv-signal-value">${totalComments}</span>
        <span class="rv-signal-sub">${prDraftComments.length} draft · ${prReviewComments.length} posted</span>
      </div>
      <div class="rv-signal-card">
        <span class="rv-signal-label">Progress</span>
        <span class="rv-signal-value ${doneCount === files.length && files.length > 0 ? 'good' : ''}">${doneCount} / ${files.length}</span>
        <span class="rv-signal-sub">Files marked reviewed</span>
      </div>
    </section>

    ${symbolsOverviewHtml}

    ${chapters.length > 0 ? `
      <section class="rv-section-block">
        <div class="rv-section-head">
          <h2 class="rv-section-title">Walkthrough Chapters</h2>
        </div>
        <div class="rv-chapter-grid">${chapterCardsHtml}</div>
      </section>
    ` : ''}

    <section class="rv-section-block">
      <div class="rv-section-head">
        <h2 class="rv-section-title">AI Audit</h2>
        <button type="button" class="rv-btn-secondary" id="rv-open-audit-drawer">Open Inspector</button>
      </div>
      <div class="rv-audit-grid">${auditCardsHtml}</div>
    </section>
  `;

  const startBtn = inner.querySelector('#rv-start-walkthrough');
  if (startBtn && firstChapter) {
    startBtn.onclick = () => {
      activeView = `chapter:${firstChapter.id}`;
      focusedFileIdx = 0;
      renderRail();
      renderCanvas();
    };
  }

  const runBtn = inner.querySelector('#rv-overview-run-audit');
  if (runBtn) {
    runBtn.onclick = () => {
      if (isRunning) hooks.stopAudit();
      else {
        hooks.openAuditStage(0);
        hooks.runAudit();
      }
    };
  }

  const rerunStaleBtn = inner.querySelector('#rv-overview-rerun-stale');
  if (rerunStaleBtn) {
    rerunStaleBtn.onclick = () => {
      hooks.openAuditStage(0);
      hooks.runAudit();
    };
  }

  const codeBtn = inner.querySelector('#rv-overview-open-code');
  if (codeBtn) codeBtn.onclick = () => hooks.jumpToCode(null, null, 'Overview');

  const openDrawerBtn = inner.querySelector('#rv-open-audit-drawer');
  if (openDrawerBtn) openDrawerBtn.onclick = () => hooks.openAuditStage(0);

  inner.querySelectorAll('.rv-symbol-overview-item').forEach(btn => {
    btn.onclick = () => {
      const targetPath = btn.dataset.jumpFile;
      const targetLine = parseInt(btn.dataset.jumpLine || '1', 10);
      if (!targetPath) return;
      activeView = `file:${targetPath}`;
      focusedFileIdx = 0;
      renderRail();
      renderCanvas();
      setTimeout(() => {
        const row = document.querySelector(`.rv-diff-row[data-new-line="${targetLine}"]`);
        if (row) {
          row.classList.add('highlight');
          row.scrollIntoView({ behavior: 'smooth', block: 'center' });
          setTimeout(() => row.classList.remove('highlight'), 2200);
        }
      }, 30);
    };
  });

  inner.querySelectorAll('.rv-chapter-card').forEach(card => {
    card.onclick = () => {
      activeView = card.dataset.view || 'overview';
      focusedFileIdx = 0;
      renderRail();
      renderCanvas();
      const canvas = $('#rv-canvas');
      if (canvas) canvas.scrollTop = 0;
    };
  });

  inner.querySelectorAll('.rv-audit-stage-card').forEach(card => {
    card.onclick = () => {
      const idx = parseInt(card.dataset.stageIdx || '0', 10);
      hooks.openAuditStage(idx);
    };
  });
}

function renderFilesView(inner, allFiles) {
  const { chapters, housekeeping } = buildStoryChapters(allFiles);
  let headerTitle = '';
  let headerBrief = '';
  let prevView = null;
  let nextView = null;
  let visibleFiles = [];

  if (activeView === 'housekeeping') {
    headerTitle = 'Housekeeping';
    headerBrief = `${housekeeping.length} lockfile or generated file${housekeeping.length === 1 ? '' : 's'} separated from core review.`;
    visibleFiles = housekeeping;
    if (chapters.length > 0) prevView = `chapter:${chapters[chapters.length - 1].id}`;
  } else if (activeView.startsWith('chapter:')) {
    const id = activeView.slice('chapter:'.length);
    const idx = chapters.findIndex(c => c.id === id);
    const ch = chapters[idx];
    if (ch) {
      headerTitle = `${idx + 1}. ${ch.title}`;
      headerBrief = ch.brief;
      visibleFiles = ch.files;
      prevView = idx > 0 ? `chapter:${chapters[idx - 1].id}` : 'overview';
      nextView = idx < chapters.length - 1 ? `chapter:${chapters[idx + 1].id}` : (housekeeping.length > 0 ? 'housekeeping' : null);
    }
  } else if (activeView.startsWith('file:')) {
    const p = activeView.slice('file:'.length);
    const sorted = getSortedFilesForLens();
    const idx = sorted.findIndex(f => f.path === p);
    const f = sorted[idx];
    if (f) {
      headerTitle = f.path;
      headerBrief = f.understanding?.summary || `+${f.additions || 0} -${f.deletions || 0}`;
      visibleFiles = [f];
      prevView = idx > 0 ? `file:${sorted[idx - 1].path}` : 'overview';
      nextView = idx < sorted.length - 1 ? `file:${sorted[idx + 1].path}` : null;
    }
  }

  const allRev = visibleFiles.length > 0 && visibleFiles.every(f => reviewedFiles.has(f.path));

  let html = `
    <div class="rv-chapter-head">
      <div class="rv-chapter-head-info">
        <h2 class="rv-chapter-title">${esc(headerTitle)}</h2>
        <p class="rv-chapter-brief">${esc(headerBrief)}</p>
      </div>
      <div class="rv-chapter-nav">
        ${visibleFiles.length > 1 ? `<button type="button" class="rv-btn-secondary" id="rv-mark-chapter">${allRev ? 'Unmark all' : 'Mark all reviewed'}</button>` : ''}
        ${prevView ? `<button type="button" class="rv-btn-secondary" data-nav-view="${esc(prevView)}" title="Previous ([)">← Prev</button>` : ''}
        ${nextView ? `<button type="button" class="rv-btn-primary" data-nav-view="${esc(nextView)}" title="Next (])">Next →</button>` : ''}
      </div>
    </div>
  `;

  visibleFiles.forEach((file, idx) => {
    html += renderFileCardHtml(file, idx);
  });

  inner.innerHTML = html;

  inner.querySelectorAll('[data-nav-view]').forEach(btn => {
    btn.onclick = () => {
      activeView = btn.dataset.navView;
      focusedFileIdx = 0;
      renderRail();
      renderCanvas();
      const canvas = $('#rv-canvas');
      if (canvas) canvas.scrollTop = 0;
    };
  });

  const markAllBtn = inner.querySelector('#rv-mark-chapter');
  if (markAllBtn) {
    markAllBtn.onclick = () => {
      if (allRev) visibleFiles.forEach(f => reviewedFiles.delete(f.path));
      else visibleFiles.forEach(f => reviewedFiles.add(f.path));
      saveReviewedState();
      updateHeaderStats();
      renderRail();
      renderCanvas();
    };
  }

  bindFileCardEvents(inner, headerTitle);
}

function bindFileCardEvents(inner, headerTitle) {
  inner.querySelectorAll('.rv-file-card').forEach((card, idx) => {
    const path = card.dataset.path;

    card.querySelector('.rv-reviewed-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      focusedFileIdx = idx;
      toggleFileReviewed(path, true);
    });

    card.querySelector('.rv-open-code-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      hooks.jumpToCode(path, 1, headerTitle);
    });

    card.querySelector('.rv-file-path')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (reviewedFiles.has(path)) {
        if (expandedReviewed.has(path)) expandedReviewed.delete(path);
        else expandedReviewed.add(path);
        card.classList.toggle('expanded-override', expandedReviewed.has(path));
      } else {
        hooks.jumpToCode(path, 1, headerTitle);
      }
    });

    // Real symbol pills jump directly to that line
    card.querySelectorAll('.rv-sym-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        const ln = chip.dataset.line;
        const row = card.querySelector(`.rv-diff-row[data-new-line="${ln}"]`);
        if (row) {
          card.querySelectorAll('.rv-diff-row.highlight').forEach(r => r.classList.remove('highlight'));
          row.classList.add('highlight');
          row.scrollIntoView({ behavior: 'smooth', block: 'center' });
          setTimeout(() => row.classList.remove('highlight'), 2200);
        }
      });
    });

    // Clicking line numbers jumps to Code Navigator at that line
    card.querySelectorAll('.rv-ln[data-jump-line]').forEach(td => {
      td.addEventListener('click', () => {
        const ln = parseInt(td.dataset.jumpLine || '1', 10);
        if (ln > 0) hooks.jumpToCode(path, ln, headerTitle);
      });
    });

    // Clicking '+' opens inline comment composer directly below that line
    card.querySelectorAll('.rv-line-comment-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const side = btn.dataset.side || 'RIGHT';
        const line = parseInt(btn.dataset.line || '1', 10);
        activeComposer = { path, line, side };
        activeReplyTo = null;
        renderCanvas();
        const ta = document.querySelector('.rv-inline-composer-input');
        if (ta) {
          ta.focus();
          ta.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });

    // Delete draft inline comment
    card.querySelectorAll('.rv-del-draft-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.draftId;
        if (!id) return;
        try {
          await fetch(`/api/pr/comments/${encodeURIComponent(id)}`, { method: 'DELETE' });
          prDraftComments = prDraftComments.filter(c => String(c.id) !== String(id));
          renderRail();
          renderCanvas();
          refreshPRMeta();
        } catch (err) {
          showToast('!', err.message || 'Failed to delete draft');
        }
      });
    });

    // Reply to posted PR comment inline
    card.querySelectorAll('.rv-reply-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeReplyTo = btn.dataset.commentId;
        activeComposer = null;
        renderCanvas();
        const ta = document.querySelector('.rv-inline-reply-input');
        if (ta) ta.focus();
      });
    });
  });

  // Bind active inline composer (new draft comment right below line)
  const composerBox = inner.querySelector('.rv-inline-composer-box');
  if (composerBox && activeComposer) {
    const ta = composerBox.querySelector('.rv-inline-composer-input');
    const submitBtn = composerBox.querySelector('.rv-composer-submit');
    const cancelBtn = composerBox.querySelector('.rv-composer-cancel');

    const submit = async () => {
      const body = ta?.value?.trim();
      if (!body) return;
      if (submitBtn) submitBtn.disabled = true;
      try {
        const created = await apiPostJson('/api/pr/comments', {
          path: activeComposer.path,
          line: activeComposer.line,
          side: activeComposer.side,
          body
        });
        prDraftComments.push(created);
        activeComposer = null;
        renderRail();
        renderCanvas();
        refreshPRMeta();
      } catch (err) {
        showToast('!', err.message || 'Failed to add comment');
        if (submitBtn) submitBtn.disabled = false;
      }
    };

    if (submitBtn) submitBtn.onclick = submit;
    if (cancelBtn) cancelBtn.onclick = () => { activeComposer = null; renderCanvas(); };
    if (ta) {
      ta.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          submit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          activeComposer = null;
          renderCanvas();
        }
      };
    }
  }

  // Bind active inline reply composer
  const replyBox = inner.querySelector('.rv-inline-reply-box');
  if (replyBox && activeReplyTo) {
    const ta = replyBox.querySelector('.rv-inline-reply-input');
    const submitBtn = replyBox.querySelector('.rv-reply-submit');
    const cancelBtn = replyBox.querySelector('.rv-reply-cancel');

    const submitReply = async () => {
      const body = ta?.value?.trim();
      if (!body) return;
      if (submitBtn) submitBtn.disabled = true;
      try {
        const created = await apiPostJson('/api/pr/comments/reply', {
          inReplyTo: Number(activeReplyTo),
          body
        });
        if (created) prReviewComments.push(created);
        activeReplyTo = null;
        renderCanvas();
        refreshPRMeta();
      } catch (err) {
        showToast('!', err.message || 'Failed to post reply');
        if (submitBtn) submitBtn.disabled = false;
      }
    };

    if (submitBtn) submitBtn.onclick = submitReply;
    if (cancelBtn) cancelBtn.onclick = () => { activeReplyTo = null; renderCanvas(); };
    if (ta) {
      ta.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          submitReply();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          activeReplyTo = null;
          renderCanvas();
        }
      };
    }
  }
}

function renderFileCardHtml(file, idx) {
  const isRev = reviewedFiles.has(file.path);
  const isExpOverride = expandedReviewed.has(file.path);
  const risk = computeFileRisk(file);
  const status = (file.status || 'M').toUpperCase();
  const isPR = !!(S.meta?.pr || walkthroughData?.prMode);
  const commentCount = countFileComments(file.path);

  const riskPills = risk.tags.slice(0, 2).map(t =>
    `<span class="rv-pill ${t.level === 'high' ? 'danger' : 'warn'}">${esc(t.label)}</span>`
  ).join('');

  // Only show real extracted symbols (functions/types/sections) — never generic fallback boilerplate
  const symbols = file.symbols || [];
  const symbolStripHtml = symbols.length > 0 ? `
    <div class="rv-symbol-strip">
      ${symbols.slice(0, 10).map(s => {
        const sign = s.action === 'added' ? '+' : s.action === 'deleted' ? '−' : '~';
        return `
          <button type="button" class="rv-sym-chip act-${esc(s.action)}" data-line="${s.line || 0}" title="${esc(s.action)} ${esc(s.kind)} at line ${s.line || '?'}">
            <span class="rv-sym-action">${sign}</span>
            <span>${esc(s.name)}</span>
          </button>
        `;
      }).join('')}
    </div>
  ` : '';

  const diffHtml = diffMode === 'split'
    ? renderSplitDiffHtml(file.path, file.hunks || [], isPR)
    : renderUnifiedDiffHtml(file.path, file.hunks || [], isPR);

  return `
    <article class="rv-file-card${idx === focusedFileIdx ? ' focused' : ''}${isRev ? ' reviewed' : ''}${isExpOverride ? ' expanded-override' : ''}" data-path="${esc(file.path)}" data-idx="${idx}">
      <header class="rv-file-head">
        <div class="rv-file-head-left">
          <span class="rv-file-status st-${esc(status[0] || 'M')}">${esc(status)}</span>
          <button type="button" class="rv-file-path" title="${isRev ? 'Click to expand/collapse reviewed file' : 'Open in Code Navigator'}">${esc(file.path)}</button>
          <span class="rv-file-stat">
            <span class="add">+${file.additions || 0}</span>
            <span class="del">-${file.deletions || 0}</span>
          </span>
          ${commentCount > 0 ? `<span class="rv-pill">${commentCount} comment${commentCount === 1 ? '' : 's'}</span>` : ''}
        </div>
        <div class="rv-file-head-right">
          ${riskPills}
          <button type="button" class="rv-file-action rv-open-code-btn" title="Open in Code Navigator (o)">Code ↗</button>
          <button type="button" class="rv-file-action rv-reviewed-btn${isRev ? ' checked' : ''}" title="Mark reviewed (r)">${isRev ? '✓ Reviewed' : '○ Review'}</button>
        </div>
      </header>
      <div class="rv-file-body">
        ${symbolStripHtml}
        <div class="rv-diff-wrap">${diffHtml}</div>
      </div>
    </article>
  `;
}

function renderHunkHeadHtml(h) {
  const start = h.newStart || h.oldStart || 1;
  const section = (h.section || '').trim();
  return `
    <div class="rv-hunk-head">
      <span class="rv-hunk-range">@@ L${start}</span>
      ${section ? `<span class="rv-hunk-section">${esc(section)}</span>` : ''}
    </div>
  `;
}

function renderInlineCommentsRowsHtml(path, line, side, colSpan) {
  if (!line || line <= 0) return '';
  let out = '';

  const { existing, drafts } = getLineComments(path, line, side);
  if (existing.length > 0 || drafts.length > 0) {
    const itemsHtml = [
      ...existing.map(c => `
        <div class="rv-inline-comment">
          <div class="rv-inline-comment-head">
            <span class="rv-inline-comment-author">${esc(c.author || 'Reviewer')}</span>
            <span>L${line}</span>
            <span class="rv-inline-comment-actions">
              <button type="button" class="rv-inline-action-link rv-reply-btn" data-comment-id="${esc(String(c.id))}">Reply</button>
            </span>
          </div>
          <div class="rv-inline-comment-body">${esc(c.body || '')}</div>
          ${activeReplyTo && String(activeReplyTo) === String(c.id) ? `
            <div class="rv-inline-reply-box" style="margin-top:6px;display:flex;flex-direction:column;gap:6px;">
              <textarea class="rv-inline-composer-input rv-inline-reply-input" rows="2" placeholder="Write a reply... (Ctrl/Cmd+Enter to post)"></textarea>
              <div class="rv-inline-composer-btns" style="justify-content:flex-end;">
                <button type="button" class="rv-btn-secondary rv-reply-cancel">Cancel</button>
                <button type="button" class="rv-btn-primary rv-reply-submit">Reply</button>
              </div>
            </div>
          ` : ''}
        </div>
      `),
      ...drafts.map(d => `
        <div class="rv-inline-comment is-draft">
          <div class="rv-inline-comment-head">
            <span class="rv-inline-draft-badge">Draft</span>
            <span>L${line}${side === 'LEFT' ? ' (base)' : ''}</span>
            <span class="rv-inline-comment-actions">
              <button type="button" class="rv-inline-action-link danger rv-del-draft-btn" data-draft-id="${esc(String(d.id))}">Delete</button>
            </span>
          </div>
          <div class="rv-inline-comment-body">${esc(d.body || '')}</div>
        </div>
      `)
    ].join('');

    out += `<tr class="rv-inline-thread-row"><td colspan="${colSpan}"><div class="rv-inline-thread">${itemsHtml}</div></td></tr>`;
  }

  if (activeComposer && activeComposer.path === path && activeComposer.line === line && activeComposer.side === side) {
    out += `
      <tr class="rv-inline-composer-row">
        <td colspan="${colSpan}">
          <div class="rv-inline-composer">
            <div class="rv-inline-composer-box">
              <div class="rv-inline-composer-head">
                <span>Comment on ${esc(path)}:${line}${side === 'LEFT' ? ' (base)' : ''}</span>
              </div>
              <textarea class="rv-inline-composer-input" rows="3" placeholder="Leave an inline review comment..."></textarea>
              <div class="rv-inline-composer-foot">
                <span class="rv-inline-composer-hint">Ctrl/Cmd+Enter to add draft · Esc to cancel</span>
                <div class="rv-inline-composer-btns">
                  <button type="button" class="rv-btn-secondary rv-composer-cancel">Cancel</button>
                  <button type="button" class="rv-btn-primary rv-composer-submit">Add Comment</button>
                </div>
              </div>
            </div>
          </div>
        </td>
      </tr>
    `;
  }

  return out;
}

function renderUnifiedDiffHtml(path, hunks, isPR) {
  if (!hunks.length) return '<div class="rv-hunk-head">Binary or empty diff</div>';
  return hunks.map(h => {
    const rowsHtml = (h.rows || []).map(r => {
      const type = r.type || 'ctx';
      const sign = type === 'add' ? '+' : type === 'del' ? '-' : ' ';
      const oldLn = r.oldLine > 0 ? r.oldLine : '';
      const newLn = r.newLine > 0 ? r.newLine : '';
      const jumpLn = r.newLine > 0 ? r.newLine : r.oldLine;
      const side = type === 'del' ? 'LEFT' : 'RIGHT';
      const commentLn = type === 'del' ? r.oldLine : r.newLine;
      const commentBtn = isPR && commentLn > 0
        ? `<button type="button" class="rv-line-comment-btn" data-side="${side}" data-line="${commentLn}" title="Add inline comment on line ${commentLn}">+</button>`
        : '';
      const codeHtml = r.html ? r.html : esc(r.text || '');
      const inlineRows = renderInlineCommentsRowsHtml(path, commentLn, side, 4);
      return `
        <tr class="rv-diff-row ${esc(type)}" data-new-line="${r.newLine || 0}">
          <td class="rv-ln" data-jump-line="${jumpLn || 0}" title="Open line in Code">${oldLn}</td>
          <td class="rv-ln" data-jump-line="${jumpLn || 0}" title="Open line in Code">${newLn}</td>
          <td class="rv-sign">${sign}${commentBtn}</td>
          <td class="rv-code">${codeHtml}</td>
        </tr>
        ${inlineRows}
      `;
    }).join('');
    return `
      ${renderHunkHeadHtml(h)}
      <table class="rv-diff-table"><tbody>${rowsHtml}</tbody></table>
    `;
  }).join('');
}

function renderSplitDiffHtml(path, hunks, isPR) {
  if (!hunks.length) return '<div class="rv-hunk-head">Binary or empty diff</div>';
  return hunks.map(h => {
    const pairs = pairSplitRows(h.rows || []);
    const rowsHtml = pairs.map(({ left, right }) => {
      const lCls = left ? (left.type === 'del' ? 'rv-split-cell-del' : '') : 'rv-split-cell-empty';
      const rCls = right ? (right.type === 'add' ? 'rv-split-cell-add' : '') : 'rv-split-cell-empty';
      const lCode = left ? (left.html ? left.html : esc(left.text || '')) : '';
      const rCode = right ? (right.html ? right.html : esc(right.text || '')) : '';
      const rCommentBtn = isPR && right && right.newLine > 0
        ? `<button type="button" class="rv-line-comment-btn" data-side="RIGHT" data-line="${right.newLine}" title="Add inline comment on line ${right.newLine}">+</button>`
        : '';
      let inlineRows = '';
      if (left?.type === 'del' && left.oldLine > 0) {
        inlineRows += renderInlineCommentsRowsHtml(path, left.oldLine, 'LEFT', 5);
      }
      if (right && right.newLine > 0) {
        inlineRows += renderInlineCommentsRowsHtml(path, right.newLine, 'RIGHT', 5);
      }
      return `
        <tr class="rv-diff-row" data-new-line="${right?.newLine || 0}">
          <td class="rv-ln ${lCls}" data-jump-line="${left?.oldLine || 0}">${left?.oldLine > 0 ? left.oldLine : ''}</td>
          <td class="rv-code ${lCls}">${lCode}</td>
          <td class="rv-ln rv-split-divider ${rCls}" data-jump-line="${right?.newLine || 0}">${right?.newLine > 0 ? right.newLine : ''}</td>
          <td class="rv-sign ${rCls}">${right?.type === 'add' ? '+' : ''}${rCommentBtn}</td>
          <td class="rv-code ${rCls}">${rCode}</td>
        </tr>
        ${inlineRows}
      `;
    }).join('');
    return `
      ${renderHunkHeadHtml(h)}
      <table class="rv-diff-table rv-split-table"><tbody>${rowsHtml}</tbody></table>
    `;
  }).join('');
}

function pairSplitRows(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.type === 'ctx') {
      out.push({ left: r, right: r });
      i++;
    } else if (r.type === 'del') {
      const dels = [];
      const adds = [];
      while (i < rows.length && rows[i].type === 'del') { dels.push(rows[i]); i++; }
      while (i < rows.length && rows[i].type === 'add') { adds.push(rows[i]); i++; }
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) out.push({ left: dels[k] || null, right: adds[k] || null });
    } else if (r.type === 'add') {
      out.push({ left: null, right: r });
      i++;
    } else {
      i++;
    }
  }
  return out;
}

// ---------- Keyboard Navigation ----------

function focusFileCard(idx) {
  const cards = $$('#rv-canvas-inner .rv-file-card');
  if (!cards.length) return;
  focusedFileIdx = Math.max(0, Math.min(idx, cards.length - 1));
  cards.forEach((c, i) => c.classList.toggle('focused', i === focusedFileIdx));
  cards[focusedFileIdx]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function getOrderedViews() {
  if (!walkthroughData?.files) return ['overview'];
  if (activeLens === 'guided') {
    const { chapters, housekeeping } = buildStoryChapters(walkthroughData.files);
    const list = ['overview', ...chapters.map(c => `chapter:${c.id}`)];
    if (housekeeping.length > 0) list.push('housekeeping');
    return list;
  }
  return ['overview', ...getSortedFilesForLens().map(f => `file:${f.path}`)];
}

function wireKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (!hooks.isInReviewMode()) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;

    if (e.key === 'Escape') {
      if (activeComposer || activeReplyTo) {
        e.preventDefault();
        activeComposer = null;
        activeReplyTo = null;
        renderCanvas();
        return;
      }
      if (hooks.isAuditDrawerOpen()) {
        e.preventDefault();
        hooks.closeAuditDrawer();
        return;
      }
    }
    if (e.key === 'j') {
      e.preventDefault();
      focusFileCard(focusedFileIdx + 1);
    } else if (e.key === 'k') {
      e.preventDefault();
      focusFileCard(focusedFileIdx - 1);
    } else if (e.key === ']') {
      e.preventDefault();
      const views = getOrderedViews();
      const cur = views.indexOf(activeView);
      if (cur >= 0 && cur < views.length - 1) {
        activeView = views[cur + 1];
        focusedFileIdx = 0;
        renderRail();
        renderCanvas();
        const canvas = $('#rv-canvas');
        if (canvas) canvas.scrollTop = 0;
      }
    } else if (e.key === '[') {
      e.preventDefault();
      const views = getOrderedViews();
      const cur = views.indexOf(activeView);
      if (cur > 0) {
        activeView = views[cur - 1];
        focusedFileIdx = 0;
        renderRail();
        renderCanvas();
        const canvas = $('#rv-canvas');
        if (canvas) canvas.scrollTop = 0;
      }
    } else if (e.key === 'r') {
      const files = getVisibleFiles();
      const f = files[focusedFileIdx];
      if (f) {
        e.preventDefault();
        toggleFileReviewed(f.path, true);
      }
    } else if (e.key === 'v') {
      e.preventDefault();
      setDiffMode(diffMode === 'split' ? 'unified' : 'split');
    } else if (e.key === 'g') {
      e.preventDefault();
      setLens('guided');
    } else if (e.key === 'f') {
      e.preventDefault();
      setLens('files');
    } else if (e.key === 'a') {
      e.preventDefault();
      hooks.toggleAuditDrawer();
    } else if (e.key === 'o') {
      const files = getVisibleFiles();
      const f = files[focusedFileIdx];
      if (f) {
        e.preventDefault();
        hooks.jumpToCode(f.path, 1, 'Review');
      }
    }
  });
}

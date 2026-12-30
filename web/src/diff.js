// web/src/diff.js
// Git diff view for the active tab: renders the file's unified diff against
// HEAD in a dedicated overlay (like the Markdown preview), in either a
// side-by-side split layout (default) or a single-column unified layout.
// Unlike the code viewport this is not virtualized -- a file's own diff is
// bounded in size, so a plain DOM render is simple and fast enough.
import { $, $$, S, doc_, esc, api, apiPostJson, MOD } from './state.js';
import { on } from './bus.js';
import { showToast } from './ui.js';
import { syncPreview } from './markdown.js';
import { setStatusNote, updateStatus } from './status.js';
import { wordAtPoint } from './cursor.js';
import { gotoDefinition } from './lsp.js';
import { hoverAt } from './hover.js';
import { pushHistory } from './history.js';
import { COMMIT_STATUS, loadCommitFiles, cachedCommitFiles } from './commitfiles.js';

export const diffview = $('#diffview');
const diffContent = $('#diffcontent');

let shown = null; // doc the diff view is currently showing, null while hidden

// d.diffMode is 'split' | 'unified' | null (off), per tab. The layout last
// picked (split vs unified) is remembered globally as the default for the
// next file entering diff view.
export function setLayoutPref(mode) {
  try { localStorage.setItem('px0.diffLayout', mode); } catch {}
}

export function layoutPref() {
  try { return localStorage.getItem('px0.diffLayout') || 'split'; } catch { return 'split'; }
}

function diffMode(d = doc_()) {
  return (d && d.diffMode) || null;
}

/* Show or hide the diff overlay to match the active tab, and re-render when
   the layout (split/unified) changes while already showing the same doc --
   switching layout doesn't change which doc is "shown", so that alone can't
   be the signal to redraw. Call whenever either might have changed. */
export function syncDiffView(force = false) {
  const d = doc_();
  const want = (d && d.diffMode) ? d : null;
  if (force && want) {
    want.diffText = undefined;
    want.diffHunks = undefined;
  }
  if (want !== shown || force) {
    shown = want;
    diffview.hidden = !want;
    if (want) drawDiff(want, force);
    else { diffContent.replaceChildren(); if (prSyncHandler) prSyncHandler(); }
  } else if (want) {
    /* Same doc still on screen. A caller that dropped the cached diff -- the
       tab being pointed at a different commit, say -- leaves the view showing
       the wrong revision, so that has to refetch rather than just repaint. */
    if (want.diffText === undefined) drawDiff(want);
    else if (want.diffHunks !== undefined) renderDiff(want);
  }
}

// Read by a reload, which swaps the doc and so redraws the diff from the top.
export function diffScrollTop() {
  return diffview.hidden ? 0 : diffview.scrollTop;
}

export async function toggleDiff() {
  if (!S.meta?.git) return;
  const d = doc_();
  if (!d) return;
  if (!d.diffMode && !d.diffAvailable) {
    setStatusNote(S.meta?.git ? 'No diff — clean or untracked file' : 'No diff — clean file or not a git repo', 4000);
    return;
  }
  setDiffMode(d.diffMode ? 'source' : (layoutPref() || 'split'));
}

export async function setDiffMode(mode) {
  const d = doc_();
  if (!d) return;
  if (mode !== 'source' && !d.diffAvailable) {
    setStatusNote(S.meta?.git ? 'No diff — clean or untracked file' : 'No diff — clean file or not a git repo', 4000);
    return;
  }
  if (mode === 'source') {
    d.diffMode = null;
    d.diffDismissed = true;
  } else {
    d.diffMode = mode;
    d.diffDismissed = false;
    d.openedInDiffView = true;
    setLayoutPref(mode);
  }
  syncPreview(); // markdown preview and diff view are mutually exclusive
  syncDiffView();
  updateStatus();
}

async function drawDiff(d, force = false) {
  if (force || d.diffText === undefined) {
    diffContent.replaceChildren();
    /* Which revision this fetch is for. Clicking through a commit's files, or
       from a commit back to the tree, can leave an earlier request in flight;
       without this its answer would land in a doc that has since been pointed
       somewhere else and show the wrong commit's diff. */
    const ref = d.diffRef || '';
    const base = d.diffBase || '';
    try {
      d.diffReq = api('/api/diff', { path: d.path, ref, base });
      const j = await d.diffReq;
      if ((d.diffRef || '') !== ref || (d.diffBase || '') !== base) return;
      d.diffText = j.diff || '';
      d.diffHunks = j.hunks || parseDiff(d.diffText);
      d.diffUndoes = !!j.undoes;
      // In a PR review session the server also splits the diff at the PR's
      // checked-out head commit: prDiff is the PR's own change (frozen since
      // checkout/last Pull), yourDiff is whatever the reviewer has edited or
      // committed locally since then. Undefined outside PR mode.
      d.prDiffHunks = j.prHunks !== undefined ? j.prHunks : (j.prDiff !== undefined ? parseDiff(j.prDiff) : undefined);
      d.yourDiffHunks = j.yourHunks !== undefined ? j.yourHunks : (j.yourDiff !== undefined ? parseDiff(j.yourDiff) : undefined);
    } catch (e) {
      if ((d.diffRef || '') !== ref || (d.diffBase || '') !== base) return;
      d.diffText = '';
      d.diffHunks = [];
      d.prDiffHunks = undefined;
      d.yourDiffHunks = undefined;
      setStatusNote('No diff: ' + e.message, 4000);
    } finally {
      d.diffReq = null;
    }
    if (shown !== d) return;
  }
  renderDiff(d);
  if (d.diffScroll) {
    diffview.scrollTop = d.diffScroll;
    d.diffScroll = 0;
  } else if (d.cur) {
    scrollDiffToLine(d.cur);
  }
}

export function scrollDiffToLine(line) {
  if (!diffview || !line) return;
  const row = diffview.querySelector(`[data-l="${line}"]`) ||
              diffview.querySelector(`[data-at="${line}"]`) ||
              diffview.querySelector(`[data-old-l="${line}"]`);
  if (row) {
    row.scrollIntoView({ block: 'center', behavior: 'auto' });
    row.classList.add('diff-row-flash');
    setTimeout(() => row.classList.remove('diff-row-flash'), 1200);
  }
}

function appendHunks(frag, hunks, mode, reviewable, canActOnHunk = false) {
  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx];
    frag.append(hunkHeader(hunk, idx, canActOnHunk));
    frag.append(mode === 'unified' ? unifiedTable(hunk, reviewable) : splitTable(hunk, reviewable));
  }
}

function renderDiff(d) {
  diffContent.replaceChildren();
  const frag = document.createDocumentFragment();
  if (d.diffRef) {
    /* Pinned to one commit by the Unpushed sidebar section, or a thread turn
       snapshot range (diffBase..diffRef). */
    const hunks = d.diffHunks || [];
    if (!hunks.length) {
      const p = document.createElement('div');
      p.className = 'diff-empty';
      p.textContent = (d.turnLabel ? d.turnLabel : 'This commit') + ' made no change to ' + d.name + '.';
      diffContent.append(p);
      return;
    }
    frag.append(d.turnFiles ? reviewStrip(d) : commitStrip(d));
    const title = d.turnLabel ? d.turnLabel : ('In commit ' + d.diffRef.slice(0, 7));
    const sub = d.turnLabel ? 'snapshot diff for this agent turn' : 'this commit only, not the working tree';
    frag.append(createDiffSection(d, 'commit', title, sub,
      (bodyEl) => appendHunks(bodyEl, hunks, d.diffMode, false, false)));
    diffContent.append(frag);
    syncDiffAgentTargets();
    if (prSyncHandler) prSyncHandler();
    return;
  }
  const strip = reviewStrip(d);
  if (strip) frag.append(strip);
  if (S.meta?.pr && d.prDiffHunks !== undefined) {
    const prHunks = d.prDiffHunks || [];
    const yourHunks = d.yourDiffHunks || [];
    // Opened from the sidebar's "Yours" or "PR changes" scope: open the
    // matching section and fold the other. Decided once per tab; after that
    // the section's own header toggle wins.
    const tree = $('#tree');
    if (d.prCollapsed === undefined) {
      d.prCollapsed = !!tree?.classList.contains('scope-yours') && yourHunks.length > 0;
    }
    if (d.yourCollapsed === undefined) {
      d.yourCollapsed = !!tree?.classList.contains('scope-pr') && prHunks.length > 0;
    }
    if (!prHunks.length && !yourHunks.length) {
      const p = document.createElement('div');
      p.className = 'diff-empty';
      p.textContent = 'No changes.';
      diffContent.append(p);
      return;
    }
    frag.append(createDiffSection(d, 'pr', 'PR changes', 'from ' + (S.meta.pr.base || 'base'), (body) => {
      if (!prHunks.length) body.append(sectionNote('The PR itself makes no change to this file.'));
      else appendHunks(body, prHunks, d.diffMode, true, false);
    }));

    const since = S.meta.pr.headSHA ? 'since ' + S.meta.pr.headSHA.slice(0, 7) : 'since checkout';
    frag.append(createDiffSection(d, 'you', 'Your changes', since, (body) => {
      if (!yourHunks.length) body.append(sectionNote('Nothing edited or committed yet — changes you make will show up here.'));
      else appendHunks(body, yourHunks, d.diffMode, false, true);
    }));
  } else {
    if (!d.diffHunks || !d.diffHunks.length) {
      const p = document.createElement('div');
      p.className = 'diff-empty';
      p.textContent = 'No changes against ' + (S.meta?.base?.ref || 'HEAD') + '.';
      diffContent.append(p);
      return;
    }
    const base = S.meta?.base;
    if (base && d.diffUndoes) {
      frag.append(sectionNote('This file is back to how it is at the merge-base with ' + base.ref + '. Below is the uncommitted edit that undoes the branch\u2019s change, against HEAD.'));
    }
    // Stage, Unstage and Discard act on hunks against HEAD. Under -base a hunk
    // can hold committed lines, and discarding it would undo them.
    appendHunks(frag, d.diffHunks, d.diffMode, true, !base || d.diffUndoes);
  }
  diffContent.append(frag);
  syncDiffAgentTargets();
  if (prSyncHandler) prSyncHandler();
}

/* Points a tab's diff at the section the sidebar scope is showing. A section
   with nothing in it is left open: folding away the only content leaves an
   empty pane. */
export function focusDiffScope(d) {
  const tree = $('#tree');
  if (!d || !S.meta?.pr || !tree) return;
  if (tree.classList.contains('scope-yours') && d.yourDiffHunks?.length !== 0) {
    d.prCollapsed = true; d.yourCollapsed = false;
  } else if (tree.classList.contains('scope-pr') && d.prDiffHunks?.length !== 0) {
    d.prCollapsed = false; d.yourCollapsed = true;
  }
}

function createDiffSection(d, kind, title, sub, populateBody) {
  const sec = document.createElement('div');
  sec.className = 'diff-section diff-section-' + kind;
  const collapsedKey = kind + 'Collapsed';
  if (d[collapsedKey]) {
    sec.classList.add('collapsed');
  }

  const head = document.createElement('div');
  head.className = 'diff-section-head diff-section-head-' + kind;
  head.title = 'Click to collapse/expand section';

  const t = document.createElement('span');
  t.className = 'diff-section-title';
  t.textContent = title;
  head.append(t);

  if (sub) {
    const s = document.createElement('span');
    s.className = 'diff-section-sub';
    s.textContent = sub;
    head.append(s);
  }

  const grow = document.createElement('span');
  grow.className = 'grow';
  head.append(grow);

  const btn = document.createElement('button');
  btn.className = 'pr-comments-collapse diff-section-collapse';
  btn.title = 'Collapse/Expand';
  btn.innerHTML = '&#9662;';
  head.append(btn);

  const body = document.createElement('div');
  body.className = 'diff-section-body';
  populateBody(body);

  head.addEventListener('click', () => {
    sec.classList.toggle('collapsed');
    d[collapsedKey] = sec.classList.contains('collapsed');
    if (prSyncHandler) prSyncHandler();
  });

  sec.append(head, body);
  return sec;
}

function sectionNote(text) {
  const el = document.createElement('div');
  el.className = 'diff-section-note';
  el.textContent = text;
  return el;
}

/* One-way registration for pr.js, mirroring agent.js's hook into selbar.js:
   diff.js never imports pr.js, it just calls this after every repaint when a
   PR review session has set it. */
let prSyncHandler = null;
export function setPRSyncHandler(fn) { prSyncHandler = fn; }

/* Same one-way registration for tabs.js: diff.js knows how to leave diff mode
   but not how to move the caret and scroll the (already open) source view to
   a given line, so it hands the line off to whatever tabs.js registered. */
let sourceJumpHandler = null;
export function setSourceJumpHandler(fn) { sourceJumpHandler = fn; }

/* And for the commit strip's ‹ › buttons: tabs.js opens the file stepped to. */
let commitStepHandler = null;
export function setCommitStepHandler(fn) { commitStepHandler = fn; }

// The nearest file from i in direction dir that can be opened: binary files
// have no text diff and /api/file refuses them, so stepping passes over them.
function commitStepTarget(files, i, dir) {
  for (let k = i + dir; k >= 0 && k < files.length; k += dir) if (!files[k].binary) return k;
  return -1;
}

/* Where a pinned tab's file sits in its commit, with ‹ › to step through the
   rest. The file list is fetched on first need and filled in when it lands. */
function commitStrip(d) {
  const el = document.createElement('div');
  el.className = 'diff-commit-strip';
  const fill = files => {
    const i = files.findIndex(f => f.path === d.path);
    if (i < 0) { el.remove(); return; }
    const f = files[i];
    const g = COMMIT_STATUS[f.status] || ['git-M', f.status];
    const path = f.from ? esc(f.from) + ' → ' + esc(f.path) : esc(f.path);
    el.innerHTML =
      '<span class="gs ' + g[0] + '" title="' + esc(g[1]) + '">' + esc(f.status) + '</span>' +
      '<span class="dcs-path" title="' + path + '">' + path + '</span>' +
      (f.binary ? '' : (f.add ? '<span class="up-file-add">+' + f.add + '</span>' : '') + (f.del ? '<span class="up-file-del">&minus;' + f.del + '</span>' : '')) +
      '<span class="grow"></span>' +
      '<span class="dcs-pos">' + (i + 1) + ' / ' + files.length + '</span>' +
      '<button type="button" class="dcs-step" data-commit-step="-1" title="Previous file in this commit"' + (commitStepTarget(files, i, -1) < 0 ? ' disabled' : '') + '>‹</button>' +
      '<button type="button" class="dcs-step" data-commit-step="1" title="Next file in this commit"' + (commitStepTarget(files, i, 1) < 0 ? ' disabled' : '') + '>›</button>';
    el.dataset.i = i;
  };
  const have = cachedCommitFiles(d.diffRef);
  if (have) fill(have);
  else loadCommitFiles(d.diffRef).then(files => { if (el.isConnected || doc_() === d) fill(files); }, () => el.remove());
  return el;
}

// The working-tree line number of whichever diff row currently sits at the
// top of the scrolled viewport -- what "Source" should land on so switching
// out of diff view keeps you where you were reading, not wherever the
// doc's cursor last happened to be.
function currentDiffLine() {
  if (!diffview || diffview.hidden) return null;
  const top = diffview.getBoundingClientRect().top;
  for (const el of diffview.querySelectorAll('[data-l], [data-at]')) {
    if (el.getBoundingClientRect().bottom > top) {
      return el.dataset.l !== undefined ? +el.dataset.l : +el.dataset.at;
    }
  }
  return null;
}

export function syncDiffAgentTargets() {
  if (!diffview || diffview.hidden) return;
  const d = doc_();
  if (!d) return;
  const ranges = (S.agentTargets || []).filter(t => t.path === d.path);
  for (const el of diffview.querySelectorAll('[data-l]')) {
    const l = +el.dataset.l;
    const inAgent = ranges.some(r => l >= r.l1 && l <= r.l2);
    const isAnchor = ranges.some(r => l === r.l1);
    el.classList.toggle('agent-sel', inAgent);
    el.classList.toggle('agent-anchor', isAnchor);
  }
}

/* ---------- code review state: viewed files, hunk/file stepping, hunk actions ---------- */

const viewedFiles = new Set();

export function isFileViewed(path) {
  return viewedFiles.has(path);
}

export function toggleFileViewed(path) {
  if (!path) return false;
  if (viewedFiles.has(path)) viewedFiles.delete(path);
  else viewedFiles.add(path);
  const viewed = viewedFiles.has(path);
  for (const row of $$('#tree .tr.file[data-file="' + CSS.escape(path) + '"]')) {
    row.classList.toggle('file-viewed', viewed);
  }
  return viewed;
}

function currentChangedFiles(d = doc_()) {
  if (d?.turnFiles?.length) {
    return d.turnFiles.map(p => (typeof p === 'string' ? { path: p, status: 'M' } : p));
  }
  if (d?.diffRef) {
    return cachedCommitFiles(d.diffRef) || [];
  }
  // Worktree changes come from the live git status, not the tree DOM: files
  // inside collapsed folders are not rendered but still need stepping to.
  const list = [];
  const seen = new Set();
  for (const p of S.meta?.gitFiles || []) {
    if (p && !seen.has(p)) {
      seen.add(p);
      const row = $('#tree .tr.file[data-file="' + CSS.escape(p) + '"]');
      list.push({ path: p, status: row?.dataset.st || 'M' });
    }
  }
  if (d?.path && d.diffAvailable && !seen.has(d.path)) {
    list.push({ path: d.path, status: 'M' });
  }
  return list;
}

function reviewStrip(d) {
  const files = currentChangedFiles(d);
  const i = files.findIndex(f => f.path === d.path);
  const el = document.createElement('div');
  el.className = 'diff-commit-strip diff-review-strip';
  const viewed = isFileViewed(d.path);
  const posHtml = files.length > 0 && i >= 0
    ? '<span class="dcs-pos">' + (i + 1) + ' / ' + files.length + '</span>' +
      '<button type="button" class="dcs-step" data-review-step="-1" title="Previous changed file ([f)"' + (i <= 0 ? ' disabled' : '') + '>‹</button>' +
      '<button type="button" class="dcs-step" data-review-step="1" title="Next changed file (]f)"' + (i >= files.length - 1 ? ' disabled' : '') + '>›</button>'
    : '';
  el.innerHTML =
    (d.turnLabel ? '<span class="gs git-M">' + esc(d.turnLabel) + '</span>' : '') +
    '<span class="dcs-path" title="' + esc(d.path) + '">' + esc(d.path) + '</span>' +
    '<span class="grow"></span>' +
    '<button type="button" class="dcs-step dcs-hunk-btn" data-hunk-step="-1" title="Previous diff hunk ([c)">↑ Hunk</button>' +
    '<button type="button" class="dcs-step dcs-hunk-btn" data-hunk-step="1" title="Next diff hunk (]c)">↓ Hunk</button>' +
    '<button type="button" class="dcs-viewed' + (viewed ? ' active' : '') + '" data-toggle-viewed="1" title="Mark file as viewed and advance to next unviewed file">✓ Viewed</button>' +
    posHtml;
  return el;
}

export function stepChangedFile(dir = 1) {
  const d = doc_();
  if (!d) return;
  if (d.diffRef && !d.turnFiles) {
    const files = cachedCommitFiles(d.diffRef);
    if (!files) return;
    const i = files.findIndex(f => f.path === d.path);
    const nextIdx = commitStepTarget(files, i, dir);
    if (nextIdx >= 0 && commitStepHandler) commitStepHandler(d, files[nextIdx]);
    return;
  }
  const files = currentChangedFiles(d);
  if (!files.length) return;
  const i = files.findIndex(f => f.path === d.path);
  const nextIdx = i < 0 ? 0 : i + dir;
  if (nextIdx >= 0 && nextIdx < files.length && commitStepHandler) {
    commitStepHandler(d, files[nextIdx]);
  }
}

export function stepDiffHunk(dir = 1) {
  if (!diffview || diffview.hidden) return;
  const heads = [...diffview.querySelectorAll('.diff-hunk-head')];
  if (!heads.length) return;
  const viewTop = diffview.getBoundingClientRect().top;
  const threshold = 24;
  let target = null;
  if (dir > 0) {
    target = heads.find(h => h.getBoundingClientRect().top - viewTop > threshold) || heads[0];
  } else {
    for (let i = heads.length - 1; i >= 0; i--) {
      if (heads[i].getBoundingClientRect().top - viewTop < -threshold) {
        target = heads[i];
        break;
      }
    }
    if (!target) target = heads[heads.length - 1];
  }
  if (target) {
    target.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
}

function hunkHeader(hunk, idx = 0, canActOnHunk = false) {
  const el = document.createElement('div');
  el.className = 'diff-hunk-head';
  el._hunk = hunk;

  const label = document.createElement('span');
  label.className = 'diff-hunk-label';
  label.textContent = '@@ -' + hunk.oldStart + ' +' + hunk.newStart + ' @@' + (hunk.section ? ' ' + hunk.section : '');
  el.append(label);

  const grow = document.createElement('span');
  grow.className = 'grow';
  el.append(grow);

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'diff-hunk-btn diff-hunk-expand';
  expandBtn.dataset.hunkExpand = String(idx);
  expandBtn.title = 'Expand surrounding context lines';
  expandBtn.textContent = '↕ Expand';
  el.append(expandBtn);

  if (canActOnHunk) {
    for (const [act, text, title, extraCls] of [
      ['stage', 'Stage', 'Stage this hunk (git apply --cached)', ''],
      ['unstage', 'Unstage', 'Unstage this hunk (git apply --cached -R)', ''],
      ['discard', 'Discard', 'Discard this hunk in working tree', ' diff-hunk-discard'],
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'diff-hunk-btn' + extraCls;
      btn.dataset.hunkAct = act;
      btn.title = title;
      btn.textContent = text;
      el.append(btn);
    }
  }
  return el;
}

function serializeHunk(hunk) {
  let oldCount = 0, newCount = 0;
  let oldStart = hunk.oldStart || 1;
  let newStart = hunk.newStart || 1;
  let foundOld = false, foundNew = false;
  const body = [];
  for (const r of hunk.rows) {
    if (!foundOld && r.oldLine !== undefined) { oldStart = r.oldLine; foundOld = true; }
    if (!foundNew && r.newLine !== undefined) { newStart = r.newLine; foundNew = true; }
    const text = r.text ?? '';
    if (r.type === 'ctx') {
      oldCount++; newCount++;
      body.push(' ' + text);
    } else if (r.type === 'del') {
      oldCount++;
      body.push('-' + text);
    } else if (r.type === 'add') {
      newCount++;
      body.push('+' + text);
    }
  }
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n` + body.join('\n') + '\n';
}

async function applyHunkAction(d, hunk, action) {
  if (!d || !hunk) return;
  try {
    await apiPostJson('/api/git/hunk', {
      path: d.path,
      hunk: serializeHunk(hunk),
      action,
    });
    const labels = { stage: 'Staged hunk', unstage: 'Unstaged hunk', discard: 'Discarded hunk' };
    showToast('✓', labels[action] || 'Applied hunk', 2000);
    d.diffScroll = diffview.scrollTop;
    syncDiffView(true);
  } catch (e) {
    showToast('!', 'Hunk ' + action + ' failed: ' + e.message, 4000);
  }
}

async function expandHunkContext(d, hunk) {
  if (!d || !hunk || !hunk.rows?.length) return;
  try {
    if (!d.fullFileLines || !d.fullFileRaw) {
      const j = await api('/api/file', { path: d.path, raw: '1', ref: d.diffRef || '', start: 0, count: 1000000 });
      d.fullFileLines = j.lines || [];
      d.fullFileRaw = j.raw || [];
    }
    const raw = d.fullFileRaw;
    const html = d.fullFileLines;
    if (!raw.length && !html.length) return;

    const first = hunk.rows[0];
    const last = hunk.rows[hunk.rows.length - 1];
    let firstOld = first.oldLine ?? hunk.oldStart ?? 1;
    let firstNew = first.newLine ?? first.at ?? hunk.newStart ?? 1;
    let lastOld = last.oldLine ?? firstOld;
    let lastNew = last.newLine ?? last.at ?? firstNew;
    for (const r of hunk.rows) {
      if (r.oldLine !== undefined) lastOld = r.oldLine;
      if (r.newLine !== undefined) lastNew = r.newLine;
    }

    const step = 15;
    const preCount = Math.min(step, Math.max(0, Math.min(firstOld - 1, firstNew - 1)));
    const preRows = [];
    for (let k = preCount; k >= 1; k--) {
      const nl = firstNew - k;
      const ol = firstOld - k;
      preRows.push({
        type: 'ctx',
        oldLine: ol,
        newLine: nl,
        text: raw[nl - 1] ?? '',
        html: html[nl - 1] ?? '',
      });
    }

    const maxNew = Math.max(raw.length, html.length);
    const postCount = Math.min(step, Math.max(0, maxNew - lastNew));
    const postRows = [];
    for (let k = 1; k <= postCount; k++) {
      const nl = lastNew + k;
      const ol = lastOld + k;
      postRows.push({
        type: 'ctx',
        oldLine: ol,
        newLine: nl,
        text: raw[nl - 1] ?? '',
        html: html[nl - 1] ?? '',
      });
    }

    if (!preRows.length && !postRows.length) {
      setStatusNote('Full file context already visible for this hunk', 2500);
      return;
    }
    hunk.rows = [...preRows, ...hunk.rows, ...postRows];
    hunk.oldStart = Math.max(1, firstOld - preCount);
    hunk.newStart = Math.max(1, firstNew - preCount);
    const savedScroll = diffview.scrollTop;
    renderDiff(d);
    diffview.scrollTop = savedScroll;
  } catch (e) {
    setStatusNote('Cannot expand context: ' + e.message, 3000);
  }
}

/* ---------- unified diff parsing ---------- */

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[ \t]?(.*)$/;

// Parses a unified diff (as returned by `git diff`) into hunks, each a flat
// list of rows tagged ctx/add/del carrying old- and/or new-file line numbers.
// File headers (diff --git, index, ---, +++) are skipped: nothing before the
// first @@ is kept.
function parseDiff(text) {
  if (!text) return [];
  const hunks = [];
  let cur = null, oldLine = 0, newLine = 0;
  for (const line of text.split('\n')) {
    const m = HUNK_RE.exec(line);
    if (m) {
      oldLine = +m[1];
      newLine = +m[3];
      cur = { oldStart: oldLine, newStart: newLine, section: m[5] || '', rows: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur || line === '' || line.startsWith('\\')) continue; // trailing split artifact, pre-hunk header, or "\ No newline..."
    const c = line[0], body = line.slice(1);
    if (c === '+') cur.rows.push({ type: 'add', newLine: newLine++, text: body });
    // A deletion has no line on disk; at is the working-tree line it sat before.
    else if (c === '-') cur.rows.push({ type: 'del', oldLine: oldLine++, at: newLine, text: body });
    else cur.rows.push({ type: 'ctx', oldLine: oldLine++, newLine: newLine++, text: body });
  }
  return hunks;
}

function buildDiagMap(d = doc_()) {
  if (!d?.diagnostics?.length) return null;
  const map = new Map();
  for (const diag of d.diagnostics) {
    if (!diag.line) continue;
    const prefix = diag.severity === 1 ? '■ ' : '▲ ';
    const prev = map.get(diag.line);
    if (!prev || diag.severity === 1) {
      map.set(diag.line, prefix + diag.message);
    }
  }
  return map;
}

/* ---------- unified layout: one row per diff line ---------- */

function unifiedTable(hunk, reviewable = true) {
  const table = document.createElement('div');
  table.className = 'diff-table diff-unified';
  const diagMap = buildDiagMap();

  // Pair consecutive runs of deletions and additions to compute intra-line diffs
  const rowHtml = new Map();
  let i = 0;
  while (i < hunk.rows.length) {
    if (hunk.rows[i].type === 'ctx') { i++; continue; }
    let dels = [], adds = [];
    while (i < hunk.rows.length && hunk.rows[i].type === 'del') dels.push(hunk.rows[i++]);
    while (i < hunk.rows.length && hunk.rows[i].type === 'add') adds.push(hunk.rows[i++]);
    const n = Math.min(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      const diff = diffLine(dels[k].text, adds[k].text, dels[k].html, adds[k].html);
      rowHtml.set(dels[k], diff.oldHtml);
      rowHtml.set(adds[k], diff.newHtml);
    }
  }

  for (const row of hunk.rows) {
    const r = document.createElement('div');
    r.className = 'diff-row diff-' + row.type;
    anchor(r, row, reviewable);
    r.append(
      lineCell(row.type === 'add' ? '' : row.oldLine, reviewable),
      lineCell(row.type === 'del' ? '' : row.newLine, reviewable),
      markerCell(row.type),
      codeCell(rowHtml.has(row) ? { ...row, html: rowHtml.get(row) } : row, diagMap),
    );
    table.append(r);
  }
  return table;
}

/* ---------- split layout: deletions and additions paired side by side ---------- */

function splitTable(hunk, reviewable = true) {
  const table = document.createElement('div');
  table.className = 'diff-table diff-split';
  const diagMap = buildDiagMap();
  for (const pair of pairRows(hunk.rows)) {
    let leftRow = pair.left;
    let rightRow = pair.right;
    if (leftRow && rightRow && leftRow.type === 'del' && rightRow.type === 'add') {
      const diff = diffLine(leftRow.text, rightRow.text, leftRow.html, rightRow.html);
      leftRow = { ...leftRow, html: diff.oldHtml };
      rightRow = { ...rightRow, html: diff.newHtml };
    }
    const r = document.createElement('div');
    r.className = 'diff-row-pair';
    r.append(splitSide(leftRow, 'left', reviewable, diagMap), splitSide(rightRow, 'right', reviewable, diagMap));
    table.append(r);
  }
  return table;
}

// Walks a hunk's flat row list, pairing each run of deletions with the run of
// additions that immediately follows it (a "changed" block) index-by-index,
// padding the shorter side with blanks. Context rows go straight across.
function pairRows(rows) {
  const pairs = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.type === 'ctx') { pairs.push({ left: row, right: row }); i++; continue; }
    let dels = [], adds = [];
    while (i < rows.length && rows[i].type === 'del') dels.push(rows[i++]);
    while (i < rows.length && rows[i].type === 'add') adds.push(rows[i++]);
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) pairs.push({ left: dels[k] || null, right: adds[k] || null });
  }
  return pairs;
}

function splitSide(row, side, reviewable = true, diagMap = null) {
  const el = document.createElement('div');
  el.className = 'diff-side diff-side-' + side + (row ? ' diff-' + row.type : ' diff-blank');
  if (!row) { el.append(lineCell('', reviewable), markerCell(''), codeCell(null)); return el; }
  const ln = side === 'left' ? row.oldLine : row.newLine;
  anchor(el, row, reviewable);
  el.append(lineCell(ln, reviewable), markerCell(row.type), codeCell(row, side === 'right' ? diagMap : null));
  return el;
}

/* Stamps where a row points in the working tree, so a selection on it can be
   edited. Context and added lines have a line on disk (data-l), which a context
   line shares across both sides of the split. A deleted line has none, only the
   place it used to be (data-at).
   reviewable marks whether this row's line number is meaningful as a GitHub
   review-comment target -- true for the PR's own diff (numbered against the
   checked-out head commit, which is what a submitted review is posted
   against), false for the reviewer's local "Your changes" section, whose
   lines don't correspond to anything pushed yet. linecomment.js reads this
   to fall back to a plain inline AI edit instead of opening the composer. */
function anchor(el, row, reviewable = true) {
  if (row.newLine !== undefined) el.dataset.l = row.newLine;
  else if (row.at !== undefined) el.dataset.at = row.at;
  if (row.oldLine !== undefined) el.dataset.oldL = row.oldLine;
  if (!reviewable) el.dataset.reviewable = '0';
}

function lineCell(n, reviewable = true) {
  const el = document.createElement('div');
  el.className = 'diff-ln';
  if (n !== '' && n !== undefined) {
    el.classList.add('diff-ln-nav');
    el.title = 'Open in file view at line ' + n;
    const btn = document.createElement('span');
    btn.className = 'line-btn';
    btn.setAttribute('role', 'button');
    btn.title = (S.meta?.pr && reviewable) ? 'Thread, review comment and line actions' : 'Thread and line actions';
    btn.textContent = 'Edit';
    el.append(btn);
  }
  el.append(document.createTextNode(n === '' || n === undefined ? '' : String(n)));
  return el;
}

const MARKS = { add: '+', del: '-', ctx: '' };

function markerCell(type) {
  const el = document.createElement('div');
  el.className = 'diff-mk';
  el.textContent = MARKS[type] || '';
  return el;
}

function codeCell(arg, diagMap = null) {
  const el = document.createElement('div');
  el.className = 'diff-code';
  if (!arg) {
    el.innerHTML = '&nbsp;';
    return el;
  }
  if (typeof arg === 'string') {
    el.innerHTML = esc(arg) || '&nbsp;';
    return el;
  }
  if (diagMap && arg.newLine !== undefined && diagMap.has(arg.newLine)) {
    el.dataset.diag = diagMap.get(arg.newLine);
  }
  el.innerHTML = arg.html || esc(arg.text || '') || '&nbsp;';
  return el;
}

function tokenize(str) {
  return str.match(/\w+|\s+|[^\w\s]/g) || [];
}

function myersDiff(aTokens, bTokens) {
  const n = aTokens.length, m = bTokens.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return bTokens.map(t => ({ type: 'add', val: t }));
  if (m === 0) return aTokens.map(t => ({ type: 'del', val: t }));

  const max = n + m;
  if (max > 400) return null; // Avoid deep search on massive minified lines

  const v = new Int32Array(2 * max + 1);
  const trace = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(max - d, max + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[k - 1 + max] < v[k + 1 + max])) {
        x = v[k + 1 + max];
      } else {
        x = v[k - 1 + max] + 1;
      }
      let y = x - k;
      while (x < n && y < m && aTokens[x] === bTokens[y]) {
        x++;
        y++;
      }
      v[k + max] = x;
      if (x >= n && y >= m) {
        const script = [];
        let curX = n, curY = m;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step];
          const curK = curX - curY;
          let prevK = (curK === -step || (curK !== step && prevV[curK - 1 + step] < prevV[curK + 1 + step]))
            ? curK + 1
            : curK - 1;
          const prevX = prevV[prevK + step];
          const prevY = prevX - prevK;

          while (curX > prevX && curY > prevY && aTokens[curX - 1] === bTokens[curY - 1]) {
            script.push({ type: 'eq', val: aTokens[curX - 1] });
            curX--; curY--;
          }
          if (curX > prevX) {
            script.push({ type: 'del', val: aTokens[curX - 1] });
            curX--;
          } else if (curY > prevY) {
            script.push({ type: 'add', val: bTokens[curY - 1] });
            curY--;
          }
        }
        while (curX > 0 && curY > 0) {
          script.push({ type: 'eq', val: aTokens[curX - 1] });
          curX--; curY--;
        }
        return script.reverse();
      }
    }
  }
  return null;
}

// Overlays intra-line character change spans onto Chroma syntax-highlighted HTML
// (`<i class=...>`) without breaking tag nesting.
function overlayCharMask(syntaxHtml, expectedLen, mask, spanClass, bars, barClass) {
  if (!syntaxHtml) return null;
  let out = '';
  let charIdx = 0;
  let inSpan = false;
  let i = 0;
  const n = syntaxHtml.length;

  while (i < n) {
    if (syntaxHtml[i] === '<') {
      const close = syntaxHtml.indexOf('>', i);
      if (close < 0) return null;
      if (inSpan) {
        out += '</span>';
        inSpan = false;
      }
      out += syntaxHtml.slice(i, close + 1);
      i = close + 1;
      continue;
    }

    if (bars && bars.has(charIdx)) {
      if (inSpan) { out += '</span>'; inSpan = false; }
      out += '<span class="' + barClass + '"></span>';
    }

    const wantSpan = charIdx < expectedLen && mask[charIdx] === 1;
    if (wantSpan && !inSpan) {
      out += '<span class="' + spanClass + '">';
      inSpan = true;
    } else if (!wantSpan && inSpan) {
      out += '</span>';
      inSpan = false;
    }

    if (syntaxHtml[i] === '&') {
      const semi = syntaxHtml.indexOf(';', i);
      if (semi > i && semi - i <= 10) {
        out += syntaxHtml.slice(i, semi + 1);
        i = semi + 1;
        charIdx++;
        continue;
      }
    }
    out += syntaxHtml[i++];
    charIdx++;
  }

  if (inSpan) out += '</span>';
  if (bars && bars.has(charIdx)) {
    out += '<span class="' + barClass + '"></span>';
  }
  if (charIdx !== expectedLen) return null;
  return out;
}

// Computes an intra-line diff using token Myers algorithm with sub-character refinement,
// preserving Chroma syntax highlighting tokens (`oldSyntaxHtml`, `newSyntaxHtml`) when available.
function diffLine(oldStr = '', newStr = '', oldSyntaxHtml = '', newSyntaxHtml = '') {
  if (oldStr === newStr) {
    return {
      oldHtml: oldSyntaxHtml || esc(oldStr),
      newHtml: newSyntaxHtml || esc(newStr),
    };
  }

  const oldMask = new Uint8Array(oldStr.length);
  const newMask = new Uint8Array(newStr.length);
  const oldBars = new Set();
  const newBars = new Set();

  const script = myersDiff(tokenize(oldStr), tokenize(newStr));
  if (!script) {
    return diffLinePrefixSuffix(oldStr, newStr, oldSyntaxHtml, newSyntaxHtml);
  }

  let oldHtml = '', newHtml = '';
  let oldPos = 0, newPos = 0;
  let i = 0;
  while (i < script.length) {
    if (script[i].type === 'eq') {
      const val = script[i].val;
      oldHtml += esc(val);
      newHtml += esc(val);
      oldPos += val.length;
      newPos += val.length;
      i++;
      continue;
    }
    let dels = '', adds = '';
    while (i < script.length && script[i].type === 'del') dels += script[i++].val;
    while (i < script.length && script[i].type === 'add') adds += script[i++].val;

    if (dels && adds) {
      // Sub-character diff between modified token clusters
      let start = 0;
      while (start < dels.length && start < adds.length && dels[start] === adds[start]) start++;
      let delEnd = dels.length - 1;
      let addEnd = adds.length - 1;
      while (delEnd >= start && addEnd >= start && dels[delEnd] === adds[addEnd]) {
        delEnd--; addEnd--;
      }
      const dMid = dels.slice(start, delEnd + 1);
      const aMid = adds.slice(start, addEnd + 1);

      for (let k = start; k <= delEnd; k++) oldMask[oldPos + k] = 1;
      for (let k = start; k <= addEnd; k++) newMask[newPos + k] = 1;
      if (!dMid && aMid) oldBars.add(oldPos + start);
      if (!aMid && dMid) newBars.add(newPos + start);

      const dSpan = dMid
        ? '<span class="diff-char-del">' + esc(dMid) + '</span>'
        : (aMid ? '<span class="diff-char-bar-del"></span>' : '');
      const aSpan = aMid
        ? '<span class="diff-char-add">' + esc(aMid) + '</span>'
        : (dMid ? '<span class="diff-char-bar-add"></span>' : '');

      oldHtml += esc(dels.slice(0, start)) + dSpan + esc(dels.slice(delEnd + 1));
      newHtml += esc(adds.slice(0, start)) + aSpan + esc(adds.slice(addEnd + 1));
    } else if (dels) {
      for (let k = 0; k < dels.length; k++) oldMask[oldPos + k] = 1;
      newBars.add(newPos);
      oldHtml += '<span class="diff-char-del">' + esc(dels) + '</span>';
      newHtml += '<span class="diff-char-bar-add"></span>';
    } else if (adds) {
      for (let k = 0; k < adds.length; k++) newMask[newPos + k] = 1;
      oldBars.add(oldPos);
      oldHtml += '<span class="diff-char-bar-del"></span>';
      newHtml += '<span class="diff-char-add">' + esc(adds) + '</span>';
    }
    oldPos += dels.length;
    newPos += adds.length;
  }

  return {
    oldHtml: overlayCharMask(oldSyntaxHtml, oldStr.length, oldMask, 'diff-char-del', oldBars, 'diff-char-bar-del') || oldHtml,
    newHtml: overlayCharMask(newSyntaxHtml, newStr.length, newMask, 'diff-char-add', newBars, 'diff-char-bar-add') || newHtml,
  };
}

function diffLinePrefixSuffix(oldStr, newStr, oldSyntaxHtml = '', newSyntaxHtml = '') {
  const oldLen = oldStr.length, newLen = newStr.length;
  let start = 0;
  while (start < oldLen && start < newLen && oldStr[start] === newStr[start]) start++;
  let oldEnd = oldLen - 1, newEnd = newLen - 1;
  while (oldEnd >= start && newEnd >= start && oldStr[oldEnd] === newStr[newEnd]) {
    oldEnd--; newEnd--;
  }
  const oldMid = oldStr.slice(start, oldEnd + 1);
  const newMid = newStr.slice(start, newEnd + 1);

  const oldMask = new Uint8Array(oldLen);
  const newMask = new Uint8Array(newLen);
  const oldBars = new Set();
  const newBars = new Set();
  for (let k = start; k <= oldEnd; k++) oldMask[k] = 1;
  for (let k = start; k <= newEnd; k++) newMask[k] = 1;
  if (!oldMid && newMid) oldBars.add(start);
  if (!newMid && oldMid) newBars.add(start);

  const dSpan = oldMid
    ? '<span class="diff-char-del">' + esc(oldMid) + '</span>'
    : (newMid ? '<span class="diff-char-bar-del"></span>' : '');
  const aSpan = newMid
    ? '<span class="diff-char-add">' + esc(newMid) + '</span>'
    : (oldMid ? '<span class="diff-char-bar-add"></span>' : '');
  const plainOld = esc(oldStr.slice(0, start)) + dSpan + esc(oldStr.slice(oldEnd + 1));
  const plainNew = esc(newStr.slice(0, start)) + aSpan + esc(newStr.slice(newEnd + 1));
  return {
    oldHtml: overlayCharMask(oldSyntaxHtml, oldLen, oldMask, 'diff-char-del', oldBars, 'diff-char-bar-del') || plainOld,
    newHtml: overlayCharMask(newSyntaxHtml, newLen, newMask, 'diff-char-add', newBars, 'diff-char-bar-add') || plainNew,
  };
}

export function initDiff() {
  const sw = $('#diff-switch');
  if (!sw) return;
  sw.addEventListener('mousedown', e => {
    if (!e.target.closest('button')) e.preventDefault();
  });
  // Each half of the switch names a view, so a click shows that view rather than toggling.
  $('#diff-source')?.addEventListener('click', e => {
    e.stopPropagation();
    const line = currentDiffLine();
    if (line && sourceJumpHandler) sourceJumpHandler(line);
    else setDiffMode('source');
  });
  diffContent.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    if (e.target.closest('.line-btn') || e.target.closest('.diff-ln-nav')) return;
    const diffCode = e.target.closest('.diff-code');
    if (!diffCode) return;
    const w = wordAtPoint(e.clientX, e.clientY);
    if (!w) return;
    S.at = w;
    S.lastWord = w.word;
    const d = doc_();
    if (e[MOD]) {
      e.preventDefault();
      e.stopPropagation();
      if (d) pushHistory(d.path, w.line);
      // Plain click keeps the current mode; Alt flips it.
      const inDiff = !!d.diffMode;
      gotoDefinition(w, { view: (e.altKey ? !inDiff : inDiff) ? 'diff' : 'source' });
      return;
    }
  });

  // Clicking a line number jumps straight to the full file at that line --
  // the diff shows what changed, but reading it usually means seeing it in
  // context, not just the hunk. Clicking a symbol highlights and opens hover actions.
  diffContent.addEventListener('click', e => {
    const hunkActBtn = e.target.closest('[data-hunk-act]');
    if (hunkActBtn) {
      e.stopPropagation();
      const head = hunkActBtn.closest('.diff-hunk-head');
      const d = doc_();
      if (head?._hunk && d) applyHunkAction(d, head._hunk, hunkActBtn.dataset.hunkAct);
      return;
    }
    const expandBtn = e.target.closest('[data-hunk-expand]');
    if (expandBtn) {
      e.stopPropagation();
      const head = expandBtn.closest('.diff-hunk-head');
      const d = doc_();
      if (head?._hunk && d) expandHunkContext(d, head._hunk);
      return;
    }
    const hunkStepBtn = e.target.closest('[data-hunk-step]');
    if (hunkStepBtn) {
      e.stopPropagation();
      stepDiffHunk(+hunkStepBtn.dataset.hunkStep);
      return;
    }
    const viewedBtn = e.target.closest('[data-toggle-viewed]');
    if (viewedBtn) {
      e.stopPropagation();
      const d = doc_();
      if (!d) return;
      const nowViewed = toggleFileViewed(d.path);
      viewedBtn.classList.toggle('active', nowViewed);
      if (nowViewed) {
        const files = currentChangedFiles(d);
        const curIdx = files.findIndex(f => f.path === d.path);
        const nextUnviewed = files.slice(curIdx + 1).find(f => !isFileViewed(f.path)) ||
                             files.slice(0, Math.max(0, curIdx)).find(f => !isFileViewed(f.path));
        if (nextUnviewed && commitStepHandler) commitStepHandler(d, nextUnviewed);
      }
      return;
    }
    const reviewStep = e.target.closest('[data-review-step]');
    if (reviewStep) {
      e.stopPropagation();
      if (!reviewStep.disabled) stepChangedFile(+reviewStep.dataset.reviewStep);
      return;
    }
    const step = e.target.closest('[data-commit-step]');
    if (step) {
      const d = doc_();
      const files = d && cachedCommitFiles(d.diffRef);
      const next = files?.[commitStepTarget(files, +step.closest('.diff-commit-strip').dataset.i, +step.dataset.commitStep)];
      if (!step.disabled && next && commitStepHandler) commitStepHandler(d, next);
      return;
    }
    if (e.target.closest('.line-btn')) return;
    const cell = e.target.closest('.diff-ln-nav');
    if (cell) {
      const rowEl = cell.closest('[data-l], [data-at]');
      if (!rowEl || !sourceJumpHandler) return;
      e.stopPropagation();
      const line = rowEl.dataset.l !== undefined ? +rowEl.dataset.l : +rowEl.dataset.at;
      sourceJumpHandler(line);
      return;
    }
    const diffCode = e.target.closest('.diff-code');
    if (diffCode && !e[MOD]) {
      const w = wordAtPoint(e.clientX, e.clientY);
      if (w) {
        S.at = w;
        S.lastWord = w.word;
        hoverAt(e.clientX, e.clientY);
      }
    }
  });

  diffContent.addEventListener('dblclick', e => {
    const w = wordAtPoint(e.clientX, e.clientY);
    if (w) { S.at = w; S.lastWord = w.word; }
  });
  $('#diff-btn')?.addEventListener('click', e => {
    e.stopPropagation();
    toggleDiff();
  });
  const menu = $('#diff-menu');
  if (menu) {
    menu.addEventListener('click', e => {
      const item = e.target.closest('[data-diff-opt]');
      if (!item) return;
      e.stopPropagation();
      setDiffMode(item.dataset.diffOpt);
      item.blur();
    });
  }
  on('tab:activated', () => syncDiffView());
  on('tabs:cleared', () => syncDiffView());
}

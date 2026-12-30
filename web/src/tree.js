// web/src/tree.js
import { $, $$, esc, api, apiPost, apiPostJson, S } from './state.js';
import { openFile } from './tabs.js';
import { syncDiffView, focusDiffScope, isFileViewed } from './diff.js';
import { showToast, copyToClipboard } from './ui.js';
import { closeSelMenu } from './selbar.js';
import { emit, on } from './bus.js';
import { isAutoRevealEnabled } from './settings.js';
import { promptNewItem } from './newitem.js';
import { handleGitStatus, triggerRefresh } from './gitstream.js';

export const treeEl = $('#tree');
const treeMenu = $('#tree-menu');
let activeTreeTarget = null;
let selectedTreeRow = null;
export const openDirs = new Set();
// A newer tree action invalidates responses from older directory requests.
let expansionVersion = 0;
let autoRevealSuppressed = false;

export function setAutoRevealSuppressed(suppressed) {
  autoRevealSuppressed = !!suppressed;
}

function setExpandBusy(busy) {
  const button = $('#btn-expand-tree');
  if (!button) return;
  button.classList.toggle('busy', busy);
  button.setAttribute('aria-busy', String(busy));
  button.setAttribute('aria-label', busy ? 'Expanding project folders' : 'Expand all project folders');
  button.title = busy ? 'Expanding project folders (Collapse all to stop)' : 'Expand all project folders (ignored folders stay closed)';
}

/* git status letter -> CSS class + label. Empty/absent = clean, no badge. */
const GIT_STATUS = {
  M: ['git-M', 'modified'], A: ['git-A', 'added'], D: ['git-D', 'deleted'],
  U: ['git-untracked', 'untracked'], R: ['git-R', 'renamed'],
  C: ['git-A', 'copied'], '!': ['git-M', 'unmerged'],
};

/* A PR review or -base session also lists files whose changes are already
   committed. Only the ones in yourStatus have anything left to stage. */
const committedInTree = () => !!(S.meta?.pr || S.meta?.base);

function renderTreeChildren(children, container, depth) {
  container.innerHTML = children.map(c => {
    const pad = 8 + depth * 12;
    // Ignored by .gitignore: still browsable, dimmed, and absent from search.
    const ig = c.ignored ? ' ignored' : '';
    const note = c.ignored ? ' (ignored by .gitignore, not searched)' : '';
    const menuBtn = '<button class="tr-menu-btn" title="Actions" aria-label="Actions" tabindex="-1"><svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><circle cx="2.5" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="13.5" cy="8" r="1.5"/></svg></button>';
    if (c.dir) {
      const dc = c.dirty ? ' dirty' : ''; // backend marks any ancestor of a change
      const ydc = S.meta?.pr && c.yourDirty ? ' your-dirty' : '';
      return '<div class="tw"><div class="tr dir' + ig + dc + ydc + '" data-dir="' + esc(c.path) + '" style="padding-left:' + pad + 'px" title="Folder: ' + esc(c.path) + note + '">' +
        '<span class="ar"></span><span class="nm">' + esc(c.name) + '</span>' + menuBtn + '</div>' +
        '<div class="kids" data-kids="' + esc(c.path) + '"></div></div>';
    }
    const g = GIT_STATUS[c.status];
    const gc = g ? ' dirty ' + g[0] : '';
    const isYou = !!(S.meta?.pr && c.yourStatus);
    const yc = (isYou ? ' your-change' : '') + (prFileMap()?.[c.path] ? ' pr-file' : '');
    const youBadge = isYou ? '<span class="gs-you-tag" title="Modified by you in this review session">YOU</span>' : '';
    const badge = g ? '<span class="gs' + (isYou ? ' gs-you' : '') + '" title="' + (isYou ? 'Your change (' + c.yourStatus + '), git: ' + g[1] : 'git: ' + g[1]) + '">' + esc(c.status) + '</span>' + youBadge : '';
    const showTick = committedInTree() ? !!c.yourStatus : !!g;
    const isStaged = !!(showTick && c.staged);
    const isPartial = isStaged && !!c.partial;
    const sc = (isStaged ? ' is-staged' : '') + (isFileViewed(c.path) ? ' file-viewed' : '');
    const tick = showTick ? '<button type="button" class="stage-tick' + (isStaged ? ' staged' : '') + (isPartial ? ' partial' : '') + '" data-stage="' + esc(c.path) + '" aria-pressed="' + (isStaged ? 'true' : 'false') + '" title="' + stageTickTitle(isStaged, isPartial) + '"></button>' : '';
    return '<div class="tr file' + ig + gc + yc + sc + '" data-file="' + esc(c.path) + '"' + (c.status ? ' data-st="' + esc(c.status) + '"' : '') + (c.yourStatus ? ' data-yst="' + esc(c.yourStatus) + '"' : '') + ' style="padding-left:' + (pad + 12) + 'px" title="Open ' + esc(c.path) + note + '">' +
      '<span class="ic" data-t="' + fileKind(c.name) + '"></span><span class="nm">' + esc(c.name) + '</span>' + badge + tick + menuBtn + '</div>';
  }).join('');
  relabelTreeBadges(container);
}

export async function drawTree(dir, container, depth, isCurrent) {
  let j;
  try { j = await api('/api/tree', { dir }); } catch { return false; }
  if (isCurrent && !isCurrent()) return false;
  renderTreeChildren(j.children, container, depth);
  return true;
}

/* A partial tick is staged but changed again since: clicking it stages the new
   changes rather than unstaging, so the usual one click brings it up to date. */
function stageTickTitle(staged, partial) {
  if (partial) return 'Changed after staging: the staged copy is older than the file on disk, so a commit would leave the new edits out. Click to stage them.';
  return staged ? 'Staged — click to unstage' : 'Stage file';
}

/* The paths the PR itself changes (server: diffBase..PR head), as a Set. Rows in
   the sidebar's "PR changes" scope are limited to these; a file only you have
   touched belongs to "Yours". Null outside PR review. */
const prFileMap = () => S.meta?.pr?.files || null;

/* The badge letter follows the sidebar scope. "PR changes" keeps the letter the
   PR itself gave the file (A, M, D...) however you have edited it since; "Yours"
   shows your change measured from the PR head; otherwise git's combined status.
   Rows remember both letters (data-st / data-yst) so a scope switch can relabel
   them without another fetch. */
function scopedCode(path, st, yst) {
  if (treeEl.classList.contains('scope-pr')) return prFileMap()?.[path] || st;
  if (treeEl.classList.contains('scope-yours')) return yst || st;
  return st;
}

export function relabelTreeBadges(root = treeEl) {
  for (const row of root.querySelectorAll('.tr.file[data-st]')) {
    const badge = row.querySelector('.gs');
    if (!badge) continue;
    const code = scopedCode(row.dataset.file, row.dataset.st, row.dataset.yst);
    const g = GIT_STATUS[code];
    if (!g) continue;
    row.classList.remove('git-M', 'git-A', 'git-D', 'git-untracked', 'git-R');
    row.classList.add(g[0]);
    badge.textContent = code;
    const you = !!(S.meta?.pr && row.dataset.yst);
    badge.title = you && !treeEl.classList.contains('scope-pr')
      ? 'Your change (' + row.dataset.yst + '), git: ' + g[1] : 'git: ' + g[1];
  }
}

/* A colour family per file kind, drawn in CSS. Emoji or icon fonts would be at
   the mercy of whatever the viewer has installed. */
export const FILE_KIND = {
  go: 'code', js: 'code', mjs: 'code', cjs: 'code', ts: 'code', tsx: 'code', jsx: 'code',
  py: 'code', rb: 'code', rs: 'code', java: 'code', kt: 'code', c: 'code', h: 'code',
  cc: 'code', cpp: 'code', hpp: 'code', cs: 'code', php: 'code', swift: 'code',
  lua: 'code', ex: 'code', exs: 'code', scala: 'code', dart: 'code', sh: 'code',
  bash: 'code', zsh: 'code', sql: 'code',
  json: 'data', yaml: 'data', yml: 'data', toml: 'data', ini: 'data', xml: 'data',
  csv: 'data', env: 'data', lock: 'data', mod: 'data', sum: 'data',
  md: 'doc', markdown: 'doc', txt: 'doc', rst: 'doc', adoc: 'doc',
  html: 'web', htm: 'web', css: 'web', scss: 'web', less: 'web', svg: 'web', vue: 'web',
  png: 'img', jpg: 'img', jpeg: 'img', gif: 'img', webp: 'img', ico: 'img', avif: 'img',
};

export function fileKind(name) {
  const i = name.lastIndexOf('.');
  return (i > 0 && FILE_KIND[name.slice(i + 1).toLowerCase()]) || 'other';
}

export async function refreshTree() {
  const version = ++expansionVersion;
  const isCurrent = () => version === expansionVersion;
  setExpandBusy(false);
  if (!(await drawTree('', treeEl, 0, isCurrent))) return;
  const byDepth = new Map();
  for (const path of openDirs) {
    const depth = path.split('/').length;
    if (!byDepth.has(depth)) byDepth.set(depth, []);
    byDepth.get(depth).push(path);
  }
  const depths = Array.from(byDepth.keys()).sort((a, b) => a - b);
  for (const depth of depths) {
    if (!isCurrent()) return;
    await Promise.all(byDepth.get(depth).map(async path => {
      if (!isCurrent()) return;
      const dirRow = treeEl.querySelector('[data-dir="' + CSS.escape(path) + '"]');
      const kids = treeEl.querySelector('[data-kids="' + CSS.escape(path) + '"]');
      if (kids && dirRow) {
        dirRow.classList.add('open');
        kids.classList.add('open');
        const loaded = await drawTree(path, kids, depth, isCurrent);
        if (!isCurrent()) return;
        if (loaded) kids.dataset.loaded = '1';
        else {
          dirRow.classList.remove('open');
          kids.classList.remove('open');
          openDirs.delete(path);
        }
      } else {
        openDirs.delete(path);
      }
    }));
  }
  markTreeCleanState();
}

export function collapseAllDirs() {
  expansionVersion++;
  openDirs.clear();

  treeEl.querySelectorAll('.tr.dir.open').forEach(row => {
    row.classList.remove('open');
  });

  treeEl.querySelectorAll('.kids.open').forEach(kids => {
    kids.classList.remove('open');
  });

  setExpandBusy(false);
}

export async function expandAllDirs() {
  if ($('#btn-expand-tree')?.classList.contains('busy')) return;
  if (treeEl.classList.contains('changed-only')) {
    await expandDirtyDirs();
    return;
  }
  const version = ++expansionVersion;
  setExpandBusy(true);
  const queue = Array.from(treeEl.querySelectorAll('.tr.dir'), row => row.dataset.dir);
  const seen = new Set();
  let failed = 0;

  try {
    while (queue.length && version === expansionVersion && !treeEl.classList.contains('changed-only')) {
      const batch = queue.splice(0, 4);
      const descendants = await Promise.all(batch.map(async path => {
        if (seen.has(path)) return [];
        seen.add(path);
        const row = treeEl.querySelector('[data-dir="' + CSS.escape(path) + '"]');
        const kids = treeEl.querySelector('[data-kids="' + CSS.escape(path) + '"]');
        if (!row || !kids) return [];
        if (row.classList.contains('ignored')) return [];

        row.classList.add('open');
        kids.classList.add('open');
        openDirs.add(path);
        if (!kids.dataset.loaded) {
          const loaded = await drawTree(path, kids, path.split('/').length, () => version === expansionVersion);
          if (!loaded) {
            if (version === expansionVersion) {
              row.classList.remove('open');
              kids.classList.remove('open');
              openDirs.delete(path);
              failed++;
            }
            return [];
          }
          kids.dataset.loaded = '1';
        }
        if (version !== expansionVersion) return [];
        return Array.from(kids.querySelectorAll(':scope > .tw > .tr.dir'), child => child.dataset.dir);
      }));
      for (const paths of descendants) queue.push(...paths);
    }
  } finally {
    if (version === expansionVersion) {
      setExpandBusy(false);
      if (failed) showToast('!', failed + (failed === 1 ? ' folder could not be loaded' : ' folders could not be loaded'));
    }
  }
}

/* Expand the tree down to dir and optionally scroll it into view.
   Fetches all unloaded ancestor directories in parallel (1 round-trip instead of N),
   reuses already-loaded subtrees, and scopes DOM queries per level. */
export async function revealDir(dir, { scroll = true } = {}) {
  const cleanDir = dir ? dir.replace(/^\/+|\/+$/g, '') : '';
  if (!cleanDir) return treeEl;
  const version = ++expansionVersion;
  const isCurrent = () => version === expansionVersion;
  setExpandBusy(false);

  const parts = cleanDir.split('/');
  const prefixes = new Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    prefixes[i] = i === 0 ? parts[0] : prefixes[i - 1] + '/' + parts[i];
  }

  // Walk already-loaded levels so we only fetch unloaded ancestors.
  const missing = [];
  let probe = treeEl;
  for (let i = 0; i < prefixes.length; i++) {
    const p = prefixes[i];
    const row = probe.querySelector(':scope > .tw > .tr.dir[data-dir="' + CSS.escape(p) + '"]');
    if (!row) break;
    const kids = row.nextElementSibling;
    if (kids && kids.dataset.loaded === '1') {
      probe = kids;
    } else {
      for (let j = i; j < prefixes.length; j++) missing.push(prefixes[j]);
      break;
    }
  }

  let fetched = null;
  if (missing.length > 0) {
    const entries = await Promise.all(
      missing.map(p => api('/api/tree', { dir: p }).then(j => [p, j.children], () => [p, null]))
    );
    if (!isCurrent()) return null;
    fetched = new Map(entries);
  }

  let parentEl = treeEl;
  let lastRow = null;
  for (let i = 0; i < prefixes.length; i++) {
    const p = prefixes[i];
    const row = parentEl.querySelector(':scope > .tw > .tr.dir[data-dir="' + CSS.escape(p) + '"]');
    if (!row) break;
    const kids = row.nextElementSibling;
    if (!kids) break;
    if (kids.dataset.loaded !== '1') {
      const children = fetched?.get(p);
      if (!children) break;
      renderTreeChildren(children, kids, i + 1);
      kids.dataset.loaded = '1';
    }
    row.classList.add('open');
    kids.classList.add('open');
    openDirs.add(p);
    lastRow = row;
    parentEl = kids;
  }

  if (scroll && lastRow) lastRow.scrollIntoView({ block: 'center' });
  return parentEl;
}

function selectTreeRow(row) {
  if (selectedTreeRow === row && row.classList.contains('sel')) return;
  if (selectedTreeRow) selectedTreeRow.classList.remove('sel');
  row.classList.add('sel');
  selectedTreeRow = row;
}

export async function revealFile(path) {
  if (!path) return false;
  path = path.replace(/^\/+/, '');
  const idx = path.lastIndexOf('/');
  const container = idx > 0
    ? await revealDir(path.slice(0, idx), { scroll: false })
    : treeEl;
  if (!container) return false;
  const row = container.querySelector(':scope > .tr.file[data-file="' + CSS.escape(path) + '"]');
  if (!row) return false;
  selectTreeRow(row);
  row.scrollIntoView({ block: 'center' });
  return true;
}

export async function expandDirtyDirs(container = treeEl, version = expansionVersion, seen = new Set()) {
  const isCurrent = () => version === expansionVersion && treeEl.classList.contains('changed-only');
  if (!isCurrent()) return;
  const dirtyRows = Array.from(container.querySelectorAll('.tr.dir.dirty'));
  await Promise.all(dirtyRows.map(async dirRow => {
    if (!isCurrent()) return;
    const path = dirRow.dataset.dir;
    if (!path || seen.has(path)) return;
    seen.add(path);
    const kids = treeEl.querySelector('[data-kids="' + CSS.escape(path) + '"]');
    if (!kids) return;

    dirRow.classList.add('open');
    kids.classList.add('open');
    openDirs.add(path);

    if (!kids.dataset.loaded) {
      const loaded = await drawTree(path, kids, path.split('/').length, isCurrent);
      if (!isCurrent()) return;
      if (loaded) {
        kids.dataset.loaded = '1';
      } else {
        dirRow.classList.remove('open');
        kids.classList.remove('open');
        openDirs.delete(path);
        return;
      }
    }

    await expandDirtyDirs(kids, version, seen);
  }));
}

export async function patchTreeGitStatus(statuses = {}, dirtyDirs = {}, staged = {}, yourStatuses = {}, yourDirtyDirs = {}, partial = {}) {
  // Check if any changed files belong to an open directory (or root) but don't have a DOM element yet,
  // or if any previously deleted files are now clean (so they should disappear from the tree).
  let needRefresh = false;
  for (const [p, code] of Object.entries(statuses)) {
    const fileRow = treeEl.querySelector('[data-file="' + CSS.escape(p) + '"]');
    if (!fileRow) {
      const lastSlash = p.lastIndexOf('/');
      const parentDir = lastSlash >= 0 ? p.slice(0, lastSlash) : '';
      if (parentDir === '' || openDirs.has(parentDir)) {
        needRefresh = true;
        break;
      }
    }
  }

  if (!needRefresh) {
    const dirtyFiles = treeEl.querySelectorAll('.tr.file.dirty');
    for (const fileRow of dirtyFiles) {
      const p = fileRow.dataset.file;
      if (!statuses[p] && fileRow.classList.contains('git-D')) {
        needRefresh = true;
        break;
      }
    }
  }

  if (needRefresh) {
    await refreshTree();
    if (inGitMode()) await expandDirtyDirs();
    markTreeCleanState();
    return;
  }

  // 1. Update folder dirty and your-dirty classes
  const dirRows = treeEl.querySelectorAll('.tr.dir');
  for (const dirRow of dirRows) {
    const p = dirRow.dataset.dir;
    dirRow.classList.toggle('dirty', !!dirtyDirs[p]);
    dirRow.classList.toggle('your-dirty', !!(S.meta?.pr && yourDirtyDirs[p]));
  }

  // 2. Clear stale dirty/status markers on files that are now clean
  const dirtyFiles = treeEl.querySelectorAll('.tr.file.dirty');
  for (const fileRow of dirtyFiles) {
    const p = fileRow.dataset.file;
    if (!statuses[p]) {
      fileRow.classList.remove('dirty', 'is-staged', 'git-M', 'git-A', 'git-D', 'git-untracked', 'git-R', 'your-change');
      const badge = fileRow.querySelector('.gs');
      if (badge) badge.remove();
      const youTag = fileRow.querySelector('.gs-you-tag');
      if (youTag) youTag.remove();
      const tick = fileRow.querySelector('.stage-tick');
      if (tick) tick.remove();
    }
  }

  // 3. Update or apply badges + stage tick for changed files
  for (const [p, code] of Object.entries(statuses)) {
    const fileRow = treeEl.querySelector('[data-file="' + CSS.escape(p) + '"]');
    if (!fileRow) continue;
    const g = GIT_STATUS[code];
    const isYou = !!(S.meta?.pr && yourStatuses[p]);
    fileRow.classList.remove('git-M', 'git-A', 'git-D', 'git-untracked', 'git-R');
    fileRow.classList.toggle('your-change', isYou);
    if (code) fileRow.dataset.st = code; else delete fileRow.dataset.st;
    if (yourStatuses[p]) fileRow.dataset.yst = yourStatuses[p]; else delete fileRow.dataset.yst;
    if (g) {
      fileRow.classList.add('dirty', g[0]);
      let badge = fileRow.querySelector('.gs');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'gs';
        fileRow.appendChild(badge);
      }
      badge.classList.toggle('gs-you', isYou);
      badge.title = isYou ? 'Your change (' + yourStatuses[p] + '), git: ' + g[1] : 'git: ' + g[1];
      badge.textContent = code;

      let youTag = fileRow.querySelector('.gs-you-tag');
      if (isYou) {
        if (!youTag) {
          youTag = document.createElement('span');
          youTag.className = 'gs-you-tag';
          youTag.title = 'Modified by you in this review session';
          youTag.textContent = 'YOU';
          badge.after(youTag);
        }
      } else if (youTag) {
        youTag.remove();
      }

      const showTick = committedInTree() ? !!yourStatuses[p] : true;
      const isStaged = !!(showTick && staged[p]);
      const isPartial = isStaged && !!partial[p];
      fileRow.classList.toggle('is-staged', isStaged);
      let tick = fileRow.querySelector('.stage-tick');
      if (showTick) {
        if (!tick) {
          tick = document.createElement('button');
          tick.type = 'button';
          tick.className = 'stage-tick';
          tick.dataset.stage = p;
          fileRow.appendChild(tick);
        }
        tick.classList.toggle('staged', isStaged);
        tick.classList.toggle('partial', isPartial);
        tick.setAttribute('aria-pressed', isStaged ? 'true' : 'false');
        tick.title = stageTickTitle(isStaged, isPartial);
      } else if (tick) {
        tick.remove();
      }
    } else {
      fileRow.classList.remove('dirty', 'is-staged', 'your-change');
      const badge = fileRow.querySelector('.gs');
      if (badge) badge.remove();
      const youTag = fileRow.querySelector('.gs-you-tag');
      if (youTag) youTag.remove();
      const tick = fileRow.querySelector('.stage-tick');
      if (tick) tick.remove();
    }
    const menuBtn = fileRow.querySelector('.tr-menu-btn');
    if (menuBtn) fileRow.appendChild(menuBtn);
  }

  // Clean up any remaining .your-change on files no longer in yourStatuses
  const yourFiles = treeEl.querySelectorAll('.tr.file.your-change');
  for (const fileRow of yourFiles) {
    const p = fileRow.dataset.file;
    if (!yourStatuses[p]) {
      fileRow.classList.remove('your-change');
      fileRow.querySelector('.gs')?.classList.remove('gs-you');
      fileRow.querySelector('.gs-you-tag')?.remove();
      if (S.meta?.pr) {
        fileRow.querySelector('.stage-tick')?.remove();
      }
    }
  }

  relabelTreeBadges();
  markTreeCleanState();
}

/* Whether the Git view has anything to show. Unpushed commits count: once you
   commit, the working tree goes clean but the commits are still unreviewed, and
   the Unpushed section under the tree (unpushed.js, which owns S.unpushedCount)
   is exactly where they show up. */
/* In Git view with a clean working tree the tree renders nothing (every row is
   filtered out), so it stops claiming the sidebar's spare height and says why.
   The Unpushed section below it is then the whole of the view. */
export function markTreeCleanState() {
  const hasDirtyRows = !!treeEl?.querySelector('.tr.file.dirty');
  const hasChanges = (S.meta?.gitChanges > 0) || hasDirtyRows;
  treeEl?.classList.toggle('no-changes',
    treeEl?.classList.contains('changed-only') && !hasChanges);
}

export function hasGitView() {
  return !!(S.meta?.git && ((S.meta.gitChanges > 0) || (S.unpushedCount > 0) || S.meta?.pr));
}

export function inGitMode() {
  return !!treeEl?.classList.contains('changed-only');
}

export function updateSidebarToggleState() {
  const btnChanged = $('#btn-changed');
  if (!btnChanged) return;
  const available = hasGitView();
  btnChanged.disabled = !available;
  btnChanged.classList.toggle('disabled', !available);
  if (!S.meta?.git) {
    btnChanged.title = 'Git not available in workspace';
  } else if (!available) {
    btnChanged.title = 'There are no git modified files.';
  } else if (!(S.meta.gitChanges > 0)) {
    btnChanged.title = 'Git changes (working tree clean — showing unpushed commits)';
  } else {
    btnChanged.title = 'Git changes (show changed files only)';
  }
}

export async function setSidebarMode(mode, { expandDirty = true } = {}) {
  const btnChanged = $('#btn-changed');
  const btnFiles = $('#btn-files');
  const btnCollapse = $('#btn-collapse-tree');
  const btnExpand = $('#btn-expand-tree');
  updateSidebarToggleState();

  if (mode === 'git' && hasGitView()) {
    treeEl.classList.add('changed-only');
    btnChanged?.classList.add('active');
    btnFiles?.classList.remove('active');
    if (btnCollapse) btnCollapse.hidden = false;
    if (btnExpand) btnExpand.hidden = false;
    expansionVersion++;
    setExpandBusy(false);
    if (expandDirty) await expandDirtyDirs();
  } else {
    treeEl.classList.remove('changed-only');
    btnFiles?.classList.add('active');
    btnChanged?.classList.remove('active');
    if (btnCollapse) btnCollapse.hidden = false;
    if (btnExpand) btnExpand.hidden = false;
  }
  markTreeCleanState();
  // unpushed.js hangs its section off this; tree.js doesn't import it.
  emit('sidebar:mode', { mode: treeEl.classList.contains('changed-only') ? 'git' : 'files' });
}

export function closeTreeMenu() {
  activeTreeTarget = null;
  if (treeMenu && !treeMenu.hidden) treeMenu.hidden = true;
}

export function openTreeMenu(row, x, y) {
  closeTreeMenu();
  closeSelMenu();

  const isDir = row.classList.contains('dir') || row.dataset.dir !== undefined;
  const path = row.dataset.dir || row.dataset.file || '';
  if (!path) return;
  const name = path.split('/').pop() || path;
  activeTreeTarget = { path, isDir, name, row };

  if (!treeMenu) return;
  treeMenu.replaceChildren();

  const items = [];
  if (isDir) {
    items.push(
      { action: 'new-file', label: 'New File...' },
      { action: 'new-folder', label: 'New Folder...' },
    );
  }
  items.push(
    { action: 'copy-relative', label: 'Copy Relative Path' },
    { action: 'copy-name', label: isDir ? 'Copy Folder Name' : 'Copy File Name' },
    { action: 'copy-absolute', label: 'Copy Absolute Path' },
  );

  for (const item of items) {
    const btn = document.createElement('button');
    btn.className = 'sel-menu-item';
    btn.dataset.action = item.action;
    btn.setAttribute('role', 'menuitem');
    const label = document.createElement('span');
    label.textContent = item.label;
    btn.append(label);
    treeMenu.append(btn);
  }

  treeMenu.hidden = false;
  const w = treeMenu.offsetWidth, h = treeMenu.offsetHeight;
  treeMenu.style.left = Math.max(4, x + w > innerWidth - 4 ? x - w : x) + 'px';
  treeMenu.style.top = Math.max(4, y + h > innerHeight - 4 ? y - h : y) + 'px';
}

export function initTree() {
  updateSidebarToggleState();

  if (treeMenu) {
    treeMenu.addEventListener('mousedown', e => e.preventDefault());
    treeMenu.addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn || !activeTreeTarget) return;
      const { path, name } = activeTreeTarget;
      const act = btn.dataset.action;
      closeTreeMenu();

      if (act === 'new-file') {
        promptNewItem('file', path);
      } else if (act === 'new-folder') {
        promptNewItem('dir', path);
      } else if (act === 'copy-relative') {
        copyToClipboard(path, 'Copied ' + path);
      } else if (act === 'copy-name') {
        copyToClipboard(name, 'Copied ' + name);
      } else if (act === 'copy-absolute') {
        const root = S.meta?.root ? S.meta.root.replace(/\/+$/, '') : '';
        const fullPath = root ? (path.startsWith('/') ? path : root + '/' + path) : path;
        copyToClipboard(fullPath, 'Copied ' + fullPath);
      }
    });

    document.addEventListener('mousedown', e => {
      if (!treeMenu.hidden && !treeMenu.contains(e.target)) closeTreeMenu();
    }, true);
    addEventListener('keydown', e => { if (e.key === 'Escape') closeTreeMenu(); });
    addEventListener('resize', closeTreeMenu);
    addEventListener('blur', closeTreeMenu);
    document.addEventListener('scroll', closeTreeMenu, true);
  }

  $('#btn-collapse-tree')?.addEventListener('click', () => {
    collapseAllDirs();
  });

  $('#btn-expand-tree')?.addEventListener('click', () => {
    expandAllDirs();
  });

  $('#btn-changed')?.addEventListener('click', async () => {
    if (!hasGitView()) return;
    await setSidebarMode('git', { expandDirty: true });
  });

  $('#btn-files')?.addEventListener('click', async () => {
    await setSidebarMode('files');
  });

  treeEl.addEventListener('contextmenu', e => {
    const row = e.target.closest('[data-file], [data-dir]');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    openTreeMenu(row, e.clientX, e.clientY);
  });

  treeEl.addEventListener('click', async e => {
    const menuBtn = e.target.closest('.tr-menu-btn');
    if (menuBtn) {
      e.stopPropagation();
      e.preventDefault();
      const row = menuBtn.closest('[data-file], [data-dir]');
      if (row) {
        const at = menuBtn.getBoundingClientRect();
        openTreeMenu(row, at.right + 2, at.top);
      }
      return;
    }
    const tick = e.target.closest('.stage-tick');
    if (tick) {
      e.stopPropagation();
      e.preventDefault();
      const path = tick.dataset.stage;
      const wasPartial = tick.classList.contains('partial');
      const staged = wasPartial || !tick.classList.contains('staged');
      const applyOptimistic = s => {
        for (const el of $$('.stage-tick[data-stage="' + CSS.escape(path) + '"]')) {
          const partial = s !== staged && wasPartial; // only a rollback restores it
          el.classList.toggle('staged', s);
          el.classList.toggle('partial', partial);
          el.setAttribute('aria-pressed', s ? 'true' : 'false');
          el.title = stageTickTitle(s, partial);
          el.closest('.tr.file')?.classList.toggle('is-staged', s);
        }
      };
      applyOptimistic(staged);
      try {
        const res = await apiPostJson(staged ? '/api/git/stage' : '/api/git/unstage', { path });
        if (res && res.git !== undefined) {
          await handleGitStatus(res);
        } else {
          await triggerRefresh();
        }
      } catch (err) {
        applyOptimistic(!staged);
        emit('git:error', { title: staged ? 'Could not stage' : 'Could not unstage', message: err.message || '' });
      }
      return;
    }
    const dirRow = e.target.closest('[data-dir]');
    if (dirRow) {
      expansionVersion++;
      setExpandBusy(false);
      const path = dirRow.dataset.dir;
      const kids = treeEl.querySelector('[data-kids="' + CSS.escape(path) + '"]');
      if (!kids) return;
      const open = dirRow.classList.toggle('open');
      kids.classList.toggle('open', open);
      if (open) {
        openDirs.add(path);
        if (!kids.dataset.loaded) {
          const loaded = await drawTree(path, kids, path.split('/').length);
          if (loaded) kids.dataset.loaded = '1';
          else {
            dirRow.classList.remove('open');
            kids.classList.remove('open');
            openDirs.delete(path);
          }
        }
      } else openDirs.delete(path);
      return;
    }
    const f = e.target.closest('[data-file]');
    if (f) {
      selectTreeRow(f);
      // The scope picks the section: "Yours" opens Your changes with the PR's
      // folded, "PR changes" the reverse -- also for a tab that is already open
      // and has been toggled the other way.
      const t = S.tabs.find(x => x.path === f.dataset.file);
      if (t) focusDiffScope(t);
      openFile(f.dataset.file).then(() => { if (t) syncDiffView(); });
    }
  });

  on('tab:activated', ({ doc }) => {
    if (autoRevealSuppressed) return;
    if (!doc || !doc.path || !isAutoRevealEnabled()) return;
    if (document.body.classList.contains('side-hidden')) return;
    revealFile(doc.path);
  });
}

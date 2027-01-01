// web/src/panels.js
import { $, $$, S, api } from './state.js';
import { layout, render } from './renderer.js';
import { updateStatus } from './status.js';
import { loadOutline } from './outline.js';
import { treeEl, refreshTree, setSidebarMode, hasGitView, inGitMode } from './tree.js';
import { reloadOpenTabs } from './tabs.js';
import { showToast } from './ui.js';
import { refreshUnpushed } from './unpushed.js';

export async function showPanel(name) {
  const wasHidden = document.body.classList.contains('side-hidden');
  if (wasHidden) document.body.classList.remove('side-hidden');
  if (name === 'files' && inGitMode()) {
    await setSidebarMode('files');
  }
  if (wasHidden) {
    layout();
    render();
  }
}

export async function reindexWorkspace() {
  const btn = $('#btn-reindex');
  const svg = btn?.querySelector('svg');
  if (svg) svg.classList.add('spin');
  try {
    const j = await api('/api/reindex');
    S.meta.files = j.files; S.meta.indexMs = j.indexMs;
    if (j.gitChanges !== undefined) S.meta.gitChanges = j.gitChanges;
    if (j.gitFiles !== undefined) S.meta.gitFiles = j.gitFiles;
    // A refresh re-reads the unpushed list too: commits may have been made,
    // amended or pushed from a terminal since the last git-status tick, and
    // hasGitView() below counts them.
    await refreshUnpushed();
    await setSidebarMode(hasGitView() ? 'git' : 'files');
    await refreshTree();
    await reloadOpenTabs();
    updateStatus();
    showToast('✓', 'Workspace refreshed');
  } catch (e) {
    showToast('!', 'Refresh failed: ' + e.message);
  } finally {
    if (svg) svg.classList.remove('spin');
  }
}

export function initPanels() {
  $('#btn-reindex').addEventListener('click', reindexWorkspace);

  // Sidebar header overflow menu (⋯)
  const moreBtn = $('#btn-side-more');
  const moreMenu = $('#side-more-menu');
  if (moreBtn && moreMenu) {
    const closeMore = () => {
      moreMenu.hidden = true;
      moreBtn.setAttribute('aria-expanded', 'false');
    };
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = moreMenu.hidden;
      moreMenu.hidden = !opening;
      moreBtn.setAttribute('aria-expanded', String(opening));
    });
    moreMenu.addEventListener('click', () => closeMore());
    document.addEventListener('click', (e) => {
      if (!moreMenu.hidden && !e.target.closest('.side-more-wrap')) closeMore();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !moreMenu.hidden) closeMore();
    });
  }

  /* sidebar resize */
  (() => {
    const rz = $('#resizer'); let dragging = false;
    rz.addEventListener('mousedown', e => { dragging = true; rz.classList.add('drag'); e.preventDefault(); });
    addEventListener('mousemove', e => {
      if (!dragging) return;
      $('#side').style.width = Math.max(170, Math.min(620, e.clientX)) + 'px';
    });
    addEventListener('mouseup', () => { if (dragging) { dragging = false; rz.classList.remove('drag'); layout(); render(); } });
  })();
}

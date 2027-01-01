// web/src/modes.js
// Unified tab view switcher: pinned Overview/Understand tab <-> File/Diff tabs.
import { $ } from './state.js';
import { openFile, drawTabs } from './tabs.js';
import { setUnderstandHandler } from './selbar.js';
import {
  initCodeUnderstanding,
  loadCodeUnderstanding,
  showOverview,
  disconnectUnderstandingStream,
  setUnderstandingHooks,
  queueUnderstandingTarget,
} from './understanding.js';

let currentMode = 'understanding'; // 'code' | 'understanding'

export function getMode() {
  return currentMode;
}

export function setMode(mode, { resetToOverview = false } = {}) {
  if (mode !== 'code' && mode !== 'understanding') mode = 'code';
  currentMode = mode;

  const understandingView = $('#understanding-view');
  const editorEl = $('#editor');
  const viewSwitches = $('#view-switches');
  const cuControls = $('#cu-top-controls');

  document.body.classList.toggle('in-understanding-mode', mode === 'understanding');
  if (viewSwitches) viewSwitches.hidden = mode !== 'code';
  if (cuControls) cuControls.hidden = mode !== 'understanding';

  if (mode === 'understanding') {
    if (editorEl) editorEl.hidden = true;
    if (understandingView) understandingView.hidden = false;
    drawTabs();
    if (resetToOverview) {
      showOverview();
    } else {
      loadCodeUnderstanding();
    }
  } else {
    if (editorEl) editorEl.hidden = false;
    if (understandingView) understandingView.hidden = true;
    disconnectUnderstandingStream();
    drawTabs();
  }
}

export function initModes() {
  setUnderstandingHooks({
    jumpToCode: (path, line) => {
      setMode('code');
      if (path) openFile(path, { line: line || 1 });
    },
  });

  setUnderstandHandler((info) => {
    if (!info?.path) return;
    queueUnderstandingTarget({
      path: info.path,
      mode: info.l1 && info.l2 ? 'selection' : 'file',
      startLine: info.l1 || 0,
      endLine: info.l2 || 0,
    });
    if (currentMode === 'understanding') {
      loadCodeUnderstanding();
    } else {
      setMode('understanding');
    }
  });

  initCodeUnderstanding();

  const syncExpandBtn = () => {
    const exp = $('#btn-expand-side');
    if (!exp) return;
    const collapsed = currentMode === 'understanding'
      ? $('#cu-thread-rail')?.classList.contains('collapsed')
      : document.body.classList.contains('side-hidden');
    exp.hidden = !collapsed;
  };
  const toggleSidebar = () => {
    if (currentMode === 'understanding') {
      $('#cu-thread-rail')?.classList.toggle('collapsed');
    } else {
      document.body.classList.toggle('side-hidden');
    }
    syncExpandBtn();
  };
  $('#btn-toggle-side')?.addEventListener('click', toggleSidebar);
  $('#btn-expand-side')?.addEventListener('click', toggleSidebar);
  syncExpandBtn();

  // Keyboard shortcuts: Mod+Shift+U (Overview / Understand), Mod+Shift+C (active file tab)
  window.addEventListener('keydown', (e) => {
    const isEditable = (el) => {
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
    };
    if (isEditable(document.activeElement) || isEditable(e.target)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && (e.key === 'U' || e.key === 'u')) {
      e.preventDefault();
      setMode(currentMode === 'understanding' ? 'code' : 'understanding');
    } else if (mod && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
      e.preventDefault();
      setMode('code');
    }
  }, true);
}

// web/src/modes.js
// Workplace mode switcher: Code Mode <-> Code Understanding Mode.
import { $ } from './state.js';
import { openFile } from './tabs.js';
import { setUnderstandHandler } from './selbar.js';
import {
  initCodeUnderstanding,
  loadCodeUnderstanding,
  disconnectUnderstandingStream,
  setUnderstandingHooks,
  queueUnderstandingTarget,
} from './understanding.js';

let currentMode = 'code'; // 'code' | 'understanding'
let lastJumpContext = null; // { path, line, label }

export function getMode() {
  return currentMode;
}

export function setMode(mode) {
  if (mode !== 'code' && mode !== 'understanding') mode = 'code';
  currentMode = mode;

  const btnCode = $('#btn-mode-code');
  const btnUnderstanding = $('#btn-mode-understanding');
  const understandingView = $('#understanding-view');
  const editorEl = $('#editor');
  const returnPill = $('#review-return-pill');
  const viewSwitches = $('#view-switches');

  document.body.classList.toggle('in-understanding-mode', mode === 'understanding');
  if (btnCode) btnCode.classList.toggle('active', mode === 'code');
  if (btnUnderstanding) btnUnderstanding.classList.toggle('active', mode === 'understanding');
  if (viewSwitches) viewSwitches.hidden = mode !== 'code';

  if (mode === 'understanding') {
    if (editorEl) editorEl.hidden = true;
    if (understandingView) understandingView.hidden = false;
    if (returnPill) returnPill.hidden = true;
    loadCodeUnderstanding();
  } else {
    if (editorEl) editorEl.hidden = false;
    if (understandingView) understandingView.hidden = true;
    disconnectUnderstandingStream();
    if (lastJumpContext && returnPill) {
      returnPill.hidden = false;
      const lbl = $('#review-return-label');
      if (lbl) lbl.textContent = `Jumped from: ${lastJumpContext.label || 'Code Understanding'}`;
    }
  }
}

export function initModes() {
  setUnderstandingHooks({
    jumpToCode: (path, line, label) => {
      lastJumpContext = { path, line, label: label || 'Code Understanding' };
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

  const btnCode = $('#btn-mode-code');
  const btnUnderstanding = $('#btn-mode-understanding');
  if (btnCode) btnCode.onclick = () => setMode('code');
  if (btnUnderstanding) btnUnderstanding.onclick = () => setMode('understanding');

  const returnBtn = $('#btn-return-to-review');
  if (returnBtn) {
    returnBtn.onclick = () => {
      lastJumpContext = null;
      setMode('understanding');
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

  // Keyboard shortcuts: Mod+Shift+U (Code Understanding), Mod+Shift+C (Code),
  // and Alt+Left / Cmd+Left in Code mode to return to Code Understanding after jumping from a flow box.
  window.addEventListener('keydown', (e) => {
    const isEditable = (el) => {
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
    };
    if (isEditable(document.activeElement) || isEditable(e.target)) return;
    if (currentMode === 'code' && lastJumpContext &&
        (e.altKey || e.metaKey) && !e.ctrlKey && !e.shiftKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopImmediatePropagation();
      lastJumpContext = null;
      setMode('understanding');
      return;
    }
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

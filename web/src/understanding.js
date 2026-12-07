// web/src/understanding.js
// Split Code / PR Diff <-> ape-write-pseudocode understanding workspace.
import { $, $$, S, esc, api, apiPostJson } from './state.js';
import { thrMd } from './thread.js';
import { onStream, watchThread } from './stream.js';
import { showToast, copyToClipboard } from './ui.js';

let cuMeta = null;         // GET /api/understanding response (changed files, entrypoints, PR info)
let cuTarget = null;       // { path, mode: 'file'|'diff'|'selection', startLine, endLine, diffAvailable }
let cuPendingTarget = null; // explicitly requested target before opening the view
let cuThread = null;       // { id, t, release, cacheKey, cachedSaved }
let cuRawPseudo = '';      // latest raw pseudocode markdown/text
let cuPseudoLines = [];    // parsed pseudocode lines for bidirectional linking
let cuPinnedRange = null;  // { start, end }
let cuRailCollapsed = false;
let cuRequestSeq = 0;

let cuHooks = {
  jumpToCode: () => {},
  openReview: () => {}
};

export function setUnderstandingHooks(h) {
  cuHooks = { ...cuHooks, ...h };
}

export function initCodeUnderstanding() {
  const toggleRail = $('#cu-toggle-rail');
  if (toggleRail) {
    toggleRail.onclick = () => {
      cuRailCollapsed = !cuRailCollapsed;
      syncRailVisibility();
    };
  }

  const openCodeBtn = $('#cu-open-in-code');
  if (openCodeBtn) {
    openCodeBtn.onclick = () => {
      if (!cuTarget?.path) return;
      const line = cuPinnedRange?.start || cuTarget.startLine || 1;
      cuHooks.jumpToCode(cuTarget.path, line, 'Code Understanding');
    };
  }

  $$('.cu-mode-btn').forEach(btn => {
    btn.onclick = () => {
      const m = btn.dataset.cuMode;
      if (!cuTarget?.path || !m) return;
      if (m === 'diff' && !cuTarget.diffAvailable) return;
      openUnderstandingFor({ path: cuTarget.path, mode: m, force: false });
    };
  });

  const clearSelBtn = $('#cu-clear-selection');
  if (clearSelBtn) {
    clearSelBtn.onclick = () => {
      if (!cuTarget?.path) return;
      openUnderstandingFor({ path: cuTarget.path, mode: 'file', force: false });
    };
  }

  const copyBtn = $('#cu-copy-pseudo');
  if (copyBtn) {
    copyBtn.onclick = () => {
      const clean = extractCleanPseudocodeText(cuRawPseudo);
      if (!clean) return;
      copyToClipboard(clean, 'Copied pseudocode', copyBtn);
    };
  }

  const btnRefresh = $('#btn-refresh-understanding');
  if (btnRefresh) {
    btnRefresh.onclick = () => {
      if (cuTarget?.path) {
        openUnderstandingFor({ ...cuTarget, force: true });
      } else {
        loadCodeUnderstanding(true);
      }
    };
  }

  const filterInput = $('#cu-file-filter');
  if (filterInput) {
    filterInput.oninput = () => renderFileRail();
  }

  const followInput = $('#cu-followup-input');
  const followSend = $('#cu-followup-send');
  if (followInput && followSend) {
    followSend.onclick = () => sendFollowup();
    followInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendFollowup();
      }
    };
  }

  initSplitResizer();

  // Stream live updates for the active pseudocode thread
  let paintRAF = 0;
  const paint = () => {
    if (paintRAF) return;
    paintRAF = requestAnimationFrame(() => {
      paintRAF = 0;
      if (cuThread?.t) handleThreadUpdate(cuThread.t);
    });
  };
  const turnOf = (d) => {
    const turns = cuThread?.t?.turns || cuThread?.t?.Turns || [];
    return turns.find(x => (x.id || x.ID) === d.turn);
  };
  onStream('thread:thread', ({ id, data }) => {
    if (cuThread?.id !== id) return;
    cuThread.t = data;
    paint();
  });
  onStream('thread:delta', ({ id, data: d }) => {
    if (cuThread?.id !== id) return;
    const turn = turnOf(d);
    if (!turn) return;
    turn.reply = (turn.reply || '') + d.text;
    paint();
  });
  onStream('thread:tool', ({ id, data: d }) => {
    if (cuThread?.id !== id) return;
    const turn = turnOf(d);
    if (!turn) return;
    (turn.tools = turn.tools || []).push(d.text);
    paint();
  });

  // Clicking file:line links inside follow-up answers jumps to Code mode
  document.addEventListener('click', (e) => {
    const link = e.target?.closest?.('a.thr-link');
    if (!link || !link.dataset.path) return;
    if (!link.closest('#understanding-view')) return;
    e.preventDefault();
    cuHooks.jumpToCode(link.dataset.path, parseInt(link.dataset.line, 10) || 1, 'Code Understanding');
  });
}

function initSplitResizer() {
  const resizer = $('#cu-split-resizer');
  const split = $('#cu-split');
  const codePane = $('#cu-code-pane');
  if (!resizer || !split || !codePane) return;

  let dragging = false;
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(25, Math.min(75, ((e.clientX - rect.left) / rect.width) * 100));
    codePane.style.flex = `0 0 ${pct.toFixed(2)}%`;
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });
}

export function disconnectUnderstandingStream() {
  if (cuThread?.release) cuThread.release();
  if (cuThread) cuThread.release = null;
}

function syncRailVisibility() {
  const rail = $('#cu-file-rail');
  const btn = $('#cu-toggle-rail');
  if (rail) rail.classList.toggle('collapsed', cuRailCollapsed);
  if (btn) btn.classList.toggle('active', !cuRailCollapsed);
}

// Queue a specific target (used when switching from Code mode / selection bar).
export function queueUnderstandingTarget(opts) {
  cuPendingTarget = opts ? { ...opts } : null;
}

export async function loadCodeUnderstanding(showFeedback = false) {
  const scope = (S.meta?.pr || (S.meta?.gitChanges > 0)) ? 'changes' : 'codebase';
  try {
    cuMeta = await api(`/api/understanding?scope=${encodeURIComponent(scope)}`);
    if (!cuMeta.hasChanges && scope === 'changes') {
      cuMeta = await api('/api/understanding?scope=codebase');
    }
  } catch (err) {
    cuMeta = cuMeta || { changed: [], entrypoints: [], prMode: !!S.meta?.pr, hasChanges: false };
  }

  // Collapse the file rail by default if there are no changed files and we already have a target;
  // keep it open in PR / changes mode so stepping through PR files is effortless.
  syncRailVisibility();
  renderFileRail();

  // Decide which file/selection to display:
  // 1. Explicit pending target (e.g. from selection bar "Explain (Pseudocode)")
  if (cuPendingTarget?.path) {
    const next = cuPendingTarget;
    cuPendingTarget = null;
    await openUnderstandingFor(next);
    return;
  }

  // 2. Currently active file from Code mode (if different from what we're already showing, or nothing loaded yet)
  const activeTab = S.tabs?.[S.active];
  if (activeTab?.path && !activeTab.image) {
    const sameFile = cuTarget?.path === activeTab.path;
    if (!sameFile || showFeedback) {
      const preferDiff = !!(S.meta?.pr && activeTab.diffAvailable);
      await openUnderstandingFor({
        path: activeTab.path,
        mode: preferDiff ? 'diff' : 'file',
        force: showFeedback
      });
      return;
    }
    return;
  }

  // 3. If already viewing a file, keep it (unless force refresh)
  if (cuTarget?.path) {
    if (showFeedback) {
      await openUnderstandingFor({ ...cuTarget, force: true });
    }
    return;
  }

  // 4. In PR or local changes mode, auto-open the first changed file in diff mode
  if (cuMeta?.changed && cuMeta.changed.length > 0) {
    await openUnderstandingFor({
      path: cuMeta.changed[0].path,
      mode: 'diff',
      force: false
    });
    return;
  }

  // 5. Cold open: show lightweight file picker / entrypoints
  renderColdOpenEmpty();
}

export async function openUnderstandingFor({ path, mode = 'file', startLine = 0, endLine = 0, force = false } = {}) {
  if (!path) return;
  const seq = ++cuRequestSeq;
  cuPinnedRange = null;
  cuPseudoLines = [];
  cuRawPseudo = '';

  const emptyEl = $('#cu-empty');
  const splitEl = $('#cu-split');
  if (emptyEl) emptyEl.hidden = true;
  if (splitEl) splitEl.hidden = false;

  cuTarget = {
    path,
    mode,
    startLine: startLine || 0,
    endLine: endLine || 0,
    diffAvailable: false
  };

  updateHeaderControls();
  renderFileRail();

  const codeBody = $('#cu-code-body');
  const pseudoBody = $('#cu-pseudo-body');
  if (codeBody) {
    codeBody.innerHTML = '<div class="cu-pane-loading"><span class="review-spinner"></span> Loading code...</div>';
  }
  if (pseudoBody) {
    pseudoBody.innerHTML = '<div class="cu-pane-loading"><span class="review-spinner"></span> Generating pseudocode...</div>';
  }
  setPseudoStatus('Generating...', 'loading');

  // Load left pane (code + diff availability) and trigger right pane pseudocode in parallel
  const leftPromise = loadLeftCodePane(path, mode, startLine, endLine, seq);
  const rightPromise = requestPseudocode(path, mode, startLine, endLine, force, seq);
  await Promise.allSettled([leftPromise, rightPromise]);
}

async function loadLeftCodePane(path, requestedMode, startLine, endLine, seq) {
  const codeBody = $('#cu-code-body');
  const titleEl = $('#cu-code-pane-title');
  const metaEl = $('#cu-code-pane-meta');
  try {
    // Check diff first if requested or to know whether Diff toggle should be visible
    let diffData = null;
    try {
      diffData = await api(`/api/diff?path=${encodeURIComponent(path)}`);
    } catch {}
    if (seq !== cuRequestSeq) return;

    const diffAvail = !!(diffData && diffData.available);
    if (cuTarget) cuTarget.diffAvailable = diffAvail;

    const effectiveMode = (requestedMode === 'diff' && diffAvail) ? 'diff' : requestedMode === 'selection' ? 'selection' : 'file';
    if (cuTarget) cuTarget.mode = effectiveMode;
    updateHeaderControls();

    if (effectiveMode === 'diff' && diffData) {
      const hunks = (S.meta?.pr && diffData.prHunks && diffData.prHunks.length > 0)
        ? diffData.prHunks
        : (diffData.hunks || []);
      if (titleEl) titleEl.textContent = S.meta?.pr ? 'PR Diff' : 'Changes Diff';
      if (metaEl) metaEl.textContent = `${hunks.length} hunk${hunks.length === 1 ? '' : 's'}`;
      renderLeftDiff(codeBody, hunks);
      return;
    }

    // Load full file syntax-highlighted lines from /api/file
    const fileData = await api(`/api/file?path=${encodeURIComponent(path)}&start=1&count=2000`);
    if (seq !== cuRequestSeq) return;
    const lines = fileData.lines || [];
    if (titleEl) titleEl.textContent = effectiveMode === 'selection' ? 'Selected Code' : 'Code';
    if (metaEl) {
      metaEl.textContent = effectiveMode === 'selection' && startLine && endLine
        ? `L${startLine}–L${endLine} of ${fileData.total || lines.length} lines`
        : `${fileData.total || lines.length} lines${fileData.lang ? ' · ' + fileData.lang : ''}`;
    }
    renderLeftSource(codeBody, lines, effectiveMode === 'selection' ? startLine : 0, effectiveMode === 'selection' ? endLine : 0);
  } catch (err) {
    if (seq !== cuRequestSeq) return;
    if (codeBody) {
      codeBody.innerHTML = `<div class="cu-pane-error">Could not load ${esc(path)}: ${esc(err.message || String(err))}</div>`;
    }
  }
}

function renderLeftSource(container, htmlLines, selStart, selEnd) {
  if (!container) return;
  if (!htmlLines || htmlLines.length === 0) {
    container.innerHTML = '<div class="cu-pane-empty">File is empty.</div>';
    return;
  }
  const hasSel = selStart > 0 && selEnd >= selStart;
  const rows = htmlLines.map((html, idx) => {
    const ln = idx + 1;
    const inSel = hasSel && ln >= selStart && ln <= selEnd;
    const dimmed = hasSel && !inSel;
    return `<div class="cu-code-line${inSel ? ' cu-sel-range' : ''}${dimmed ? ' cu-dimmed' : ''}" data-line="${ln}"><span class="cu-ln">${ln}</span><span class="cu-lc">${html || ' '}</span></div>`;
  }).join('');
  container.innerHTML = `<div class="cu-code-lines">${rows}</div>`;
  wireLeftCodeInteractions(container);

  if (hasSel) {
    const targetRow = container.querySelector(`.cu-code-line[data-line="${selStart}"]`);
    if (targetRow) {
      requestAnimationFrame(() => targetRow.scrollIntoView({ block: 'center', behavior: 'auto' }));
    }
  }
}

function renderLeftDiff(container, hunks) {
  if (!container) return;
  if (!hunks || hunks.length === 0) {
    container.innerHTML = '<div class="cu-pane-empty">No diff hunks for this file.</div>';
    return;
  }
  const html = hunks.map(h => {
    const header = `<div class="cu-diff-hunk-head">${esc(h.header || h.Header || '')}</div>`;
    const rows = (h.rows || h.Rows || []).map(r => {
      const type = r.type || r.Type || 'ctx';
      const oldLn = r.oldLine || r.OldLine || '';
      const newLn = r.newLine || r.NewLine || '';
      const lineAttr = type === 'del' ? (oldLn || '') : (newLn || oldLn || '');
      const sign = type === 'add' ? '+' : type === 'del' ? '-' : ' ';
      const body = r.html ?? r.HTML ?? '';
      return `<div class="cu-code-line cu-diff-${type}" data-line="${lineAttr}" data-diff-type="${type}"><span class="cu-ln cu-ln-old">${oldLn}</span><span class="cu-ln cu-ln-new">${newLn}</span><span class="cu-diff-sign">${sign}</span><span class="cu-lc">${body || ' '}</span></div>`;
    }).join('');
    return `<div class="cu-diff-hunk">${header}${rows}</div>`;
  }).join('');
  container.innerHTML = `<div class="cu-code-lines cu-diff-lines">${html}</div>`;
  wireLeftCodeInteractions(container);
}

function wireLeftCodeInteractions(container) {
  container.addEventListener('mouseover', (e) => {
    const row = e.target?.closest?.('.cu-code-line');
    if (!row) return;
    const ln = parseInt(row.dataset.line, 10);
    if (!ln) return;
    highlightPseudoForSourceLine(ln, 'hover');
  });
  container.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget || !container.contains(e.relatedTarget)) {
      clearLinkedClass('cu-linked-hover');
    }
  });
  container.addEventListener('click', (e) => {
    const row = e.target?.closest?.('.cu-code-line');
    if (!row) return;
    const ln = parseInt(row.dataset.line, 10);
    if (!ln) return;
    const matchIdx = findPseudoIndexForSourceLine(ln);
    if (matchIdx >= 0) {
      const p = cuPseudoLines[matchIdx];
      cuPinnedRange = { start: p.startLine, end: p.endLine };
      applyLinkedRange(p.startLine, p.endLine, 'cu-linked-active');
      const pEl = $(`#cu-pseudo-body .cu-pseudo-line[data-pidx="${matchIdx}"]`);
      if (pEl) pEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  });
}

async function requestPseudocode(path, mode, startLine, endLine, force, seq) {
  disconnectUnderstandingStream();
  cuThread = null;
  const followupEl = $('#cu-followup');
  if (followupEl) followupEl.hidden = true;

  try {
    const resp = await apiPostJson('/api/understanding/pseudocode', {
      path,
      mode,
      startLine: startLine || 0,
      endLine: endLine || 0,
      force: !!force
    });
    if (seq !== cuRequestSeq) return;

    if (resp.cached && resp.pseudocode) {
      cuRawPseudo = resp.pseudocode;
      renderPseudocodePane(resp.pseudocode, { running: false, cached: true, extraTurns: [] });
      setPseudoStatus('Cached', 'cached');
      updateHeaderControls();
      return;
    }

    const t = resp.thread;
    if (!t) {
      throw new Error('No thread returned from pseudocode endpoint');
    }
    const id = t.id || t.ID;
    cuThread = {
      id,
      t,
      release: watchThread(id),
      cacheKey: resp.cacheKey || '',
      cachedSaved: false
    };
    handleThreadUpdate(t);
  } catch (err) {
    if (seq !== cuRequestSeq) return;
    setPseudoStatus('Error', 'error');
    const pseudoBody = $('#cu-pseudo-body');
    if (pseudoBody) {
      pseudoBody.innerHTML = `<div class="cu-pane-error"><strong>Could not generate pseudocode</strong><p>${esc(err.message || String(err))}</p><p class="cu-err-hint">Configure a coding harness in Threads / Agent settings to enable live pseudocode generation.</p></div>`;
    }
  }
}

function handleThreadUpdate(t) {
  if (!t) return;
  const turns = t.turns || t.Turns || [];
  if (turns.length === 0) return;

  const first = turns[0];
  const reply = first.reply || first.Reply || '';
  const running = !!(first.running || first.Running);
  const error = first.error || first.Error || '';
  const extraTurns = turns.slice(1);
  const anyRunning = running || extraTurns.some(x => x.running || x.Running);

  cuRawPseudo = reply;
  renderPseudocodePane(reply, { running, error, cached: false, extraTurns });

  if (error) {
    setPseudoStatus('Error', 'error');
  } else if (anyRunning) {
    setPseudoStatus('Streaming...', 'loading');
  } else {
    setPseudoStatus('Synced', 'ready');
    // Save completed pseudocode in backend cache once
    if (cuThread && cuThread.cacheKey && !cuThread.cachedSaved && reply.trim()) {
      cuThread.cachedSaved = true;
      apiPostJson('/api/understanding/pseudocode/cache', {
        cacheKey: cuThread.cacheKey,
        pseudocode: reply
      }).catch(() => {});
    }
  }

  const followupEl = $('#cu-followup');
  if (followupEl && !running && reply.trim()) {
    followupEl.hidden = false;
  }
  updateHeaderControls();
}

async function sendFollowup() {
  const input = $('#cu-followup-input');
  if (!input) return;
  const msg = input.value.trim();
  if (!msg || !cuThread?.id) return;
  input.value = '';
  setPseudoStatus('Streaming...', 'loading');
  try {
    const prompt = `${msg}\n\nKeep the answer concise and use ape-write-pseudocode style with # L<start>-L<end> anchors where helpful.`;
    const t = await apiPostJson('/api/threads/send', { id: cuThread.id, message: prompt });
    cuThread.t = t;
    handleThreadUpdate(t);
  } catch (err) {
    showToast('Follow-up failed', err.message || String(err), 2500);
  }
}

// Extracts the pseudocode body from a fenced ```python ... ``` block (even while streaming).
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

// Parses ape-write-pseudocode lines and extracts trailing `# [+] L42-L58` anchors.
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

function highlightPseudoSyntax(code) {
  if (!code) return '&nbsp;';
  const trimmed = code.trim();
  const indentMatch = code.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : '';
  const rest = code.slice(indent.length);

  if (trimmed.startsWith('#')) {
    const ioMatch = rest.match(/^(#\s*(?:input|output):)(.*)$/i);
    if (ioMatch) {
      return `${esc(indent)}<span class="cu-ps-io">${esc(ioMatch[1])}</span><span class="cu-ps-comment">${esc(ioMatch[2])}</span>`;
    }
    return `${esc(indent)}<span class="cu-ps-comment">${esc(rest)}</span>`;
  }

  const defMatch = rest.match(/^(def)\s+([A-Za-z_][\w]*)(\([^)]*\))(:?)(.*)$/);
  if (defMatch) {
    return `${esc(indent)}<span class="cu-ps-kw">${esc(defMatch[1])}</span> <span class="cu-ps-fn">${esc(defMatch[2])}</span><span class="cu-ps-args">${esc(defMatch[3])}</span><span class="cu-ps-punct">${esc(defMatch[4])}</span>${esc(defMatch[5])}`;
  }

  // Highlight control keywords, method calls (obj.verb), standalone calls (verb(), and constants)
  let out = esc(rest);
  out = out.replace(/\b(if|elif|else|for|in|while|return|not|and|or|break|continue|pass)\b/g, '<span class="cu-ps-kw">$1</span>');
  out = out.replace(/\b([A-Z][A-Z0-9_]{2,})\b/g, '<span class="cu-ps-const">$1</span>');
  out = out.replace(/(\.)([a-z_][a-zA-Z0-9_]*)(\()/g, '$1<span class="cu-ps-call">$2</span>$3');
  out = out.replace(/^([a-z_][a-zA-Z0-9_]*)(\()/g, '<span class="cu-ps-call">$1</span>$2');
  return `${esc(indent)}${out}`;
}

function renderPseudocodePane(raw, { running = false, error = '', extraTurns = [] } = {}) {
  const container = $('#cu-pseudo-body');
  if (!container) return;

  if (!raw && running) {
    container.innerHTML = '<div class="cu-pane-loading"><span class="review-spinner"></span> Distilling logic into pseudocode...</div>';
    return;
  }
  if (!raw && error) {
    container.innerHTML = `<div class="cu-pane-error">${esc(error)}</div>`;
    return;
  }

  cuPseudoLines = parsePseudocodeLines(raw);
  const linesHtml = cuPseudoLines.map((p, idx) => {
    if (p.isBlank) {
      return `<div class="cu-pseudo-line cu-pseudo-blank" data-pidx="${idx}">&nbsp;</div>`;
    }
    const diffClass = p.diffTag === '+' ? ' cu-pdiff-add' : p.diffTag === '-' ? ' cu-pdiff-del' : p.diffTag === '~' ? ' cu-pdiff-mod' : '';
    const defClass = p.isDef ? ' cu-pseudo-def' : '';
    const hasLink = p.startLine > 0;
    const lineLabel = hasLink
      ? (p.endLine > p.startLine ? `L${p.startLine}–L${p.endLine}` : `L${p.startLine}`)
      : '';
    const diffBadge = p.diffTag
      ? `<span class="cu-pdiff-badge cu-pdiff-badge-${p.diffTag === '+' ? 'add' : p.diffTag === '-' ? 'del' : 'mod'}">${p.diffTag}</span>`
      : '';
    const anchorBadge = hasLink
      ? `<button type="button" class="cu-line-pill" data-start="${p.startLine}" data-end="${p.endLine}" title="Jump to ${lineLabel} in source">${lineLabel}</button>`
      : '';
    return `<div class="cu-pseudo-line${defClass}${diffClass}${hasLink ? ' cu-has-link' : ''}" data-pidx="${idx}" data-start="${p.startLine}" data-end="${p.endLine}">${diffBadge}<span class="cu-pseudo-code">${highlightPseudoSyntax(p.code)}</span>${anchorBadge}</div>`;
  }).join('');

  const followupsHtml = extraTurns.map(turn => {
    const q = turn.prompt || turn.Prompt || turn.message || turn.Message || '';
    const a = turn.reply || turn.Reply || '';
    const r = turn.running || turn.Running;
    return `
      <div class="cu-followup-turn">
        ${q ? `<div class="cu-followup-q">${esc(q.split('\n\nKeep the answer concise')[0])}</div>` : ''}
        <div class="cu-followup-a">${a ? thrMd(a) : (r ? '<span class="review-spinner"></span> Thinking...' : '')}</div>
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="cu-pseudo-lines">${linesHtml || '<div class="cu-pane-empty">Waiting for pseudocode...</div>'}</div>
    ${running ? '<div class="cu-pseudo-streaming"><span class="review-spinner"></span> Streaming pseudocode...</div>' : ''}
    ${error ? `<div class="cu-pane-error">${esc(error)}</div>` : ''}
    ${followupsHtml ? `<div class="cu-followup-list">${followupsHtml}</div>` : ''}
  `;

  wirePseudoInteractions(container);
  if (cuPinnedRange) {
    applyLinkedRange(cuPinnedRange.start, cuPinnedRange.end, 'cu-linked-active');
  }
}

function wirePseudoInteractions(container) {
  container.onmouseover = (e) => {
    const row = e.target?.closest?.('.cu-pseudo-line.cu-has-link');
    if (!row) return;
    const s = parseInt(row.dataset.start, 10);
    const en = parseInt(row.dataset.end, 10) || s;
    if (s > 0) applyLinkedRange(s, en, 'cu-linked-hover');
  };
  container.onmouseout = (e) => {
    if (!e.relatedTarget || !container.contains(e.relatedTarget)) {
      clearLinkedClass('cu-linked-hover');
    }
  };
  container.onclick = (e) => {
    const row = e.target?.closest?.('.cu-pseudo-line.cu-has-link');
    if (!row) return;
    const s = parseInt(row.dataset.start, 10);
    const en = parseInt(row.dataset.end, 10) || s;
    if (s > 0) {
      cuPinnedRange = { start: s, end: en };
      applyLinkedRange(s, en, 'cu-linked-active');
      scrollLeftToLine(s);
    }
  };
}

function clearLinkedClass(cls) {
  $$(`#understanding-view .${cls}`).forEach(el => el.classList.remove(cls));
}

function applyLinkedRange(start, end, cls) {
  clearLinkedClass(cls);
  if (!start || start <= 0) return;

  // Highlight matching source lines on the left
  const codeBody = $('#cu-code-body');
  if (codeBody) {
    codeBody.querySelectorAll('.cu-code-line').forEach(el => {
      const ln = parseInt(el.dataset.line, 10);
      if (ln >= start && ln <= end) el.classList.add(cls);
    });
  }

  // Highlight matching pseudocode lines on the right
  const pseudoBody = $('#cu-pseudo-body');
  if (pseudoBody) {
    pseudoBody.querySelectorAll('.cu-pseudo-line.cu-has-link').forEach(el => {
      const s = parseInt(el.dataset.start, 10);
      const en = parseInt(el.dataset.end, 10) || s;
      if (s <= end && en >= start) el.classList.add(cls);
    });
  }
}

function findPseudoIndexForSourceLine(ln) {
  // Prefer the tightest matching non-def line, falling back to a def block that covers `ln`.
  let bestIdx = -1;
  let bestSpan = Infinity;
  for (let i = 0; i < cuPseudoLines.length; i++) {
    const p = cuPseudoLines[i];
    if (p.startLine > 0 && ln >= p.startLine && ln <= p.endLine) {
      const span = (p.endLine - p.startLine) + (p.isDef ? 10000 : 0);
      if (span < bestSpan) {
        bestSpan = span;
        bestIdx = i;
      }
    }
  }
  return bestIdx;
}

function highlightPseudoForSourceLine(ln, kind) {
  const cls = kind === 'hover' ? 'cu-linked-hover' : 'cu-linked-active';
  const idx = findPseudoIndexForSourceLine(ln);
  if (idx >= 0) {
    const p = cuPseudoLines[idx];
    applyLinkedRange(p.startLine, p.endLine, cls);
  } else {
    clearLinkedClass(cls);
  }
}

function scrollLeftToLine(ln) {
  const codeBody = $('#cu-code-body');
  if (!codeBody) return;
  let el = codeBody.querySelector(`.cu-code-line[data-line="${ln}"]`);
  if (!el) {
    // In diff view, find nearest visible line >= ln
    const all = codeBody.querySelectorAll('.cu-code-line[data-line]');
    for (const row of all) {
      const rln = parseInt(row.dataset.line, 10);
      if (rln >= ln) { el = row; break; }
    }
  }
  if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function setPseudoStatus(text, kind) {
  const el = $('#cu-pseudo-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'cu-pseudo-status' + (kind ? ` cu-status-${kind}` : '');
}

function updateHeaderControls() {
  const pathEl = $('#cu-active-path');
  const selBadge = $('#cu-selection-badge');
  const openBtn = $('#cu-open-in-code');
  const viewSwitch = $('#cu-view-switch');
  const copyBtn = $('#cu-copy-pseudo');
  const clearSelBtn = $('#cu-clear-selection');

  const hasTarget = !!(cuTarget && cuTarget.path);
  if (pathEl) {
    pathEl.textContent = hasTarget ? cuTarget.path : 'Select a file';
    pathEl.title = hasTarget ? cuTarget.path : '';
  }
  if (openBtn) openBtn.hidden = !hasTarget;
  if (copyBtn) copyBtn.hidden = !extractCleanPseudocodeText(cuRawPseudo);

  const isSel = hasTarget && cuTarget.mode === 'selection' && cuTarget.startLine > 0;
  if (selBadge) {
    selBadge.hidden = !isSel;
    if (isSel) {
      selBadge.textContent = cuTarget.endLine > cuTarget.startLine
        ? `Selection L${cuTarget.startLine}–L${cuTarget.endLine}`
        : `Selection L${cuTarget.startLine}`;
    }
  }
  if (clearSelBtn) clearSelBtn.hidden = !isSel;

  if (viewSwitch) {
    viewSwitch.hidden = !hasTarget || !cuTarget.diffAvailable;
    $$('.cu-mode-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cuMode === cuTarget?.mode);
    });
  }
}

function renderFileRail() {
  const list = $('#cu-file-list');
  if (!list) return;

  const q = ($('#cu-file-filter')?.value || '').trim().toLowerCase();
  const changed = (cuMeta?.changed || []).filter(c => !q || c.path.toLowerCase().includes(q));
  const openTabs = (S.tabs || [])
    .filter(t => t.path && !t.image && (!q || t.path.toLowerCase().includes(q)))
    .map(t => ({ path: t.path, diffAvailable: !!t.diffAvailable }));
  const entrypoints = (cuMeta?.entrypoints || []).filter(ep => !q || ep.path.toLowerCase().includes(q));

  const seen = new Set();
  let html = '';

  if (changed.length > 0) {
    html += `<div class="cu-rail-group-title">${cuMeta?.prMode ? 'PR Changed Files' : 'Changed Files'} (${changed.length})</div>`;
    html += changed.map(ch => {
      seen.add(ch.path);
      const active = cuTarget?.path === ch.path ? ' active' : '';
      return `
        <button type="button" class="cu-rail-item${active}" data-cu-file="${esc(ch.path)}" data-cu-default-mode="diff" title="${esc(ch.path)}">
          <span class="cu-rail-name">${esc(ch.path.split('/').pop() || ch.path)}</span>
          <span class="cu-rail-dir">${esc(ch.path.includes('/') ? ch.path.slice(0, ch.path.lastIndexOf('/')) : '')}</span>
          <span class="cu-rail-stats"><span class="cu-stat-add">+${ch.additions}</span><span class="cu-stat-del">-${ch.deletions}</span></span>
        </button>
      `;
    }).join('');
  }

  const extraTabs = openTabs.filter(t => !seen.has(t.path));
  if (extraTabs.length > 0) {
    html += `<div class="cu-rail-group-title">Open Tabs</div>`;
    html += extraTabs.map(t => {
      seen.add(t.path);
      const active = cuTarget?.path === t.path ? ' active' : '';
      return `
        <button type="button" class="cu-rail-item${active}" data-cu-file="${esc(t.path)}" data-cu-default-mode="file" title="${esc(t.path)}">
          <span class="cu-rail-name">${esc(t.path.split('/').pop() || t.path)}</span>
          <span class="cu-rail-dir">${esc(t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : '')}</span>
        </button>
      `;
    }).join('');
  }

  const extraEntries = entrypoints.filter(ep => !seen.has(ep.path));
  if (extraEntries.length > 0) {
    html += `<div class="cu-rail-group-title">Key Entrypoints</div>`;
    html += extraEntries.map(ep => {
      const active = cuTarget?.path === ep.path ? ' active' : '';
      return `
        <button type="button" class="cu-rail-item${active}" data-cu-file="${esc(ep.path)}" data-cu-default-mode="file" title="${esc(ep.role)}">
          <span class="cu-rail-name">${esc(ep.path.split('/').pop() || ep.path)}</span>
          <span class="cu-rail-dir">${esc(ep.path)}</span>
        </button>
      `;
    }).join('');
  }

  if (!html) {
    html = '<div class="cu-rail-empty">No matching files.</div>';
  }

  list.innerHTML = html;
  list.querySelectorAll('[data-cu-file]').forEach(btn => {
    btn.onclick = () => {
      openUnderstandingFor({
        path: btn.dataset.cuFile,
        mode: btn.dataset.cuDefaultMode || 'file',
        force: false
      });
    };
  });
}

function renderColdOpenEmpty() {
  const emptyEl = $('#cu-empty');
  const splitEl = $('#cu-split');
  if (splitEl) splitEl.hidden = true;
  if (!emptyEl) return;
  emptyEl.hidden = false;

  const entries = (cuMeta?.entrypoints || []).slice(0, 8);
  emptyEl.innerHTML = `
    <div class="cu-empty-box">
      <h2>Understand Code with Pseudocode</h2>
      <p>Pick a file below (or select any code in <strong>Code</strong> mode and press <kbd>Alt+P</kbd>) to view the real code on the left and its high-level pseudocode on the right.</p>
      ${entries.length > 0 ? `
        <div class="cu-empty-grid">
          ${entries.map(ep => `
            <button type="button" class="cu-entry-card" data-cu-pick="${esc(ep.path)}">
              <div class="cu-entry-path">${esc(ep.path)}</div>
              <div class="cu-entry-role">${esc(ep.role)}</div>
            </button>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `;
  emptyEl.querySelectorAll('[data-cu-pick]').forEach(btn => {
    btn.onclick = () => openUnderstandingFor({ path: btn.dataset.cuPick, mode: 'file', force: false });
  });
}

// web/src/understanding.js
import { $, $$, S, esc, api, apiPostJson } from './state.js';
import { thrMd } from './thread.js';
import { onStream, watchThread } from './stream.js';
import { showToast } from './ui.js';

let cuData = null;
let cuScope = 'codebase'; // 'codebase' | 'changes'
let cuScopeChosenByUser = false;
let cuThread = null; // { id, t, release }
let cuHooks = {
  jumpToCode: () => {},
  openReview: () => {}
};

export function setUnderstandingHooks(h) {
  cuHooks = { ...cuHooks, ...h };
}

export function initCodeUnderstanding() {
  $$('.cu-scope-btn').forEach(btn => {
    btn.onclick = () => {
      cuScopeChosenByUser = true;
      setUnderstandingScope(btn.dataset.cuScope || 'codebase');
    };
  });

  const btnRefresh = $('#btn-refresh-understanding');
  if (btnRefresh) {
    btnRefresh.onclick = () => loadCodeUnderstanding(true);
  }

  // Stream live updates for the active Code Understanding Q&A thread
  let paintRAF = 0;
  const paint = () => {
    if (paintRAF) return;
    paintRAF = requestAnimationFrame(() => {
      paintRAF = 0;
      if (cuThread?.t) renderExplainOutput(cuThread.t);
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

  // Clicking file:line links inside streamed AI explanations jumps to Code mode
  document.addEventListener('click', (e) => {
    const link = e.target?.closest?.('a.thr-link');
    if (!link || !link.dataset.path) return;
    if (!link.closest('#understanding-view')) return;
    e.preventDefault();
    cuHooks.jumpToCode(link.dataset.path, parseInt(link.dataset.line, 10) || 1, 'Code Understanding');
  });
}

export function disconnectUnderstandingStream() {
  if (cuThread?.release) cuThread.release();
  if (cuThread) cuThread.release = null;
}

export function setUnderstandingScope(scope) {
  if (scope !== 'codebase' && scope !== 'changes') return;
  cuScope = scope;
  syncScopeButtons();
  loadCodeUnderstanding(false);
}

function syncScopeButtons() {
  $$('.cu-scope-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.cuScope === cuScope);
  });
}

export async function loadCodeUnderstanding(showFeedback = false) {
  if (!cuScopeChosenByUser) {
    cuScope = S.meta?.pr ? 'changes' : 'codebase';
    syncScopeButtons();
  }

  const content = $('#cu-content');
  if (content && (!cuData || showFeedback)) {
    content.innerHTML = '<div class="review-empty-state"><div class="review-spinner"></div><p>Mapping codebase...</p></div>';
  }

  try {
    const data = await api(`/api/understanding?scope=${encodeURIComponent(cuScope)}`);
    cuData = data;
    const sub = $('#cu-scope-subtitle');
    if (sub) {
      sub.textContent = data.scope === 'changes'
        ? (data.prMode ? 'PR-specific architecture & execution flow' : 'Local changes & affected modules')
        : 'High-level map, reading path & plain-English Q&A';
    }
    renderUnderstanding();
    if (showFeedback && showToast) {
      showToast('Code Understanding', 'Updated codebase map', 1500);
    }
  } catch (err) {
    if (content) {
      content.innerHTML = `<div class="review-empty-state"><h3>Could not load code map</h3><p class="review-err-text">${esc(err.message || String(err))}</p></div>`;
    }
  }
}

function renderUnderstanding() {
  const content = $('#cu-content');
  if (!content || !cuData) return;

  const d = cuData;
  const isChanges = d.scope === 'changes';
  const langsHtml = (d.languages || []).map(l =>
    `<span class="cu-lang-pill"><strong>${esc(l.language)}</strong> ${l.files} (${l.percent}%)</span>`
  ).join('');

  const starterPrompts = isChanges && d.hasChanges
    ? [
        'Explain these changes in plain English in 5 bullet points.',
        'Walk me through the execution flow of what changed.',
        'Which parts of the rest of the codebase depend on these changes?'
      ]
    : [
        'Explain how this codebase is organized in simple terms.',
        'Trace a typical request or user action from entrypoint to output.',
        'What are the core data structures and where are they defined?'
      ];

  const emptyChangesHtml = isChanges && !d.hasChanges ? `
    <section class="cu-empty-card">
      <h3>No PR or local changes detected</h3>
      <p>Your working tree is clean. Switch to <strong>Whole Codebase</strong> to explore the repository map, entrypoints, and reading path.</p>
      <button type="button" class="rv-btn-primary" id="cu-switch-codebase">Explore Whole Codebase</button>
    </section>
  ` : '';

  const readingPathHtml = (d.readingPath || []).length > 0 ? `
    <section class="cu-section">
      <div class="cu-section-head">
        <h2>Simple Reading Path</h2>
        <span class="cu-section-hint">Follow top to bottom to build a mental model quickly</span>
      </div>
      <div class="cu-steps-grid">
        ${d.readingPath.map(step => `
          <div class="cu-step-card">
            <div class="cu-step-head">
              <span class="cu-step-num">${step.order}</span>
              <h3 class="cu-step-title">${esc(step.title)}</h3>
            </div>
            <p class="cu-step-desc">${esc(step.description)}</p>
            <div class="cu-file-chips">
              ${(step.files || []).map(p => `<button type="button" class="cu-file-chip" data-open-file="${esc(p)}" title="Open ${esc(p)}">${esc(p)}</button>`).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    </section>
  ` : '';

  const changedStoryHtml = isChanges && (d.changed || []).length > 0 ? `
    <section class="cu-section">
      <div class="cu-section-head">
        <h2>Changed Files Story (${d.changed.length})</h2>
        <span class="cu-section-hint">Click any file or symbol to open it in Code mode</span>
      </div>
      <div class="cu-changed-list">
        ${d.changed.map(ch => `
          <div class="cu-changed-row">
            <div class="cu-changed-main">
              <button type="button" class="cu-file-link" data-open-file="${esc(ch.path)}">${esc(ch.path)}</button>
              <span class="cu-changed-summary">${esc(ch.summary)}</span>
            </div>
            <div class="cu-changed-stats">
              <span class="cu-stat-add">+${ch.additions}</span>
              <span class="cu-stat-del">-${ch.deletions}</span>
            </div>
          </div>
        `).join('')}
      </div>
    </section>
  ` : '';

  const entrypointsHtml = !isChanges && (d.entrypoints || []).length > 0 ? `
    <section class="cu-section">
      <div class="cu-section-head">
        <h2>Key Entrypoints</h2>
        <span class="cu-section-hint">Where execution and configuration start</span>
      </div>
      <div class="cu-entrypoints-grid">
        ${d.entrypoints.map(ep => `
          <button type="button" class="cu-entry-card" data-open-file="${esc(ep.path)}">
            <div class="cu-entry-path">${esc(ep.path)}</div>
            <div class="cu-entry-role">${esc(ep.role)}</div>
            ${ep.symbols && ep.symbols.length ? `<div class="cu-sym-row">${ep.symbols.slice(0, 4).map(s => `<span class="cu-sym-tag">${esc(s)}</span>`).join('')}</div>` : ''}
          </button>
        `).join('')}
      </div>
    </section>
  ` : '';

  const modulesHtml = (d.modules || []).length > 0 ? `
    <section class="cu-section">
      <div class="cu-section-head">
        <h2>${isChanges ? 'Affected Modules' : 'Architecture Map'} (${d.modules.length})</h2>
        <span class="cu-section-hint">Subsystems grouped by responsibility</span>
      </div>
      <div class="cu-modules-grid">
        ${d.modules.map(m => `
          <div class="cu-module-card">
            <div class="cu-module-top">
              <span class="cu-module-name">${esc(m.name)}</span>
              <span class="cu-module-meta">${m.fileCount} file${m.fileCount === 1 ? '' : 's'}${m.primaryLang ? ` · ${esc(m.primaryLang)}` : ''}</span>
            </div>
            <div class="cu-module-role">${esc(m.role)}</div>
            ${m.symbols && m.symbols.length ? `<div class="cu-sym-row">${m.symbols.slice(0, 5).map(s => `<span class="cu-sym-tag">${esc(s)}</span>`).join('')}</div>` : ''}
            <div class="cu-module-files">
              ${(m.files || []).slice(0, 5).map(f => `
                <button type="button" class="cu-file-chip" data-open-file="${esc(f.path)}">${esc(f.path.split('/').pop() || f.path)}</button>
              `).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    </section>
  ` : '';

  content.innerHTML = `
    <section class="cu-hero">
      <div class="cu-hero-eyebrow">${esc(d.repoName || 'Repository')} · ${isChanges ? (d.prMode ? 'PR Scope' : 'Changes Scope') : 'Whole Codebase'}</div>
      <h1 class="cu-hero-title">${esc(d.summary)}</h1>
      ${langsHtml ? `<div class="cu-langs">${langsHtml}</div>` : ''}
    </section>

    <section class="cu-section cu-ask-card">
      <div class="cu-section-head">
        <h2>Explain in Plain English</h2>
        <span class="cu-section-hint">Ask a question or pick a starter prompt</span>
      </div>
      <div class="cu-prompt-chips">
        ${starterPrompts.map(q => `<button type="button" class="cu-prompt-chip" data-cu-prompt="${esc(q)}">${esc(q)}</button>`).join('')}
      </div>
      <div class="cu-ask-row">
        <input type="text" id="cu-ask-input" class="cu-ask-input" placeholder="Ask anything about ${isChanges ? 'these changes' : 'this codebase'}..." autocomplete="off">
        <button type="button" id="cu-ask-submit" class="rv-btn-primary">Explain</button>
      </div>
      <div id="cu-explain-output" class="cu-explain-output" hidden></div>
    </section>

    ${emptyChangesHtml}
    ${readingPathHtml}
    ${changedStoryHtml}
    ${entrypointsHtml}
    ${modulesHtml}
  `;

  // Wire buttons
  const switchCodebaseBtn = content.querySelector('#cu-switch-codebase');
  if (switchCodebaseBtn) {
    switchCodebaseBtn.onclick = () => {
      cuScopeChosenByUser = true;
      setUnderstandingScope('codebase');
    };
  }

  content.querySelectorAll('[data-open-file]').forEach(btn => {
    btn.onclick = () => {
      const p = btn.dataset.openFile;
      if (p) cuHooks.jumpToCode(p, 1, 'Code Understanding');
    };
  });

  content.querySelectorAll('[data-cu-prompt]').forEach(btn => {
    btn.onclick = () => {
      const q = btn.dataset.cuPrompt;
      const input = content.querySelector('#cu-ask-input');
      if (input) input.value = q;
      askToExplain(q);
    };
  });

  const askInput = content.querySelector('#cu-ask-input');
  const askSubmit = content.querySelector('#cu-ask-submit');
  if (askSubmit && askInput) {
    askSubmit.onclick = () => askToExplain(askInput.value.trim());
    askInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        askToExplain(askInput.value.trim());
      }
    };
  }

  if (cuThread?.t) {
    renderExplainOutput(cuThread.t);
  }
}

async function askToExplain(question) {
  if (!question) return;
  const out = $('#cu-explain-output');
  if (out) {
    out.hidden = false;
    out.innerHTML = '<div class="cu-explain-loading"><span class="review-spinner"></span> Generating explanation...</div>';
  }

  const scope = (cuScope === 'changes' && S.meta?.pr) ? 'pr' : '';
  const prompt = `${question}\n\nKeep the explanation simple, structured, and easy to follow. Cite exact file paths and line numbers where relevant.`;

  try {
    if (cuThread?.release) cuThread.release();
    const t = await apiPostJson('/api/threads/create', { message: prompt, scope });
    const id = t.id || t.ID;
    cuThread = { id, t, release: watchThread(id) };
    renderExplainOutput(t);
  } catch (err) {
    if (out) {
      out.hidden = false;
      out.innerHTML = `<div class="review-err">Could not run explanation: ${esc(err.message || String(err))}</div>`;
    }
  }
}

function renderExplainOutput(t) {
  const out = $('#cu-explain-output');
  if (!out || !t) return;
  out.hidden = false;
  const turns = t.turns || t.Turns || [];
  if (turns.length === 0) return;
  const last = turns[turns.length - 1];
  const reply = last.reply || last.Reply || '';
  const running = last.running || last.Running;
  const error = last.error || last.Error;

  let html = '';
  if (reply) {
    html += `<div class="cu-explain-body">${thrMd(reply)}</div>`;
  } else if (running) {
    html += '<div class="cu-explain-loading"><span class="review-spinner"></span> Analyzing code...</div>';
  }
  if (running && reply) {
    html += '<div class="cu-explain-streaming">Streaming...</div>';
  }
  if (error) {
    html += `<div class="review-err">Error: ${esc(error)}</div>`;
  }
  out.innerHTML = html;
}

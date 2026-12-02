// web/src/reviewflow.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

// Set up minimal browser globals for headless unit tests
const elements = new Map();

function createElement(id) {
  const el = {
    id,
    hidden: false,
    classList: {
      classes: new Set(),
      add(c) { this.classes.add(c); },
      remove(c) { this.classes.delete(c); },
      toggle(c, force) {
        const on = force === undefined ? !this.classes.has(c) : !!force;
        if (on) this.classes.add(c); else this.classes.delete(c);
        return on;
      },
      contains(c) { return this.classes.has(c); }
    },
    dataset: {},
    innerHTML: '',
    textContent: '',
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k] ?? null; },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  elements.set(id, el);
  return el;
}

globalThis.document = {
  body: {
    classList: {
      classes: new Set(),
      add(c) { this.classes.add(c); },
      remove(c) { this.classes.delete(c); },
      contains(c) { return this.classes.has(c); }
    }
  },
  querySelector(sel) {
    if (sel.startsWith('#')) {
      const id = sel.slice(1);
      if (!elements.has(id)) createElement(id);
      return elements.get(id);
    }
    return null;
  },
  querySelectorAll() { return []; },
  createElement(tag) {
    return createElement('elem-' + Math.random());
  },
  addEventListener() {},
  removeEventListener() {}
};

globalThis.window = globalThis;
globalThis.location = { href: 'http://localhost:7777/' };

const { getMode, setMode, getLayout, setLayout, setAuditDrawer, isAuditDrawerOpen, hasReviewMode, updateReviewModeVisibility } = await import('./reviewflow.js');
const { S } = await import('./state.js');
const { isHousekeepingFile, classifyFileRole, computeFileRisk, buildStoryChapters } = await import('./reviewwalkthrough.js');
const { thrMd } = await import('./thread.js');

test('defaults to code mode', () => {
  assert.equal(getMode(), 'code');
});

test('toggles to review mode and back to code mode', () => {
  setMode('review');
  assert.equal(getMode(), 'review');
  assert.equal(document.body.classList.contains('in-review-mode'), true);

  setMode('code');
  assert.equal(getMode(), 'code');
  assert.equal(document.body.classList.contains('in-review-mode'), false);
});

test('toggles between vertical and horizontal review layout', () => {
  setLayout('horizontal');
  assert.equal(getLayout(), 'horizontal');
  const reviewView = document.querySelector('#review-view');
  assert.equal(reviewView.classList.contains('layout-horizontal'), true);

  setLayout('vertical');
  assert.equal(getLayout(), 'vertical');
  assert.equal(reviewView.classList.contains('layout-vertical'), true);
});

test('renders active stage definition and stage count badge when no run is active', () => {
  setMode('review');
  const titleEl = document.querySelector('#review-stage-title');
  const qEl = document.querySelector('#review-question-text');
  const badgeEl = document.querySelector('#review-stages-count-badge');
  assert.equal(titleEl.textContent, 'What this PR does');
  assert.ok(qEl.textContent.includes('What does this PR do'));
  assert.equal(badgeEl.textContent, '4');
  setMode('code');
});

test('thrMd preserves first item when switching between ul and ol at same indent', () => {
  const html = thrMd('- bullet one\n1. numbered one\n- bullet two');
  assert.ok(html.includes('<ul><li class="">bullet one</li></ul>'), `missing ul item: ${html}`);
  assert.ok(html.includes('<ol><li class="">numbered one</li></ol>'), `missing ol item: ${html}`);
  assert.ok(html.includes('<ul><li class="">bullet two</li></ul>'), `missing second ul item: ${html}`);
});

test('toggles folded AI Audit inspector drawer', () => {
  assert.equal(isAuditDrawerOpen(), false);
  setAuditDrawer(true, 1);
  assert.equal(isAuditDrawerOpen(), true);
  assert.equal(document.querySelector('#rv-drawer').hidden, false);
  setAuditDrawer(false);
  assert.equal(isAuditDrawerOpen(), false);
  assert.equal(document.querySelector('#rv-drawer').hidden, true);
});

test('classifies housekeeping files and orders story chapters by comprehension', () => {
  assert.equal(isHousekeepingFile('package-lock.json'), true);
  assert.equal(isHousekeepingFile('go.sum'), true);
  assert.equal(isHousekeepingFile('web/app.js'), true);
  assert.equal(isHousekeepingFile('server.go'), false);

  assert.equal(classifyFileRole('internal/schema.sql'), 'types');
  assert.equal(classifyFileRole('server.go'), 'core');
  assert.equal(classifyFileRole('web/index.html'), 'ui');
  assert.equal(classifyFileRole('server_test.go'), 'tests');
  assert.equal(classifyFileRole('README.md'), 'config');

  const { chapters, housekeeping } = buildStoryChapters([
    { path: 'README.md', additions: 5, deletions: 1 },
    { path: 'server_test.go', additions: 20, deletions: 2 },
    { path: 'go.sum', additions: 40, deletions: 10 },
    { path: 'web/style.css', additions: 12, deletions: 3 },
    { path: 'server.go', additions: 30, deletions: 5 },
    { path: 'types.go', additions: 15, deletions: 0 }
  ]);

  assert.deepEqual(chapters.map(c => c.id), ['types', 'core', 'ui', 'tests', 'config']);
  assert.deepEqual(housekeeping.map(f => f.path), ['go.sum']);
});

test('computes file risk from auth, panic, and edge cases', () => {
  const high = computeFileRisk({
    additions: 40,
    deletions: 5,
    understanding: {
      fastReturns: [{ kind: 'auth', line: 10 }],
      edgeCases: [{ kind: 'error', line: 22 }]
    }
  });
  assert.equal(high.level, 'high');

  const low = computeFileRisk({
    additions: 5,
    deletions: 2,
    understanding: { fastReturns: [], edgeCases: [] }
  });
  assert.equal(low.level, 'low');
});

test('gates Review mode visibility on PR, local changes, or unpushed commits', () => {
  const modeSwitch = document.querySelector('#mode-switch');

  // Clean non-git or clean git repo with no PR/changes/unpushed commits
  S.meta = { git: false, gitChanges: 0 };
  S.unpushedCount = 0;
  assert.equal(hasReviewMode(), false);
  assert.equal(updateReviewModeVisibility(), false);
  assert.equal(modeSwitch.hidden, true);

  S.meta = { git: true, gitChanges: 0 };
  S.unpushedCount = 0;
  assert.equal(hasReviewMode(), false);
  assert.equal(updateReviewModeVisibility(), false);
  assert.equal(modeSwitch.hidden, true);

  // Dirty working tree enables Review mode
  S.meta = { git: true, gitChanges: 2 };
  assert.equal(hasReviewMode(), true);
  assert.equal(updateReviewModeVisibility(), true);
  assert.equal(modeSwitch.hidden, false);

  // Unpushed commits enable Review mode even with a clean tree
  S.meta = { git: true, gitChanges: 0 };
  S.unpushedCount = 1;
  assert.equal(hasReviewMode(), true);
  assert.equal(updateReviewModeVisibility(), true);
  assert.equal(modeSwitch.hidden, false);

  // PR mode enables Review mode even with a clean tree and 0 unpushed
  S.meta = { git: true, gitChanges: 0, pr: { number: 42 } };
  S.unpushedCount = 0;
  assert.equal(hasReviewMode(), true);
  assert.equal(updateReviewModeVisibility(), true);
  assert.equal(modeSwitch.hidden, false);

  // Losing all reviewable changes exits Review mode back to Code mode
  setMode('review');
  assert.equal(getMode(), 'review');
  S.meta = { git: true, gitChanges: 0 };
  S.unpushedCount = 0;
  updateReviewModeVisibility();
  assert.equal(modeSwitch.hidden, true);
  assert.equal(getMode(), 'code');
});

import { test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  extractFlowGraph,
  extractWalkthrough,
  layoutFlowGraph,
  collectConnected,
  parseNodePseudocode,
} from './flowgraph.js';

test('extractFlowGraph parses fenced JSON block and normalizes nodes/edges', () => {
  const raw = [
    'Here is the traced flow:',
    '```json',
    '{',
    '  "title": "Git status flow",',
    '  "summary": "Traces git status to the sidebar tree.",',
    '  "nodes": [',
    '    { "id": "watch", "title": "Watch FS", "kind": "entry", "file": "/git.go", "startLine": 10, "endLine": 25, "pseudocode": "def watch():  # L10-L25\\n    poll()  # L14" },',
    '    { "id": "tree", "title": "Patch Tree", "kind": "unknown_kind", "file": "web/src/tree.js", "startLine": 318, "endLine": 360, "pseudocode": "def patch():  # L318" }',
    '  ],',
    '  "edges": [',
    '    { "from": "watch", "to": "tree", "label": "SSE", "kind": "async" },',
    '    { "from": "watch", "to": "missing", "label": "ignored" }',
    '  ]',
    '}',
    '```',
  ].join('\n');

  const g = extractFlowGraph(raw);
  assert.ok(g);
  assert.equal(g.title, 'Git status flow');
  assert.equal(g.nodes.length, 2);
  assert.equal(g.nodes[0].file, 'git.go');
  assert.equal(g.nodes[1].kind, 'process');
  assert.equal(g.edges.length, 1);
  assert.equal(g.edges[0].kind, 'async');
});

test('extractFlowGraph returns null for plain prose without valid flow JSON', () => {
  assert.equal(extractFlowGraph('Just a normal markdown answer with `file.go:10`.'), null);
  assert.equal(extractFlowGraph('```json\n{"nodes": []}\n```'), null);
});

test('layoutFlowGraph assigns left-to-right columns and breaks cycles cleanly', () => {
  const graph = {
    nodes: [
      { id: 'a', title: 'Entry', kind: 'entry' },
      { id: 'b', title: 'Decision', kind: 'decision' },
      { id: 'c', title: 'Branch 1', kind: 'process' },
      { id: 'd', title: 'Branch 2', kind: 'io' },
      { id: 'e', title: 'Exit', kind: 'exit' },
    ],
    edges: [
      { from: 'a', to: 'b', label: '', kind: 'normal' },
      { from: 'b', to: 'c', label: 'yes', kind: 'branch' },
      { from: 'b', to: 'd', label: 'no', kind: 'error' },
      { from: 'c', to: 'e', label: '', kind: 'normal' },
      { from: 'd', to: 'e', label: '', kind: 'normal' },
      { from: 'd', to: 'b', label: 'retry', kind: 'branch' }, // cycle back-edge
    ],
  };

  const laid = layoutFlowGraph(graph);
  assert.equal(laid.columns.length, 4);
  assert.equal(laid.nodesById.get('a').col, 0);
  assert.equal(laid.nodesById.get('b').col, 1);
  assert.equal(laid.nodesById.get('c').col, 2);
  assert.equal(laid.nodesById.get('d').col, 2);
  assert.equal(laid.nodesById.get('e').col, 3);

  const retryEdge = laid.edges.find(e => e.label === 'retry');
  assert.equal(retryEdge.backEdge, true);

  const conn = collectConnected('c', laid.adjOut, laid.adjIn);
  assert.equal(conn.nodeSet.has('a'), true);
  assert.equal(conn.nodeSet.has('b'), true);
  assert.equal(conn.nodeSet.has('c'), true);
  assert.equal(conn.nodeSet.has('e'), true);
});

test('parseNodePseudocode extracts line anchors cleanly', () => {
  const lines = parseNodePseudocode('def run(x):  # L10-L24\n    emit(x)  # L18');
  assert.equal(lines.length, 2);
  assert.equal(lines[0].isDef, true);
  assert.equal(lines[0].startLine, 10);
  assert.equal(lines[0].endLine, 24);
  assert.equal(lines[1].startLine, 18);
  assert.equal(lines[1].endLine, 18);
  assert.equal(lines[1].code.trim(), 'emit(x)');
});

test('extractFlowGraph preserves change, before, and after fields', () => {
  const raw = '```json\n{"title":"Change Flow","nodes":[{"id":"n1","title":"Check CI","kind":"io","change":"modified","before":"No CI status","after":"Fetches check-runs","file":"forge.go","startLine":10,"endLine":20}],"edges":[]}\n```';
  const g = extractFlowGraph(raw);
  assert.equal(g.nodes[0].change, 'modified');
  assert.equal(g.nodes[0].before, 'No CI status');
  assert.equal(g.nodes[0].after, 'Fetches check-runs');
});

test('extractWalkthrough parses themes, hunks, and watchouts cleanly', () => {
  const raw = '```json\n{"kind":"walkthrough","title":"Add CI Checks","summary":"Adds forge CI checks.","watchouts":[{"severity":"medium","title":"Polling","detail":"Polls every 30s","file":"web/src/pr.js","line":102}],"themes":[{"id":"t1","title":"Backend API","summary":"Adds FetchChecks.","before":"No checks","after":"Normalized checks","files":["forge.go"],"hunks":[{"file":"forge.go","symbol":"FetchChecks()","startLine":10,"endLine":40,"change":"added","note":"Fetches GitHub check-runs"}]}]}\n```';
  const wt = extractWalkthrough(raw);
  assert.equal(wt.kind, 'walkthrough');
  assert.equal(wt.themes.length, 1);
  assert.equal(wt.themes[0].hunks[0].symbol, 'FetchChecks()');
  assert.equal(wt.watchouts[0].severity, 'medium');
});

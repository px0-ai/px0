// web/src/flowgraph.js
// Lightweight, zero-dependency left-to-right flow renderer:
// shared pan/zoom stage with an SVG arrow layer + HTML node cards
// showing syntax-highlighted pseudocode directly beneath each box.
import { esc } from './state.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CARD_WIDTH = 540;
const COL_GAP = 156;
const ROW_GAP = 42;
const STAGE_PAD = 56;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2.0;

const VALID_NODE_KINDS = new Set(['entry', 'process', 'decision', 'io', 'state', 'exit']);
const VALID_EDGE_KINDS = new Set(['normal', 'branch', 'error', 'async']);
const VALID_CHANGE_KINDS = new Set(['added', 'modified', 'removed', 'unchanged']);

// Extracts a structured Change Walkthrough JSON object from an AI reply.
export function extractWalkthrough(raw) {
  if (!raw || typeof raw !== 'string') return null;

  const candidates = [];
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    candidates.push(m[1].trim());
  }
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(raw.slice(firstBrace, lastBrace + 1));
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    const parsed = tryParseWalkthroughJson(candidates[i]);
    if (parsed) return parsed;
  }
  return null;
}

function tryParseWalkthroughJson(text) {
  if (!text) return null;
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    try {
      obj = JSON.parse(text.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.themes) || obj.themes.length === 0) {
    return null;
  }
  const themes = [];
  for (let i = 0; i < obj.themes.length; i++) {
    const t = obj.themes[i];
    if (!t || typeof t !== 'object') continue;
    const hunks = Array.isArray(t.hunks) ? t.hunks.filter(h => h && typeof h === 'object' && h.file).map(h => {
      const startLine = Math.max(0, parseInt(h.startLine, 10) || 0);
      const endLine = Math.max(startLine, parseInt(h.endLine, 10) || startLine);
      const ch = VALID_CHANGE_KINDS.has(String(h.change || '').toLowerCase()) ? String(h.change).toLowerCase() : 'modified';
      return {
        file: String(h.file).trim().replace(/^\/+/, ''),
        symbol: String(h.symbol || '').trim(),
        startLine,
        endLine,
        change: ch,
        note: String(h.note || '').trim(),
      };
    }) : [];
    const files = Array.isArray(t.files)
      ? t.files.map(f => String(f || '').trim().replace(/^\/+/, '')).filter(Boolean)
      : [...new Set(hunks.map(h => h.file))];
    themes.push({
      id: String(t.id || `theme_${i + 1}`).trim(),
      title: String(t.title || `Theme ${i + 1}`).trim(),
      summary: String(t.summary || '').trim(),
      before: String(t.before || '').trim(),
      after: String(t.after || '').trim(),
      files,
      hunks,
    });
  }
  if (!themes.length) return null;

  const watchouts = Array.isArray(obj.watchouts)
    ? obj.watchouts.filter(w => w && typeof w === 'object' && (w.title || w.detail)).map(w => {
        const sev = ['high', 'medium', 'info'].includes(String(w.severity || '').toLowerCase())
          ? String(w.severity).toLowerCase()
          : 'medium';
        return {
          severity: sev,
          title: String(w.title || '').trim(),
          detail: String(w.detail || '').trim(),
          file: String(w.file || '').trim().replace(/^\/+/, ''),
          line: Math.max(0, parseInt(w.line, 10) || 0),
        };
      })
    : [];

  return {
    kind: 'walkthrough',
    title: String(obj.title || 'Change Walkthrough').trim(),
    summary: String(obj.summary || '').trim(),
    watchouts,
    themes,
  };
}

// Extracts a structured flow graph JSON object from an AI reply (fenced ```json or raw JSON).
export function extractFlowGraph(raw) {
  if (!raw || typeof raw !== 'string') return null;

  const candidates = [];
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    candidates.push(m[1].trim());
  }
  // Fallback: outermost { ... } block
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(raw.slice(firstBrace, lastBrace + 1));
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    const parsed = tryParseFlowJson(candidates[i]);
    if (parsed) return parsed;
  }
  return null;
}

function tryParseFlowJson(text) {
  if (!text) return null;
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    // Tolerate trailing commas before ] or }
    try {
      obj = JSON.parse(text.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.nodes) || obj.nodes.length === 0) {
    return null;
  }

  const seen = new Set();
  const nodes = [];
  for (let i = 0; i < obj.nodes.length; i++) {
    const n = obj.nodes[i];
    if (!n || typeof n !== 'object') continue;
    const id = String(n.id || `step_${i + 1}`).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const kind = VALID_NODE_KINDS.has(String(n.kind || '').toLowerCase())
      ? String(n.kind).toLowerCase()
      : (i === 0 ? 'entry' : 'process');
    const rawChange = String(n.change || '').toLowerCase().trim();
    const change = VALID_CHANGE_KINDS.has(rawChange) ? rawChange : '';
    const startLine = Math.max(0, parseInt(n.startLine, 10) || 0);
    const endLine = Math.max(startLine, parseInt(n.endLine, 10) || startLine);
    nodes.push({
      id,
      layer: String(n.layer || '').trim(),
      title: String(n.title || id).trim(),
      summary: String(n.summary || '').trim(),
      input: String(n.input || '').trim(),
      output: String(n.output || '').trim(),
      kind,
      change,
      before: String(n.before || '').trim(),
      after: String(n.after || '').trim(),
      file: String(n.file || '').trim().replace(/^\/+/, ''),
      startLine,
      endLine,
      pseudocode: typeof n.pseudocode === 'string' ? n.pseudocode.trim() : '',
    });
  }
  if (nodes.length === 0) return null;

  const edges = [];
  if (Array.isArray(obj.edges)) {
    for (const e of obj.edges) {
      if (!e || typeof e !== 'object') continue;
      const from = String(e.from || '').trim();
      const to = String(e.to || '').trim();
      if (!from || !to || !seen.has(from) || !seen.has(to)) continue;
      const kind = VALID_EDGE_KINDS.has(String(e.kind || '').toLowerCase())
        ? String(e.kind).toLowerCase()
        : 'normal';
      edges.push({
        from,
        to,
        label: String(e.label || '').trim(),
        kind,
      });
    }
  }

  return {
    title: String(obj.title || '').trim(),
    summary: String(obj.summary || '').trim(),
    nodes,
    edges,
  };
}

// Pure left-to-right layered DAG layout:
// 1) Breaks cycles via DFS (marks backEdge=true so loops render cleanly).
// 2) Assigns columns via longest path from roots.
// 3) Orders rows within each column via barycenter heuristic to minimize crossings.
export function layoutFlowGraph(graph) {
  const nodes = graph.nodes || [];
  const rawEdges = graph.edges || [];
  const nodesById = new Map(nodes.map((n, idx) => [n.id, { ...n, order: idx, col: 0, row: 0 }]));

  const adjAll = new Map(nodes.map(n => [n.id, []]));
  rawEdges.forEach((e, idx) => {
    adjAll.get(e.from)?.push({ to: e.to, idx });
  });

  // 1. Detect back-edges with DFS (0 = unvisited, 1 = visiting, 2 = done)
  const color = new Map();
  const backEdgeIdx = new Set();
  const dfs = (id) => {
    color.set(id, 1);
    for (const { to, idx } of adjAll.get(id) || []) {
      const c = color.get(to) || 0;
      if (c === 1 || to === id) {
        backEdgeIdx.add(idx);
      } else if (c === 0) {
        dfs(to);
      }
    }
    color.set(id, 2);
  };
  // Prefer starting DFS from entry nodes, then remaining nodes in declaration order
  for (const n of nodes) {
    if (n.kind === 'entry' && !color.get(n.id)) dfs(n.id);
  }
  for (const n of nodes) {
    if (!color.get(n.id)) dfs(n.id);
  }

  const edges = rawEdges.map((e, idx) => ({ ...e, index: idx, backEdge: backEdgeIdx.has(idx) }));

  // Build DAG adjacency (excluding back-edges)
  const dagOut = new Map(nodes.map(n => [n.id, []]));
  const dagIn = new Map(nodes.map(n => [n.id, []]));
  const adjOut = new Map(nodes.map(n => [n.id, []]));
  const adjIn = new Map(nodes.map(n => [n.id, []]));
  for (const e of edges) {
    adjOut.get(e.from)?.push(e);
    adjIn.get(e.to)?.push(e);
    if (!e.backEdge) {
      dagOut.get(e.from)?.push(e.to);
      dagIn.get(e.to)?.push(e.from);
    }
  }

  // 2. Topological longest-path column assignment (Kahn's algorithm)
  const indeg = new Map(nodes.map(n => [n.id, dagIn.get(n.id).length]));
  const queue = [];
  for (const n of nodes) {
    if (indeg.get(n.id) === 0) queue.push(n.id);
  }
  const topo = [];
  while (queue.length > 0) {
    const u = queue.shift();
    topo.push(u);
    const uCol = nodesById.get(u).col;
    for (const v of dagOut.get(u)) {
      const vn = nodesById.get(v);
      if (uCol + 1 > vn.col) vn.col = uCol + 1;
      const nextDeg = indeg.get(v) - 1;
      indeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }
  // Safety net if any node wasn't visited
  for (const n of nodes) {
    if (!topo.includes(n.id)) topo.push(n.id);
  }

  let maxCol = 0;
  for (const n of nodesById.values()) {
    if (n.col > maxCol) maxCol = n.col;
  }
  const columns = Array.from({ length: maxCol + 1 }, () => []);
  for (const n of nodesById.values()) {
    columns[n.col].push(n);
  }
  for (const col of columns) {
    col.sort((a, b) => a.order - b.order);
    col.forEach((n, r) => { n.row = r; });
  }

  // 3. Barycenter row ordering (2 forward + backward sweeps)
  for (let pass = 0; pass < 2; pass++) {
    for (let c = 1; c < columns.length; c++) {
      const col = columns[c];
      col.sort((a, b) => {
        const ba = barycenter(dagIn.get(a.id), nodesById, a.row);
        const bb = barycenter(dagIn.get(b.id), nodesById, b.row);
        return ba !== bb ? ba - bb : a.order - b.order;
      });
      col.forEach((n, r) => { n.row = r; });
    }
    for (let c = columns.length - 2; c >= 0; c--) {
      const col = columns[c];
      col.sort((a, b) => {
        const ba = barycenter(dagOut.get(a.id), nodesById, a.row);
        const bb = barycenter(dagOut.get(b.id), nodesById, b.row);
        return ba !== bb ? ba - bb : a.order - b.order;
      });
      col.forEach((n, r) => { n.row = r; });
    }
  }

  return { columns, nodesById, edges, adjOut, adjIn };
}

function barycenter(neighbors, nodesById, fallback) {
  if (!neighbors || neighbors.length === 0) return fallback;
  let sum = 0;
  for (const id of neighbors) sum += nodesById.get(id)?.row ?? 0;
  return sum / neighbors.length;
}

// Returns all node IDs and edge indices on upstream/downstream paths through nodeId.
export function collectConnected(nodeId, adjOut, adjIn) {
  const nodeSet = new Set([nodeId]);
  const edgeSet = new Set();

  const walk = (start, map, nextKey) => {
    const stack = [start];
    const seen = new Set([start]);
    while (stack.length) {
      const cur = stack.pop();
      for (const e of map.get(cur) || []) {
        edgeSet.add(e.index);
        const nxt = e[nextKey];
        nodeSet.add(nxt);
        if (!seen.has(nxt)) {
          seen.add(nxt);
          stack.push(nxt);
        }
      }
    }
  };
  walk(nodeId, adjOut, 'to');
  walk(nodeId, adjIn, 'from');
  return { nodeSet, edgeSet };
}

// Parses ape-write-pseudocode lines and extracts trailing `# L<start>-L<end>` anchors.
export function parseNodePseudocode(raw) {
  if (!raw) return [];
  const anchorRe = /\s*#\s*(?:\[([+\-~])\]\s*)?L(\d+)(?:\s*[-–]\s*L?(\d+))?\s*$/;
  return raw.split('\n').map((line, index) => {
    let code = line;
    let startLine = 0;
    let endLine = 0;
    const m = line.match(anchorRe);
    if (m) {
      startLine = parseInt(m[2], 10) || 0;
      endLine = m[3] ? parseInt(m[3], 10) : startLine;
      if (endLine < startLine) endLine = startLine;
      code = line.slice(0, m.index);
    }
    const trimmed = code.trim();
    return {
      index,
      code,
      startLine,
      endLine,
      isBlank: trimmed === '',
      isDef: /^def\s+/.test(trimmed),
      isComment: trimmed.startsWith('#'),
    };
  });
}

function highlightPseudoLine(code) {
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

  let out = esc(rest);
  out = out.replace(/\b(if|elif|else|for|in|while|return|not|and|or|break|continue|pass|await|async)\b/g, '<span class="cu-ps-kw">$1</span>');
  out = out.replace(/\b([A-Z][A-Z0-9_]{2,})\b/g, '<span class="cu-ps-const">$1</span>');
  out = out.replace(/(\.)([a-z_][a-zA-Z0-9_]*)(\()/g, '$1<span class="cu-ps-call">$2</span>$3');
  out = out.replace(/^([a-z_][a-zA-Z0-9_]*)(\()/g, '<span class="cu-ps-call">$1</span>$2');
  return `${esc(indent)}${out}`;
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function shortFileName(file) {
  if (!file) return '';
  const parts = file.split('/');
  return parts.length <= 2 ? file : '…/' + parts.slice(-2).join('/');
}

export class FlowGraphView {
  constructor(viewport, callbacks = {}) {
    this.viewport = viewport;
    this.callbacks = {
      onJumpToCode: callbacks.onJumpToCode || (() => {}),
      onTraceDeeper: callbacks.onTraceDeeper || (() => {}),
      onAskNode: callbacks.onAskNode || (() => {}),
      onCopyPseudocode: callbacks.onCopyPseudocode || (() => {}),
      onSelectNode: callbacks.onSelectNode || (() => {}),
    };
    this.menuEl = null;
    this.menuNode = null;

    this.graph = null;
    this.layout = null;
    this.positions = new Map(); // id -> { x, y, w, h, headH }
    this.cardEls = new Map();
    this.edgeEls = new Map();   // edgeIndex -> { group, path, pulse }
    this.collapsedNodes = new Set();
    this.compact = false;
    this.selectedId = null;
    this.hoveredId = null;
    this.stageW = 0;
    this.stageH = 0;

    // Camera transform
    this.tx = 0;
    this.ty = 0;
    this.scale = 1;
    this.dragging = false;
    this.dragStart = null;
    this.dragNode = null; // { id, startX, startY, origX, origY, moved }
    this.justDraggedNode = false;

    this._buildDom();
    this._bindEvents();
  }

  _buildDom() {
    this.viewport.innerHTML = '';
    this.stage = document.createElement('div');
    this.stage.className = 'fg-stage';

    this.svg = svgEl('svg', { class: 'fg-svg', 'aria-hidden': 'true' });
    this.cardsLayer = document.createElement('div');
    this.cardsLayer.className = 'fg-cards';

    this.stage.append(this.svg, this.cardsLayer);
    this.viewport.append(this.stage);

    this.menuEl = document.createElement('div');
    this.menuEl.id = 'fg-card-menu';
    this.menuEl.setAttribute('role', 'menu');
    this.menuEl.hidden = true;
    document.body.append(this.menuEl);
  }

  _closeMenu() {
    if (this.menuEl) this.menuEl.hidden = true;
    this.menuNode = null;
  }

  _openMenu(node, x, y) {
    if (!this.menuEl || !node) return;
    const card = this.cardEls.get(node.id);
    const isCollapsed = !!card?.classList.contains('is-compact');
    const items = [
      { action: 'deeper', label: 'Trace deeper into this step', disabled: false },
      { action: 'jump', label: 'Open in Code', disabled: !node.file },
      { separator: true },
      { action: 'copy', label: 'Copy pseudocode', disabled: !node.pseudocode },
      { action: 'collapse', label: isCollapsed ? 'Show pseudocode' : 'Hide pseudocode', disabled: !node.pseudocode },
    ];
    this.menuEl.replaceChildren();
    for (const item of items) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'sel-menu-sep';
        sep.setAttribute('role', 'separator');
        this.menuEl.append(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sel-menu-item';
      btn.dataset.fgAction = item.action;
      btn.setAttribute('role', 'menuitem');
      btn.textContent = item.label;
      btn.disabled = item.disabled;
      this.menuEl.append(btn);
    }
    this.menuNode = node;
    this.menuEl.hidden = false;
    const w = this.menuEl.offsetWidth;
    const h = this.menuEl.offsetHeight;
    this.menuEl.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
    this.menuEl.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
  }

  _bindEvents() {
    this.menuEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-fg-action]');
      if (!btn || btn.disabled || !this.menuNode) return;
      const node = this.menuNode;
      const act = btn.dataset.fgAction;
      this._closeMenu();
      if (act === 'deeper') {
        this.callbacks.onTraceDeeper(node);
      } else if (act === 'jump' && node.file) {
        this.callbacks.onJumpToCode(node.file, node.startLine || 1);
      } else if (act === 'copy' && node.pseudocode) {
        this.callbacks.onCopyPseudocode(node);
      } else if (act === 'collapse') {
        this.toggleNodeCollapse(node.id);
      }
    });

    this._onDocMouseDown = (e) => {
      if (this.menuEl && !this.menuEl.hidden && !this.menuEl.contains(e.target)) {
        this._closeMenu();
      }
    };
    this._onDocKeyDown = (e) => {
      if (e.key === 'Escape') this._closeMenu();
    };
    this._onDismissMenu = () => this._closeMenu();
    document.addEventListener('mousedown', this._onDocMouseDown, true);
    window.addEventListener('keydown', this._onDocKeyDown);
    window.addEventListener('resize', this._onDismissMenu);
    window.addEventListener('blur', this._onDismissMenu);

    this.viewport.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      // Dragging a card header moves that card instead of panning the canvas
      const head = e.target.closest('.fg-card-head');
      if (head && !e.target.closest('button, a')) {
        const card = head.closest('.fg-card');
        const id = card?.dataset.nodeId;
        const pos = id ? this.positions.get(id) : null;
        if (pos) {
          e.preventDefault();
          this._closeMenu();
          this.dragNode = {
            id,
            card,
            startX: e.clientX,
            startY: e.clientY,
            origX: pos.x,
            origY: pos.y,
            moved: false,
          };
          card.classList.add('is-dragging');
          return;
        }
      }
      // Allow clicking buttons/links, typing follow-ups, or selecting text inside pseudocode/followups without panning
      if (e.target.closest('button, a, input, .fg-card-pseudo, .fg-card-ask, .fg-card-followup')) return;
      this._closeMenu();
      this.dragging = true;
      this.dragStart = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, moved: false };
      this.viewport.classList.add('is-panning');
    });

    this._onMouseMove = (e) => {
      if (this.dragNode) {
        const dn = this.dragNode;
        const dx = (e.clientX - dn.startX) / this.scale;
        const dy = (e.clientY - dn.startY) / this.scale;
        if (!dn.moved && (Math.abs(e.clientX - dn.startX) > 3 || Math.abs(e.clientY - dn.startY) > 3)) {
          dn.moved = true;
        }
        if (!dn.moved) return;
        const pos = this.positions.get(dn.id);
        if (!pos) return;
        pos.x = Math.round(dn.origX + dx);
        pos.y = Math.round(dn.origY + dy);
        dn.card.style.left = `${pos.x}px`;
        dn.card.style.top = `${pos.y}px`;
        this._updateEdgesForNode(dn.id);
        return;
      }
      if (!this.dragging || !this.dragStart) return;
      const dx = e.clientX - this.dragStart.x;
      const dy = e.clientY - this.dragStart.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.dragStart.moved = true;
      this.tx = this.dragStart.tx + dx;
      this.ty = this.dragStart.ty + dy;
      this._applyTransform();
    };

    this._onMouseUp = () => {
      if (this.dragNode) {
        const dn = this.dragNode;
        dn.card.classList.remove('is-dragging');
        if (dn.moved) {
          this.justDraggedNode = true;
          this._recomputeBounds();
          setTimeout(() => { this.justDraggedNode = false; }, 0);
        }
        this.dragNode = null;
        return;
      }
      if (!this.dragging) return;
      this.dragging = false;
      this.viewport.classList.remove('is-panning');
    };

    window.addEventListener('mousemove', this._onMouseMove);
    window.addEventListener('mouseup', this._onMouseUp);

    this.viewport.addEventListener('wheel', (e) => {
      // Let scrollable pseudocode bodies scroll naturally unless Ctrl/Cmd-zooming
      const pseudoEl = e.target.closest('.fg-pseudo-lines');
      if (pseudoEl && !e.ctrlKey && !e.metaKey && pseudoEl.scrollHeight > pseudoEl.clientHeight) {
        return;
      }
      e.preventDefault();
      const rect = this.viewport.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.004);
        this.zoomAt(factor, px, py);
      } else {
        // Two-finger trackpad pan or wheel pan
        this.tx -= e.deltaX;
        this.ty -= e.deltaY;
        this._applyTransform();
      }
    }, { passive: false });

    // Click empty canvas to clear selection
    this.viewport.addEventListener('click', (e) => {
      if (this.dragStart?.moved) return;
      if (!e.target.closest('.fg-card')) {
        this.selectNode(null);
      }
    });
  }

  destroy() {
    window.removeEventListener('mousemove', this._onMouseMove);
    window.removeEventListener('mouseup', this._onMouseUp);
    document.removeEventListener('mousedown', this._onDocMouseDown, true);
    window.removeEventListener('keydown', this._onDocKeyDown);
    window.removeEventListener('resize', this._onDismissMenu);
    window.removeEventListener('blur', this._onDismissMenu);
    this.menuEl?.remove();
  }

  setGraph(graph, { autoFit = false, focusFirst = true } = {}) {
    this.graph = graph;
    this.layout = layoutFlowGraph(graph);
    this.selectedId = null;
    this.hoveredId = null;
    this.collapsedNodes.clear();
    this._renderCards();
    this._measureAndDraw({ animate: true });
    if (autoFit) this.fit();
    else if (focusFirst) this.focusStart();
  }

  setCompact(compact) {
    const next = !!compact;
    if (this.compact === next) return;
    this.compact = next;
    this.collapsedNodes.clear();
    for (const card of this.cardEls.values()) {
      card.classList.toggle('is-compact', this.compact);
    }
    this._measureAndDraw({ animate: false });
  }

  toggleNodeCollapse(id) {
    const card = this.cardEls.get(id);
    if (!card) return;
    const isNowCollapsed = card.classList.toggle('is-compact');
    if (isNowCollapsed) this.collapsedNodes.add(id);
    else this.collapsedNodes.delete(id);
    this._measureAndDraw({ animate: false });
  }

  zoomBy(factor) {
    const rect = this.viewport.getBoundingClientRect();
    this.zoomAt(factor, rect.width / 2, rect.height / 2);
  }

  zoomAt(factor, px, py) {
    const nextScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = px - (px - this.tx) * ratio;
    this.ty = py - (py - this.ty) * ratio;
    this.scale = nextScale;
    this._applyTransform();
  }

  fit() {
    if (!this.stageW || !this.stageH) return;
    const rect = this.viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pad = 24;
    const availW = Math.max(100, rect.width - pad * 2);
    const availH = Math.max(100, rect.height - pad * 2);
    const scale = Math.min(1, availW / this.stageW, availH / this.stageH);
    this.scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale));
    const scaledW = this.stageW * this.scale;
    const scaledH = this.stageH * this.scale;
    this.tx = scaledW < rect.width ? (rect.width - scaledW) / 2 : pad;
    this.ty = scaledH < rect.height ? (rect.height - scaledH) / 2 : pad;
    this._applyTransform();
  }

  // Zoom to a comfortable reading scale anchored on the first (entry) box on the left,
  // leaving room to the right so the next 2-3 boxes in the flow are naturally visible.
  focusStart() {
    const first = this.layout?.columns?.[0]?.[0];
    if (!first) { this.fit(); return; }
    const pos = this.positions.get(first.id);
    if (!pos) { this.fit(); return; }
    const rect = this.viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = rect.width < 420 ? Math.max(0.75, (rect.width - 48) / (pos.w + 24)) : 1;
    this.scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale));
    this.tx = 36 - pos.x * this.scale;
    const centeredY = rect.height / 2 - (pos.y + pos.h / 2) * this.scale;
    this.ty = Math.max(28 - pos.y * this.scale, centeredY);
    this._applyTransform();
  }

  centerOnNode(id) {
    const pos = this.positions.get(id);
    if (!pos) return;
    const rect = this.viewport.getBoundingClientRect();
    const cx = pos.x + pos.w / 2;
    const cy = pos.y + pos.h / 2;
    this.tx = rect.width / 2 - cx * this.scale;
    this.ty = rect.height / 2 - cy * this.scale;
    this._applyTransform();
  }

  selectNode(id, { center = false } = {}) {
    this.selectedId = id;
    this._syncHighlight();
    if (id && center) this.centerOnNode(id);
    const node = id ? this.layout?.nodesById.get(id) || null : null;
    this.callbacks.onSelectNode(node);
  }

  stepSelection(direction) {
    if (!this.layout || !this.layout.columns.length) return;
    if (!this.selectedId) {
      const first = this.layout.columns[0]?.[0];
      if (first) this.selectNode(first.id, { center: true });
      return;
    }
    const cur = this.layout.nodesById.get(this.selectedId);
    if (!cur) return;
    let next = null;
    if (direction === 'right') {
      const out = this.layout.adjOut.get(cur.id) || [];
      if (out.length) next = this.layout.nodesById.get(out[0].to);
      else next = this.layout.columns[cur.col + 1]?.[0];
    } else if (direction === 'left') {
      const inc = this.layout.adjIn.get(cur.id) || [];
      if (inc.length) next = this.layout.nodesById.get(inc[0].from);
      else next = this.layout.columns[cur.col - 1]?.[0];
    } else if (direction === 'down') {
      next = this.layout.columns[cur.col]?.[cur.row + 1];
    } else if (direction === 'up') {
      next = this.layout.columns[cur.col]?.[cur.row - 1];
    }
    if (next) this.selectNode(next.id, { center: true });
  }

  _applyTransform() {
    this.stage.style.transform = `translate3d(${this.tx}px, ${this.ty}px, 0) scale(${this.scale})`;
  }

  setNodeFollowup(nodeId, input = {}) {
    const card = this.cardEls.get(nodeId);
    if (!card) return false;
    const entries = Array.isArray(input) ? input : [input];
    if (!entries.length) {
      this.clearNodeFollowup(nodeId);
      return false;
    }
    let box = card.querySelector('.fg-card-followup');
    if (!box) {
      box = document.createElement('div');
      box.className = 'fg-card-followup';
      const askEl = card.querySelector('.fg-card-ask');
      if (askEl) card.insertBefore(box, askEl);
      else card.appendChild(box);
    }
    const anyLoading = entries.some(e => e.loading);
    const itemsHtml = entries.map((e, idx) => {
      const qHtml = e.question ? `<div class="fg-fu-q">${esc(e.question)}</div>` : '';
      const bodyHtml = e.html
        ? `<div class="fg-fu-body">${e.html}</div>`
        : (e.loading ? '<div class="fg-fu-loading"><span class="cu-spinner"></span><span>Thinking…</span></div>' : '');
      return `<div class="fg-fu-entry${idx > 0 ? ' is-next' : ''}">${qHtml}${bodyHtml}</div>`;
    }).join('');
    box.innerHTML = `
      <div class="fg-fu-head">
        <span class="fg-fu-badge">${anyLoading ? 'Answering…' : (entries.length > 1 ? `Follow-ups (${entries.length})` : 'Follow-up')}</span>
        <button type="button" class="fg-fu-close mini" title="Dismiss" aria-label="Dismiss">&times;</button>
      </div>
      <div class="fg-fu-list">${itemsHtml}</div>
    `;
    const listEl = box.querySelector('.fg-fu-list');
    if (listEl) listEl.scrollTop = listEl.scrollHeight;
    box.querySelector('.fg-fu-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.clearNodeFollowup(nodeId);
    });
    this._measureAndDraw({ animate: false });
    return true;
  }

  clearNodeFollowup(nodeId) {
    const card = this.cardEls.get(nodeId);
    if (!card) return;
    const box = card.querySelector('.fg-card-followup');
    if (box) {
      box.remove();
      this._measureAndDraw({ animate: false });
    }
  }

  setVerification(results) {
    if (!results || typeof results !== 'object') return;
    for (const [id, card] of this.cardEls.entries()) {
      const r = results[id];
      const pill = card.querySelector('.fg-file-pill');
      if (!pill || !r) continue;
      let dot = pill.querySelector('.fg-verify-dot');
      if (!dot) {
        dot = document.createElement('span');
        dot.className = 'fg-verify-dot';
        pill.appendChild(dot);
      }
      dot.classList.toggle('is-ok', !!r.verified);
      dot.classList.toggle('is-warn', !r.verified);
      dot.textContent = r.verified ? '✓' : '!';
      dot.title = r.verified ? 'Line anchor verified on disk' : (r.reason || 'Anchor could not be verified');
    }
  }

  _renderCards() {
    this.cardsLayer.innerHTML = '';
    this.cardEls.clear();
    if (!this.layout) return;

    // Render nodes in column-major order so step numbers read cleanly left-to-right
    const orderedNodes = [];
    for (const col of this.layout.columns) {
      for (const n of col) orderedNodes.push(n);
    }

    orderedNodes.forEach((node, idx) => {
      const card = document.createElement('article');
      const changeCls = node.change && node.change !== 'unchanged' ? ` fg-change-${node.change}` : '';
      card.className = `fg-card fg-kind-${node.kind}${changeCls}${this.compact ? ' is-compact' : ''}`;
      card.dataset.nodeId = node.id;
      card.style.width = `${CARD_WIDTH}px`;
      card.style.setProperty('--fg-delay', `${Math.min(idx * 45, 420)}ms`);

      const stepNum = String(idx + 1).padStart(2, '0');
      const layerBadge = node.layer
        ? `<span class="fg-layer-pill">${esc(stepNum)} · ${esc(node.layer)}</span>`
        : `<span class="fg-layer-pill">${esc(stepNum)} · ${esc(node.kind)}</span>`;
      const changeBadge = node.change && node.change !== 'unchanged'
        ? `<span class="fg-change-pill fg-change-pill-${esc(node.change)}">${esc(node.change)}</span>`
        : '';
      const deltaHtml = (node.before || node.after)
        ? `<div class="fg-delta-strip">${node.before ? `<div class="fg-delta-row fg-delta-before"><span class="fg-delta-tag">Before</span><span>${esc(node.before)}</span></div>` : ''}${node.after ? `<div class="fg-delta-row fg-delta-after"><span class="fg-delta-tag">After</span><span>${esc(node.after)}</span></div>` : ''}</div>`
        : '';

      const lineSuffix = node.startLine > 0
        ? (node.endLine > node.startLine ? `:${node.startLine}-${node.endLine}` : `:${node.startLine}`)
        : '';
      const fileLabel = node.file ? `${shortFileName(node.file)}${lineSuffix}` : '';
      const ioHtml = (node.input || node.output)
        ? `<div class="fg-io-strip">${node.input ? `<span class="fg-io-val">${esc(node.input)}</span>` : ''}${node.input && node.output ? '<span class="fg-io-arrow">→</span>' : ''}${node.output ? `<span class="fg-io-val fg-io-out">${esc(node.output)}</span>` : ''}</div>`
        : '';
      const pseudoLines = parseNodePseudocode(node.pseudocode);
      const hasPseudo = pseudoLines.length > 0;

      const pseudoHtml = hasPseudo
        ? pseudoLines.map(ln => {
            if (ln.isBlank) return '<div class="fg-ps-line is-blank">&nbsp;</div>';
            const clickable = node.file && ln.startLine > 0;
            const anchorLabel = ln.startLine > 0
              ? (ln.endLine > ln.startLine ? `L${ln.startLine}-${ln.endLine}` : `L${ln.startLine}`)
              : '';
            return `<div class="fg-ps-line${ln.isDef ? ' is-def' : ''}${clickable ? ' is-clickable' : ''}"${clickable ? ` data-jump-file="${esc(node.file)}" data-jump-line="${ln.startLine}" title="Jump to ${esc(node.file)}:${ln.startLine}"` : ''}>` +
              `<span class="fg-ps-code">${highlightPseudoLine(ln.code)}</span>` +
              (anchorLabel ? `<span class="fg-ps-ln">${anchorLabel}</span>` : '') +
              `</div>`;
          }).join('')
        : '<div class="fg-ps-empty">No pseudocode for this step.</div>';

      card.innerHTML = `
        <div class="fg-card-head">
          <div class="fg-card-meta">
            <span class="fg-kind-dot" title="${esc(node.kind)}"></span>
            ${layerBadge}
            ${changeBadge}
            <div class="fg-card-actions">
              ${hasPseudo ? `<button type="button" class="fg-card-btn" data-act="collapse" title="Toggle pseudocode" aria-label="Toggle pseudocode">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
              </button>` : ''}
            </div>
          </div>
          <h3 class="fg-card-title">${esc(node.title)}</h3>
          ${node.summary ? `<p class="fg-card-summary">${esc(node.summary)}</p>` : ''}
          ${deltaHtml}
          ${ioHtml}
          ${fileLabel ? `<button type="button" class="fg-file-pill" data-act="jump" title="Open ${esc(node.file)}${lineSuffix} in Read mode">${esc(fileLabel)}</button>` : ''}
        </div>
        <div class="fg-card-pseudo">
          <div class="fg-pseudo-banner">
            <span class="fg-pseudo-badge">Pseudocode</span>
            <span class="fg-pseudo-note">Conceptual summary — not actual code</span>
          </div>
          <div class="fg-pseudo-lines">${pseudoHtml}</div>
        </div>
        <form class="fg-card-ask" data-act="ask-form">
          <input type="text" class="fg-card-ask-input" placeholder="Ask a follow-up about this step…" autocomplete="off" />
          <button type="submit" class="fg-card-ask-btn" title="Ask follow-up" aria-label="Ask follow-up">↵</button>
        </form>
      `;

      const askForm = card.querySelector('.fg-card-ask');
      const askInput = card.querySelector('.fg-card-ask-input');
      if (askForm && askInput) {
        askForm.addEventListener('submit', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const msg = askInput.value.trim();
          if (!msg) return;
          askInput.value = '';
          askInput.blur();
          this.callbacks.onAskNode(node, msg);
        });
      }

      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this._openMenu(node, e.clientX, e.clientY);
      });

      card.addEventListener('mouseenter', () => {
        this.hoveredId = node.id;
        this._syncHighlight();
      });
      card.addEventListener('mouseleave', () => {
        if (this.hoveredId === node.id) {
          this.hoveredId = null;
          this._syncHighlight();
        }
      });
      card.addEventListener('click', (e) => {
        if (this.justDraggedNode) return;
        if (e.target.closest('.fg-card-ask')) return;
        const jumpLine = e.target.closest('[data-jump-file]');
        if (jumpLine) {
          e.stopPropagation();
          this.callbacks.onJumpToCode(jumpLine.dataset.jumpFile, parseInt(jumpLine.dataset.jumpLine, 10) || 1);
          return;
        }
        const actBtn = e.target.closest('[data-act]');
        if (actBtn) {
          e.stopPropagation();
          const act = actBtn.dataset.act;
          if (act === 'jump' && node.file) {
            this.callbacks.onJumpToCode(node.file, node.startLine || 1);
          } else if (act === 'collapse') {
            this.toggleNodeCollapse(node.id);
          }
          return;
        }
        this.selectNode(this.selectedId === node.id ? null : node.id);
      });

      this.cardsLayer.append(card);
      this.cardEls.set(node.id, card);
    });
  }

  _measureAndDraw({ animate = false } = {}) {
    if (!this.layout) return;
    const { columns, edges } = this.layout;

    // 1. Measure rendered heights of each card & its header box
    const colHeights = [];
    let maxColH = 0;
    for (let c = 0; c < columns.length; c++) {
      let h = 0;
      for (let r = 0; r < columns[c].length; r++) {
        const node = columns[c][r];
        const card = this.cardEls.get(node.id);
        const cardH = card ? card.offsetHeight : 140;
        const headEl = card?.querySelector('.fg-card-head');
        const headH = headEl ? headEl.offsetHeight : 54;
        this.positions.set(node.id, { x: 0, y: 0, w: CARD_WIDTH, h: cardH, headH });
        h += cardH + (r > 0 ? ROW_GAP : 0);
      }
      colHeights.push(h);
      if (h > maxColH) maxColH = h;
    }

    // 2. Position columns left-to-right, vertically centered relative to tallest column
    let curX = STAGE_PAD;
    for (let c = 0; c < columns.length; c++) {
      let curY = STAGE_PAD + Math.max(0, Math.round((maxColH - colHeights[c]) / 2));
      for (const node of columns[c]) {
        const pos = this.positions.get(node.id);
        pos.x = curX;
        pos.y = curY;
        const card = this.cardEls.get(node.id);
        if (card) {
          card.style.left = `${pos.x}px`;
          card.style.top = `${pos.y}px`;
          card.classList.toggle('fg-enter', animate);
        }
        curY += pos.h + ROW_GAP;
      }
      curX += CARD_WIDTH + COL_GAP;
    }

    this.stageW = Math.max(curX - COL_GAP + STAGE_PAD, CARD_WIDTH + STAGE_PAD * 2);
    this.stageH = Math.max(maxColH + STAGE_PAD * 2 + 32, 260);
    this.stage.style.width = `${this.stageW}px`;
    this.stage.style.height = `${this.stageH}px`;

    // 3. Render SVG arrow layer
    this._drawEdges(edges);
    this._syncHighlight();
  }

  _edgeGeometry(e) {
    const fromPos = this.positions.get(e.from);
    const toPos = this.positions.get(e.to);
    if (!fromPos || !toPos) return null;

    // Attach arrows to header-box vertical center so flows stay aligned cleanly
    const x1 = fromPos.x + fromPos.w;
    const y1 = fromPos.y + Math.round(fromPos.headH / 2);
    const x2 = toPos.x;
    const y2 = toPos.y + Math.round(toPos.headH / 2);

    if (e.backEdge || x2 <= x1) {
      const startX = fromPos.x + fromPos.w / 2;
      const startY = fromPos.y + fromPos.h;
      const endX = toPos.x + toPos.w / 2;
      const endY = toPos.y + toPos.h;
      const dropY = Math.max(startY, endY) + 46;
      return {
        d: `M ${startX} ${startY} C ${startX} ${dropY}, ${endX} ${dropY}, ${endX} ${endY + 2}`,
        labelX: (startX + endX) / 2,
        labelY: dropY - 8,
      };
    }
    const dx = Math.max(36, (x2 - x1) * 0.48);
    return {
      d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2 - 2} ${y2}`,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2 - 10,
    };
  }

  _updateEdgesForNode(nodeId) {
    if (!this.layout) return;
    const touched = [
      ...(this.layout.adjOut.get(nodeId) || []),
      ...(this.layout.adjIn.get(nodeId) || []),
    ];
    for (const e of touched) {
      const entry = this.edgeEls.get(e.index);
      const geom = this._edgeGeometry(e);
      if (!entry || !geom) continue;
      entry.path.setAttribute('d', geom.d);
      entry.pulse.setAttribute('d', geom.d);
      if (entry.pill && entry.label) {
        const pillW = parseFloat(entry.pill.getAttribute('width')) || 40;
        const pillH = parseFloat(entry.pill.getAttribute('height')) || 18;
        entry.pill.setAttribute('x', String(geom.labelX - pillW / 2));
        entry.pill.setAttribute('y', String(geom.labelY - pillH / 2));
        entry.label.setAttribute('x', String(geom.labelX));
        entry.label.setAttribute('y', String(geom.labelY + 3.5));
      }
    }
  }

  _recomputeBounds() {
    let maxX = CARD_WIDTH + STAGE_PAD * 2;
    let maxY = 260;
    for (const pos of this.positions.values()) {
      maxX = Math.max(maxX, pos.x + pos.w + STAGE_PAD);
      maxY = Math.max(maxY, pos.y + pos.h + STAGE_PAD + 32);
    }
    this.stageW = maxX;
    this.stageH = maxY;
    this.stage.style.width = `${this.stageW}px`;
    this.stage.style.height = `${this.stageH}px`;
    this.svg.setAttribute('width', String(this.stageW));
    this.svg.setAttribute('height', String(this.stageH));
    this.svg.setAttribute('viewBox', `0 0 ${this.stageW} ${this.stageH}`);
  }

  _drawEdges(edges) {
    this.svg.setAttribute('width', String(this.stageW));
    this.svg.setAttribute('height', String(this.stageH));
    this.svg.setAttribute('viewBox', `0 0 ${this.stageW} ${this.stageH}`);
    this.svg.innerHTML = '';
    this.edgeEls.clear();

    const defs = svgEl('defs');
    const markers = [
      ['fg-arrow-normal', 'var(--dim)'],
      ['fg-arrow-branch', 'var(--accent)'],
      ['fg-arrow-error', 'var(--gd)'],
      ['fg-arrow-async', 'var(--gi)'],
      ['fg-arrow-active', 'var(--accent)'],
    ];
    for (const [id, color] of markers) {
      const marker = svgEl('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '6',
        markerHeight: '6',
        orient: 'auto-start-reverse',
      });
      marker.append(svgEl('path', {
        d: 'M 0 1.2 L 9 5 L 0 8.8 z',
        fill: color,
      }));
      defs.append(marker);
    }
    this.svg.append(defs);

    for (const e of edges) {
      const geom = this._edgeGeometry(e);
      if (!geom) continue;
      const { d, labelX, labelY } = geom;

      const group = svgEl('g', {
        class: `fg-edge fg-edge-${e.kind}${e.backEdge ? ' is-back' : ''}`,
        'data-edge-index': String(e.index),
      });

      const basePath = svgEl('path', {
        class: 'fg-edge-path',
        d,
        fill: 'none',
        'marker-end': `url(#fg-arrow-${e.kind})`,
      });
      // Animated pulse overlay (visible on hover/selection of connected path)
      const pulsePath = svgEl('path', {
        class: 'fg-edge-pulse',
        d,
        fill: 'none',
      });
      group.append(basePath, pulsePath);

      let pill = null;
      let label = null;
      if (e.label) {
        const labelText = e.label.length > 26 ? e.label.slice(0, 25) + '…' : e.label;
        const pillW = Math.max(46, labelText.length * 7.2 + 20);
        const pillH = 22;
        pill = svgEl('rect', {
          class: 'fg-edge-pill',
          x: labelX - pillW / 2,
          y: labelY - pillH / 2,
          width: pillW,
          height: pillH,
          rx: 11,
        });
        label = svgEl('text', {
          class: 'fg-edge-label',
          x: labelX,
          y: labelY + 4,
          'text-anchor': 'middle',
        });
        label.textContent = labelText;
        group.append(pill, label);
      }

      this.svg.append(group);
      this.edgeEls.set(e.index, { group, path: basePath, pulse: pulsePath, pill, label, kind: e.kind });
    }
  }

  _syncHighlight() {
    if (!this.layout) return;
    const focusId = this.hoveredId || this.selectedId;
    if (!focusId) {
      for (const card of this.cardEls.values()) {
        card.classList.remove('is-selected', 'is-active', 'is-dimmed');
      }
      for (const { group, path, kind } of this.edgeEls.values()) {
        group.classList.remove('is-active', 'is-dimmed');
        path.setAttribute('marker-end', `url(#fg-arrow-${kind})`);
      }
      return;
    }

    const { nodeSet, edgeSet } = collectConnected(focusId, this.layout.adjOut, this.layout.adjIn);
    for (const [id, card] of this.cardEls.entries()) {
      card.classList.toggle('is-selected', id === this.selectedId);
      card.classList.toggle('is-active', nodeSet.has(id));
      card.classList.toggle('is-dimmed', !nodeSet.has(id));
    }
    for (const [idx, { group, path, kind }] of this.edgeEls.entries()) {
      const active = edgeSet.has(idx);
      group.classList.toggle('is-active', active);
      group.classList.toggle('is-dimmed', !active);
      path.setAttribute('marker-end', active ? 'url(#fg-arrow-active)' : `url(#fg-arrow-${kind})`);
    }
  }
}

/**
 * testListLayout.js — shared Test List Layout component.
 * Used in both explorer.html (sidebar) and results.html (panel col-1).
 *
 * Expects a global `vscode` postMessage API (acquired via acquireVsCodeApi()).
 * Exports a single `TestListLayout` class to be instantiated per container.
 *
 * Data model: each file has `rootNodeIds: string[]` and `nodes: Node[]`
 * where each node has `{ id, type, name, fullName, parentId, children, status, duration, line, failureMessages }`.
 * The `nodes` array is a flat pool; tree structure is defined by `parentId`/`children`.
 */

// durationLabel, durationClass, durationTooltip are globals injected by utils.js

function basename(p) {
  if (!p) return p;
  return p.replace(/\\/g, '/').split('/').pop() ?? p;
}

const STATUS_ICON = {
  running: '<span class="status-running">⟳</span>',
  passed: '<span class="status-passed">✓</span>',
  failed: '<span class="status-failed">✗</span>',
  skipped: '<span class="status-skipped">—</span>',
  todo: '<span class="status-todo" title="Todo: not written yet">☐</span>',
  pending: '<span class="status-pending">○</span>',
  template: '<span class="status-template">⬚</span>',
  ignored: '<span class="status-ignored" title="Ignored until Stop">⊘</span>',
};

/** The status icon of a row: an ignored one that has not run shows ⊘ (one run explicitly shows its result). */
function rowIcon(item, base) {
  return showsIgnored(item) ? STATUS_ICON.ignored : base;
}

/** An ignored row that has not run since (no result, no duration to show). */
function showsIgnored(item) {
  return !!item.ignored && (item.status === 'skipped' || item.status === 'pending');
}

/** The hover button that ignores a row until Stop, or un-ignores it. */
function ignoreButton(id, ignored, what) {
  return `<button class="row-ignore" title="${ignored ? `Un-ignore ${what}` : `Ignore ${what} until Stop (Start and saves leave it out)`}" `
    + `aria-label="${ignored ? 'Un-ignore' : 'Ignore'} ${what}" data-ignore-id="${esc(id)}" data-ignore-on="${ignored ? 'false' : 'true'}">⊘</button>`;
}

/**
 * Status filter for one file row: 'pending' includes never-run files,
 * 'running' also matches a file with any test still running.
 */
function fileMatchesStatus(file, filter) {
  if (!filter || filter === 'all') return true;
  if (filter === 'pending') return file.status === 'pending' || file.status == null;
  if (filter === 'ignored') return !!file.ignored || (file.nodes ?? []).some((n) => n.ignored);
  if (filter === 'running' && file.status !== 'running') {
    return (file.nodes ?? []).some((n) => n.type === 'test' && n.status === 'running');
  }
  return file.status === filter;
}

/* TestListLayout ─────────────────────────────────────────────────────────── */
class TestListLayout {
  /**
   * @param {HTMLElement} container
   * @param {{ postMessage: (msg: object) => void }} vscodeApi
   * @param {{ showTimelineButton?: boolean, multiSelect?: boolean }} [opts]
   */
  constructor(container, vscodeApi, opts) {
    this.container = container;
    this.vscode = vscodeApi;
    this._showTimelineButton = !!(opts && opts.showTimelineButton);
    /** Cmd/Ctrl-click and Shift-click pick several rows (the Explorer's selection bar acts on them). */
    this._multiSelect = !!(opts && opts.multiSelect);
    /** Picked rows: row id → { id, scope } (id: the file id, or the node id). */
    this.multi = new Map();
    /** The last row picked (Shift-click picks the rows from it). */
    this._multiAnchor = null;
    /** Called with the picked rows whenever they change. */
    this.onMultiChange = null;
    this.data = []; // array of FileResult (plain objects, from toJSON())
    this.query = ''; // active search filter
    this.selectedId = null; // selected row key
    this.selectedFileId = null; // fileId of the selected row (any level)
    this.expanded = new Set(); // expanded file/suite/folder IDs
    this.failuresOnly = false;
    this.folderView = false;
    this.statusFilter = 'all';
    /** Group labels seen so far (Vitest project names) — expanded the first time. */
    this._knownGroups = new Set();
    this._render();
  }

  /** True when files carry a framework group (a config with several Vitest projects). */
  _isGrouped() {
    return this.data.some((f) => f.group);
  }

  // ── Helpers to build a nodeMap from a file's flat nodes array ─────────────

  /** Build an id→node lookup map from a file's nodes array. */
  _buildNodeMap(file) {
    const map = {};
    for (const node of (file.nodes ?? [])) {
      map[node.id] = node;
    }
    return map;
  }

  /** Ignored files and tests (a test in an ignored file or suite counts), for the Explorer's ignored bar. */
  ignoredCounts() {
    let files = 0;
    let tests = 0;
    for (const f of this.data) {
      if (f.ignored) { files++; }
      for (const n of (f.nodes ?? [])) { if (n.ignored && n.type === 'test') { tests++; } }
    }
    return { files, tests };
  }

  /** Clears the picked rows. */
  clearMulti() {
    if (this.multi.size === 0) { return; }
    this.multi.clear();
    this._multiAnchor = null;
    this.container.querySelectorAll('.test-row.multi-selected').forEach((r) => r.classList.remove('multi-selected'));
    this.onMultiChange?.([]);
  }

  /** The picked rows' ids (files and nodes). */
  multiIds() {
    return [...this.multi.keys()];
  }

  /** Picks or unpicks a row (Cmd/Ctrl-click), or the rows from the last pick to it (Shift-click). */
  _pick(row, range) {
    const rows = [...this.container.querySelectorAll('.test-row[data-scope="file"], .test-row[data-scope="suite"], .test-row[data-scope="test"]')];
    const idOf = (r) => r.dataset.node || r.dataset.file;
    if (range && this._multiAnchor) {
      const from = rows.findIndex((r) => idOf(r) === this._multiAnchor);
      const to = rows.indexOf(row);
      if (from >= 0 && to >= 0) {
        for (const r of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          this.multi.set(idOf(r), { id: idOf(r), scope: r.dataset.scope });
          r.classList.add('multi-selected');
        }
        this.onMultiChange?.(this.multiIds());
        return;
      }
    }
    const id = idOf(row);
    if (this.multi.has(id)) { this.multi.delete(id); row.classList.remove('multi-selected'); }
    else { this.multi.set(id, { id, scope: row.dataset.scope }); row.classList.add('multi-selected'); }
    this._multiAnchor = id;
    this.onMultiChange?.(this.multiIds());
  }

  /** Replace the full data tree and re-render. */
  setData(files) {
    this.data = files;
    this._autoExpand(files);
    this._render();
  }

  /** Remove a file by ID and re-render. */
  removeFile(fileId) {
    const idx = this._indexOf(fileId);
    if (idx < 0) { return; }
    this.data.splice(idx, 1);
    this.expanded.delete(fileId);
    const wrapper = this._wrapperOf(fileId);
    if (wrapper) {
      wrapper.remove();
    } else {
      this._render();
    }
  }

  /** Position of a file in `data`: a Map kept in step, rebuilt when it disagrees (a linear search per update was a third of the panel's time on 2,500 files). */
  _indexOf(fileId) {
    let i = this._idx && this._idx.get(fileId);
    if (i === undefined || !this.data[i] || this.data[i].fileId !== fileId) {
      this._idx = new Map(this.data.map((f, n) => [f.fileId, n]));
      i = this._idx.get(fileId);
    }
    return i === undefined ? -1 : i;
  }

  _fileById(fileId) {
    const i = this._indexOf(fileId);
    return i >= 0 ? this.data[i] : undefined;
  }

  /** A file's row in the list, or null: the rows by file, collected in one pass when one is missing or was replaced (an attribute query per update scanned the whole list). */
  _wrapperOf(fileId) {
    let w = this._wrappers && this._wrappers.get(fileId);
    if (!w || !w.isConnected) {
      this._wrappers = new Map();
      for (const el of this.container.querySelectorAll('[data-file-wrapper]')) { this._wrappers.set(el.getAttribute('data-file-wrapper'), el); }
      w = this._wrappers.get(fileId);
    }
    return w || null;
  }

  /** Update a single file's data in-place and re-render. */
  updateFile(fileData) {
    this.updateFiles([fileData]);
  }

  /**
   * Update several files (a batch of results): their rows are redrawn in
   * place with one layout for the batch. Per file, the scroll position read
   * between row rewrites made the browser lay out the whole list each time.
   */
  updateFiles(filesData) {
    if (!filesData || filesData.length === 0) { return; }
    for (const fileData of filesData) {
      const idx = this._indexOf(fileData.fileId);
      if (idx >= 0) {
        this.data[idx] = fileData;
      } else {
        this.data.push(fileData);
      }
      // Auto-expand the file and its root nodes whenever it's updated
      this.expanded.add(fileData.fileId);
      const nodeMap = this._buildNodeMap(fileData);
      this._expandAllNodeIds(fileData, nodeMap);
      this._expandFolderPaths(fileData.name);
    }
    // Targeted DOM update: only these files' rows; a full render when one
    // is not in the list yet, or in folder view / a search / a filter.
    if (!this._redrawFilesInPlace(filesData)) {
      this._render();
    }
  }

  /**
   * Append a batch of files to the list without triggering a full re-render.
   * Used by discovery-progress where every file is new — avoids the O(n²)
   * cost of calling updateFile() (which falls back to _render()) per file.
   */
  appendFiles(filesData) {
    if (!filesData || filesData.length === 0) { return; }

    // Folder-view / search / failures-only / grouped modes need structural re-render
    if (this.folderView || this.query || this.failuresOnly || this._isGrouped() || filesData.some((f) => f.group)) {
      for (const fileData of filesData) {
        const idx = this._indexOf(fileData.fileId);
        if (idx >= 0) { this.data[idx] = fileData; } else { this.data.push(fileData); }
        this.expanded.add(fileData.fileId);
        const nodeMap = this._buildNodeMap(fileData);
        this._expandAllNodeIds(fileData, nodeMap);
        this._expandFolderPaths(fileData.name);
      }
      this._render();
      return;
    }

    const savedScroll = this.container.scrollTop;
    const fragment    = document.createDocumentFragment();

    for (const fileData of filesData) {
      const idx = this._indexOf(fileData.fileId);
      if (idx >= 0) { this.data[idx] = fileData; } else { this.data.push(fileData); }
      this.expanded.add(fileData.fileId);
      const nodeMap = this._buildNodeMap(fileData);
      this._expandAllNodeIds(fileData, nodeMap);
      this._expandFolderPaths(fileData.name);

      const existing = this._wrapperOf(fileData.fileId);
      if (existing) {
        existing.innerHTML = this._renderFile(fileData);
        this._attachListenersIn(existing);
      } else {
        const wrapper = document.createElement('div');
        wrapper.setAttribute('data-file-wrapper', fileData.fileId);
        wrapper.innerHTML = this._renderFile(fileData);
        this._attachListenersIn(wrapper);
        fragment.appendChild(wrapper);
      }
    }

    this.container.appendChild(fragment);
    this.container.scrollTop = savedScroll;
  }

  setQuery(q) {
    this.query = q.toLowerCase().trim();
    this._render();
  }

  setFailuresOnly(on) {
    this.failuresOnly = on;
    this._render();
  }

  setFolderView(on) {
    this.folderView = on;
    this._render();
  }

  setStatusFilter(filter) {
    this.statusFilter = filter; // 'all' | 'passed' | 'failed' | 'running' | 'pending'
    this._render();
  }

  collapseAll() {
    this.expanded.clear();
    this._render();
  }

  expandAll() {
    for (const g of this._knownGroups) { this.expanded.add(`group:${g}`); }
    for (const file of this.data) {
      this.expanded.add(file.fileId);
      const nodeMap = this._buildNodeMap(file);
      this._expandAllNodeIds(file, nodeMap);
      this._expandFolderPaths(file.name);
    }
    this._render();
  }

  scrollToFirstFailure() {
    // Give the render a tick to flush, then scroll
    setTimeout(() => {
      const failedRow = Array.from(
        this.container.querySelectorAll('.test-row.level-file'),
      ).find((row) => row.querySelector('.status-failed'));
      if (failedRow)
        failedRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 50);
  }

  /**
   * Scroll the selected row into view (no-op if already visible). Instant, not
   * smooth: during a run the list redraws several times a second, and each
   * redraw's scroll restore stopped a smooth scroll part-way (a click on a test
   * 200 rows away needed several clicks to reach it).
   */
  scrollToSelected() {
    setTimeout(() => {
      const selected = this.container.querySelector('.test-row.selected');
      if (selected)
        selected.scrollIntoView({ block: 'nearest' });
    }, 50);
  }

  /** Mark a single file as running (partial rerun) without wiping other files. */
  markFileRunning(fileId, nodeId = null) {
    const file = this._fileById(fileId);
    if (!file) {
      return;
    }
    file.status = 'running';
    const nodeMap = this._buildNodeMap(file);
    if (nodeId) {
      this._markNodeRunning(nodeMap, nodeId);
      
      // Also mark ancestors as running
      let curr = nodeMap[nodeId];
      while (curr && curr.parentId) {
        curr = nodeMap[curr.parentId];
        if (curr) curr.status = 'running';
      }
    } else {
      for (const rootId of (file.rootNodeIds ?? [])) {
        this._markNodeRunning(nodeMap, rootId);
      }
    }
    this._render();
  }

  /** Mark multiple files as running in one pass, then render once. */
  markFilesRunning(fileIds, nodeId = null) {
    for (const fileId of (fileIds ?? [])) {
      const file = this._fileById(fileId);
      if (!file) { continue; }
      file.status = 'running';
      const nodeMap = this._buildNodeMap(file);
      if (nodeId) {
        this._markNodeRunning(nodeMap, nodeId);
        let curr = nodeMap[nodeId];
        while (curr && curr.parentId) {
          curr = nodeMap[curr.parentId];
          if (curr) { curr.status = 'running'; }
        }
      } else {
        for (const rootId of (file.rootNodeIds ?? [])) {
          this._markNodeRunning(nodeMap, rootId);
        }
      }
    }
    // Only these files' rows: a full render per started file redrew the whole list (2,500 files: the renderer at a core all run).
    if (!this._redrawFilesInPlace((fileIds ?? []).map((id) => this._fileById(id)).filter(Boolean))) {
      this._render();
    }
  }

  /**
   * Redraws these files' rows where they are in the list, the scroll position
   * read and restored once. False when a full render is needed instead
   * (folder view, a filter, a file not shown yet).
   */
  _redrawFilesInPlace(files) {
    if (this.folderView || this.query || this.failuresOnly || (this.statusFilter && this.statusFilter !== 'all')) { return false; }
    const wrappers = [];
    for (const f of files) {
      if (f.group && !this.container.querySelector(`[data-group-children="${CSS.escape('group:' + f.group)}"]`)) { return false; }
      const w = this._wrapperOf(f.fileId);
      if (!w) { return false; }
      wrappers.push([w, f]);
    }
    const anchor = this._scrollAnchor();
    for (const [w, f] of wrappers) {
      w.innerHTML = this._renderFile(f);
      this._attachListenersIn(w);
    }
    this._restoreScroll(anchor);
    return true;
  }

  _markNodeRunning(nodeMap, nodeId) {
    const node = nodeMap[nodeId];
    if (!node) return;
    node.status = 'running';
    for (const childId of (node.children ?? [])) {
      this._markNodeRunning(nodeMap, childId);
    }
  }

  setSelected(fileId, nodeId) {
    const prevId      = this.selectedId;
    this.selectedId   = nodeId ?? fileId ?? null;
    this.selectedFileId = fileId ?? null;

    if (fileId) {
      const sizeBefore = this.expanded.size;
      this._expandAncestors(fileId, nodeId);

      if (this.expanded.size !== sizeBefore) {
        // New ancestors became visible — structural change needs a full render
        this._render();
      } else {
        // Nothing to expand; just swap the selected CSS class in-place
        if (prevId) {
          this.container
            .querySelector(`[data-id="${CSS.escape(prevId)}"]`)
            ?.classList.remove('selected');
        }
        if (this.selectedId) {
          this.container
            .querySelector(`[data-id="${CSS.escape(this.selectedId)}"]`)
            ?.classList.add('selected');
        }
      }
    }

    this.scrollToSelected();
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  _autoExpand(files) {
    for (const file of files) {
      this.expanded.add(file.fileId);
      const nodeMap = this._buildNodeMap(file);
      this._expandAllNodeIds(file, nodeMap);
      this._expandFolderPaths(file.name);
    }
  }

  /** Expand all ancestors (folders, file, and parent suites) of a given node/file. */
  _expandAncestors(fileId, nodeId) {
    if (!fileId) return;
    const file = this._fileById(fileId);
    if (!file) return;

    // Expand the file and its folder path
    this.expanded.add(file.fileId);
    this._expandFolderPaths(file.name);

    // If a node is selected, expand all its parent suites
    if (nodeId) {
      const nodeMap = this._buildNodeMap(file);
      let curr = nodeMap[nodeId];
      while (curr && curr.parentId) {
        this.expanded.add(curr.parentId);
        curr = nodeMap[curr.parentId];
      }
    }
  }

  _nodeMatchesFailures(nodeMap, nodeId) {
    const node = nodeMap[nodeId];
    if (!node) return false;
    if (node.status === 'failed' || node.status === 'running') return true;
    for (const childId of (node.children ?? [])) {
      if (this._nodeMatchesFailures(nodeMap, childId)) return true;
    }
    return false;
  }

  /** Expand all suite node IDs in a file's node tree. */
  _expandAllNodeIds(file, nodeMap) {
    for (const rootId of (file.rootNodeIds ?? [])) {
      this._expandNodeTree(nodeMap, rootId);
    }
  }

  _expandNodeTree(nodeMap, nodeId) {
    const node = nodeMap[nodeId];
    if (!node) return;
    if (node.type === 'suite') {
      this.expanded.add(node.id);
      for (const childId of (node.children ?? [])) {
        this._expandNodeTree(nodeMap, childId);
      }
    }
  }

  /** Add all ancestor folder path keys for a given relative file name. */
  _expandFolderPaths(name) {
    if (!name) return;
    const parts = name.replace(/\\/g, '/').split('/');
    let p = '';
    for (let i = 0; i < parts.length - 1; i++) {
      p = p ? `${p}/${parts[i]}` : parts[i];
      this.expanded.add(`folder:${p}`);
    }
  }

  _matches(name) {
    return !this.query || name.toLowerCase().includes(this.query);
  }

  _fileMatches(file) {
    if (this._matches(file.name)) return true;
    if (this._matches(basename(file.name))) return true;
    const nodeMap = this._buildNodeMap(file);
    for (const node of (file.nodes ?? [])) {
      if (this._matches(node.name)) return true;
    }
    return false;
  }

  /** Returns true if the node or any of its descendants match the current query. */
  _nodeMatchesQuery(nodeMap, nodeId) {
    const node = nodeMap[nodeId];
    if (!node) return false;
    if (this._matches(node.name)) return true;
    for (const childId of (node.children ?? [])) {
      if (this._nodeMatchesQuery(nodeMap, childId)) return true;
    }
    return false;
  }

  _render() {
    let filtered = this.query
      ? this.data.filter((f) => this._fileMatches(f))
      : this.data;
    if (this.failuresOnly)
      filtered = filtered.filter(
        (f) => f.status === 'failed' || f.status === 'running',
      );
    if (this.statusFilter && this.statusFilter !== 'all') {
      filtered = filtered.filter((f) => fileMatchesStatus(f, this.statusFilter));
    }

    const anchor = this._scrollAnchor();

    const renderFiles = (files) =>
      // Use folder view only when not searching (search always shows flat list)
      this.folderView && !this.query
        ? this._renderFolderTree(this._buildFolderTree(files))
        : files.map((f) => `<div data-file-wrapper="${esc(f.fileId)}">${this._renderFile(f)}</div>`).join('');

    if (this._isGrouped() && !this.query) {
      // One collapsible section per Vitest project; ungrouped files last.
      const groups = new Map();
      for (const f of filtered) {
        const g = f.group || '';
        if (!groups.has(g)) { groups.set(g, []); }
        groups.get(g).push(f);
      }
      const names = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
      this.container.innerHTML = names.map((g) => {
        const files = groups.get(g);
        if (!g) { return renderFiles(files); }
        const id = `group:${g}`;
        if (!this._knownGroups.has(g)) { this._knownGroups.add(g); this.expanded.add(id); }
        const isExpanded = this.expanded.has(id);
        const failed = files.filter((f) => f.status === 'failed').length;
        return `
      <div class="test-row level-group" data-id="${esc(id)}" data-scope="folder" title="Vitest project ${esc(g)}">
        <span class="row-toggle ${isExpanded ? 'expanded' : ''}">▶</span>
        <span class="row-name">${esc(g)}</span>
        <span class="row-group-count">${files.length} file${files.length === 1 ? '' : 's'}${failed ? ` · <span class="status-failed">✗${failed}</span>` : ''}</span>
      </div>
      <div class="children ${isExpanded ? 'expanded' : ''}" data-children="${esc(id)}" data-group-children="${esc(id)}">${renderFiles(files)}</div>`;
      }).join('');
    } else {
      this.container.innerHTML = renderFiles(filtered);
    }
    this._attachListeners();

    this._restoreScroll(anchor);
  }

  /**
   * The row the user is looking at before a redraw: the selected row when it
   * is on screen, else the top visible one, with its position in the view.
   * Restoring only the scroll offset moved it: rows above it grow, shrink or
   * leave (results arriving, a file running drops out of the Failed filter),
   * so during a run the list jumped away from the row just clicked.
   */
  _scrollAnchor() {
    const scrollTop = this.container.scrollTop;
    if (scrollTop === 0 || typeof this.container.getBoundingClientRect !== 'function') { return { scrollTop }; }
    const box = this.container.getBoundingClientRect();
    const onScreen = (row) => {
      const r = row.getBoundingClientRect();
      return r.bottom > box.top && r.top < box.bottom;
    };
    let row = this.selectedId
      ? this.container.querySelector(`.test-row[data-id="${CSS.escape(this.selectedId)}"]`)
      : null;
    if (!row || !onScreen(row)) {
      const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(box.left + 8, box.top + 2) : null;
      row = hit && this.container.contains(hit) ? hit.closest('.test-row') : null;
    }
    if (!row || !row.dataset.id) { return { scrollTop }; }
    return { scrollTop, id: row.dataset.id, top: row.getBoundingClientRect().top - box.top };
  }

  /** After a redraw: the anchor row back where it was on screen (else the old scroll offset). */
  _restoreScroll(anchor) {
    this.container.scrollTop = anchor.scrollTop;
    if (anchor.id === undefined) { return; }
    const row = this.container.querySelector(`.test-row[data-id="${CSS.escape(anchor.id)}"]`);
    if (!row) { return; }
    const top = row.getBoundingClientRect().top - this.container.getBoundingClientRect().top;
    this.container.scrollTop += top - anchor.top;
  }

  // ── Folder tree ──────────────────────────────────────────────────────────

  /**
   * Build a folder tree from a flat list of file results.
   * Each node: { name, path, children: Map<string, node>, files: FileResult[] }
   */
  _buildFolderTree(files) {
    const root = { name: '', path: '', children: new Map(), files: [] };
    for (const file of files) {
      const normalized = (file.name ?? '').replace(/\\/g, '/');
      const parts = normalized.split('/');
      const dirParts = parts.slice(0, -1);
      let node = root;
      let currentPath = '';
      for (const part of dirParts) {
        currentPath = currentPath ? `${currentPath}/${part}` : part;
        if (!node.children.has(part)) {
          node.children.set(part, {
            name: part,
            path: currentPath,
            children: new Map(),
            files: [],
          });
        }
        node = node.children.get(part);
      }
      node.files.push(file);
    }
    return root;
  }

  _renderFolderTree(root) {
    // Render root-level files (tests with no directory) then subfolders
    const rootFiles = root.files.map((f) => this._renderFile(f)).join('');
    const subfolders = Array.from(root.children.values())
      .map((child) => this._renderFolderNode(child, 0))
      .join('');
    return rootFiles + subfolders;
  }

  _renderFolderNode(node, depth) {
    const folderId = `folder:${node.path}`;
    const isExpanded = this.expanded.has(folderId);
    const toggle = isExpanded
      ? '<span class="row-toggle expanded">▶</span>'
      : '<span class="row-toggle">▶</span>';
    const indentPx = 12 + depth * 16;
    const childIndentOffset = (depth + 1) * 16;

    const subfolders = Array.from(node.children.values())
      .map((child) => this._renderFolderNode(child, depth + 1))
      .join('');
    const files = node.files.map((f) => this._renderFile(f)).join('');

    return `
      <div class="test-row level-folder" data-id="${esc(folderId)}" data-scope="folder"
           data-folder-path="${esc(node.path)}" style="padding-left: ${indentPx}px">
        ${toggle}
        <span class="row-name">${esc(node.name)}</span>
        <button class="row-folder-collapse" title="Collapse folder" data-folder-path="${esc(node.path)}">⊟</button>
        <button class="row-folder-expand"   title="Expand folder"   data-folder-path="${esc(node.path)}">⊞</button>
      </div>
      <div class="children ${isExpanded ? 'expanded' : ''}" data-children="${esc(folderId)}"
           style="--indent-offset: ${childIndentOffset}px">
        ${subfolders}${files}
      </div>`;
  }

  // ── Row renderers ────────────────────────────────────────────────────────

  _renderFile(file) {
    const isExpanded = this.expanded.has(file.fileId) || !!this.query || this.failuresOnly;
    const icon = rowIcon(file, STATUS_ICON[file.status] ?? STATUS_ICON.pending);
    const dur = showsIgnored(file) ? '' : durationLabel(file.duration);
    const durClass = durationClass(file.duration, 'file');
    const durTip = durationTooltip(file.duration, 'file');
    const sel = this.selectedId === file.fileId ? 'selected' : '';
    const toggle = isExpanded
      ? '<span class="row-toggle expanded">▶</span>'
      : '<span class="row-toggle">▶</span>';
    const displayName = basename(file.name);

    const nodeMap = this._buildNodeMap(file);
    const fileMatched = this._matches(file.name) || this._matches(displayName);

    // Render root-level node children
    const rootNodeIds = file.rootNodeIds ?? [];
    let children = '';

    if (isExpanded || this.query) {
      children = rootNodeIds
        .map((rootId) => {
          const node = nodeMap[rootId];
          if (!node) return '';
          // (root) suite: render its children directly under the file
          if (node.type === 'suite' && node.name === '(root)') {
            const suiteMatched = fileMatched || this._matches(node.name);
            return (node.children ?? [])
              .map((childId) => this._renderNode(file, nodeMap, nodeMap[childId], 1, suiteMatched))
              .filter(Boolean)
              .join('');
          }
          return this._renderNode(file, nodeMap, node, 1, fileMatched);
        })
        .join('');
    }

    return `
      <div class="test-row level-file ${sel}${file.ignored ? ' ignored' : ''}${this.multi.has(file.fileId) ? ' multi-selected' : ''}"
           data-id="${esc(file.fileId)}" data-scope="file"
           data-file="${esc(file.fileId)}"
           style="padding-left: calc(12px + var(--indent-offset, 0px))">
        ${toggle}
        <span class="row-status">${icon}</span>
        <span class="row-name" title="${esc(displayName)}">${esc(displayName)}</span>
        ${dur ? `<span class="row-duration ${durClass}" title="${durTip}">${dur}</span>` : ''}
        <button class="row-collapse" title="Collapse" data-collapse-id="${esc(file.fileId)}">⊟</button>
        <button class="row-expand"   title="Expand"   data-expand-id="${esc(file.fileId)}">⊞</button>
        <button class="row-copy"  title="Copy file name" aria-label="Copy file name" data-copy-name="${esc(displayName)}">${LiveTestUtils.COPY_ICON}</button>
        <button class="row-open"  title="Open file"       data-open-path="${esc(file.filePath)}">↗</button>
        ${ignoreButton(file.fileId, !!file.ignored, 'this file')}
        <button class="row-rerun" title="Rerun file"      data-rerun="file" data-file="${esc(file.fileId)}">▶</button>
      </div>
      <div class="children ${isExpanded ? 'expanded' : ''}" data-children="${esc(file.fileId)}">
        ${children}
      </div>`;
  }

  /**
   * Recursively render a node (suite or test) at a given depth level.
   * @param {object} file     - The parent file data
   * @param {object} nodeMap  - id→node lookup map
   * @param {object} node     - The current node to render
   * @param {number} depth    - Nesting depth (1 = direct child of file)
   * @param {boolean} forceShow - If true, search filtering is bypassed for this node
   */
  _renderNode(file, nodeMap, node, depth, forceShow = false) {
    if (!node) return '';

    // Query filtering: skip nodes that don't match, unless an ancestor already matched
    if (this.query && !forceShow && !this._nodeMatchesQuery(nodeMap, node.id)) {
      return '';
    }

    // Failures filtering: skip nodes that don't match when failuresOnly is active
    if (this.failuresOnly && !this._nodeMatchesFailures(nodeMap, node.id)) {
      return '';
    }

    if (node.type === 'test') {
      return this._renderTestNode(file, node, depth);
    }
    return this._renderSuiteNode(file, nodeMap, node, depth, forceShow);
  }

  _renderSuiteNode(file, nodeMap, node, depth, forceShow = false) {
    const isExpanded = this.expanded.has(node.id) || !!this.query || this.failuresOnly;
    const icon = rowIcon(node, STATUS_ICON[node.status] ?? STATUS_ICON.pending);
    const dur = showsIgnored(node) ? '' : durationLabel(node.duration);
    const durCls = durationClass(node.duration, 'suite');
    const durTip = durationTooltip(node.duration, 'suite');
    const sel = this.selectedId === node.id ? 'selected' : '';
    const hasChildren = (node.children ?? []).length > 0;
    const toggle = hasChildren
      ? (isExpanded
        ? '<span class="row-toggle expanded">▶</span>'
        : '<span class="row-toggle">▶</span>')
      : '<span class="row-toggle"></span>';

    // Render children (both sub-suites and tests) only when expanded
    let children = '';
    if (isExpanded && hasChildren) {
      const suiteMatched = forceShow || this._matches(node.name);
      children = (node.children ?? [])
        .map((childId) => this._renderNode(file, nodeMap, nodeMap[childId], depth + 1, suiteMatched))
        .filter(Boolean)
        .join('');
    }

    return `
      <div class="test-row level-suite ${sel}${node.ignored ? ' ignored' : ''}${this.multi.has(node.id) ? ' multi-selected' : ''}"
           data-id="${esc(node.id)}" data-scope="suite"
           data-file="${esc(file.fileId)}" data-node="${esc(node.id)}"
           data-dynamic-template="${!!node.isDynamicTemplate}"
           style="padding-left: calc(${12 + depth * 14}px + var(--indent-offset, 0px))">
        ${toggle}
        <span class="row-status">${icon}</span>
        <span class="row-name" title="${esc(node.name)}">${esc(node.name)}</span>
        ${dur ? `<span class="row-duration ${durCls}" title="${durTip}">${dur}</span>` : ''}
        <button class="row-collapse" title="Collapse" data-collapse-id="${esc(node.id)}">⊟</button>
        <button class="row-expand"   title="Expand"   data-expand-id="${esc(node.id)}">⊞</button>
        <button class="row-copy"  title="Copy suite name" aria-label="Copy suite name" data-copy-name="${esc(node.name)}">${LiveTestUtils.COPY_ICON}</button>
        <button class="row-open"  title="Open file"       data-open-path="${esc(file.filePath)}"${node.line != null ? ` data-open-line="${node.line}"` : ''}>↗</button>
        ${ignoreButton(node.id, !!node.ignored, 'this suite')}
        <button class="row-rerun" title="Rerun suite"     data-rerun="suite"
                data-file="${esc(file.fileId)}" data-node="${esc(node.id)}"
                data-full-name="${esc(node.fullName)}">▶</button>
      </div>
      <div class="children ${isExpanded ? 'expanded' : ''}" data-children="${esc(node.id)}">
        ${children}
      </div>`;
  }

  _renderTestNode(file, node, depth) {
    const icon = rowIcon(node, (node.status === 'skipped' && node.todo ? STATUS_ICON.todo : STATUS_ICON[node.status]) ?? STATUS_ICON.pending);
    const dur = showsIgnored(node) ? '' : durationLabel(node.duration);
    const durCls = durationClass(node.duration, 'test');
    const durTip = durationTooltip(node.duration, 'test');
    const sel = this.selectedId === node.id ? 'selected' : '';

    return `
      <div class="test-row level-test ${sel}${node.ignored ? ' ignored' : ''}${this.multi.has(node.id) ? ' multi-selected' : ''}"
           data-id="${esc(node.id)}" data-scope="test"
           data-file="${esc(file.fileId)}" data-node="${esc(node.id)}"
           data-dynamic-template="${!!node.isDynamicTemplate}"
           style="padding-left: calc(${12 + depth * 14}px + var(--indent-offset, 0px))">
        <span class="row-toggle"></span>
        <span class="row-status">${icon}</span>
        <span class="row-name" title="${esc(node.name)}">${esc(node.name)}</span>
        ${dur ? `<span class="row-duration ${durCls}" title="${durTip}">${dur}</span>` : ''}
        <button class="row-copy"  title="Copy test name" aria-label="Copy test name" data-copy-name="${esc(node.name)}">${LiveTestUtils.COPY_ICON}</button>
        <button class="row-open"  title="Open file"       data-open-path="${esc(file.filePath)}"${node.line != null ? ` data-open-line="${node.line}"` : ''}>↗</button>
        ${ignoreButton(node.id, !!node.ignored, 'this test')}
        <button class="row-rerun" title="Rerun test"      data-rerun="test"
                data-file="${esc(file.fileId)}" data-node="${esc(node.id)}"
                data-full-name="${esc(node.fullName ?? node.name)}">▶</button>
        ${this._showTimelineButton ? `<button class="row-timeline row-timeline--disabled" title="Timeline Debugger — Coming Soon" disabled>⏱</button>` : ''}
      </div>`;
  }

  /** Attach listeners scoped to a specific subtree (e.g. a single file wrapper). */
  _attachListenersIn(root) {
    this._attachListeners(root);
  }

  _attachListeners(root) {
    const el = root ?? this.container;
    el.querySelectorAll('.test-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        // Ignore action button clicks — they have their own handlers
        if (
          e.target.closest('.row-rerun') ||
          e.target.closest('.row-ignore') ||
          e.target.closest('.row-open') ||
          e.target.closest('.row-copy') ||
          e.target.closest('.row-timeline') ||
          e.target.closest('.row-collapse') ||
          e.target.closest('.row-expand') ||
          e.target.closest('.row-folder-collapse') ||
          e.target.closest('.row-folder-expand')
        )
          return;

        const id = row.dataset.id;
        const rowScope = row.dataset.scope;
        const fileId = row.dataset.file;
        const nodeId = row.dataset.node;

        // Folder rows toggle on any click (whole row acts as toggle)
        if (rowScope === 'folder') {
          const isNowExpanded = !this.expanded.has(id);
          if (isNowExpanded) this.expanded.add(id);
          else this.expanded.delete(id);
          this._render();
          return;
        }

        // For file/suite rows, toggle expand/collapse ONLY when the arrow is clicked.
        // Return immediately — toggling is not a selection; letting it fall through
        // would post 'select' → scope-changed → _expandAncestors re-expands the node.
        if (rowScope !== 'test' && e.target.closest('.row-toggle')) {
          const isNowExpanded = !this.expanded.has(id);
          if (isNowExpanded) this.expanded.add(id);
          else this.expanded.delete(id);
          this._render();
          return;
        }

        // Cmd/Ctrl-click or Shift-click picks rows for the selection bar (not a selection).
        if (this._multiSelect && rowScope !== 'folder' && (e.metaKey || e.ctrlKey || e.shiftKey)) {
          // Shift-click also extends the page's text selection: not wanted here.
          if (e.shiftKey) { window.getSelection()?.removeAllRanges(); }
          this._pick(row, e.shiftKey);
          return;
        }
        // A plain click ends a multi-pick.
        if (this.multi.size > 0) { this.clearMulti(); }

        // Highlight selected row and notify extension
        this.container
          .querySelectorAll('.test-row')
          .forEach((r) => r.classList.remove('selected'));
        row.classList.add('selected');
        this.selectedId = id;
        this.selectedFileId = fileId;

        this.vscode.postMessage({
          type: 'select',
          scope: rowScope,
          fileId,
          nodeId,
        });
      });
    });

    el.querySelectorAll('.row-rerun').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const {
          rerun: rerunScope,
          file: fileId,
          node: nodeId,
          fullName,
        } = btn.dataset;
        this.vscode.postMessage({
          type: 'rerun',
          scope: rerunScope,
          fileId,
          nodeId,
          fullName,
        });
      });
    });

    el.querySelectorAll('.row-ignore').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.vscode.postMessage({ type: 'ignore', ids: [btn.dataset.ignoreId], on: btn.dataset.ignoreOn === 'true' });
      });
    });

    el.querySelectorAll('.row-open').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const line =
          btn.dataset.openLine != null
            ? parseInt(btn.dataset.openLine, 10)
            : undefined;
        this.vscode.postMessage({
          type: 'open-file',
          filePath: btn.dataset.openPath,
          line,
        });
      });
    });

    el.querySelectorAll('.row-copy').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        LiveTestUtils.copyText(btn, btn.dataset.copyName);
      });
    });

    el.querySelectorAll('.row-timeline').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        // TODO: re-enable when timeline debugger is ready
      });
    });

    el
      .querySelectorAll('.row-folder-collapse, .row-folder-expand')
      .forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const folderPath = btn.dataset.folderPath;
          const collapse = btn.classList.contains('row-folder-collapse');
          this._setFolderSubtreeExpanded(folderPath, !collapse);
          this._render();
        });
      });

    el.querySelectorAll('.row-collapse, .row-expand').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.collapseId ?? btn.dataset.expandId;
        const expand = btn.classList.contains('row-expand');
        if (expand) this.expanded.add(id);
        else this.expanded.delete(id);
        this._render();
      });
    });
  }

  /** Expand or collapse all folder and file IDs within a given folder subtree. */
  _setFolderSubtreeExpanded(folderPath, expand) {
    const prefix = folderPath + '/';
    // All folder IDs at or below this path
    for (const id of [...this.expanded]) {
      if (id.startsWith('folder:' + folderPath)) {
        if (!expand) this.expanded.delete(id);
      }
    }
    if (expand) {
      // Re-add this folder and all descendant folder/file IDs
      this.expanded.add(`folder:${folderPath}`);
      for (const file of this.data) {
        const name = (file.name ?? '').replace(/\\/g, '/');
        if (name.startsWith(prefix)) {
          this.expanded.add(file.fileId);
          const nodeMap = this._buildNodeMap(file);
          this._expandAllNodeIds(file, nodeMap);
          this._expandFolderPaths(name);
        }
      }
    } else {
      // Collapse this folder and all descendants
      this.expanded.delete(`folder:${folderPath}`);
      for (const file of this.data) {
        const name = (file.name ?? '').replace(/\\/g, '/');
        if (name.startsWith(prefix)) {
          this.expanded.delete(file.fileId);
          const nodeMap = this._buildNodeMap(file);
          for (const node of (file.nodes ?? [])) {
            this.expanded.delete(node.id);
          }
        }
      }
      // Also remove any deeper folder IDs
      for (const id of [...this.expanded]) {
        if (id.startsWith(`folder:${prefix}`)) this.expanded.delete(id);
      }
    }
  }
}

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Export for use via <script> tag (no bundler)
window.TestListLayout = TestListLayout;
window.fileMatchesStatus = fileMatchesStatus;

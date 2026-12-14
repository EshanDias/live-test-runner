/**
 * ResultStore — typed in-memory result tree for the custom UI.
 *
 * Intentionally has no VS Code or framework imports — it is pure data.
 * The extension layer writes to it (via JestAdapter._applyFileResult) and
 * reads from it (via views and DecorationManager).
 *
 * Hierarchy: File → Node tree (recursive, unlimited nesting)
 * All IDs are stable string keys derived from file path + ancestor chain.
 */

// ── Types ──────────────────────────────────────────────────────────────────────

/** Location index only — status and duration are read live from the node pool. */
export type LineEntry = {
  nodeId: string;
  fileId: string;
};

export type TestStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'template';

export type OutputLevel = 'log' | 'info' | 'warn' | 'error';

export interface OutputLine {
  text: string;
  level: OutputLevel;
  timestamp: number;
}

export interface ScopedOutput {
  lines: OutputLine[];
  /** Date.now() when this batch was stored. null = never run at this scope. */
  capturedAt: number | null;
}

const EMPTY_OUTPUT: ScopedOutput = { lines: [], capturedAt: null };

export type NodeType = 'suite' | 'test';

export interface TestNode {
  id: string;
  type: NodeType;
  name: string;
  /** Full display name including ancestor suite titles — used to scope reruns */
  fullName: string;

  fileId: string;
  parentId: string | null;
  children: string[];

  status: TestStatus;
  duration?: number;
  /** 1-based source line reported by the framework or AST */
  line?: number;
  isDynamicTemplate?: boolean;
  /** A `test.todo`: status 'skipped' (it never runs), shown with its own icon. */
  todo?: boolean;

  output: ScopedOutput;
  failureMessages: string[];
}

export interface FileResult {
  fileId: string; // absolute file path
  filePath: string;
  name: string; // relative display name
  status: TestStatus;
  duration?: number;
  /** Console output captured during this file's run */
  output: ScopedOutput;
  /** IDs of nodes that are direct children of this file (no parent suite) */
  rootNodeIds: string[];
  /** Set when the project's Jest config never runs this file (why, for display). */
  excluded?: string;
  /**
   * The framework's own group of the file — Vitest's `test.projects` name;
   * the Explorer groups files by it. Undefined: no groups.
   */
  group?: string;
}

// ── Node ID helper ─────────────────────────────────────────────────────────────

const MAX_ID_LEN = 500;

/**
 * Build a stable node ID from file path + ancestor names + node name.
 * Truncates at 500 chars with a hash suffix if absurdly long.
 */
export function makeNodeId(
  filePath: string,
  ancestorNames: string[],
  name: string,
): string {
  const raw = [filePath, ...ancestorNames, name].join('::');
  if (raw.length <= MAX_ID_LEN) {
    return raw;
  }
  const hash = simpleHash(raw).toString(36);
  return raw.slice(0, MAX_ID_LEN - 12) + '::' + hash;
}

/** Separator-normalised path, case-folded on Windows (no `path` import: this module stays pure). */
function normaliseKey(p: string): string {
  const s = p.replace(/[\\/]+/g, '/');
  return /^[a-zA-Z]:\//.test(s) ? s.toLowerCase() : s;
}

function simpleHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

// ── Node pool ──────────────────────────────────────────────────────────────────

/**
 * The flat node pool, plus an index of each file's nodes. Per-file lookups
 * used to scan every node in the store — O(tests × nodes) while applying a
 * file's results on large projects.
 */
class NodePool extends Map<string, TestNode> {
  private readonly _byFile = new Map<string, Map<string, TestNode>>();

  set(id: string, node: TestNode): this {
    const prev = super.get(id);
    if (prev && prev.fileId !== node.fileId) { this._byFile.get(prev.fileId)?.delete(id); }
    super.set(id, node);
    let ofFile = this._byFile.get(node.fileId);
    if (!ofFile) { ofFile = new Map(); this._byFile.set(node.fileId, ofFile); }
    ofFile.set(id, node);
    return this;
  }

  delete(id: string): boolean {
    const node = super.get(id);
    if (node) {
      const ofFile = this._byFile.get(node.fileId);
      ofFile?.delete(id);
      if (ofFile && ofFile.size === 0) { this._byFile.delete(node.fileId); }
    }
    return super.delete(id);
  }

  clear(): void {
    super.clear();
    this._byFile?.clear();
  }

  /** A snapshot of one file's nodes (safe to mutate the pool while iterating). */
  ofFile(fileId: string): TestNode[] {
    const ofFile = this._byFile.get(fileId);
    return ofFile ? Array.from(ofFile.values()) : [];
  }
}

// ── Store ──────────────────────────────────────────────────────────────────────

export class ResultStore {
  private files: Map<string, FileResult> = new Map();
  private nodes = new NodePool();
  // key: absolute filePath → Map<1-based lineNumber, LineEntry>
  private _lineMap: Map<string, Map<number, LineEntry>> = new Map();
  /** Files and nodes the user ignored until Stop (their ids). Nothing else is stored anywhere. */
  private readonly _ignored = new Set<string>();
  /** Files and nodes shown 'skipped' because they are ignored (un-ignoring puts them back to 'pending'). */
  private readonly _skippedByIgnore = new Set<string>();

  // Running summary counter — updated incrementally, read in O(1)
  private _summary = {
    total: 0,
    passed: 0,
    failed: 0,
    running: 0,
    totalDuration: 0,
  };

  // ── Mutations ──────────────────────────────────────────────────────────────

  clear(): void {
    this.files.clear();
    this.nodes.clear();
    this._ignored.clear();
    this._skippedByIgnore.clear();
    // Stale line maps kept gutter icons / CodeLens alive after a clear.
    this._lineMap.clear();
    this._summary = { total: 0, passed: 0, failed: 0, running: 0, totalDuration: 0 };
  }

  /**
   * Removes a single file entry, its nodes, and its line map. Used by
   * TestDiscoveryService to force a fresh re-discovery of a file.
   */
  removeFile(fileId: string): void {
    const file = this.files.get(fileId);
    if (file) {
      // Remove all nodes belonging to this file
      for (const node of this.nodes.ofFile(fileId)) {
        if (node.type === 'test') {
          this._adjustSummary(node.status, -1);
          this._summary.total--; // the total used to drift up
        }
        this.nodes.delete(node.id);
      }
      this.files.delete(fileId);
    }
    this._lineMap.delete(fileId);
  }

  // ── LineMap ────────────────────────────────────────────────────────────────

  setLineEntry(filePath: string, line: number, entry: LineEntry): void {
    if (!this._lineMap.has(filePath)) {
      this._lineMap.set(filePath, new Map());
    }
    this._lineMap.get(filePath)!.set(line, entry);
  }

  getLineMap(filePath: string): Map<number, LineEntry> {
    return this._lineMap.get(filePath) ?? new Map();
  }

  clearLineMap(filePath: string): void {
    this._lineMap.delete(filePath);
  }

  clearAllLineMaps(): void {
    this._lineMap.clear();
  }

  clearAll(): void {
    this.files.clear();
    this.nodes.clear();
    this._ignored.clear();
    this._skippedByIgnore.clear();
    this._lineMap.clear();
    this._summary = { total: 0, passed: 0, failed: 0, running: 0, totalDuration: 0 };
  }

  // ── Mark running ──────────────────────────────────────────────────────────

  /** Mark a single node and all its descendants as 'running'. */
  markNodeRunning(nodeId: string): void {
    const node = this.nodes.get(nodeId);
    if (!node) {
      return;
    }
    if (node.type === 'test') {
      this._adjustSummary(node.status, -1);
      node.status = 'running';
      this._adjustSummary('running', +1);
    } else {
      node.status = 'running';
    }

    if (node.line != null) {
      this.setLineEntry(node.fileId, node.line, {
        nodeId: node.id,
        fileId: node.fileId,
      });
    }

    // An ignored suite or test inside is left out of the run: it keeps showing as ignored.
    for (const childId of node.children) {
      if (!this._ignored.has(childId)) { this.markNodeRunning(childId); }
    }
  }

  /** Mark all tests in a file as 'running' (but the suites and tests ignored in it). */
  markFileRunning(filePath: string): void {
    const file = this.files.get(filePath);
    if (!file) {
      return;
    }
    file.status = 'running';
    for (const rootId of file.rootNodeIds) {
      if (!this._ignored.has(rootId)) { this.markNodeRunning(rootId); }
    }
  }

  /** Set all tests to 'running' — optionally scoped to a specific node subtree. */
  markTestsRunning(filePath: string, nodeId?: string): void {
    if (nodeId) {
      const file = this.files.get(filePath);
      if (file) {
        file.status = 'running';
      }
      // Mark subtree
      this.markNodeRunning(nodeId);

      // Also mark ancestors as running so they show spinners in the UI
      let pId = this.nodes.get(nodeId)?.parentId;
      while (pId) {
        const p = this.nodes.get(pId);
        if (p) {
          p.status = 'running';
          pId = p.parentId;
        } else {
          break;
        }
      }
      // Bubble up to mark ancestor suites as running
      const node = this.nodes.get(nodeId);
      if (node) {
        this._bubbleUpStatus(nodeId);
      }
    } else {
      this.markFileRunning(filePath);
    }
  }

  // ── Discovery population ──────────────────────────────────────────────────

  /**
   * Pre-populate a file entry from static discovery (before any run).
   * No-ops if the file is already present so live results are never overwritten.
   */
  fileDiscovered(fileId: string, filePath: string, name: string): void {
    if (this.files.has(fileId)) {
      return;
    }
    this.files.set(fileId, {
      fileId,
      filePath,
      name,
      status: 'pending',
      output: { lines: [], capturedAt: null },
      rootNodeIds: [],
    });
  }

  /**
   * Pre-populate a node entry from static discovery.
   * No-ops if the node is already present.
   */
  nodeDiscovered(
    fileId: string,
    nodeId: string,
    parentId: string | null,
    type: NodeType,
    name: string,
    fullName: string,
    line?: number,
    isDynamicTemplate?: boolean,
  ): void {
    const existing = this.nodes.get(nodeId);
    if (existing) {
      // Update metadata but preserve status and results. A result without a
      // location keeps the line discovery found.
      if (line != null) { existing.line = line; }
      existing.isDynamicTemplate = isDynamicTemplate;
      if (existing.parentId !== parentId) {
        // Move to new parent
        if (existing.parentId) {
          const oldParent = this.nodes.get(existing.parentId);
          if (oldParent) {
            oldParent.children = oldParent.children.filter((id) => id !== nodeId);
          }
        }
        existing.parentId = parentId;
        if (parentId) {
          const newParent = this.nodes.get(parentId);
          if (newParent && !newParent.children.includes(nodeId)) {
            newParent.children.push(nodeId);
          }
        }
      }
      if (line != null) {
        this.setLineEntry(fileId, line, { nodeId, fileId });
      }
      return;
    }

    this.nodes.set(nodeId, {
      id: nodeId,
      type,
      name,
      fullName,
      fileId,
      parentId,
      children: [],
      status: isDynamicTemplate ? 'template' : this._ignoredOnArrival(nodeId, fileId, parentId) ? 'skipped' : 'pending',
      line,
      isDynamicTemplate,
      output: { lines: [], capturedAt: null },
      failureMessages: [],
    });
    if (!isDynamicTemplate && this._ignoredOnArrival(nodeId, fileId, parentId)) { this._skippedByIgnore.add(nodeId); }

    if (line != null) {
      this.setLineEntry(fileId, line, { nodeId, fileId });
    }

    // Register as child of parent or as root node of file
    if (parentId) {
      const parent = this.nodes.get(parentId);
      if (parent && !parent.children.includes(nodeId)) {
        parent.children.push(nodeId);
      }
    } else {
      const file = this.files.get(fileId);
      if (file && !file.rootNodeIds.includes(nodeId)) {
        file.rootNodeIds.push(nodeId);
      }
    }
    // Update summary counter
    if (type === 'test') {
      this._summary.total++;
    }
  }

  // ── Run lifecycle ─────────────────────────────────────────────────────────

  fileStarted(fileId: string, filePath: string, name: string): void {
    const existing = this.files.get(fileId);
    if (existing) {
      // File was pre-populated by static discovery — preserve the node tree
      // so the UI keeps showing it while the run is in progress.
      existing.status = 'running';
      existing.output = { lines: [], capturedAt: null };
      this.markFileRunning(filePath);
    } else {
      this.files.set(fileId, {
        fileId,
        filePath,
        name,
        status: 'running',
        output: { lines: [], capturedAt: null },
        rootNodeIds: [],
      });
    }
  }

  /**
   * Reverts every 'running' node and file to 'pending' (templates back to
   * 'template'). Used on Stop so nothing keeps spinning.
   * @returns the files that changed.
   */
  resetRunning(): string[] {
    const touched = new Set<string>();
    const suites: string[] = [];
    for (const node of this.nodes.values()) {
      if (node.status !== 'running') { continue; }
      touched.add(node.fileId);
      if (node.type === 'test') { this._adjustSummary('running', -1); }
      else { suites.push(node.id); }
      node.status = node.isDynamicTemplate ? 'template' : 'pending';
    }
    // A suite may hold finished tests next to the ones that were stopped.
    for (const id of suites) {
      if (!this.nodes.get(id)?.isDynamicTemplate) { this._recalculateSuiteAndBubbleUp(id); }
    }
    for (const file of this.files.values()) {
      if (file.status === 'running' || touched.has(file.fileId)) {
        touched.add(file.fileId);
        this._recalculateFileStatus(file.fileId);
        if (file.status === 'running') { file.status = 'pending'; }
      }
    }
    return [...touched];
  }

  /**
   * Marks a file the project's Jest config never runs (testMatch,
   * testPathIgnorePatterns, …): it and its tests show as skipped.
   */
  /**
   * Sets every file's group from `groups` (file path → label, matched like
   * findFileKey); files not in it lose theirs. Undefined clears all groups.
   */
  setFileGroups(groups: Record<string, string> | undefined): void {
    const byKey = new Map<string, string>();
    for (const [fp, g] of Object.entries(groups ?? {})) {
      const key = this.findFileKey(fp);
      if (key) { byKey.set(key, g); }
    }
    for (const file of this.files.values()) { file.group = byKey.get(file.fileId); }
  }

  markFileExcluded(fileId: string, reason: string): void {
    const file = this.files.get(fileId);
    if (!file) { return; }
    file.excluded = reason;
    for (const node of this.nodes.ofFile(fileId)) {
      if (node.fileId !== fileId || node.isDynamicTemplate) { continue; }
      if (node.type === 'test') {
        this._adjustSummary(node.status, -1);
        this._adjustSummary('skipped', +1);
      }
      node.status = 'skipped';
    }
    file.status = 'skipped';
  }

  // ── Ignored for the session ───────────────────────────────────────────────

  /**
   * Ignores (or un-ignores) files, suites and tests until Stop. An ignored
   * test shows as skipped; un-ignored, it shows as not run until it runs.
   * @returns the files touched.
   */
  setIgnored(ids: string[], on: boolean): string[] {
    const touched = new Set<string>();
    for (const id of ids) {
      const fileId = this.files.has(id) ? id : this.nodes.get(id)?.fileId;
      if (!fileId) { continue; }
      if (on) { this._ignored.add(id); } else { this._unignore(id, fileId); }
      touched.add(fileId);
    }
    for (const fileId of touched) { this.applyIgnored(fileId); }
    return [...touched];
  }

  /**
   * Un-ignores a file, suite or test, and everything in it. Ignored through
   * its file or a suite around it, that ignore is split: the file / suite is
   * un-ignored and its other children stay ignored one by one.
   */
  private _unignore(id: string, fileId: string): void {
    const node = this.nodes.get(id);
    if (!node) {
      this._ignored.delete(fileId);
      for (const n of this.nodes.ofFile(fileId)) { this._ignored.delete(n.id); }
      return;
    }
    // The path from the file down to the node: [file, root suite, …, node].
    const path: string[] = [];
    for (let n: TestNode | undefined = node; n; n = n.parentId ? this.nodes.get(n.parentId) : undefined) { path.unshift(n.id); }
    path.unshift(fileId);
    const childrenOf = (pid: string) => pid === fileId ? this.files.get(fileId)?.rootNodeIds ?? [] : this.nodes.get(pid)?.children ?? [];
    const top = path.slice(0, -1).findIndex((pid) => this._ignored.has(pid));
    if (top >= 0) {
      for (let i = top; i < path.length - 1; i++) {
        this._ignored.delete(path[i]);
        for (const c of childrenOf(path[i])) { if (c !== path[i + 1]) { this._ignored.add(c); } }
      }
    }
    this._ignored.delete(id);
    for (const n of this.nodes.ofFile(fileId)) {
      for (let p = n.parentId; p; p = this.nodes.get(p)?.parentId ?? null) {
        if (p === id) { this._ignored.delete(n.id); break; }
      }
    }
  }

  /**
   * Ignores everything but `keep` (files, suites, tests): "run only these".
   * Earlier ignores are replaced.
   * @returns the files touched (every file).
   */
  ignoreAllExcept(keep: string[]): string[] {
    const keepIds = new Set(keep.filter((id) => this.files.has(id) || this.nodes.has(id)));
    if (keepIds.size === 0) { return []; }
    const touched = new Set<string>([...this._ignored].map((id) => this.files.has(id) ? id : this.nodes.get(id)?.fileId).filter((f): f is string => !!f));
    this._ignored.clear();
    /** Files holding a kept node, and every ancestor of one (their other children are ignored). */
    const onPath = new Set<string>();
    for (const id of keepIds) {
      const node = this.nodes.get(id);
      if (!node) { continue; }
      onPath.add(node.fileId);
      for (let p = node.parentId ? this.nodes.get(node.parentId) : undefined; p; p = p.parentId ? this.nodes.get(p.parentId) : undefined) { onPath.add(p.id); }
    }
    const ignoreOutside = (ids: string[]) => {
      for (const id of ids) {
        if (keepIds.has(id)) { continue; }
        if (onPath.has(id)) { ignoreOutside(this.nodes.get(id)?.children ?? []); continue; }
        this._ignored.add(id);
      }
    };
    for (const file of this.files.values()) {
      touched.add(file.fileId);
      if (keepIds.has(file.fileId)) { continue; }
      if (onPath.has(file.fileId)) { ignoreOutside(file.rootNodeIds); continue; }
      this._ignored.add(file.fileId);
    }
    for (const fileId of touched) { this.applyIgnored(fileId); }
    return [...touched];
  }

  /** Un-ignores everything. @returns the files touched. */
  clearIgnored(): string[] {
    return this._ignored.size === 0 ? [] : this.setIgnored([...this._ignored], false);
  }

  /** The file, suite or test is ignored, itself or through its file or a suite around it. */
  isIgnored(id: string): boolean {
    if (this._ignored.size === 0) { return false; }
    if (this._ignored.has(id)) { return true; }
    let fileId: string | undefined;
    for (let n = this.nodes.get(id); n; n = n.parentId ? this.nodes.get(n.parentId) : undefined) {
      if (this._ignored.has(n.id)) { return true; }
      fileId = n.fileId;
    }
    return !!fileId && this._ignored.has(fileId);
  }

  /** The whole file is ignored (left out of every run but an explicit one). */
  isFileIgnored(fileId: string): boolean {
    return this._ignored.has(fileId);
  }

  hasIgnored(): boolean {
    return this._ignored.size > 0;
  }

  /**
   * The suites and tests ignored by name in a file (the top-most ones; not
   * the file itself): what a run of the file leaves out.
   */
  ignoredNodesIn(fileId: string): TestNode[] {
    if (this._ignored.size === 0) { return []; }
    return this.nodes.ofFile(fileId).filter((n) => {
      if (!this._ignored.has(n.id)) { return false; }
      for (let p = n.parentId ? this.nodes.get(n.parentId) : undefined; p; p = p.parentId ? this.nodes.get(p.parentId) : undefined) {
        if (this._ignored.has(p.id)) { return false; }
      }
      return true;
    });
  }

  /** How much is ignored: whole files, and tests (in ignored files or by name). */
  ignoredCounts(): { files: number; tests: number } {
    if (this._ignored.size === 0) { return { files: 0, tests: 0 }; }
    let files = 0;
    let tests = 0;
    for (const file of this.files.values()) {
      if (this._ignored.has(file.fileId)) { files++; }
    }
    for (const node of this.nodes.values()) {
      if (node.type === 'test' && this.isIgnored(node.id)) { tests++; }
    }
    return { files, tests };
  }

  /**
   * Shows a file's ignored tests as skipped (and un-ignored ones that were
   * only skipped for it as not run). Running tests are left alone. Also
   * after a run that could not leave them out (a framework's related run).
   */
  applyIgnored(fileId: string): void {
    const file = this.files.get(fileId);
    if (!file) { return; }
    const changed: string[] = [];
    for (const node of this.nodes.ofFile(fileId)) {
      if (node.isDynamicTemplate || node.status === 'running' || node.type !== 'test') { continue; }
      const ignored = this.isIgnored(node.id);
      if (ignored && node.status !== 'skipped') {
        this._setStatus(node, 'skipped');
        node.failureMessages = [];
        node.duration = undefined;
        this._skippedByIgnore.add(node.id);
        changed.push(node.id);
      } else if (!ignored && this._skippedByIgnore.delete(node.id) && node.status === 'skipped') {
        this._setStatus(node, 'pending');
        changed.push(node.id);
      }
    }
    for (const id of changed) { this._bubbleUpStatus(id); }
    const fileIgnored = this._ignored.has(fileId);
    if (file.rootNodeIds.length === 0) {
      if (fileIgnored && file.status !== 'running' && file.status !== 'skipped') { file.status = 'skipped'; this._skippedByIgnore.add(fileId); }
      else if (!fileIgnored && this._skippedByIgnore.delete(fileId) && file.status === 'skipped') { file.status = 'pending'; }
    } else if (file.status !== 'running') {
      this._recalculateFileStatus(fileId);
    }
  }

  /** A node discovered now is ignored already (its file or a suite around it, or itself by id). */
  private _ignoredOnArrival(nodeId: string, fileId: string, parentId: string | null): boolean {
    if (this._ignored.size === 0) { return false; }
    return this._ignored.has(nodeId) || this._ignored.has(fileId) || (!!parentId && this.isIgnored(parentId));
  }

  /**
   * Fails every test of a file that could not finish (e.g. killed after
   * hanging), with `message` as the failure shown to the user.
   */
  failFile(fileId: string, message: string): void {
    const file = this.files.get(fileId);
    if (!file) { return; }
    for (const node of this.nodes.ofFile(fileId)) {
      if (node.fileId !== fileId) { continue; }
      if (node.isDynamicTemplate) { node.status = 'template'; continue; }
      if (node.type === 'test') {
        this._adjustSummary(node.status, -1);
        node.status = 'failed';
        node.failureMessages = [message];
        this._adjustSummary('failed', +1);
      } else {
        node.status = 'failed';
      }
    }
    file.status = 'failed';
  }

  fileResult(fileId: string, status: TestStatus, duration?: number): void {
    const file = this.files.get(fileId);
    if (!file) return;
    file.status = status;
    file.duration = duration;
  }

  /** How long the whole file took in its last full run (Jest's own timing). */
  setFileDuration(fileId: string, duration: number): void {
    const file = this.files.get(fileId);
    if (!file) return;
    file.duration = duration;
  }

  nodeStarted(
    fileId: string,
    nodeId: string,
    parentId: string | null,
    type: NodeType,
    name: string,
    fullName: string,
    line?: number,
  ): void {
    const existing = this.nodes.get(nodeId);
    if (existing) {
      // Node already exists from discovery or a previous run — update it
      if (existing.type === 'test') {
        this._adjustSummary(existing.status, -1);
      }
      existing.status = 'running';
      existing.name = name;
      existing.fullName = fullName;
      if (line != null) {
        existing.line = line;
      }
      existing.output = { lines: [], capturedAt: null };
      existing.failureMessages = [];
      if (existing.type === 'test') {
        this._adjustSummary('running', +1);
      }
      if (line != null) {
        this.setLineEntry(fileId, line, { nodeId, fileId });
      }
      return;
    }
    // New node
    this.nodes.set(nodeId, {
      id: nodeId,
      type,
      name,
      fullName,
      fileId,
      parentId,
      children: [],
      status: 'running',
      line,
      output: { lines: [], capturedAt: null },
      failureMessages: [],
    });
    if (line != null) {
      this.setLineEntry(fileId, line, { nodeId, fileId });
    }
    // Register as child of parent or as root node of file
    if (parentId) {
      const parent = this.nodes.get(parentId);
      if (parent && !parent.children.includes(nodeId)) {
        parent.children.push(nodeId);
      }
    } else {
      const file = this.files.get(fileId);
      if (file && !file.rootNodeIds.includes(nodeId)) {
        file.rootNodeIds.push(nodeId);
      }
    }
    if (type === 'test') {
      this._summary.total++;
      this._adjustSummary('running', +1);
    }
  }

  nodeResult(
    nodeId: string,
    status: TestStatus,
    duration?: number,
    failureMessages: string[] = [],
    todo = false,
  ): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.todo = todo || undefined;
    if (node.type === 'test') {
      this._adjustSummary(node.status, -1);
    }
    node.status = status;
    node.duration = duration;
    node.failureMessages = failureMessages;
    if (status !== 'skipped') { this._skippedByIgnore.delete(nodeId); }
    if (node.type === 'test') {
      this._adjustSummary(status, +1);
    }

    if (node.line != null) {
      this.setLineEntry(node.fileId, node.line, {
        nodeId: node.id,
        fileId: node.fileId,
      });
    }
  }

  /**
   * Bubble status up from a node through all ancestors to the file.
   * Called after setting test results to ensure parent suite statuses are correct.
   */
  /**
   * Changes a node's kind when a run says it is the other one: a test that
   * turned out to have subtests becomes a suite; a suite statically found
   * with no tests of its own (Go: dynamic subtests that never came) becomes
   * a test. The summary follows (only tests are counted).
   */
  setNodeType(nodeId: string, type: NodeType): void {
    const node = this.nodes.get(nodeId);
    if (!node || node.type === type) { return; }
    if (type === 'suite' && node.type === 'test') {
      this._adjustSummary(node.status, -1);
      this._summary.total--;
    } else if (type === 'test') {
      if (node.children.length > 0) { return; }
      this._summary.total++;
      this._adjustSummary(node.status, +1);
    }
    node.type = type;
  }

  bubbleUpStatus(nodeId: string): void {
    this._bubbleUpStatus(nodeId);
  }

  /**
   * Sweeps the node tree for the file after a run completes.
   * If Jest found and executed tests (`hadTestCases` = true), any test node STILL
   * in 'running' state is an orphan (e.g. a placeholder for a dynamic test, or
   * a test that was deleted from disk but remained in the AST). We remove these.
   * We then recursively sweep any resulting empty suites to clear boilerplate.
   *
   * If `hadTestCases` is false (e.g. catastrophic syntax error or zero regex matches),
   * we preserve the tree so the user doesn't lose all their tests, and simply downgrade
   * 'running' back to 'pending'.
   */
  cleanupStaleNodes(fileId: string, hadTestCases: boolean, scopeNodeId?: string): void {
    const nodesToRemove: string[] = [];
    /** Stale suites — recomputed from their children, never removed directly. */
    const staleSuites: string[] = [];
    for (const node of this.nodes.ofFile(fileId)) { const nodeId = node.id;
      if (node.fileId !== fileId || node.status !== 'running') {
        continue;
      }

      // If a scope was provided, only touch 'running' nodes within that subtree
      // or ancestors of the scope (so they can be recalculated).
      if (scopeNodeId) {
        let inSubtree = false;
        let isAncestor = false;

        // Check subtree
        let p: string | null | undefined = nodeId;
        while (p) {
          if (p === scopeNodeId) {
            inSubtree = true;
            break;
          }
          p = this.nodes.get(p)?.parentId;
        }

        // Check ancestors
        let p2: string | null | undefined = scopeNodeId;
        while (p2) {
          if (p2 === nodeId) {
            isAncestor = true;
            break;
          }
          p2 = this.nodes.get(p2)?.parentId;
        }

        if (!inSubtree && !isAncestor) {
          continue;
        }

        // If it is an ancestor, we NEVER remove it, just revert status so rollup fixes it.
        if (isAncestor && !inSubtree) {
          this._setStatus(node, 'pending');
          continue;
        }
      }

      // If a node is a dynamic anchor, we NEVER remove it, just revert status.
      if (node.isDynamicTemplate) {
        this._setStatus(node, 'template');
        continue;
      }

      // A suite is still 'running' when any test under it got no result (e.g.
      // a discovered `it.each` placeholder Jest names differently). Removing
      // the suite would remove its whole subtree — every finished test with
      // it — so whole files of results vanished. Suites are recomputed from
      // their children instead; ones left empty are swept below.
      if (node.type === 'suite') {
        if (hadTestCases) { staleSuites.push(nodeId); } else { node.status = 'pending'; }
        continue;
      }

      // We remove'running' nodes if:
      // 1. Jest successfully ran at least one test in the file (normal cleanup).
      // 2. OR the node is a child of a dynamic template (always prune stale variations).
      let shouldRemove = hadTestCases;
      if (!shouldRemove && node.parentId) {
        let p = this.nodes.get(node.parentId);
        while (p) {
          if (p.isDynamicTemplate) {
            shouldRemove = true;
            break;
          }
          p = p.parentId ? this.nodes.get(p.parentId) : undefined;
        }
      }

      if (shouldRemove) {
        nodesToRemove.push(nodeId);
      } else {
        // Syntax error or zero matches: preserve static structure
        this._setStatus(node, 'pending');
      }
    }

    // Track nodes that need their status recalculated (bubbles up to the file)
    const nodesToRecalculate = new Set<string>();

    if (scopeNodeId) {
      nodesToRecalculate.add(scopeNodeId);
      const p = this.nodes.get(scopeNodeId)?.parentId;
      if (p) {
        nodesToRecalculate.add(p);
      }
    }

    for (const nodeId of nodesToRemove) {
      const pId = this.nodes.get(nodeId)?.parentId;
      if (pId) {
        nodesToRecalculate.add(pId);
      }
      this._removeNode(nodeId);
    }

    // Stale suites, deepest first, so a parent sees its children's final status.
    const depth = (id: string) => {
      let d = 0;
      for (let p = this.nodes.get(id)?.parentId; p; p = this.nodes.get(p)?.parentId) { d++; }
      return d;
    };
    for (const id of staleSuites.sort((a, b) => depth(b) - depth(a))) {
      if (this.nodes.has(id)) { this._recalculateSuiteAndBubbleUp(id); }
    }

    // After cleanup or scoped run, re-evaluate affected branches
    for (const nodeId of nodesToRecalculate) {
      this._recalculateSuiteAndBubbleUp(nodeId);
    }

    // Now remove ANY suite in the file that has 0 children (iterating until clear).
    // This perfectly cleans up AST placeholder suites (like describe.each)
    // whose placeholder tests were just removed above, without touching suites that ran.
    let sweeping = true;
    while (sweeping) {
      sweeping = false;
      const suitesToRemove: string[] = [];
      for (const node of this.nodes.ofFile(fileId)) { const nodeId = node.id;
        if (node.fileId === fileId && node.type === 'suite' && node.children.length === 0) {
          if (node.isDynamicTemplate) {
            node.status = 'template';
          } else {
            suitesToRemove.push(nodeId);
          }
        }
      }
      if (suitesToRemove.length > 0) {
        sweeping = true;
        const suiteParentsToUpdate = new Set<string>();
        for (const nodeId of suitesToRemove) {
           const parentId = this.nodes.get(nodeId)?.parentId;
           if (parentId) suiteParentsToUpdate.add(parentId);
           this._removeNode(nodeId);
        }
        for (const parentId of suiteParentsToUpdate) {
           this._recalculateSuiteAndBubbleUp(parentId);
        }
      }
    }
    
    // Also re-evaluate the file itself in case root nodes were removed
    this._recalculateFileStatus(fileId);
  }

  private _recalculateFileStatus(fileId: string): void {
    const file = this.files.get(fileId);
    if (!file) return;

    // If there are no root nodes left, rely on the global file status
    // which JestAdapter previously set directly in store.fileResult().
    // We only bubble UP if there ARE root nodes.
    if (file.rootNodeIds.length === 0) {
      // Don't overwrite the explicit 'passed'/'failed' from fileResult
      if (file.status === 'running') {
        file.status = 'pending';
      }
      return;
    }

    const rootStatuses = file.rootNodeIds.map(
      (id) => this.nodes.get(id)?.status ?? 'pending',
    );
    const activeStatuses = rootStatuses.filter((s) => s !== 'pending' && s !== 'skipped' && s !== 'template');
    file.status = rootStatuses.includes('failed')
      ? 'failed'
      : rootStatuses.includes('running')
        ? 'running'
        : activeStatuses.length > 0 && activeStatuses.every((s) => s === 'passed')
          ? 'passed'
          : rootStatuses.every((s) => s === 'skipped')
            ? 'skipped'
            : rootStatuses.includes('template')
              ? 'template'
              : 'pending';
  }

  // ── Scoped output setters ──────────────────────────────────────────────────

  setFileOutput(fileId: string, output: ScopedOutput): void {
    const file = this.files.get(fileId);
    if (!file) return;
    file.output = output;
  }

  setNodeOutput(nodeId: string, output: ScopedOutput): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.output = output;
  }

  // ── Scoped output getters ──────────────────────────────────────────────────

  getFileOutput(fileId: string): ScopedOutput {
    return this.files.get(fileId)?.output ?? EMPTY_OUTPUT;
  }

  getNodeOutput(nodeId: string): ScopedOutput {
    return this.nodes.get(nodeId)?.output ?? EMPTY_OUTPUT;
  }

  // ── Queries ────────────────────────────────────────────────────────────────

  getFile(fileId: string): FileResult | undefined {
    return this.files.get(fileId);
  }

  getNode(nodeId: string): TestNode | undefined {
    return this.nodes.get(nodeId);
  }

  getAllFiles(): FileResult[] {
    return Array.from(this.files.values());
  }

  /**
   * The store's key for a path that may be spelled differently (separators,
   * or drive-letter case on Windows — Jest reports `C:\…`, VS Code `c:\…`).
   */
  findFileKey(filePath: string): string | undefined {
    if (this.files.has(filePath)) { return filePath; }
    const want = normaliseKey(filePath);
    for (const key of this.files.keys()) {
      if (normaliseKey(key) === want) { return key; }
    }
    return undefined;
  }

  /** Get all direct children nodes of a given node. */
  getChildren(nodeId: string): TestNode[] {
    const node = this.nodes.get(nodeId);
    if (!node) return [];
    return node.children
      .map((id) => this.nodes.get(id))
      .filter((n): n is TestNode => !!n);
  }

  /** Get all descendant test nodes (leaf nodes) under a given node. */
  getDescendantTests(nodeId: string): TestNode[] {
    const result: TestNode[] = [];
    const stack = [nodeId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      const node = this.nodes.get(id);
      if (!node) continue;
      if (node.type === 'test') {
        result.push(node);
      }
      for (const childId of node.children) {
        stack.push(childId);
      }
    }
    return result;
  }

  /** Get all nodes belonging to a file. */
  /**
   * Find a test node by its file and full name. Linear scan — only call from hover providers,
   * never from hot paths.
   */
  findNodeByFullName(fileId: string, fullName: string): TestNode | undefined {
    for (const node of this.nodes.ofFile(fileId)) {
      if (node.fileId === fileId && node.fullName === fullName) {
        return node;
      }
    }
    return undefined;
  }

  /** All test (leaf) nodes belonging to any of the given files — one pass over the pool. */
  getTestNodesForFiles(fileIds: Iterable<string>): TestNode[] {
    const wanted = new Set(fileIds);
    const result: TestNode[] = [];
    for (const node of this.nodes.values()) {
      if (node.type === 'test' && wanted.has(node.fileId)) {
        result.push(node);
      }
    }
    return result;
  }

  getFileNodes(fileId: string): TestNode[] {
    const result: TestNode[] = [];
    for (const node of this.nodes.ofFile(fileId)) {
      if (node.fileId === fileId) {
        result.push(node);
      }
    }
    return result;
  }

  getSummary(): {
    total: number;
    passed: number;
    failed: number;
    running: number;
    totalDuration: number;
  } {
    // Recompute totalDuration from files (cheap — file count is small)
    let totalDuration = 0;
    for (const file of this.files.values()) {
      totalDuration += file.duration ?? 0;
    }
    return { ...this._summary, totalDuration };
  }

  /**
   * Resets all file/node statuses back to 'pending' and clears outputs
   * and durations. Preserves the tree structure so the UI can show the
   * full tree immediately after reset.
   */
  resetToPending(): void {
    for (const file of this.files.values()) {
      file.status = 'pending';
      file.duration = undefined;
      file.output = { lines: [], capturedAt: null };
      file.excluded = undefined;
    }
    this._summary.passed = 0;
    this._summary.failed = 0;
    this._summary.running = 0;
    for (const node of this.nodes.values()) {
      node.status = 'pending';
      node.duration = undefined;
      node.output = { lines: [], capturedAt: null };
      node.failureMessages = [];
    }
    // Ignored tests stay ignored (until Stop): they show as such from the start.
    this._skippedByIgnore.clear();
    for (const fileId of this.files.keys()) { this.applyIgnored(fileId); }
  }

  /**
   * Serialises the full tree to a plain object safe to post to a webview.
   * Returns a recursive node tree under each file.
   */
  toJSON(): object {
    const files = Array.from(this.files.values()).map((f) =>
      this._serialiseFile(f),
    );
    return { files };
  }

  /**
   * Serialise a single file's full node tree for webview messaging.
   */
  serialiseFile(fileId: string): object | null {
    const file = this.files.get(fileId);
    if (!file) return null;
    return this._serialiseFile(file);
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private _serialiseFile(f: FileResult): object {
    return {
      fileId: f.fileId,
      filePath: f.filePath,
      name: f.name,
      status: f.status,
      duration: f.duration,
      excluded: f.excluded,
      ignored: this._ignored.has(f.fileId) || undefined,
      group: f.group,
      rootNodeIds: f.rootNodeIds,
      nodes: this._serialiseNodes(f.fileId),
    };
  }

  /** Serialise all nodes for a given file as a flat array. */
  private _serialiseNodes(fileId: string): object[] {
    const result: object[] = [];
    for (const node of this.nodes.ofFile(fileId)) {
      if (node.fileId !== fileId) continue;
      result.push({
        id: node.id,
        type: node.type,
        name: node.name,
        fullName: node.fullName,
        parentId: node.parentId,
        children: node.children,
        status: node.status,
        duration: node.duration,
        line: node.line,
        isDynamicTemplate: node.isDynamicTemplate,
        todo: node.todo,
        ignored: this.isIgnored(node.id) || undefined,
        failureMessages: node.failureMessages,
        // output omitted — fetched on demand via scope-logs
      });
    }
    return result;
  }

  private _bubbleUpStatus(nodeId: string): void {
    const node = this.nodes.get(nodeId);
    if (!node || !node.parentId) return;
    this._recalculateSuiteAndBubbleUp(node.parentId);
  }

  /** Recalculates the status of a specific suite, then bubbles up to its parents. */
  private _recalculateSuiteAndBubbleUp(suiteId: string): void {
    let current = this.nodes.get(suiteId);
    while (current) {
      if (current.type === 'suite') {
        const childStatuses = current.children.map(
          (id) => this.nodes.get(id)?.status ?? 'pending',
        );
        const activeStatuses = childStatuses.filter((s) => s !== 'pending' && s !== 'skipped' && s !== 'template');
        current.status = childStatuses.includes('failed')
          ? 'failed'
          : childStatuses.includes('running')
            ? 'running'
            : activeStatuses.length > 0 && activeStatuses.every((s) => s === 'passed')
              ? 'passed'
              : childStatuses.every((s) => s === 'skipped')
                ? 'skipped'
                : childStatuses.includes('template')
                  ? 'template'
                  : 'pending';
        current.duration = current.children.reduce(
          (sum, id) => sum + (this.nodes.get(id)?.duration ?? 0),
          0,
        );
      }
      current = current.parentId ? this.nodes.get(current.parentId) : undefined;
    }
    // Update file status from root nodes
    const file = this.files.get(this.nodes.get(suiteId)?.fileId ?? '');
    if (file) {
      this._recalculateFileStatus(file.fileId);
    }
  }

  private _removeNode(nodeId: string): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;

    // Remove from parent's children
    if (node.parentId) {
      const parent = this.nodes.get(node.parentId);
      if (parent) {
        parent.children = parent.children.filter((id) => id !== nodeId);
      }
    } else {
      const file = this.files.get(node.fileId);
      if (file) {
        file.rootNodeIds = file.rootNodeIds.filter((id) => id !== nodeId);
      }
    }

    // Recursively remove children
    for (const childId of [...node.children]) {
      this._removeNode(childId);
    }

    // Adjust summary
    if (node.type === 'test') {
      this._adjustSummary(node.status, -1);
      this._summary.total--;
    }

    this.nodes.delete(nodeId);
  }

  /** Changes a node's status, keeping the summary counters right for tests. */
  private _setStatus(node: TestNode, status: TestStatus): void {
    if (node.type === 'test') {
      this._adjustSummary(node.status, -1);
      this._adjustSummary(status, +1);
    }
    node.status = status;
  }

  private _adjustSummary(status: TestStatus, delta: number): void {
    switch (status) {
      case 'passed':
        this._summary.passed += delta;
        break;
      case 'failed':
        this._summary.failed += delta;
        break;
      case 'running':
        this._summary.running += delta;
        break;
    }
  }
}

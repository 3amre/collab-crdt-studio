/**
 * CollabCRDT Studio — Sequence CRDT (Replicated Growable Array / RGA)
 *
 * Implements a deterministic total order over (lamportTs, siteId) pairs,
 * tombstone-backed deletions with LWW visibility state for collaborative
 * Undo/Redo, cursor-preserving diffing, and causal-stability tombstone GC.
 */

export const ROOT_ID = "0@__ROOT__";

/**
 * Compare two (ts, site) stamps lexicographically.
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function cmpStamp(tsA, siteA, tsB, siteB) {
  if (tsA !== tsB) {
    return tsA > tsB ? 1 : -1;
  }
  if (siteA === siteB) return 0;
  return siteA > siteB ? 1 : -1;
}

export class RGATextCRDT {
  constructor() {
    this.nodes = [
      {
        id: ROOT_ID,
        ts: 0,
        site: "__ROOT__",
        afterId: "",
        char: "",
        deleted: true,
        stateTs: 0,
        stateSite: "__ROOT__",
      },
    ];
    this.indexById = new Map([[ROOT_ID, this.nodes[0]]]);
  }

  hasId(nodeId) {
    return this.indexById.has(nodeId);
  }

  visibleNodes() {
    const out = [];
    for (let i = 1; i < this.nodes.length; i += 1) {
      if (!this.nodes[i].deleted) {
        out.push(this.nodes[i]);
      }
    }
    return out;
  }

  visibleText() {
    let text = "";
    for (let i = 1; i < this.nodes.length; i += 1) {
      if (!this.nodes[i].deleted) {
        text += this.nodes[i].char;
      }
    }
    return text;
  }

  afterIdForIndex(visibleIndex) {
    const vis = this.visibleNodes();
    if (visibleIndex <= 0 || vis.length === 0) {
      return ROOT_ID;
    }
    const clamped = Math.min(visibleIndex, vis.length);
    return vis[clamped - 1].id;
  }

  visibleNodeAt(visibleIndex) {
    const vis = this.visibleNodes();
    if (visibleIndex >= 0 && visibleIndex < vis.length) {
      return vis[visibleIndex];
    }
    return null;
  }

  /**
   * Find the current visible cursor index corresponding to a nodeId anchor
   * (placed right after that node, or 0 if ROOT_ID / missing).
   */
  visibleIndexAfterId(nodeId) {
    if (!nodeId || nodeId === ROOT_ID) return 0;
    let count = 0;
    for (let i = 1; i < this.nodes.length; i += 1) {
      const n = this.nodes[i];
      if (!n.deleted) count += 1;
      if (n.id === nodeId) return count;
    }
    return count;
  }

  applyOp(op) {
    if (op.type === "text_insert") {
      return this._applyInsert(op);
    }
    if (op.type === "text_delete" || op.type === "text_restore") {
      return this._applyVisibility(op, op.type === "text_delete");
    }
    throw new Error(`Unsupported text CRDT op: ${op.type}`);
  }

  _applyInsert(op) {
    if (this.indexById.has(op.id)) {
      return false;
    }
    const afterIdx = this._findIndex(op.afterId);
    if (afterIdx < 0) {
      throw new Error(`Causal violation: missing afterId ${op.afterId}`);
    }

    const ts = Number(op.ts);
    const site = String(op.site);
    let pos = afterIdx + 1;

    while (pos < this.nodes.length) {
      const existing = this.nodes[pos];
      if (cmpStamp(existing.ts, existing.site, ts, site) > 0) {
        pos += 1;
      } else {
        break;
      }
    }

    const node = {
      id: op.id,
      ts,
      site,
      afterId: op.afterId,
      char: String(op.char),
      deleted: false,
      stateTs: ts,
      stateSite: site,
    };
    this.nodes.splice(pos, 0, node);
    this.indexById.set(op.id, node);
    return true;
  }

  _applyVisibility(op, deleted) {
    const node = this.indexById.get(op.targetId);
    if (!node) {
      throw new Error(`Causal violation: missing targetId ${op.targetId}`);
    }
    const ts = Number(op.ts);
    const site = String(op.site);
    if (cmpStamp(ts, site, node.stateTs, node.stateSite) > 0) {
      node.deleted = deleted;
      node.stateTs = ts;
      node.stateSite = site;
      return true;
    }
    return false;
  }

  _findIndex(nodeId) {
    for (let i = 0; i < this.nodes.length; i += 1) {
      if (this.nodes[i].id === nodeId) return i;
    }
    return -1;
  }

  /**
   * Safe tombstone garbage collection at a causally stable Lamport watermark.
   */
  collectGarbage(stableTs, protectedIds = new Set()) {
    const kept = [this.nodes[0]];
    let removed = 0;
    for (let i = 1; i < this.nodes.length; i += 1) {
      const n = this.nodes[i];
      if (n.deleted && n.stateTs <= stableTs && !protectedIds.has(n.id)) {
        this.indexById.delete(n.id);
        removed += 1;
      } else {
        kept.push(n);
      }
    }
    this.nodes = kept;
    return removed;
  }

  stats() {
    let live = 0;
    let tombstones = 0;
    for (let i = 1; i < this.nodes.length; i += 1) {
      if (this.nodes[i].deleted) tombstones += 1;
      else live += 1;
    }
    return { live, tombstones, total: this.nodes.length - 1 };
  }

  canonicalState() {
    return this.nodes.slice(1).map((n) => ({
      id: n.id,
      afterId: n.afterId,
      char: n.char,
      deleted: n.deleted,
      stateTs: n.stateTs,
      stateSite: n.stateSite,
    }));
  }

  exportSnapshot() {
    return this.nodes.slice(1).map((n) => ({ ...n }));
  }

  importSnapshot(nodesData) {
    const root = this.nodes[0];
    this.nodes = [root];
    this.indexById = new Map([[ROOT_ID, root]]);
    for (const raw of nodesData || []) {
      const node = {
        id: String(raw.id),
        ts: Number(raw.ts),
        site: String(raw.site),
        afterId: String(raw.afterId),
        char: String(raw.char),
        deleted: Boolean(raw.deleted),
        stateTs: Number(raw.stateTs),
        stateSite: String(raw.stateSite),
      };
      this.nodes.push(node);
      this.indexById.set(node.id, node);
    }
  }
}

/**
 * Compute minimal single-span prefix/suffix diff between oldText and newText.
 * Returns { start, deleteCount, insertText }.
 */
export function computeTextDiff(oldText, newText) {
  if (oldText === newText) {
    return { start: 0, deleteCount: 0, insertText: "" };
  }
  const oldLen = oldText.length;
  const newLen = newText.length;
  let prefix = 0;
  const minLen = Math.min(oldLen, newLen);
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLen - prefix &&
    suffix < newLen - prefix &&
    oldText.charCodeAt(oldLen - 1 - suffix) === newText.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix += 1;
  }
  return {
    start: prefix,
    deleteCount: oldLen - prefix - suffix,
    insertText: newText.slice(prefix, newLen - suffix),
  };
}

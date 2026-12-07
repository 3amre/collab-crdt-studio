/**
 * CollabCRDT Studio — Vector Clocks, Causal Delivery Buffer, Local Persistence,
 * Adversarial Network Bus, and HTTP/SSE Backend Client.
 */

import { RGATextCRDT, computeTextDiff } from "./crdt_text.js";
import { LWWCanvasCRDT, SHAPE_KINDS } from "./crdt_canvas.js";

export function canonicalVC(vc) {
  const out = {};
  for (const key of Object.keys(vc || {}).sort()) {
    const val = Number(vc[key] || 0);
    if (val > 0) out[key] = val;
  }
  return out;
}

/**
 * Deterministic canonical 64-bit FNV-1a hex digest for synchronous convergence checks.
 */
export function canonicalHash(obj) {
  const str = stableStringify(obj);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
  ).slice(0, 12);
}

export function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export class CRDTPeerEngine {
  constructor(siteId, label, color) {
    this.siteId = siteId;
    this.label = label;
    this.color = color;
    this.vc = {};
    this.lamportTs = 0;
    this.text = new RGATextCRDT();
    this.canvas = new LWWCanvasCRDT();
    this.pending = []; // Causal holdback buffer
    this.seenOpIds = new Set();
    this.opLog = []; // Applied ops history (capped for inspector)
    this.undoStack = [];
    this.redoStack = [];
  }

  _nextStamp() {
    this.vc[this.siteId] = (this.vc[this.siteId] || 0) + 1;
    this.lamportTs += 1;
    return { ts: this.lamportTs, vc: { ...this.vc } };
  }

  _buildOp(type, extra = {}) {
    const { ts, vc } = this._nextStamp();
    return {
      opId: `${ts}@${this.siteId}`,
      type,
      site: this.siteId,
      ts,
      vc,
      ...extra,
    };
  }

  localInsertChar(index, char, recordUndo = true) {
    const afterId = this.text.afterIdForIndex(index);
    const op = this._buildOp("text_insert", { id: "", afterId, char });
    op.id = op.opId;
    this._integrate(op);
    if (recordUndo) {
      this.undoStack.push({ kind: "text_insert", nodeId: op.id });
      this.redoStack.length = 0;
    }
    return op;
  }

  localDeleteChar(index, recordUndo = true) {
    const node = this.text.visibleNodeAt(index);
    if (!node) return null;
    const op = this._buildOp("text_delete", { targetId: node.id });
    this._integrate(op);
    if (recordUndo) {
      this.undoStack.push({ kind: "text_delete", nodeId: node.id });
      this.redoStack.length = 0;
    }
    return op;
  }

  /**
   * Apply a textarea text change by computing minimal diff and emitting RGA ops.
   * Groups multi-char pastes/deletes into a single undo batch for natural UX.
   */
  localApplyTextChange(nextText) {
    const prevText = this.text.visibleText();
    if (prevText === nextText) return [];
    const { start, deleteCount, insertText } = computeTextDiff(prevText, nextText);
    const ops = [];
    const undoBatch = [];

    for (let i = 0; i < deleteCount; i += 1) {
      const op = this.localDeleteChar(start, false);
      if (op) {
        ops.push(op);
        undoBatch.push({ kind: "text_delete", nodeId: op.targetId });
      }
    }
    for (let i = 0; i < insertText.length; i += 1) {
      const op = this.localInsertChar(start + i, insertText[i], false);
      ops.push(op);
      undoBatch.push({ kind: "text_insert", nodeId: op.id });
    }

    if (undoBatch.length === 1) {
      this.undoStack.push(undoBatch[0]);
      this.redoStack.length = 0;
    } else if (undoBatch.length > 1) {
      this.undoStack.push({ kind: "batch", entries: undoBatch });
      this.redoStack.length = 0;
    }
    return ops;
  }

  localAddShape(kind, x, y, label, extraProps = {}, recordUndo = true) {
    const spec = SHAPE_KINDS[kind] || SHAPE_KINDS.service;
    const { ts, vc } = this._nextStamp();
    const shapeId = `shape-${ts}@${this.siteId}`;
    const op = {
      opId: `${ts}@${this.siteId}`,
      type: "canvas_add",
      site: this.siteId,
      ts,
      vc,
      shapeId,
      props: {
        kind,
        x: Math.round(x),
        y: Math.round(y),
        w: extraProps.w ?? spec.defaultW,
        h: extraProps.h ?? spec.defaultH,
        label: label || `${spec.title} ${ts}`,
        color: extraProps.color || spec.defaultColor,
        fromId: extraProps.fromId ?? null,
        toId: extraProps.toId ?? null,
      },
    };
    this._integrate(op);
    if (recordUndo) {
      this.undoStack.push({ kind: "canvas_add", shapeId });
      this.redoStack.length = 0;
    }
    return op;
  }

  localUpdateShape(shapeId, patch, recordUndo = true) {
    if (!this.canvas.isAlive(shapeId)) return null;
    const reg = this.canvas.fields.get(shapeId);
    const prevPatch = {};
    for (const k of Object.keys(patch)) {
      prevPatch[k] = reg && reg.has(k) ? reg.get(k).value : null;
    }
    const op = this._buildOp("canvas_update", { shapeId, patch: { ...patch } });
    this._integrate(op);
    if (recordUndo) {
      this.undoStack.push({
        kind: "canvas_update",
        shapeId,
        prevPatch,
        nextPatch: { ...patch },
      });
      this.redoStack.length = 0;
    }
    return op;
  }

  localRemoveShape(shapeId, recordUndo = true) {
    if (!this.canvas.isAlive(shapeId)) return null;
    const op = this._buildOp("canvas_remove", { shapeId });
    this._integrate(op);
    if (recordUndo) {
      this.undoStack.push({ kind: "canvas_remove", shapeId });
      this.redoStack.length = 0;
    }
    return op;
  }

  undo() {
    if (this.undoStack.length === 0) return [];
    const entry = this.undoStack.pop();
    const ops = this._executeUndoEntry(entry);
    if (ops.length > 0) {
      this.redoStack.push(entry);
    }
    return ops;
  }

  redo() {
    if (this.redoStack.length === 0) return [];
    const entry = this.redoStack.pop();
    const ops = this._executeRedoEntry(entry);
    if (ops.length > 0) {
      this.undoStack.push(entry);
    }
    return ops;
  }

  _executeUndoEntry(entry) {
    if (entry.kind === "batch") {
      const ops = [];
      for (let i = entry.entries.length - 1; i >= 0; i -= 1) {
        ops.push(...this._executeUndoEntry(entry.entries[i]));
      }
      return ops;
    }
    let op = null;
    if (entry.kind === "text_insert") {
      op = this._buildOp("text_delete", { targetId: entry.nodeId });
    } else if (entry.kind === "text_delete") {
      op = this._buildOp("text_restore", { targetId: entry.nodeId });
    } else if (entry.kind === "canvas_add") {
      op = this._buildOp("canvas_remove", { shapeId: entry.shapeId });
    } else if (entry.kind === "canvas_remove") {
      op = this._buildOp("canvas_add", { shapeId: entry.shapeId, props: {} });
    } else if (entry.kind === "canvas_update") {
      op = this._buildOp("canvas_update", {
        shapeId: entry.shapeId,
        patch: { ...entry.prevPatch },
      });
    }
    if (op) {
      this._integrate(op);
      return [op];
    }
    return [];
  }

  _executeRedoEntry(entry) {
    if (entry.kind === "batch") {
      const ops = [];
      for (const sub of entry.entries) {
        ops.push(...this._executeRedoEntry(sub));
      }
      return ops;
    }
    let op = null;
    if (entry.kind === "text_insert") {
      op = this._buildOp("text_restore", { targetId: entry.nodeId });
    } else if (entry.kind === "text_delete") {
      op = this._buildOp("text_delete", { targetId: entry.nodeId });
    } else if (entry.kind === "canvas_add") {
      op = this._buildOp("canvas_add", { shapeId: entry.shapeId, props: {} });
    } else if (entry.kind === "canvas_remove") {
      op = this._buildOp("canvas_remove", { shapeId: entry.shapeId });
    } else if (entry.kind === "canvas_update") {
      op = this._buildOp("canvas_update", {
        shapeId: entry.shapeId,
        patch: { ...entry.nextPatch },
      });
    }
    if (op) {
      this._integrate(op);
      return [op];
    }
    return [];
  }

  receiveRemote(op) {
    const sender = op.site;
    const senderSeq = (op.vc && op.vc[sender]) || 0;
    if (this.seenOpIds.has(op.opId) || senderSeq <= (this.vc[sender] || 0)) {
      return { applied: 0, duplicate: true, buffered: false };
    }
    if (!this.pending.some((p) => p.opId === op.opId)) {
      this.pending.push(op);
    }
    const applied = this.drainPending();
    const stillBuffered = this.pending.some((p) => p.opId === op.opId);
    return { applied, duplicate: false, buffered: stillBuffered };
  }

  _isCausallyReady(op) {
    const sender = op.site;
    const opVc = op.vc || {};
    const expected = (this.vc[sender] || 0) + 1;
    if ((opVc[sender] || 0) !== expected) {
      return false;
    }
    for (const [k, v] of Object.entries(opVc)) {
      if (k !== sender && (this.vc[k] || 0) < v) {
        return false;
      }
    }
    if (op.type === "text_insert") {
      return this.text.hasId(op.afterId);
    }
    if (op.type === "text_delete" || op.type === "text_restore") {
      return this.text.hasId(op.targetId);
    }
    return true;
  }

  drainPending() {
    let applied = 0;
    while (true) {
      let progressed = false;
      const remaining = [];
      for (const op of this.pending) {
        const sender = op.site;
        const senderSeq = (op.vc && op.vc[sender]) || 0;
        if (this.seenOpIds.has(op.opId) || senderSeq <= (this.vc[sender] || 0)) {
          continue;
        }
        if (this._isCausallyReady(op)) {
          this._integrate(op);
          applied += 1;
          progressed = true;
        } else {
          remaining.push(op);
        }
      }
      this.pending = remaining;
      if (!progressed) break;
    }
    return applied;
  }

  _integrate(op) {
    if (this.seenOpIds.has(op.opId)) return;
    this.seenOpIds.add(op.opId);
    this.lamportTs = Math.max(this.lamportTs, Number(op.ts || 0));
    for (const [k, v] of Object.entries(op.vc || {})) {
      if (v > (this.vc[k] || 0)) {
        this.vc[k] = v;
      }
    }
    if (op.type.startsWith("text_")) {
      this.text.applyOp(op);
    } else if (op.type.startsWith("canvas_")) {
      this.canvas.applyOp(op);
    }
    this.opLog.push(op);
    if (this.opLog.length > 300) {
      this.opLog.shift();
    }
  }

  protectedTextIds() {
    const ids = new Set();
    const walk = (entry) => {
      if (entry.kind === "batch") {
        entry.entries.forEach(walk);
      } else if (entry.nodeId) {
        ids.add(entry.nodeId);
      }
    };
    this.undoStack.forEach(walk);
    this.redoStack.forEach(walk);
    return ids;
  }

  stateHash() {
    return canonicalHash({
      visibleText: this.text.visibleText(),
      rgaCanonical: this.text.canonicalState(),
      visibleShapes: this.canvas.visibleShapesMap(),
      canvasCanonical: this.canvas.canonicalState(),
      vc: canonicalVC(this.vc),
    });
  }

  exportState() {
    return {
      siteId: this.siteId,
      vc: { ...this.vc },
      lamportTs: this.lamportTs,
      textNodes: this.text.exportSnapshot(),
      canvasState: this.canvas.exportSnapshot(),
      pending: this.pending.slice(),
      seenOpIds: Array.from(this.seenOpIds),
      opLog: this.opLog.slice(-150),
      undoStack: this.undoStack.slice(-100),
      redoStack: this.redoStack.slice(-100),
    };
  }

  importState(data) {
    if (!data) return;
    this.vc = { ...(data.vc || {}) };
    this.lamportTs = Number(data.lamportTs || 0);
    this.text.importSnapshot(data.textNodes || []);
    this.canvas.importSnapshot(data.canvasState || null);
    this.pending = Array.isArray(data.pending) ? data.pending.slice() : [];
    this.seenOpIds = new Set(data.seenOpIds || []);
    this.opLog = Array.isArray(data.opLog) ? data.opLog.slice() : [];
    this.undoStack = Array.isArray(data.undoStack) ? data.undoStack.slice() : [];
    this.redoStack = Array.isArray(data.redoStack) ? data.redoStack.slice() : [];
  }

  reset() {
    this.vc = {};
    this.lamportTs = 0;
    this.text = new RGATextCRDT();
    this.canvas = new LWWCanvasCRDT();
    this.pending = [];
    this.seenOpIds = new Set();
    this.opLog = [];
    this.undoStack = [];
    this.redoStack = [];
  }
}

/**
 * Local-first persistence using IndexedDB with localStorage fallback.
 */
export class LocalPersistence {
  constructor(dbName = "CollabCRDTStudioDB") {
    this.dbName = dbName;
    this.db = null;
    this.useLocalStorageOnly = typeof indexedDB === "undefined";
  }

  async init() {
    if (this.useLocalStorageOnly) return;
    try {
      this.db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("peers")) {
            db.createObjectStore("peers", { keyPath: "key" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch {
      this.useLocalStorageOnly = true;
    }
  }

  async savePeer(roomId, peer) {
    const key = `${roomId}::${peer.siteId}`;
    const record = { key, roomId, siteId: peer.siteId, state: peer.exportState(), savedAt: Date.now() };
    if (this.useLocalStorageOnly || !this.db) {
      try {
        localStorage.setItem(`ccrdt_${key}`, JSON.stringify(record));
      } catch {
        // Ignore storage quota errors
      }
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction("peers", "readwrite");
        tx.objectStore("peers").put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async loadPeer(roomId, siteId) {
    const key = `${roomId}::${siteId}`;
    if (this.useLocalStorageOnly || !this.db) {
      try {
        const raw = localStorage.getItem(`ccrdt_${key}`);
        return raw ? JSON.parse(raw).state : null;
      } catch {
        return null;
      }
    }
    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction("peers", "readonly");
        const req = tx.objectStore("peers").get(key);
        req.onsuccess = () => resolve(req.result ? req.result.state : null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async clearRoom(roomId, siteIds) {
    for (const sid of siteIds) {
      const key = `${roomId}::${sid}`;
      try {
        localStorage.removeItem(`ccrdt_${key}`);
      } catch {
        // ignore
      }
      if (this.db) {
        await new Promise((resolve) => {
          try {
            const tx = this.db.transaction("peers", "readwrite");
            tx.objectStore("peers").delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          } catch {
            resolve();
          }
        });
      }
    }
  }
}

/**
 * Adversarial multi-peer network bus simulating partitions, latency,
 * out-of-order jitter, and duplicate packet delivery.
 */
export class AdversarialNetworkBus {
  constructor({ onDeliver, onEvent }) {
    this.onDeliver = onDeliver;
    this.onEvent = onEvent;
    this.links = new Map(); // siteId -> { partitioned, delayMs, outOfOrder, duplicate }
    this.heldPackets = []; // Packets blocked by partition: { src, dst, op, queuedAt }
    this.timers = new Set();
    this.inFlightCount = 0;
  }

  registerPeer(siteId) {
    if (!this.links.has(siteId)) {
      this.links.set(siteId, {
        partitioned: false,
        delayMs: 0,
        outOfOrder: false,
        duplicate: false,
      });
    }
  }

  getConfig(siteId) {
    return this.links.get(siteId);
  }

  setPartition(siteId, partitioned) {
    const cfg = this.links.get(siteId);
    if (!cfg) return;
    cfg.partitioned = partitioned;
    this.onEvent?.({
      kind: partitioned ? "partition" : "heal",
      siteId,
      message: partitioned
        ? `${siteId} isolated (network partition active)`
        : `${siteId} reconnected to mesh`,
    });
    if (!partitioned) {
      this.flushHeldForMesh();
    }
  }

  broadcast(srcSite, ops, allSiteIds) {
    const srcCfg = this.links.get(srcSite) || {};
    for (const op of ops) {
      for (const dstSite of allSiteIds) {
        if (dstSite === srcSite) continue;
        this._dispatchOne(srcSite, dstSite, op, srcCfg);
      }
    }
  }

  _dispatchOne(srcSite, dstSite, op, srcCfg) {
    const dstCfg = this.links.get(dstSite) || {};
    if (srcCfg.partitioned || dstCfg.partitioned) {
      this.heldPackets.push({ src: srcSite, dst: dstSite, op, queuedAt: Date.now() });
      this.onEvent?.({
        kind: "queued",
        siteId: dstSite,
        opId: op.opId,
        message: `Held ${op.type} (${op.opId}) ${srcSite} -> ${dstSite} [partitioned]`,
      });
      return;
    }

    let delay = Math.max(Number(srcCfg.delayMs || 0), Number(dstCfg.delayMs || 0));
    if (srcCfg.outOfOrder || dstCfg.outOfOrder) {
      // Wide random jitter forces later ops to overtake earlier ops!
      delay += Math.floor(Math.random() * 750) + 60;
    }

    const deliverNow = () => {
      const sCfg = this.links.get(srcSite) || {};
      const dCfg = this.links.get(dstSite) || {};
      if (sCfg.partitioned || dCfg.partitioned) {
        this.heldPackets.push({ src: srcSite, dst: dstSite, op, queuedAt: Date.now() });
        return;
      }
      this.onDeliver(dstSite, op, srcSite);
    };

    if (delay <= 0) {
      deliverNow();
    } else {
      this.inFlightCount += 1;
      const tid = setTimeout(() => {
        this.timers.delete(tid);
        this.inFlightCount = Math.max(0, this.inFlightCount - 1);
        deliverNow();
      }, delay);
      this.timers.add(tid);
    }

    if (srcCfg.duplicate || dstCfg.duplicate) {
      const dupDelay = delay + 120 + Math.floor(Math.random() * 350);
      this.inFlightCount += 1;
      const tid2 = setTimeout(() => {
        this.timers.delete(tid2);
        this.inFlightCount = Math.max(0, this.inFlightCount - 1);
        deliverNow();
      }, dupDelay);
      this.timers.add(tid2);
    }
  }

  flushHeldForMesh() {
    const remaining = [];
    const toDeliver = [];
    for (const pkt of this.heldPackets) {
      const sCfg = this.links.get(pkt.src) || {};
      const dCfg = this.links.get(pkt.dst) || {};
      if (!sCfg.partitioned && !dCfg.partitioned) {
        toDeliver.push(pkt);
      } else {
        remaining.push(pkt);
      }
    }
    this.heldPackets = remaining;
    for (const pkt of toDeliver) {
      this._dispatchOne(pkt.src, pkt.dst, pkt.op, this.links.get(pkt.src) || {});
    }
    return toDeliver.length;
  }

  healAllAndFlushNow() {
    for (const [siteId, cfg] of this.links.entries()) {
      cfg.partitioned = false;
      cfg.delayMs = 0;
      cfg.outOfOrder = false;
      this.onEvent?.({ kind: "heal", siteId, message: `${siteId} healed & zero-latency` });
    }
    const pending = this.heldPackets.slice();
    this.heldPackets = [];
    for (const pkt of pending) {
      this.onDeliver(pkt.dst, pkt.op, pkt.src);
    }
    return pending.length;
  }

  clearAll() {
    for (const tid of this.timers) {
      clearTimeout(tid);
    }
    this.timers.clear();
    this.heldPackets = [];
    this.inFlightCount = 0;
  }
}

/**
 * HTTP + SSE Backend Sync Client talking to Python relay server (127.0.0.1:8201).
 */
export class BackendSyncClient {
  constructor(baseUrl = "") {
    this.baseUrl = baseUrl;
    this.eventSource = null;
  }

  async health() {
    const res = await fetch(`${this.baseUrl}/api/health`, { cache: "no-store" });
    if (!res.ok) throw new Error(`Health check failed: ${res.status}`);
    return res.json();
  }

  async pushOps(roomId, ops) {
    if (!ops || ops.length === 0) return { accepted: 0 };
    const res = await fetch(`${this.baseUrl}/api/rooms/${encodeURIComponent(roomId)}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ops }),
    });
    if (!res.ok) throw new Error(`pushOps failed: ${res.status}`);
    return res.json();
  }

  async pullOps(roomId, sinceSeq = 0) {
    const res = await fetch(
      `${this.baseUrl}/api/rooms/${encodeURIComponent(roomId)}/ops?since=${sinceSeq}`,
      { cache: "no-store" }
    );
    if (!res.ok) throw new Error(`pullOps failed: ${res.status}`);
    return res.json();
  }

  async saveSnapshot(roomId, peerId, vectorClock, snapshot, stateHash) {
    const res = await fetch(`${this.baseUrl}/api/rooms/${encodeURIComponent(roomId)}/snapshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peerId, vectorClock, snapshot, stateHash }),
    });
    if (!res.ok) throw new Error(`saveSnapshot failed: ${res.status}`);
    return res.json();
  }

  async loadSnapshot(roomId) {
    const res = await fetch(`${this.baseUrl}/api/rooms/${encodeURIComponent(roomId)}/snapshot`, {
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`loadSnapshot failed: ${res.status}`);
    return res.json();
  }

  async resetRoom(roomId) {
    const res = await fetch(`${this.baseUrl}/api/rooms/${encodeURIComponent(roomId)}/reset`, {
      method: "POST",
    });
    if (!res.ok) throw new Error(`resetRoom failed: ${res.status}`);
    return res.json();
  }

  connectSSE(roomId, { onOps, onSnapshot, onReset, onStatus }) {
    this.disconnectSSE();
    if (typeof EventSource === "undefined") return;
    const url = `${this.baseUrl}/api/rooms/${encodeURIComponent(roomId)}/sse`;
    const es = new EventSource(url);
    es.addEventListener("connected", () => onStatus?.(true));
    es.addEventListener("ops", (ev) => {
      try {
        onOps?.(JSON.parse(ev.data));
      } catch {
        // ignore parse error
      }
    });
    es.addEventListener("snapshot", (ev) => {
      try {
        onSnapshot?.(JSON.parse(ev.data));
      } catch {
        // ignore
      }
    });
    es.addEventListener("reset", () => onReset?.());
    es.onerror = () => onStatus?.(false);
    this.eventSource = es;
  }

  disconnectSSE() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }
}

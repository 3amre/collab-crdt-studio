/**
 * CollabCRDT Studio — Interactive Multi-Peer Simulator & UI Controller
 */

import { ROOT_ID } from "./crdt_text.js";
import { SHAPE_KINDS, hitTestShape } from "./crdt_canvas.js";
import {
  CRDTPeerEngine,
  LocalPersistence,
  AdversarialNetworkBus,
  BackendSyncClient,
  canonicalVC,
} from "./sync_transport.js";

const PEER_DEFS = [
  { siteId: "peer-alpha", label: "Peer Alpha", color: "#38bdf8" },
  { siteId: "peer-beta", label: "Peer Beta", color: "#10b981" },
  { siteId: "peer-gamma", label: "Peer Gamma", color: "#a78bfa" },
];

class CollabStudioApp {
  constructor() {
    this.roomId = "studio-main";
    this.activePeerCount = 3;
    this.activeTab = "network";
    this.inspectPeerId = "peer-alpha";
    this.eventLog = [];
    this.persistence = new LocalPersistence();
    this.backend = new BackendSyncClient("");
    this.backendOnline = false;
    this.lastPulledSeq = 0;

    this.peers = new Map();
    this.uiState = new Map(); // Per-peer canvas selection/drag/connect state
    this.dom = new Map(); // Per-peer DOM element cache

    this.bus = new AdversarialNetworkBus({
      onDeliver: (dstSite, op, srcSite) => this._handleDeliver(dstSite, op, srcSite),
      onEvent: (ev) => this._pushLog(ev.kind, ev.message),
    });

    for (const def of PEER_DEFS) {
      const peer = new CRDTPeerEngine(def.siteId, def.label, def.color);
      this.peers.set(def.siteId, peer);
      this.bus.registerPeer(def.siteId);
      this.uiState.set(def.siteId, {
        selectedId: null,
        connectMode: false,
        connectFromId: null,
        draggingId: null,
        dragOffsetX: 0,
        dragOffsetY: 0,
        dragStartSnapshot: null,
      });
    }
  }

  async init() {
    await this.persistence.init();
    this._bindGlobalControls();
    this._renderPeerGrid();
    await this._loadRoomState(this.roomId);
    this._connectBackend();
    this._renderAll();
    this._pushLog("info", "CollabCRDT Studio initialized (local-first IndexedDB + RGA/LWW CRDT)");
  }

  _activeSiteIds() {
    return PEER_DEFS.slice(0, this.activePeerCount).map((d) => d.siteId);
  }

  _bindGlobalControls() {
    const roomSelect = document.getElementById("roomSelect");
    roomSelect.addEventListener("change", async (e) => {
      this.bus.clearAll();
      this.roomId = e.target.value;
      this.lastPulledSeq = 0;
      await this._loadRoomState(this.roomId);
      if (this.backendOnline) {
        this._subscribeRoomSSE();
      }
      this._renderAll();
      this._pushLog("info", `Switched to room "${this.roomId}"`);
    });

    const btn2 = document.getElementById("btn2Peers");
    const btn3 = document.getElementById("btn3Peers");
    const setCount = (n) => {
      this.activePeerCount = n;
      btn2.classList.toggle("active", n === 2);
      btn3.classList.toggle("active", n === 3);
      const grid = document.getElementById("peersGrid");
      grid.classList.toggle("peers-2", n === 2);
      grid.classList.toggle("peers-3", n === 3);
      this._renderPeerGrid();
      this._renderAll();
    };
    btn2.addEventListener("click", () => setCount(2));
    btn3.addEventListener("click", () => setCount(3));

    document.getElementById("btnHealAll").addEventListener("click", () => {
      const flushed = this.bus.healAllAndFlushNow();
      for (const peer of this.peers.values()) {
        peer.drainPending();
        this.persistence.savePeer(this.roomId, peer);
      }
      this._renderPeerNetControls();
      this._renderAll();
      this._pushLog("heal", `Healed all partitions & flushed ${flushed} queued packet(s).`);
    });

    document.getElementById("btnSaveSnapshot").addEventListener("click", async () => {
      const ref = this.peers.get("peer-alpha");
      if (!ref) return;
      try {
        const res = await this.backend.saveSnapshot(
          this.roomId,
          ref.siteId,
          canonicalVC(ref.vc),
          { textNodes: ref.text.exportSnapshot(), canvasState: ref.canvas.exportSnapshot() },
          ref.stateHash()
        );
        this._pushLog("heal", `Saved SQLite snapshot for ${this.roomId} (hash #${res.stateHash})`);
      } catch (err) {
        this._pushLog("partition", `Snapshot save offline/failed: ${err.message}`);
      }
    });

    document.getElementById("btnRunGC").addEventListener("click", () => {
      this._runSafeGarbageCollection();
    });

    document.getElementById("btnResetRoom").addEventListener("click", async () => {
      this.bus.clearAll();
      for (const peer of this.peers.values()) {
        peer.reset();
      }
      for (const st of this.uiState.values()) {
        st.selectedId = null;
        st.connectMode = false;
        st.connectFromId = null;
      }
      await this.persistence.clearRoom(this.roomId, PEER_DEFS.map((d) => d.siteId));
      if (this.backendOnline) {
        try {
          await this.backend.resetRoom(this.roomId);
        } catch {
          // ignore
        }
      }
      this.lastPulledSeq = 0;
      this._renderAll();
      this._pushLog("info", `Reset room "${this.roomId}" across all peers and storage.`);
    });

    // Scenario Presets
    document.getElementById("presetSplitBrain").addEventListener("click", () => this._runPresetSplitBrain());
    document.getElementById("presetOutOfOrder").addEventListener("click", () => this._runPresetOutOfOrder());
    document.getElementById("presetCanvasMerge").addEventListener("click", () => this._runPresetCanvasMerge());
    document.getElementById("presetSeedArch").addEventListener("click", () => this._runPresetSeedArch());

    // Inspector Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        this.activeTab = btn.dataset.tab;
        this._renderInspector();
      });
    });

    document.getElementById("inspectPeerSelect").addEventListener("change", (e) => {
      this.inspectPeerId = e.target.value;
      this._renderInspector();
    });

    document.getElementById("btnClearLog").addEventListener("click", () => {
      this.eventLog = [];
      this._renderInspector();
    });
  }

  async _loadRoomState(roomId) {
    let anyLoaded = false;
    for (const def of PEER_DEFS) {
      const peer = this.peers.get(def.siteId);
      peer.reset();
      const saved = await this.persistence.loadPeer(roomId, def.siteId);
      if (saved) {
        peer.importState(saved);
        anyLoaded = true;
      }
    }
    if (!anyLoaded) {
      // Seed clean starter document on first visit
      this._seedStarterContent();
    }
  }

  _seedStarterContent() {
    const alpha = this.peers.get("peer-alpha");
    const starter = "# CollabCRDT Architecture Spec\nStatus: Local-First Ready\n";
    const ops = alpha.localApplyTextChange(starter);
    const s1 = alpha.localAddShape("client", 24, 30, "Browser Peer", { color: "#a78bfa" });
    const s2 = alpha.localAddShape("service", 210, 30, "Sync Relay", { color: "#38bdf8" });
    const s3 = alpha.localAddShape("database", 216, 145, "SQLite Log", { color: "#34d399" });
    const c1 = alpha.localAddShape("connector", 0, 0, "SSE / Ops", {
      fromId: s1.shapeId,
      toId: s2.shapeId,
      color: "#94a3b8",
    });
    const c2 = alpha.localAddShape("connector", 0, 0, "Append", {
      fromId: s2.shapeId,
      toId: s3.shapeId,
      color: "#94a3b8",
    });
    const all = [...ops, s1, s2, s3, c1, c2];
    for (const def of PEER_DEFS) {
      if (def.siteId !== "peer-alpha") {
        const p = this.peers.get(def.siteId);
        for (const op of all) p.receiveRemote(op);
      }
    }
    this._persistAllPeers();
  }

  async _connectBackend() {
    const badge = document.getElementById("relayStatus");
    const txt = document.getElementById("relayStatusText");
    try {
      const h = await this.backend.health();
      this.backendOnline = true;
      badge.className = "relay-pill online";
      txt.textContent = `Relay: 127.0.0.1:8201 (${h.totalOps} ops)`;
      this._subscribeRoomSSE();
    } catch {
      this.backendOnline = false;
      badge.className = "relay-pill offline";
      txt.textContent = "Relay: Offline (Local-First Mode)";
    }
  }

  _subscribeRoomSSE() {
    this.backend.connectSSE(this.roomId, {
      onStatus: (ok) => {
        this.backendOnline = ok;
        const badge = document.getElementById("relayStatus");
        const txt = document.getElementById("relayStatusText");
        badge.className = ok ? "relay-pill online" : "relay-pill offline";
        txt.textContent = ok ? "Relay: 127.0.0.1:8201 Live" : "Relay: Reconnecting...";
      },
      onOps: (items) => {
        // Apply ops originating from external browser tabs
        const ops = (items || []).map((x) => x.op);
        if (ops.length === 0) return;
        let touched = false;
        for (const peer of this.peers.values()) {
          const cfg = this.bus.getConfig(peer.siteId);
          if (cfg && cfg.partitioned) continue;
          for (const op of ops) {
            if (!peer.seenOpIds.has(op.opId)) {
              const res = peer.receiveRemote(op);
              if (res.applied > 0) touched = true;
            }
          }
        }
        if (touched) {
          this._persistAllPeers();
          this._renderAll();
        }
      },
      onReset: () => {
        this._pushLog("info", "Remote room reset received via SSE.");
      },
    });
  }

  _renderPeerGrid() {
    const grid = document.getElementById("peersGrid");
    grid.innerHTML = "";
    this.dom.clear();

    const activeIds = this._activeSiteIds();
    for (const siteId of activeIds) {
      const peer = this.peers.get(siteId);
      const cfg = this.bus.getConfig(siteId);
      const card = document.createElement("article");
      card.className = `peer-card${cfg.partitioned ? " partitioned" : ""}`;
      card.innerHTML = `
        <div class="peer-header">
          <div class="peer-id-group">
            <span class="peer-swatch" style="background:${peer.color}"></span>
            <span class="peer-name">${peer.label}</span>
            <code class="peer-hash" data-role="hash">#000000</code>
          </div>
          <div class="peer-actions">
            <button class="btn small" data-action="undo" title="Collaborative Undo">↶ Undo</button>
            <button class="btn small" data-action="redo" title="Collaborative Redo">↷ Redo</button>
            <button class="btn-net ${cfg.partitioned ? "partitioned" : "online"}" data-action="partition">
              ${cfg.partitioned ? "Partitioned" : "Online"}
            </button>
          </div>
        </div>

        <div class="peer-net-bar">
          <label class="net-slider">
            <span>Delay</span>
            <input type="range" min="0" max="1500" step="50" value="${cfg.delayMs}" data-action="delay" />
            <code data-role="delayLabel">${cfg.delayMs}ms</code>
          </label>
          <label class="net-toggle" title="Randomize packet arrival order to trigger Causal Holdback Buffer">
            <input type="checkbox" ${cfg.outOfOrder ? "checked" : ""} data-action="ooo" />
            <span>Out-of-Order</span>
          </label>
          <label class="net-toggle" title="Send duplicate packets to verify idempotency">
            <input type="checkbox" ${cfg.duplicate ? "checked" : ""} data-action="dup" />
            <span>2x Dup</span>
          </label>
        </div>

        <div class="vc-bar">
          <div class="vc-chips" data-role="vc"></div>
          <span class="holdback-pill" data-role="holdback">Buf: 0</span>
        </div>

        <div class="peer-editor-wrap">
          <div class="section-head">
            <span>Document CRDT (RGA)</span>
            <span data-role="docStats">0 chars · 0 tombstones</span>
          </div>
          <textarea class="doc-textarea" data-role="textarea" spellcheck="false"
            placeholder="Type concurrently across peers..."></textarea>
        </div>

        <div class="peer-canvas-wrap">
          <div class="section-head">
            <span>Architecture Canvas (LWW-Element-Set)</span>
            <span data-role="canvasStats">0 shapes</span>
          </div>
          <div class="canvas-toolbar">
            <button class="canvas-btn" data-add="service">+ Service</button>
            <button class="canvas-btn" data-add="database">+ DB</button>
            <button class="canvas-btn" data-add="queue">+ Queue</button>
            <button class="canvas-btn" data-add="client">+ Client</button>
            <button class="canvas-btn" data-action="connect">Connect</button>
            <button class="canvas-btn danger" data-action="deleteShape">Delete</button>
          </div>
          <div class="rename-bar">
            <input type="text" class="rename-input" data-role="renameInput" placeholder="Select a node to rename..." disabled />
            <button class="canvas-btn" data-action="applyRename" disabled>Apply</button>
          </div>
          <div class="canvas-stage">
            <canvas class="diagram-canvas" data-role="canvas" width="520" height="250"></canvas>
          </div>
        </div>
      `;

      grid.appendChild(card);

      const refs = {
        card,
        hash: card.querySelector('[data-role="hash"]'),
        undoBtn: card.querySelector('[data-action="undo"]'),
        redoBtn: card.querySelector('[data-action="redo"]'),
        partitionBtn: card.querySelector('[data-action="partition"]'),
        delayInput: card.querySelector('[data-action="delay"]'),
        delayLabel: card.querySelector('[data-role="delayLabel"]'),
        oooInput: card.querySelector('[data-action="ooo"]'),
        dupInput: card.querySelector('[data-action="dup"]'),
        vcChips: card.querySelector('[data-role="vc"]'),
        holdback: card.querySelector('[data-role="holdback"]'),
        docStats: card.querySelector('[data-role="docStats"]'),
        textarea: card.querySelector('[data-role="textarea"]'),
        canvasStats: card.querySelector('[data-role="canvasStats"]'),
        connectBtn: card.querySelector('[data-action="connect"]'),
        deleteShapeBtn: card.querySelector('[data-action="deleteShape"]'),
        renameInput: card.querySelector('[data-role="renameInput"]'),
        applyRenameBtn: card.querySelector('[data-action="applyRename"]'),
        canvas: card.querySelector('[data-role="canvas"]'),
      };
      this.dom.set(siteId, refs);
      this._bindPeerEvents(siteId, refs, card);
    }
  }

  _bindPeerEvents(siteId, refs, card) {
    const peer = this.peers.get(siteId);
    const st = this.uiState.get(siteId);

    // Textarea input -> RGA CRDT diff
    refs.textarea.addEventListener("input", () => {
      const ops = peer.localApplyTextChange(refs.textarea.value);
      if (ops.length > 0) {
        this._emitLocalOps(siteId, ops);
      }
    });

    // Undo / Redo
    refs.undoBtn.addEventListener("click", () => {
      const ops = peer.undo();
      if (ops.length > 0) {
        this._pushLog("info", `${peer.label} Undo (${ops.length} op)`);
        this._emitLocalOps(siteId, ops);
      }
    });
    refs.redoBtn.addEventListener("click", () => {
      const ops = peer.redo();
      if (ops.length > 0) {
        this._pushLog("info", `${peer.label} Redo (${ops.length} op)`);
        this._emitLocalOps(siteId, ops);
      }
    });

    // Network controls
    refs.partitionBtn.addEventListener("click", () => {
      const cfg = this.bus.getConfig(siteId);
      this.bus.setPartition(siteId, !cfg.partitioned);
      this._renderPeerNetControls();
      this._renderAll();
    });

    refs.delayInput.addEventListener("input", (e) => {
      const cfg = this.bus.getConfig(siteId);
      cfg.delayMs = Number(e.target.value);
      refs.delayLabel.textContent = `${cfg.delayMs}ms`;
    });

    refs.oooInput.addEventListener("change", (e) => {
      this.bus.getConfig(siteId).outOfOrder = e.target.checked;
    });
    refs.dupInput.addEventListener("change", (e) => {
      this.bus.getConfig(siteId).duplicate = e.target.checked;
    });

    // Add Shape buttons
    card.querySelectorAll("[data-add]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.dataset.add;
        const count = peer.canvas.visibleShapes().length;
        const x = 30 + ((count * 47) % 280);
        const y = 26 + ((count * 38) % 140);
        const op = peer.localAddShape(kind, x, y);
        st.selectedId = op.shapeId;
        this._emitLocalOps(siteId, [op]);
      });
    });

    // Connect mode
    refs.connectBtn.addEventListener("click", () => {
      st.connectMode = !st.connectMode;
      st.connectFromId = null;
      refs.connectBtn.classList.toggle("active", st.connectMode);
      this._drawPeerCanvas(siteId);
    });

    // Delete selected shape
    refs.deleteShapeBtn.addEventListener("click", () => {
      if (!st.selectedId) return;
      const op = peer.localRemoveShape(st.selectedId);
      st.selectedId = null;
      if (op) this._emitLocalOps(siteId, [op]);
    });

    // Rename selected shape
    const commitRename = () => {
      if (!st.selectedId) return;
      const nextLabel = refs.renameInput.value.trim();
      if (!nextLabel) return;
      const op = peer.localUpdateShape(st.selectedId, { label: nextLabel });
      if (op) this._emitLocalOps(siteId, [op]);
    };
    refs.applyRenameBtn.addEventListener("click", commitRename);
    refs.renameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") commitRename();
    });

    // Interactive Canvas Pointer Events
    const toCanvasCoords = (ev) => {
      const rect = refs.canvas.getBoundingClientRect();
      const scaleX = refs.canvas.width / rect.width;
      const scaleY = refs.canvas.height / rect.height;
      return {
        x: (ev.clientX - rect.left) * scaleX,
        y: (ev.clientY - rect.top) * scaleY,
      };
    };

    refs.canvas.addEventListener("mousedown", (ev) => {
      const { x, y } = toCanvasCoords(ev);
      const shapes = peer.canvas.visibleShapes();
      const hit = hitTestShape(shapes, x, y);

      if (st.connectMode) {
        if (hit && hit.kind !== "connector") {
          if (!st.connectFromId) {
            st.connectFromId = hit.id;
            st.selectedId = hit.id;
          } else if (st.connectFromId !== hit.id) {
            const op = peer.localAddShape("connector", 0, 0, "link", {
              fromId: st.connectFromId,
              toId: hit.id,
            });
            st.connectMode = false;
            st.connectFromId = null;
            refs.connectBtn.classList.remove("active");
            st.selectedId = op.shapeId;
            this._emitLocalOps(siteId, [op]);
          }
        } else {
          st.connectMode = false;
          st.connectFromId = null;
          refs.connectBtn.classList.remove("active");
        }
        this._renderAll();
        return;
      }

      st.selectedId = hit ? hit.id : null;
      if (hit && hit.kind !== "connector") {
        st.draggingId = hit.id;
        st.dragOffsetX = x - Number(hit.x || 0);
        st.dragOffsetY = y - Number(hit.y || 0);
        st.dragStartPos = { x: Number(hit.x || 0), y: Number(hit.y || 0) };
      }
      this._syncRenameBar(siteId);
      this._drawPeerCanvas(siteId);
    });

    refs.canvas.addEventListener("mousemove", (ev) => {
      if (!st.draggingId) return;
      const { x, y } = toCanvasCoords(ev);
      const nx = Math.max(4, Math.min(refs.canvas.width - 130, Math.round(x - st.dragOffsetX)));
      const ny = Math.max(4, Math.min(refs.canvas.height - 64, Math.round(y - st.dragOffsetY)));
      // Live preview update without pushing 100 undo entries mid-drag
      const op = peer.localUpdateShape(st.draggingId, { x: nx, y: ny }, false);
      if (op) {
        this.bus.broadcast(siteId, [op], this._activeSiteIds());
        this._drawPeerCanvas(siteId);
        this._renderGlobalStatus();
      }
    });

    const finishDrag = () => {
      if (!st.draggingId) return;
      const shape = peer.canvas.getShape(st.draggingId);
      if (shape && st.dragStartPos) {
        if (shape.x !== st.dragStartPos.x || shape.y !== st.dragStartPos.y) {
          peer.undoStack.push({
            kind: "canvas_update",
            shapeId: st.draggingId,
            prevPatch: { x: st.dragStartPos.x, y: st.dragStartPos.y },
            nextPatch: { x: shape.x, y: shape.y },
          });
          peer.redoStack.length = 0;
        }
      }
      st.draggingId = null;
      st.dragStartPos = null;
      this._persistAllPeers();
      this._renderAll();
    };

    refs.canvas.addEventListener("mouseup", finishDrag);
    refs.canvas.addEventListener("mouseleave", finishDrag);
  }

  _emitLocalOps(srcSite, ops) {
    if (!ops || ops.length === 0) return;
    this.bus.broadcast(srcSite, ops, this._activeSiteIds());
    if (this.backendOnline) {
      const cfg = this.bus.getConfig(srcSite);
      if (!cfg || !cfg.partitioned) {
        this.backend.pushOps(this.roomId, ops).catch(() => {});
      }
    }
    this.persistence.savePeer(this.roomId, this.peers.get(srcSite));
    this._renderAll();
  }

  _handleDeliver(dstSite, op, srcSite) {
    if (!this._activeSiteIds().includes(dstSite)) return;
    const peer = this.peers.get(dstSite);
    if (!peer) return;

    // Preserve local textarea cursor anchored to RGA node across remote updates
    const refs = this.dom.get(dstSite);
    let anchorNodeId = null;
    let isFocused = false;
    if (refs && refs.textarea) {
      isFocused = document.activeElement === refs.textarea;
      const selStart = refs.textarea.selectionStart || 0;
      anchorNodeId = peer.text.afterIdForIndex(selStart);
    }

    const res = peer.receiveRemote(op);
    if (res.duplicate) {
      this._pushLog("info", `Idempotent drop: ${op.opId} already seen by ${peer.label}`);
    } else if (res.buffered) {
      this._pushLog(
        "buffered",
        `Causal Holdback [${peer.label}]: buffered ${op.type} ${op.opId} (waiting causal deps)`
      );
    } else if (res.applied > 0) {
      this._pushLog(
        "deliver",
        `${srcSite} -> ${dstSite}: integrated ${res.applied} op(s) (${op.opId})`
      );
    }

    this.persistence.savePeer(this.roomId, peer);
    this._renderAll(dstSite, isFocused ? anchorNodeId : null);
  }

  _renderPeerNetControls() {
    for (const siteId of this._activeSiteIds()) {
      const refs = this.dom.get(siteId);
      const cfg = this.bus.getConfig(siteId);
      if (!refs || !cfg) continue;
      refs.card.classList.toggle("partitioned", cfg.partitioned);
      refs.partitionBtn.className = `btn-net ${cfg.partitioned ? "partitioned" : "online"}`;
      refs.partitionBtn.textContent = cfg.partitioned ? "Partitioned" : "Online";
      refs.delayInput.value = cfg.delayMs;
      refs.delayLabel.textContent = `${cfg.delayMs}ms`;
      refs.oooInput.checked = cfg.outOfOrder;
      refs.dupInput.checked = cfg.duplicate;
    }
  }

  _renderAll(cursorSiteId = null, anchorNodeId = null) {
    for (const siteId of this._activeSiteIds()) {
      const peer = this.peers.get(siteId);
      const refs = this.dom.get(siteId);
      if (!peer || !refs) continue;

      // Sync textarea with RGA visibleText
      const nextText = peer.text.visibleText();
      if (refs.textarea.value !== nextText) {
        refs.textarea.value = nextText;
        if (siteId === cursorSiteId && anchorNodeId !== null) {
          const restoredPos = peer.text.visibleIndexAfterId(anchorNodeId);
          refs.textarea.setSelectionRange(restoredPos, restoredPos);
        }
      }

      // Hash & Stats
      refs.hash.textContent = `#${peer.stateHash()}`;
      const tStats = peer.text.stats();
      refs.docStats.textContent = `${tStats.live} chars · ${tStats.tombstones} tombstones · ts:${peer.lamportTs}`;

      const cStats = peer.canvas.stats();
      refs.canvasStats.textContent = `${cStats.alive} shapes · ${cStats.tombstones} removed`;

      // Undo/Redo availability
      refs.undoBtn.disabled = peer.undoStack.length === 0;
      refs.redoBtn.disabled = peer.redoStack.length === 0;

      // Vector clock chips
      const vc = canonicalVC(peer.vc);
      const vcEntries = Object.entries(vc);
      refs.vcChips.innerHTML =
        vcEntries.length === 0
          ? `<span class="vc-chip">VC: {}</span>`
          : vcEntries
              .map(([k, v]) => `<span class="vc-chip">${k.replace("peer-", "")}:${v}</span>`)
              .join("");

      // Causal Holdback Buffer badge
      refs.holdback.textContent = `Buf: ${peer.pending.length}`;
      refs.holdback.classList.toggle("active", peer.pending.length > 0);

      this._syncRenameBar(siteId);
      this._drawPeerCanvas(siteId);
    }

    this._renderGlobalStatus();
    this._renderInspector();
  }

  _syncRenameBar(siteId) {
    const peer = this.peers.get(siteId);
    const refs = this.dom.get(siteId);
    const st = this.uiState.get(siteId);
    if (!peer || !refs || !st) return;

    const shape = st.selectedId ? peer.canvas.getShape(st.selectedId) : null;
    if (shape && document.activeElement !== refs.renameInput) {
      refs.renameInput.disabled = false;
      refs.applyRenameBtn.disabled = false;
      refs.renameInput.value = shape.label || "";
    } else if (!shape) {
      refs.renameInput.disabled = true;
      refs.applyRenameBtn.disabled = true;
      refs.renameInput.value = "";
    }
  }

  _drawPeerCanvas(siteId) {
    const peer = this.peers.get(siteId);
    const refs = this.dom.get(siteId);
    const st = this.uiState.get(siteId);
    if (!peer || !refs) return;

    const canvas = refs.canvas;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;

    ctx.clearRect(0, 0, w, h);

    // Subtle grid
    ctx.strokeStyle = "#141d31";
    ctx.lineWidth = 1;
    for (let x = 0; x < w; x += 24) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = 0; y < h; y += 24) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const shapes = peer.canvas.visibleShapes();
    const byId = new Map(shapes.map((s) => [s.id, s]));

    // Draw connectors first
    for (const s of shapes) {
      if (s.kind !== "connector") continue;
      const from = byId.get(s.fromId);
      const to = byId.get(s.toId);
      if (!from || !to) continue;

      const x1 = Number(from.x) + Number(from.w || 120) / 2;
      const y1 = Number(from.y) + Number(from.h || 60) / 2;
      const x2 = Number(to.x) + Number(to.w || 120) / 2;
      const y2 = Number(to.y) + Number(to.h || 60) / 2;

      const selected = st.selectedId === s.id;
      ctx.strokeStyle = selected ? "#f59e0b" : s.color || "#64748b";
      ctx.lineWidth = selected ? 2.5 : 1.75;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      // Arrowhead near midpoint
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(mx + Math.cos(angle) * 7, my + Math.sin(angle) * 7);
      ctx.lineTo(mx + Math.cos(angle + 2.5) * 6, my + Math.sin(angle + 2.5) * 6);
      ctx.lineTo(mx + Math.cos(angle - 2.5) * 6, my + Math.sin(angle - 2.5) * 6);
      ctx.closePath();
      ctx.fill();

      if (s.label) {
        ctx.font = "10px Inter, sans-serif";
        ctx.fillStyle = "#cbd5e1";
        ctx.textAlign = "center";
        ctx.fillText(s.label, mx, my - 7);
      }
    }

    // Draw nodes
    for (const s of shapes) {
      if (s.kind === "connector") continue;
      const x = Number(s.x || 0);
      const y = Number(s.y || 0);
      const bw = Number(s.w || 128);
      const bh = Number(s.h || 58);
      const selected = st.selectedId === s.id;
      const connectSrc = st.connectFromId === s.id;
      const accent = s.color || "#38bdf8";

      ctx.fillStyle = "#151f33";
      ctx.strokeStyle = connectSrc ? "#f59e0b" : selected ? "#ffffff" : accent;
      ctx.lineWidth = selected || connectSrc ? 2.4 : 1.5;

      this._roundRect(ctx, x, y, bw, bh, 8);
      ctx.fill();
      ctx.stroke();

      // Top accent bar
      ctx.fillStyle = accent;
      this._roundRect(ctx, x + 1, y + 1, bw - 2, 5, 3);
      ctx.fill();

      // Kind badge
      ctx.font = "bold 9.5px JetBrains Mono, monospace";
      ctx.fillStyle = accent;
      ctx.textAlign = "left";
      ctx.fillText(String(s.kind || "node").toUpperCase(), x + 9, y + 20);

      // Label
      ctx.font = "600 12px Inter, sans-serif";
      ctx.fillStyle = "#f1f5f9";
      ctx.fillText(this._truncateText(ctx, String(s.label || ""), bw - 18), x + 9, y + 38);

      // Coordinates footer
      ctx.font = "9px JetBrains Mono, monospace";
      ctx.fillStyle = "#64748b";
      ctx.fillText(`(${x},${y})`, x + 9, y + bh - 6);
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  _truncateText(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(`${out}…`).width > maxW) {
      out = out.slice(0, -1);
    }
    return `${out}…`;
  }

  _renderGlobalStatus() {
    const activeIds = this._activeSiteIds();
    const hashes = activeIds.map((id) => this.peers.get(id).stateHash());
    const allBuffersEmpty = activeIds.every((id) => this.peers.get(id).pending.length === 0);
    const converged = allBuffersEmpty && hashes.every((h) => h === hashes[0]);

    const badge = document.getElementById("convergenceBadge");
    const txt = document.getElementById("convergenceText");
    const hashEl = document.getElementById("convergenceHash");

    badge.className = `convergence-badge ${converged ? "converged" : "diverged"}`;
    txt.textContent = converged ? "100% CONVERGED" : "DIVERGED / IN-FLIGHT";
    hashEl.textContent = converged ? `#${hashes[0]}` : hashes.map((h) => `#${h.slice(0, 5)}`).join(" ≠ ");

    document.getElementById("inFlightCount").textContent = String(this.bus.inFlightCount);
    document.getElementById("heldQueueCount").textContent = String(this.bus.heldPackets.length);
  }

  _renderInspector() {
    const body = document.getElementById("inspectorBody");
    const peer = this.peers.get(this.inspectPeerId) || this.peers.get("peer-alpha");

    if (this.activeTab === "network") {
      if (this.eventLog.length === 0) {
        body.innerHTML = `<div class="log-row">No network events yet. Edit text/canvas or run a preset scenario.</div>`;
        return;
      }
      body.innerHTML = `<div class="log-list">${this.eventLog
        .slice(-60)
        .reverse()
        .map(
          (ev) =>
            `<div class="log-row ${ev.kind}"><span>[${ev.time}]</span><span>${this._escapeHtml(
              ev.message
            )}</span></div>`
        )
        .join("")}</div>`;
      return;
    }

    if (this.activeTab === "rga") {
      const nodes = peer.text.nodes.slice(1);
      if (nodes.length === 0) {
        body.innerHTML = `<div>RGA sequence is empty (only ${ROOT_ID}).</div>`;
        return;
      }
      body.innerHTML = `
        <div style="margin-bottom:6px;color:var(--text-muted)">
          Showing ${nodes.length} RGA node(s) for <strong>${peer.label}</strong> (green = live, strikethrough = tombstone):
        </div>
        <div class="rga-nodes-wrap">
          ${nodes
            .slice(0, 140)
            .map(
              (n) => `
            <div class="rga-node-pill ${n.deleted ? "tombstone" : ""}" title="afterId: ${n.afterId}">
              <span class="rga-char">${n.char === " " ? "␣" : n.char === "\n" ? "↵" : this._escapeHtml(n.char)}</span>
              <span class="rga-meta">${n.id.replace("peer-", "")}</span>
              <span class="rga-meta">↳ ${n.afterId === ROOT_ID ? "ROOT" : n.afterId.replace("peer-", "")}</span>
            </div>`
            )
            .join("")}
        </div>`;
      return;
    }

    if (this.activeTab === "lww") {
      const st = peer.canvas.canonicalState();
      const rows = Object.keys(st.addSet).map((sid) => {
        const alive = peer.canvas.isAlive(sid);
        const add = st.addSet[sid];
        const rem = st.removeSet[sid];
        const f = st.fields[sid] || {};
        const fieldSummary = Object.entries(f)
          .map(([k, v]) => `${k}=${JSON.stringify(v[0])}@${v[1]}`)
          .join(", ");
        return `<tr>
          <td><code>${sid}</code></td>
          <td>${alive ? "ALIVE" : "TOMBSTONE"}</td>
          <td><code>(${add[0]}, ${add[1]})</code></td>
          <td><code>${rem ? `(${rem[0]}, ${rem[1]})` : "—"}</code></td>
          <td><code>${this._escapeHtml(fieldSummary)}</code></td>
        </tr>`;
      });
      body.innerHTML = `
        <table class="data-table">
          <thead><tr><th>Shape ID</th><th>State</th><th>addSet</th><th>removeSet</th><th>Per-Field LWW Registers</th></tr></thead>
          <tbody>${rows.join("") || "<tr><td colspan='5'>No canvas elements yet.</td></tr>"}</tbody>
        </table>`;
      return;
    }

    if (this.activeTab === "matrix") {
      const rows = this._activeSiteIds().map((id) => {
        const p = this.peers.get(id);
        const cfg = this.bus.getConfig(id);
        return `<tr>
          <td><strong style="color:${p.color}">${p.label}</strong></td>
          <td>${cfg.partitioned ? "PARTITIONED" : "ONLINE"}</td>
          <td><code>#${p.stateHash()}</code></td>
          <td><code>${JSON.stringify(canonicalVC(p.vc))}</code></td>
          <td>${p.pending.length}</td>
          <td><code>${this._escapeHtml(p.text.visibleText().slice(0, 48).replace(/\n/g, "↵"))}</code></td>
          <td>${p.canvas.visibleShapes().length}</td>
        </tr>`;
      });
      body.innerHTML = `
        <table class="data-table">
          <thead><tr><th>Peer</th><th>Link</th><th>State Hash</th><th>Vector Clock</th><th>Held Buf</th><th>Text Preview</th><th>Shapes</th></tr></thead>
          <tbody>${rows.join("")}</tbody>
        </table>`;
    }
  }

  _runSafeGarbageCollection() {
    const activePeers = this._activeSiteIds().map((id) => this.peers.get(id));
    if (this.bus.heldPackets.length > 0 || activePeers.some((p) => p.pending.length > 0)) {
      this._pushLog("partition", "GC skipped: cannot safely garbage-collect tombstones while packets are partitioned/buffered.");
      return;
    }
    const protectedIds = new Set();
    for (const p of activePeers) {
      for (const id of p.protectedTextIds()) protectedIds.add(id);
    }
    const minTs = Math.min(...activePeers.map((p) => p.lamportTs));
    let totalRemoved = 0;
    for (const p of activePeers) {
      totalRemoved += p.text.collectGarbage(minTs, protectedIds);
    }
    this._persistAllPeers();
    this._renderAll();
    this._pushLog(
      "heal",
      `Safe Tombstone GC ran at watermark ts<=${minTs}: compacted ${totalRemoved} tombstone node(s) across peers.`
    );
  }

  _runPresetSplitBrain() {
    const alpha = this.peers.get("peer-alpha");
    const beta = this.peers.get("peer-beta");
    this.bus.setPartition("peer-beta", true);
    this._renderPeerNetControls();

    const opsA = alpha.localApplyTextChange(`${alpha.text.visibleText()}[Alpha-Offline-Edit] `);
    const shapeA = alpha.localAddShape("queue", 38, 150, "Kafka Bus (Alpha)");
    this._emitLocalOps("peer-alpha", [...opsA, shapeA]);

    const opsB = beta.localApplyTextChange(`${beta.text.visibleText()}[Beta-Split-Brain] `);
    const shapeB = beta.localAddShape("note", 355, 145, "Partitioned Note (Beta)");
    this._emitLocalOps("peer-beta", [...opsB, shapeB]);

    this._pushLog(
      "partition",
      "Split-Brain Preset: Alpha & Beta edited concurrently while Beta is partitioned. Click 'Heal All & Flush' to converge!"
    );
  }

  _runPresetOutOfOrder() {
    const alpha = this.peers.get("peer-alpha");
    const betaCfg = this.bus.getConfig("peer-beta");
    const alphaCfg = this.bus.getConfig("peer-alpha");
    alphaCfg.outOfOrder = true;
    alphaCfg.duplicate = true;
    betaCfg.outOfOrder = true;
    this._renderPeerNetControls();

    const chars = [" ", "C", "A", "U", "S", "A", "L"];
    for (const ch of chars) {
      const len = alpha.text.visibleNodes().length;
      const op = alpha.localInsertChar(len, ch);
      this._emitLocalOps("peer-alpha", [op]);
    }
    this._pushLog(
      "buffered",
      "Out-of-Order + 2x Duplicate Storm launched: watch Causal Holdback Buffer reorder & deduplicate packets!"
    );
  }

  _runPresetCanvasMerge() {
    const alpha = this.peers.get("peer-alpha");
    const beta = this.peers.get("peer-beta");
    const shapes = alpha.canvas.visibleShapes().filter((s) => s.kind !== "connector");
    if (shapes.length === 0) {
      this._runPresetSeedArch();
    }
    const target = alpha.canvas.visibleShapes().find((s) => s.kind === "service") || alpha.canvas.visibleShapes()[0];
    if (!target) return;

    this.bus.setPartition("peer-beta", true);
    this._renderPeerNetControls();

    const opMove = alpha.localUpdateShape(target.id, { x: 350, y: 50 });
    const opRename = beta.localUpdateShape(target.id, { label: "Merged API v2", color: "#f59e0b" });
    if (opMove) this._emitLocalOps("peer-alpha", [opMove]);
    if (opRename) this._emitLocalOps("peer-beta", [opRename]);

    this._pushLog(
      "partition",
      `Concurrent Canvas Conflict on "${target.label}": Alpha moved (x=350,y=50) while Beta renamed ("Merged API v2"). Heal to see non-destructive per-field merge!`
    );
  }

  _runPresetSeedArch() {
    this.bus.healAllAndFlushNow();
    const alpha = this.peers.get("peer-alpha");
    const q = alpha.localAddShape("queue", 38, 145, "Event Stream");
    const gw = alpha.localAddShape("service", 360, 35, "Edge Gateway");
    const c = alpha.localAddShape("connector", 0, 0, "Publish", {
      fromId: q.shapeId,
      toId: gw.shapeId,
      color: "#f59e0b",
    });
    this._emitLocalOps("peer-alpha", [q, gw, c]);
    this._pushLog("info", "Added microservice nodes & connector from Peer Alpha.");
  }

  _persistAllPeers() {
    for (const peer of this.peers.values()) {
      this.persistence.savePeer(this.roomId, peer);
    }
  }

  _pushLog(kind, message) {
    const now = new Date().toTimeString().slice(0, 8);
    this.eventLog.push({ kind, message, time: now });
    if (this.eventLog.length > 200) {
      this.eventLog.shift();
    }
    if (this.activeTab === "network") {
      this._renderInspector();
    }
  }

  _escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
}

window.addEventListener("DOMContentLoaded", () => {
  const app = new CollabStudioApp();
  window.__COLLAB_STUDIO__ = app;
  app.init();
});

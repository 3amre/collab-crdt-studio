/**
 * CollabCRDT Studio — Canvas CRDT (LWW-Element-Set + Per-Field LWW Registers)
 *
 * Each diagram element belongs to an LWW-Element-Set (addSet / removeSet)
 * and stores mutable geometry/metadata fields in independent LWW registers
 * so concurrent position drags and label edits merge cleanly without loss.
 */

import { cmpStamp } from "./crdt_text.js";

export const CANVAS_FIELDS = [
  "kind",
  "x",
  "y",
  "w",
  "h",
  "label",
  "color",
  "fromId",
  "toId",
];

export const SHAPE_KINDS = {
  service: { title: "Service", defaultW: 136, defaultH: 60, defaultColor: "#38bdf8" },
  database: { title: "Database", defaultW: 120, defaultH: 66, defaultColor: "#34d399" },
  queue: { title: "Queue / Bus", defaultW: 136, defaultH: 56, defaultColor: "#f59e0b" },
  client: { title: "Client / Peer", defaultW: 124, defaultH: 56, defaultColor: "#a78bfa" },
  note: { title: "Note", defaultW: 132, defaultH: 60, defaultColor: "#f472b6" },
  connector: { title: "Connector", defaultW: 0, defaultH: 0, defaultColor: "#94a3b8" },
};

export class LWWCanvasCRDT {
  constructor() {
    this.addSet = new Map();
    this.removeSet = new Map();
    this.fields = new Map();
  }

  isAlive(shapeId) {
    const addStamp = this.addSet.get(shapeId);
    if (!addStamp) return false;
    const remStamp = this.removeSet.get(shapeId);
    if (!remStamp) return true;
    return cmpStamp(addStamp.ts, addStamp.site, remStamp.ts, remStamp.site) > 0;
  }

  applyOp(op) {
    const shapeId = String(op.shapeId);
    const ts = Number(op.ts);
    const site = String(op.site);

    if (op.type === "canvas_add") {
      const curAdd = this.addSet.get(shapeId);
      if (!curAdd || cmpStamp(ts, site, curAdd.ts, curAdd.site) > 0) {
        this.addSet.set(shapeId, { ts, site });
      }
      if (op.props) {
        this._mergeFields(shapeId, op.props, ts, site);
      }
      return true;
    }

    if (op.type === "canvas_update") {
      if (op.patch) {
        this._mergeFields(shapeId, op.patch, ts, site);
      }
      return true;
    }

    if (op.type === "canvas_remove") {
      const curRem = this.removeSet.get(shapeId);
      if (!curRem || cmpStamp(ts, site, curRem.ts, curRem.site) > 0) {
        this.removeSet.set(shapeId, { ts, site });
      }
      return true;
    }

    throw new Error(`Unsupported canvas op: ${op.type}`);
  }

  _mergeFields(shapeId, values, ts, site) {
    let reg = this.fields.get(shapeId);
    if (!reg) {
      reg = new Map();
      this.fields.set(shapeId, reg);
    }
    for (const [key, val] of Object.entries(values)) {
      if (!CANVAS_FIELDS.includes(key) && val === undefined) continue;
      const cur = reg.get(key);
      if (!cur || cmpStamp(ts, site, cur.ts, cur.site) > 0) {
        reg.set(key, { value: val, ts, site });
      }
    }
  }

  getShape(shapeId) {
    if (!this.isAlive(shapeId)) return null;
    const reg = this.fields.get(shapeId);
    if (!reg) return null;
    const out = { id: shapeId };
    for (const key of Array.from(reg.keys()).sort()) {
      out[key] = reg.get(key).value;
    }
    return out;
  }

  visibleShapes() {
    const list = [];
    const ids = Array.from(this.addSet.keys()).sort();
    for (const shapeId of ids) {
      if (!this.isAlive(shapeId)) continue;
      const reg = this.fields.get(shapeId);
      if (!reg) continue;
      const shape = { id: shapeId };
      for (const key of Array.from(reg.keys()).sort()) {
        shape[key] = reg.get(key).value;
      }
      list.push(shape);
    }
    // Draw connectors underneath nodes, nodes sorted deterministically by id
    list.sort((a, b) => {
      const aConn = a.kind === "connector" ? 0 : 1;
      const bConn = b.kind === "connector" ? 0 : 1;
      if (aConn !== bConn) return aConn - bConn;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return list;
  }

  visibleShapesMap() {
    const out = {};
    for (const s of this.visibleShapes()) {
      const copy = { ...s };
      delete copy.id;
      out[s.id] = copy;
    }
    return out;
  }

  stats() {
    let alive = 0;
    let tombstones = 0;
    for (const sid of this.addSet.keys()) {
      if (this.isAlive(sid)) alive += 1;
      else tombstones += 1;
    }
    return { alive, tombstones, total: this.addSet.size };
  }

  canonicalState() {
    const addSet = {};
    for (const k of Array.from(this.addSet.keys()).sort()) {
      const v = this.addSet.get(k);
      addSet[k] = [v.ts, v.site];
    }
    const removeSet = {};
    for (const k of Array.from(this.removeSet.keys()).sort()) {
      const v = this.removeSet.get(k);
      removeSet[k] = [v.ts, v.site];
    }
    const fields = {};
    for (const sid of Array.from(this.fields.keys()).sort()) {
      const reg = this.fields.get(sid);
      const entry = {};
      for (const fk of Array.from(reg.keys()).sort()) {
        const fv = reg.get(fk);
        entry[fk] = [fv.value, fv.ts, fv.site];
      }
      fields[sid] = entry;
    }
    return { addSet, removeSet, fields };
  }

  exportSnapshot() {
    return this.canonicalState();
  }

  importSnapshot(data) {
    this.addSet = new Map();
    this.removeSet = new Map();
    this.fields = new Map();
    if (!data) return;
    for (const [k, v] of Object.entries(data.addSet || {})) {
      this.addSet.set(k, { ts: Number(v[0]), site: String(v[1]) });
    }
    for (const [k, v] of Object.entries(data.removeSet || {})) {
      this.removeSet.set(k, { ts: Number(v[0]), site: String(v[1]) });
    }
    for (const [sid, regObj] of Object.entries(data.fields || {})) {
      const reg = new Map();
      for (const [fk, fv] of Object.entries(regObj)) {
        reg.set(fk, { value: fv[0], ts: Number(fv[1]), site: String(fv[2]) });
      }
      this.fields.set(sid, reg);
    }
  }
}

/**
 * Hit-test visible shapes in reverse draw order (topmost node first).
 */
export function hitTestShape(shapes, px, py) {
  for (let i = shapes.length - 1; i >= 0; i -= 1) {
    const s = shapes[i];
    if (s.kind === "connector") continue;
    const x = Number(s.x || 0);
    const y = Number(s.y || 0);
    const w = Number(s.w || 120);
    const h = Number(s.h || 60);
    if (px >= x && px <= x + w && py >= y && py <= y + h) {
      return s;
    }
  }
  // Check connectors near midpoint
  const byId = new Map(shapes.map((s) => [s.id, s]));
  for (let i = shapes.length - 1; i >= 0; i -= 1) {
    const s = shapes[i];
    if (s.kind !== "connector") continue;
    const from = byId.get(s.fromId);
    const to = byId.get(s.toId);
    if (!from || !to) continue;
    const x1 = Number(from.x) + Number(from.w || 120) / 2;
    const y1 = Number(from.y) + Number(from.h || 60) / 2;
    const x2 = Number(to.x) + Number(to.w || 120) / 2;
    const y2 = Number(to.y) + Number(to.h || 60) / 2;
    const dist = pointToSegmentDistance(px, py, x1, y1, x2, y2);
    if (dist <= 10) return s;
  }
  return null;
}

function pointToSegmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

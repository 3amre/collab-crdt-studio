#!/usr/bin/env python3
"""CollabCRDT Studio — Property-Based Convergence Fuzzer & Reference CRDT Engine.

Implements the exact mathematical specification of:
  1. Sequence CRDT (Replicated Growable Array / RGA with Lamport total order)
  2. Canvas CRDT (LWW-Element-Set + per-field LWW Registers)
  3. Vector Clock & Causal Delivery Holdback Buffer
  4. Collaborative Undo/Redo via inverse CRDT operations
  5. Safe Causal-Stability Tombstone Garbage Collection

Run:
    python3 crdt_verifier.py --self-test
    python3 crdt_verifier.py --self-test --trials 60 --ops 200 --seed 42
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import random
import sys
import time
from typing import Any, Dict, List, Optional, Set, Tuple


ROOT_ID = "0@__ROOT__"


def parse_op_id(op_id: str) -> Tuple[int, str]:
    if op_id == ROOT_ID:
        return (0, "__ROOT__")
    ts_str, site = op_id.split("@", 1)
    return (int(ts_str), site)


def cmp_stamp(a: Tuple[int, str], b: Tuple[int, str]) -> int:
    if a[0] != b[0]:
        return 1 if a[0] > b[0] else -1
    if a[1] != b[1]:
        return 1 if a[1] > b[1] else -1
    return 0


def canonical_vc(vc: Dict[str, int]) -> Dict[str, int]:
    return {k: vc[k] for k in sorted(vc) if vc[k] > 0}


def vc_dominates(a: Dict[str, int], b: Dict[str, int]) -> bool:
    for site, seq in b.items():
        if a.get(site, 0) < seq:
            return False
    return True


@dataclasses.dataclass
class RGANode:
    id: str
    ts: int
    site: str
    after_id: str
    char: str
    deleted: bool
    state_ts: int
    state_site: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "afterId": self.after_id,
            "char": self.char,
            "deleted": self.deleted,
            "stateTs": self.state_ts,
            "stateSite": self.state_site,
        }


class RGATextCRDT:
    """Replicated Growable Array (RGA) Sequence CRDT with LWW visibility toggle."""

    def __init__(self) -> None:
        self.nodes: List[RGANode] = [
            RGANode(
                id=ROOT_ID,
                ts=0,
                site="__ROOT__",
                after_id="",
                char="",
                deleted=True,
                state_ts=0,
                state_site="__ROOT__",
            )
        ]
        self.index_by_id: Dict[str, RGANode] = {ROOT_ID: self.nodes[0]}

    def has_id(self, node_id: str) -> bool:
        return node_id in self.index_by_id

    def visible_nodes(self) -> List[RGANode]:
        return [n for n in self.nodes[1:] if not n.deleted]

    def visible_text(self) -> str:
        return "".join(n.char for n in self.nodes[1:] if not n.deleted)

    def after_id_for_index(self, visible_index: int) -> str:
        vis = self.visible_nodes()
        if visible_index <= 0 or not vis:
            return ROOT_ID
        clamped = min(visible_index, len(vis))
        return vis[clamped - 1].id

    def visible_node_at(self, visible_index: int) -> Optional[RGANode]:
        vis = self.visible_nodes()
        if 0 <= visible_index < len(vis):
            return vis[visible_index]
        return None

    def apply_op(self, op: Dict[str, Any]) -> bool:
        op_type = op["type"]
        if op_type == "text_insert":
            return self._apply_insert(op)
        if op_type in ("text_delete", "text_restore"):
            return self._apply_visibility(op, deleted=(op_type == "text_delete"))
        raise ValueError(f"Unsupported text op: {op_type}")

    def _apply_insert(self, op: Dict[str, Any]) -> bool:
        node_id = op["id"]
        if node_id in self.index_by_id:
            return False  # Idempotent replay
        after_id = op["afterId"]
        after_idx = self._find_index(after_id)
        if after_idx < 0:
            raise KeyError(f"Causal violation: missing afterId {after_id}")

        ts = int(op["ts"])
        site = str(op["site"])
        new_stamp = (ts, site)

        pos = after_idx + 1
        while pos < len(self.nodes):
            existing = self.nodes[pos]
            if cmp_stamp((existing.ts, existing.site), new_stamp) > 0:
                pos += 1
            else:
                break

        node = RGANode(
            id=node_id,
            ts=ts,
            site=site,
            after_id=after_id,
            char=str(op["char"]),
            deleted=False,
            state_ts=ts,
            state_site=site,
        )
        self.nodes.insert(pos, node)
        self.index_by_id[node_id] = node
        return True

    def _apply_visibility(self, op: Dict[str, Any], deleted: bool) -> bool:
        target_id = op["targetId"]
        node = self.index_by_id.get(target_id)
        if node is None:
            raise KeyError(f"Causal violation: missing targetId {target_id}")
        ts = int(op["ts"])
        site = str(op["site"])
        if cmp_stamp((ts, site), (node.state_ts, node.state_site)) > 0:
            node.deleted = deleted
            node.state_ts = ts
            node.state_site = site
            return True
        return False

    def _find_index(self, node_id: str) -> int:
        for i, n in enumerate(self.nodes):
            if n.id == node_id:
                return i
        return -1

    def collect_garbage(self, stable_ts: int, protected_ids: Optional[Set[str]] = None) -> int:
        """Remove tombstones whose last state change is <= stable_ts and not protected."""
        protected = protected_ids or set()
        kept: List[RGANode] = [self.nodes[0]]
        removed = 0
        for n in self.nodes[1:]:
            if n.deleted and n.state_ts <= stable_ts and n.id not in protected:
                del self.index_by_id[n.id]
                removed += 1
            else:
                kept.append(n)
        self.nodes = kept
        return removed

    def canonical_state(self) -> List[Dict[str, Any]]:
        return [n.to_dict() for n in self.nodes[1:]]


class LWWCanvasCRDT:
    """LWW-Element-Set + per-field LWW Registers for architecture diagram shapes."""

    FIELDS = ("kind", "x", "y", "w", "h", "label", "color", "fromId", "toId")

    def __init__(self) -> None:
        self.add_set: Dict[str, Tuple[int, str]] = {}
        self.remove_set: Dict[str, Tuple[int, str]] = {}
        self.fields: Dict[str, Dict[str, Tuple[Any, int, str]]] = {}

    def is_alive(self, shape_id: str) -> bool:
        add_stamp = self.add_set.get(shape_id)
        if add_stamp is None:
            return False
        rem_stamp = self.remove_set.get(shape_id)
        if rem_stamp is None:
            return True
        return cmp_stamp(add_stamp, rem_stamp) > 0

    def apply_op(self, op: Dict[str, Any]) -> None:
        op_type = op["type"]
        shape_id = str(op["shapeId"])
        stamp = (int(op["ts"]), str(op["site"]))

        if op_type == "canvas_add":
            cur_add = self.add_set.get(shape_id)
            if cur_add is None or cmp_stamp(stamp, cur_add) > 0:
                self.add_set[shape_id] = stamp
            props = op.get("props") or {}
            self._merge_fields(shape_id, props, stamp)
        elif op_type == "canvas_update":
            patch = op.get("patch") or {}
            self._merge_fields(shape_id, patch, stamp)
        elif op_type == "canvas_remove":
            cur_rem = self.remove_set.get(shape_id)
            if cur_rem is None or cmp_stamp(stamp, cur_rem) > 0:
                self.remove_set[shape_id] = stamp
        else:
            raise ValueError(f"Unsupported canvas op: {op_type}")

    def _merge_fields(self, shape_id: str, values: Dict[str, Any], stamp: Tuple[int, str]) -> None:
        reg = self.fields.setdefault(shape_id, {})
        for k, v in values.items():
            if k not in self.FIELDS and v is None:
                continue
            cur = reg.get(k)
            if cur is None or cmp_stamp(stamp, (cur[1], cur[2])) > 0:
                reg[k] = (v, stamp[0], stamp[1])

    def visible_shapes(self) -> Dict[str, Dict[str, Any]]:
        out: Dict[str, Dict[str, Any]] = {}
        for shape_id in sorted(self.add_set.keys()):
            if not self.is_alive(shape_id):
                continue
            reg = self.fields.get(shape_id, {})
            out[shape_id] = {k: reg[k][0] for k in sorted(reg.keys())}
        return out

    def canonical_state(self) -> Dict[str, Any]:
        return {
            "addSet": {k: list(self.add_set[k]) for k in sorted(self.add_set)},
            "removeSet": {k: list(self.remove_set[k]) for k in sorted(self.remove_set)},
            "fields": {
                sid: {k: [v[0], v[1], v[2]] for k, v in sorted(self.fields[sid].items())}
                for sid in sorted(self.fields)
            },
        }


class CRDTPeer:
    """Full peer replica with RGA Text, LWW Canvas, Vector Clock, Causal Buffer, and Undo/Redo."""

    def __init__(self, site_id: str) -> None:
        self.site_id = site_id
        self.vc: Dict[str, int] = {site_id: 0}
        self.lamport_ts: int = 0
        self.text = RGATextCRDT()
        self.canvas = LWWCanvasCRDT()
        self.pending: List[Dict[str, Any]] = []
        self.seen_op_ids: Set[str] = set()
        self.undo_stack: List[Dict[str, Any]] = []
        self.redo_stack: List[Dict[str, Any]] = []

    def _next_stamp(self) -> Tuple[int, Dict[str, int]]:
        self.vc[self.site_id] = self.vc.get(self.site_id, 0) + 1
        self.lamport_ts += 1
        return self.lamport_ts, dict(self.vc)

    def _build_op(self, op_type: str, **kwargs: Any) -> Dict[str, Any]:
        ts, vc_snap = self._next_stamp()
        op = {
            "opId": f"{ts}@{self.site_id}",
            "type": op_type,
            "site": self.site_id,
            "ts": ts,
            "vc": vc_snap,
            **kwargs,
        }
        return op

    def local_insert_char(self, index: int, char: str, record_undo: bool = True) -> Dict[str, Any]:
        after_id = self.text.after_id_for_index(index)
        op = self._build_op("text_insert", id="", afterId=after_id, char=char)
        op["id"] = op["opId"]
        self._integrate(op)
        if record_undo:
            self.undo_stack.append({"kind": "text_insert", "nodeId": op["id"]})
            self.redo_stack.clear()
        return op

    def local_delete_char(self, index: int, record_undo: bool = True) -> Optional[Dict[str, Any]]:
        node = self.text.visible_node_at(index)
        if node is None:
            return None
        op = self._build_op("text_delete", targetId=node.id)
        self._integrate(op)
        if record_undo:
            self.undo_stack.append({"kind": "text_delete", "nodeId": node.id})
            self.redo_stack.clear()
        return op

    def local_add_shape(
        self,
        kind: str,
        x: int,
        y: int,
        label: str,
        w: int = 130,
        h: int = 64,
        color: str = "#3b82f6",
        record_undo: bool = True,
    ) -> Dict[str, Any]:
        ts, vc_snap = self._next_stamp()
        shape_id = f"shape-{ts}@{self.site_id}"
        op = {
            "opId": f"{ts}@{self.site_id}",
            "type": "canvas_add",
            "site": self.site_id,
            "ts": ts,
            "vc": vc_snap,
            "shapeId": shape_id,
            "props": {
                "kind": kind,
                "x": x,
                "y": y,
                "w": w,
                "h": h,
                "label": label,
                "color": color,
                "fromId": None,
                "toId": None,
            },
        }
        self._integrate(op)
        if record_undo:
            self.undo_stack.append({"kind": "canvas_add", "shapeId": shape_id})
            self.redo_stack.clear()
        return op

    def local_update_shape(
        self, shape_id: str, patch: Dict[str, Any], record_undo: bool = True
    ) -> Optional[Dict[str, Any]]:
        if not self.canvas.is_alive(shape_id):
            return None
        reg = self.canvas.fields.get(shape_id, {})
        prev_patch = {k: (reg[k][0] if k in reg else None) for k in patch.keys()}
        op = self._build_op("canvas_update", shapeId=shape_id, patch=dict(patch))
        self._integrate(op)
        if record_undo:
            self.undo_stack.append(
                {
                    "kind": "canvas_update",
                    "shapeId": shape_id,
                    "prevPatch": prev_patch,
                    "nextPatch": dict(patch),
                }
            )
            self.redo_stack.clear()
        return op

    def local_remove_shape(self, shape_id: str, record_undo: bool = True) -> Optional[Dict[str, Any]]:
        if not self.canvas.is_alive(shape_id):
            return None
        op = self._build_op("canvas_remove", shapeId=shape_id)
        self._integrate(op)
        if record_undo:
            self.undo_stack.append({"kind": "canvas_remove", "shapeId": shape_id})
            self.redo_stack.clear()
        return op

    def undo(self) -> Optional[Dict[str, Any]]:
        if not self.undo_stack:
            return None
        entry = self.undo_stack.pop()
        k = entry["kind"]
        op: Optional[Dict[str, Any]] = None

        if k == "text_insert":
            op = self._build_op("text_delete", targetId=entry["nodeId"])
        elif k == "text_delete":
            op = self._build_op("text_restore", targetId=entry["nodeId"])
        elif k == "canvas_add":
            op = self._build_op("canvas_remove", shapeId=entry["shapeId"])
        elif k == "canvas_remove":
            op = self._build_op("canvas_add", shapeId=entry["shapeId"], props={})
        elif k == "canvas_update":
            op = self._build_op("canvas_update", shapeId=entry["shapeId"], patch=dict(entry["prevPatch"]))

        if op is not None:
            self._integrate(op)
            self.redo_stack.append(entry)
        return op

    def redo(self) -> Optional[Dict[str, Any]]:
        if not self.redo_stack:
            return None
        entry = self.redo_stack.pop()
        k = entry["kind"]
        op: Optional[Dict[str, Any]] = None

        if k == "text_insert":
            op = self._build_op("text_restore", targetId=entry["nodeId"])
        elif k == "text_delete":
            op = self._build_op("text_delete", targetId=entry["nodeId"])
        elif k == "canvas_add":
            op = self._build_op("canvas_add", shapeId=entry["shapeId"], props={})
        elif k == "canvas_remove":
            op = self._build_op("canvas_remove", shapeId=entry["shapeId"])
        elif k == "canvas_update":
            op = self._build_op("canvas_update", shapeId=entry["shapeId"], patch=dict(entry["nextPatch"]))

        if op is not None:
            self._integrate(op)
            self.undo_stack.append(entry)
        return op

    def receive_remote(self, op: Dict[str, Any]) -> int:
        """Receive remote op through the causal delivery holdback buffer."""
        op_id = op["opId"]
        sender = op["site"]
        sender_seq = op["vc"].get(sender, 0)

        # Duplicate / already causally incorporated
        if op_id in self.seen_op_ids or sender_seq <= self.vc.get(sender, 0):
            return 0

        if not any(p["opId"] == op_id for p in self.pending):
            self.pending.append(op)

        return self.drain_pending()

    def _is_causally_ready(self, op: Dict[str, Any]) -> bool:
        sender = op["site"]
        op_vc = op["vc"]
        expected_sender_seq = self.vc.get(sender, 0) + 1
        if op_vc.get(sender, 0) != expected_sender_seq:
            return False
        for k, v in op_vc.items():
            if k != sender and self.vc.get(k, 0) < v:
                return False

        # Structural causal guard
        if op["type"] == "text_insert":
            return self.text.has_id(op["afterId"])
        if op["type"] in ("text_delete", "text_restore"):
            return self.text.has_id(op["targetId"])
        return True

    def drain_pending(self) -> int:
        applied_count = 0
        while True:
            progressed = False
            remaining: List[Dict[str, Any]] = []
            for op in self.pending:
                op_id = op["opId"]
                sender = op["site"]
                if op_id in self.seen_op_ids or op["vc"].get(sender, 0) <= self.vc.get(sender, 0):
                    continue
                if self._is_causally_ready(op):
                    self._integrate(op)
                    applied_count += 1
                    progressed = True
                else:
                    remaining.append(op)
            self.pending = remaining
            if not progressed:
                break
        return applied_count

    def _integrate(self, op: Dict[str, Any]) -> None:
        op_id = op["opId"]
        if op_id in self.seen_op_ids:
            return
        self.seen_op_ids.add(op_id)
        sender = op["site"]
        self.lamport_ts = max(self.lamport_ts, int(op["ts"]))
        for k, v in op["vc"].items():
            if v > self.vc.get(k, 0):
                self.vc[k] = v
        if op["vc"].get(sender, 0) > self.vc.get(sender, 0):
            self.vc[sender] = op["vc"][sender]

        op_type = op["type"]
        if op_type.startswith("text_"):
            self.text.apply_op(op)
        elif op_type.startswith("canvas_"):
            self.canvas.apply_op(op)
        else:
            raise ValueError(f"Unknown op type: {op_type}")

    def protected_text_ids(self) -> Set[str]:
        ids: Set[str] = set()
        for entry in self.undo_stack + self.redo_stack:
            if "nodeId" in entry:
                ids.add(entry["nodeId"])
        return ids

    def state_hash(self, include_internal_rga: bool = True) -> str:
        payload: Dict[str, Any] = {
            "visibleText": self.text.visible_text(),
            "visibleShapes": self.canvas.visible_shapes(),
            "canvasCanonical": self.canvas.canonical_state(),
            "vc": canonical_vc(self.vc),
        }
        if include_internal_rga:
            payload["rgaCanonical"] = self.text.canonical_state()
        encoded = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()[:16]


def assert_all_converged(peers: List[CRDTPeer], context: str, check_internal: bool = True) -> None:
    ref = peers[0]
    ref_text = ref.text.visible_text()
    ref_shapes = ref.canvas.visible_shapes()
    ref_vc = canonical_vc(ref.vc)
    ref_hash = ref.state_hash(include_internal_rga=check_internal)

    for p in peers:
        if p.pending:
            raise AssertionError(f"[{context}] Peer {p.site_id} still has {len(p.pending)} buffered ops")
        if p.text.visible_text() != ref_text:
            raise AssertionError(
                f"[{context}] Text mismatch: {p.site_id}={p.text.visible_text()!r} != {ref.site_id}={ref_text!r}"
            )
        if p.canvas.visible_shapes() != ref_shapes:
            raise AssertionError(
                f"[{context}] Canvas mismatch on {p.site_id}: {p.canvas.visible_shapes()} != {ref_shapes}"
            )
        if canonical_vc(p.vc) != ref_vc:
            raise AssertionError(
                f"[{context}] VC mismatch on {p.site_id}: {canonical_vc(p.vc)} != {ref_vc}"
            )
        if p.state_hash(include_internal_rga=check_internal) != ref_hash:
            raise AssertionError(f"[{context}] Canonical hash mismatch on {p.site_id}")


def test_rga_interleaving_and_undo() -> int:
    a, b, c = CRDTPeer("peer-alpha"), CRDTPeer("peer-beta"), CRDTPeer("peer-gamma")
    peers = [a, b, c]

    # Seed shared base "AC"
    op1 = a.local_insert_char(0, "A")
    op2 = a.local_insert_char(1, "C")
    for p in (b, c):
        p.receive_remote(op1)
        p.receive_remote(op2)

    # Concurrent insertions at index 1 from all 3 peers while partitioned
    ops_a = [a.local_insert_char(1, ch) for ch in "12"]
    ops_b = [b.local_insert_char(1, ch) for ch in "XY"]
    ops_c = [c.local_delete_char(0), c.local_insert_char(0, "Z")]
    ops_c = [op for op in ops_c if op is not None]

    # Concurrent undo on A
    undo_a = a.undo()
    if undo_a:
        ops_a.append(undo_a)

    all_ops = ops_a + ops_b + ops_c
    # Deliver in reverse + duplicated to C, shuffled to A/B
    for p in peers:
        for op in reversed(all_ops):
            p.receive_remote(op)
            p.receive_remote(op)  # duplicate check

    assert_all_converged(peers, "RGA interleaving + undo")
    return len(all_ops) + 2


def test_canvas_lww_per_field_merge() -> int:
    a, b = CRDTPeer("peer-alpha"), CRDTPeer("peer-beta")
    add_op = a.local_add_shape("service", 100, 100, "Auth API")
    b.receive_remote(add_op)
    shape_id = add_op["shapeId"]

    # Partition: A moves shape, B renames shape concurrently!
    move_op = a.local_update_shape(shape_id, {"x": 320, "y": 240})
    rename_op = b.local_update_shape(shape_id, {"label": "OAuth2 Gateway"})
    assert move_op and rename_op

    a.receive_remote(rename_op)
    b.receive_remote(move_op)
    assert_all_converged([a, b], "Canvas per-field LWW merge")

    merged = a.canvas.visible_shapes()[shape_id]
    assert merged["x"] == 320 and merged["y"] == 240
    assert merged["label"] == "OAuth2 Gateway"

    # Concurrent remove on A vs update on B, then undo remove on A
    rem_op = a.local_remove_shape(shape_id)
    upd_op = b.local_update_shape(shape_id, {"color": "#10b981"})
    assert rem_op and upd_op
    a.receive_remote(upd_op)
    b.receive_remote(rem_op)
    assert_all_converged([a, b], "Canvas remove vs field update")
    assert shape_id not in a.canvas.visible_shapes()

    undo_rem = a.undo()
    assert undo_rem is not None
    b.receive_remote(undo_rem)
    assert_all_converged([a, b], "Canvas undo remove resurrection")
    assert a.canvas.visible_shapes()[shape_id]["color"] == "#10b981"
    return 6


def test_causal_holdback_reverse_stream() -> int:
    a, b = CRDTPeer("peer-alpha"), CRDTPeer("peer-beta")
    stream: List[Dict[str, Any]] = []
    for i, ch in enumerate("DISTRIBUTED"):
        stream.append(a.local_insert_char(i, ch))
    # Delete 3 chars then undo 1
    for idx in (2, 4, 1):
        op = a.local_delete_char(idx)
        if op:
            stream.append(op)
    u = a.undo()
    if u:
        stream.append(u)

    # Deliver strictly backwards! Every op except the first must wait in holdback buffer.
    for op in reversed(stream[1:]):
        applied = b.receive_remote(op)
        assert applied == 0, "Out-of-order op must be buffered until causal deps arrive"
    assert len(b.pending) == len(stream) - 1

    # Deliver root op -> entire chain must drain atomically!
    drained = b.receive_remote(stream[0])
    assert drained == len(stream)
    assert_all_converged([a, b], "Causal holdback reverse stream")
    return len(stream)


def run_fuzz_trial(seed: int, peer_count: int, num_ops: int) -> int:
    rng = random.Random(seed)
    peers = [CRDTPeer(f"peer-{i}") for i in range(peer_count)]
    # In-flight network queues: dst_site -> list of (deliver_step, op)
    in_flight: Dict[str, List[Tuple[int, Dict[str, Any]]]] = {p.site_id: [] for p in peers}
    partitioned: Set[Tuple[str, str]] = set()
    total_generated = 0

    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 "
    kinds = ["service", "database", "queue", "client", "note"]
    colors = ["#3b82f6", "#10b981", "#f59e0b", "#ec4899", "#8b5cf6"]

    for step in range(num_ops):
        # Randomly flip partitions every ~15 steps
        if step % 15 == 0:
            partitioned.clear()
            if rng.random() < 0.65:
                isolated = rng.choice(peers).site_id
                for other in peers:
                    if other.site_id != isolated:
                        partitioned.add((isolated, other.site_id))
                        partitioned.add((other.site_id, isolated))

        actor = rng.choice(peers)
        action_roll = rng.random()
        op: Optional[Dict[str, Any]] = None

        if action_roll < 0.42:
            # Text insert
            vis_len = len(actor.text.visible_nodes())
            idx = rng.randint(0, vis_len)
            op = actor.local_insert_char(idx, rng.choice(alphabet))
        elif action_roll < 0.58:
            # Text delete
            vis_len = len(actor.text.visible_nodes())
            if vis_len > 0:
                op = actor.local_delete_char(rng.randint(0, vis_len - 1))
        elif action_roll < 0.72:
            # Canvas add or update
            alive_ids = list(actor.canvas.visible_shapes().keys())
            if not alive_ids or rng.random() < 0.35:
                op = actor.local_add_shape(
                    kind=rng.choice(kinds),
                    x=rng.randint(20, 600),
                    y=rng.randint(20, 400),
                    label=f"Node-{step}",
                    color=rng.choice(colors),
                )
            else:
                sid = rng.choice(alive_ids)
                patch: Dict[str, Any] = {}
                if rng.random() < 0.6:
                    patch["x"] = rng.randint(20, 650)
                    patch["y"] = rng.randint(20, 420)
                if rng.random() < 0.5:
                    patch["label"] = f"Svc-{rng.randint(1, 99)}"
                if rng.random() < 0.3:
                    patch["color"] = rng.choice(colors)
                op = actor.local_update_shape(sid, patch)
        elif action_roll < 0.80:
            # Canvas remove
            alive_ids = list(actor.canvas.visible_shapes().keys())
            if alive_ids:
                op = actor.local_remove_shape(rng.choice(alive_ids))
        elif action_roll < 0.91:
            op = actor.undo()
        else:
            op = actor.redo()

        if op is not None:
            total_generated += 1
            for dst in peers:
                if dst.site_id == actor.site_id:
                    continue
                delay = rng.randint(0, 12)
                in_flight[dst.site_id].append((step + delay, op))
                # 25% duplicate delivery simulation
                if rng.random() < 0.25:
                    in_flight[dst.site_id].append((step + delay + rng.randint(0, 5), op))

        # Deliver random subset of ready non-partitioned packets out of order
        for dst in peers:
            ready = []
            later = []
            for d_step, pkt in in_flight[dst.site_id]:
                src = pkt["site"]
                if d_step <= step and (src, dst.site_id) not in partitioned:
                    ready.append(pkt)
                else:
                    later.append((d_step, pkt))
            in_flight[dst.site_id] = later
            rng.shuffle(ready)
            for pkt in ready:
                dst.receive_remote(pkt)

    # Heal all partitions and flush all remaining packets in randomized order
    partitioned.clear()
    for dst in peers:
        remaining = [pkt for _, pkt in in_flight[dst.site_id]]
        in_flight[dst.site_id].clear()
        rng.shuffle(remaining)
        for pkt in remaining:
            dst.receive_remote(pkt)

    assert_all_converged(peers, f"Fuzz trial seed={seed}")

    # Test Safe Tombstone GC across peers at a common causal stability watermark
    protected: Set[str] = set()
    for p in peers:
        protected |= p.protected_text_ids()
    min_ts = min(p.lamport_ts for p in peers)
    gc_watermark = max(0, min_ts // 2)
    removed_counts = [p.text.collect_garbage(gc_watermark, protected) for p in peers]
    assert len(set(removed_counts)) == 1, f"GC removed mismatch: {removed_counts}"
    assert_all_converged(peers, f"Post-GC seed={seed}")

    return total_generated


def run_self_test(trials: int = 40, ops_per_trial: int = 160, base_seed: int = 2026, verbose: bool = True) -> bool:
    t0 = time.perf_counter()
    total_ops = 0

    try:
        total_ops += test_rga_interleaving_and_undo()
        if verbose:
            print("[PASS] Suite 1: RGA Sequence Interleaving & Collaborative Undo/Redo")

        total_ops += test_canvas_lww_per_field_merge()
        if verbose:
            print("[PASS] Suite 2: Canvas LWW-Element-Set & Per-Field LWW Merge")

        total_ops += test_causal_holdback_reverse_stream()
        if verbose:
            print("[PASS] Suite 3: Causal Holdback Buffer & Reverse-Order Drain")

        for i in range(trials):
            peer_count = 3 + (i % 3)  # 3 to 5 peers
            total_ops += run_fuzz_trial(seed=base_seed + i, peer_count=peer_count, num_ops=ops_per_trial)

        elapsed = time.perf_counter() - t0
        if verbose:
            print(
                f"[PASS] Suite 4 & 5: {trials}/{trials} Partitioned Fuzz + Tombstone GC Trials "
                f"({total_ops} total CRDT ops, 100.0% convergence in {elapsed:.2f}s)"
            )
        return True
    except AssertionError as exc:
        if verbose:
            print(f"[FAIL] Convergence invariant violated: {exc}", file=sys.stderr)
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description="CollabCRDT Studio Convergence Verifier")
    parser.add_argument("--self-test", action="store_true", help="Run full property-based convergence suite")
    parser.add_argument("--trials", type=int, default=40, help="Number of randomized fuzz trials")
    parser.add_argument("--ops", type=int, default=160, help="Operations per trial")
    parser.add_argument("--seed", type=int, default=2026, help="Base PRNG seed")
    args = parser.parse_args()

    if not args.self_test:
        parser.print_help()
        return 0

    ok = run_self_test(trials=args.trials, ops_per_trial=args.ops, base_seed=args.seed, verbose=True)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

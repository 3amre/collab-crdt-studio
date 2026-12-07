#!/usr/bin/env python3
"""CollabCRDT Studio — Zero-dependency Python stdlib relay & snapshot server.

Serves the frontend static assets from ./web and provides a SQLite-backed
multi-client operation log relay, snapshot store, and SSE broadcast stream
on 127.0.0.1:8201.
"""

from __future__ import annotations

import argparse
import collections
import http.server
import json
import os
import queue
import sqlite3
import sys
import threading
import time
import urllib.parse
import uuid
from typing import Any, Dict, List, Optional, Tuple


MIME_TYPES: Dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
}


class CRDTStore:
    """Thread-safe SQLite operation log and snapshot store with SSE pub/sub."""

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._subscribers: Dict[str, List[queue.Queue]] = collections.defaultdict(list)
        self._sub_lock = threading.Lock()
        self._start_time = time.time()
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("PRAGMA journal_mode=WAL;")
            cur.execute("PRAGMA synchronous=NORMAL;")
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS operations (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    room_id TEXT NOT NULL,
                    op_id TEXT NOT NULL,
                    site_id TEXT NOT NULL,
                    op_type TEXT NOT NULL,
                    ts INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    UNIQUE(room_id, op_id)
                );
                """
            )
            cur.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_ops_room_seq
                ON operations(room_id, seq);
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS snapshots (
                    room_id TEXT PRIMARY KEY,
                    peer_id TEXT NOT NULL,
                    vector_clock_json TEXT NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    state_hash TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                """
            )
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def subscribe(self, room_id: str) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=256)
        with self._sub_lock:
            self._subscribers[room_id].append(q)
        return q

    def unsubscribe(self, room_id: str, q: queue.Queue) -> None:
        with self._sub_lock:
            subs = self._subscribers.get(room_id, [])
            if q in subs:
                subs.remove(q)

    def _publish(self, room_id: str, event: str, data: Any) -> None:
        payload = {"event": event, "data": data}
        with self._sub_lock:
            subs = list(self._subscribers.get(room_id, []))
        for q in subs:
            try:
                q.put_nowait(payload)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except queue.Empty:
                    pass

    def append_ops(self, room_id: str, ops: List[Dict[str, Any]]) -> Dict[str, Any]:
        accepted: List[Dict[str, Any]] = []
        duplicates = 0
        now = time.time()

        with self._lock:
            cur = self._conn.cursor()
            for op in ops:
                op_id = str(op.get("opId") or f"{op.get('ts', 0)}@{op.get('site', 'unknown')}-{uuid.uuid4().hex[:6]}")
                site_id = str(op.get("site", "unknown"))
                op_type = str(op.get("type", "unknown"))
                ts = int(op.get("ts", 0))
                raw_json = json.dumps(op, separators=(",", ":"), sort_keys=True)
                try:
                    cur.execute(
                        """
                        INSERT INTO operations (room_id, op_id, site_id, op_type, ts, payload_json, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (room_id, op_id, site_id, op_type, ts, raw_json, now),
                    )
                    seq = cur.lastrowid
                    accepted.append({"seq": seq, "op": op})
                except sqlite3.IntegrityError:
                    duplicates += 1
            self._conn.commit()
            cur.execute("SELECT COALESCE(MAX(seq), 0) AS latest FROM operations WHERE room_id = ?", (room_id,))
            latest_seq = int(cur.fetchone()["latest"])

        if accepted:
            self._publish(room_id, "ops", accepted)

        return {
            "roomId": room_id,
            "accepted": len(accepted),
            "duplicates": duplicates,
            "latestSeq": latest_seq,
            "items": accepted,
        }

    def get_ops(self, room_id: str, since_seq: int = 0, limit: int = 2000) -> Dict[str, Any]:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(
                """
                SELECT seq, payload_json
                FROM operations
                WHERE room_id = ? AND seq > ?
                ORDER BY seq ASC
                LIMIT ?
                """,
                (room_id, since_seq, limit),
            )
            rows = cur.fetchall()
            items = [{"seq": int(r["seq"]), "op": json.loads(r["payload_json"])} for r in rows]
            cur.execute("SELECT COALESCE(MAX(seq), 0) AS latest FROM operations WHERE room_id = ?", (room_id,))
            latest_seq = int(cur.fetchone()["latest"])
        return {
            "roomId": room_id,
            "since": since_seq,
            "latestSeq": latest_seq,
            "count": len(items),
            "items": items,
        }

    def save_snapshot(
        self,
        room_id: str,
        peer_id: str,
        vector_clock: Dict[str, int],
        snapshot: Dict[str, Any],
        state_hash: str,
    ) -> Dict[str, Any]:
        now = time.time()
        vc_json = json.dumps(vector_clock, separators=(",", ":"), sort_keys=True)
        snap_json = json.dumps(snapshot, separators=(",", ":"), sort_keys=True)
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(
                """
                INSERT INTO snapshots (room_id, peer_id, vector_clock_json, snapshot_json, state_hash, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(room_id) DO UPDATE SET
                    peer_id = excluded.peer_id,
                    vector_clock_json = excluded.vector_clock_json,
                    snapshot_json = excluded.snapshot_json,
                    state_hash = excluded.state_hash,
                    updated_at = excluded.updated_at
                """,
                (room_id, peer_id, vc_json, snap_json, state_hash, now),
            )
            self._conn.commit()
        result = {
            "roomId": room_id,
            "peerId": peer_id,
            "vectorClock": vector_clock,
            "stateHash": state_hash,
            "updatedAt": now,
        }
        self._publish(room_id, "snapshot", result)
        return result

    def get_snapshot(self, room_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(
                """
                SELECT room_id, peer_id, vector_clock_json, snapshot_json, state_hash, updated_at
                FROM snapshots
                WHERE room_id = ?
                """,
                (room_id,),
            )
            row = cur.fetchone()
        if row is None:
            return None
        return {
            "roomId": row["room_id"],
            "peerId": row["peer_id"],
            "vectorClock": json.loads(row["vector_clock_json"]),
            "snapshot": json.loads(row["snapshot_json"]),
            "stateHash": row["state_hash"],
            "updatedAt": row["updated_at"],
        }

    def reset_room(self, room_id: str) -> Dict[str, Any]:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("DELETE FROM operations WHERE room_id = ?", (room_id,))
            deleted_ops = cur.rowcount
            cur.execute("DELETE FROM snapshots WHERE room_id = ?", (room_id,))
            deleted_snaps = cur.rowcount
            self._conn.commit()
        self._publish(room_id, "reset", {"roomId": room_id, "ts": time.time()})
        return {"roomId": room_id, "deletedOps": deleted_ops, "deletedSnapshots": deleted_snaps}

    def health(self) -> Dict[str, Any]:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("SELECT COUNT(*) AS cnt FROM operations")
            total_ops = int(cur.fetchone()["cnt"])
            cur.execute("SELECT COUNT(DISTINCT room_id) AS rooms FROM operations")
            op_rooms = int(cur.fetchone()["rooms"])
            cur.execute("SELECT COUNT(*) AS snaps FROM snapshots")
            total_snaps = int(cur.fetchone()["snaps"])
        return {
            "status": "ok",
            "service": "CollabCRDT Studio Relay",
            "uptimeSec": round(time.time() - self._start_time, 2),
            "totalOps": total_ops,
            "activeRooms": op_rooms,
            "snapshots": total_snaps,
        }


class CollabHTTPHandler(http.server.BaseHTTPRequestHandler):
    """HTTP handler serving static frontend assets and JSON/SSE CRDT sync APIs."""

    server_version = "CollabCRDTStudio/1.0"
    protocol_version = "HTTP/1.1"

    @property
    def store(self) -> CRDTStore:
        return self.server.store  # type: ignore[attr-defined]

    @property
    def web_root(self) -> str:
        return self.server.web_root  # type: ignore[attr-defined]

    def log_message(self, format: str, *args: Any) -> None:
        if getattr(self.server, "quiet", False):
            return
        sys.stderr.write(f"[{time.strftime('%H:%M:%S')}] {self.address_string()} - {format % args}\n")

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> Tuple[Optional[Any], Optional[str]]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None, "Invalid Content-Length header"
        if length <= 0:
            return None, "Empty request body"
        if length > 10 * 1024 * 1024:
            return None, "Payload exceeds 10MB limit"
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8")), None
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            return None, f"Invalid JSON: {exc}"

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            self._send_json(200, self.store.health())
            return

        if path.startswith("/api/rooms/"):
            self._handle_room_get(path, query)
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith("/api/rooms/"):
            self._handle_room_post(path)
            return

        self._send_json(404, {"error": "Not found"})

    def _parse_room_route(self, path: str) -> Tuple[Optional[str], Optional[str]]:
        parts = [p for p in path.split("/") if p]
        # Expected: ["api", "rooms", "<room>", "<action>"]
        if len(parts) != 4 or parts[0] != "api" or parts[1] != "rooms":
            return None, None
        room_id = urllib.parse.unquote(parts[2]).strip()
        action = parts[3]
        if not room_id or len(room_id) > 64:
            return None, None
        return room_id, action

    def _handle_room_get(self, path: str, query: Dict[str, List[str]]) -> None:
        room_id, action = self._parse_room_route(path)
        if not room_id:
            self._send_json(400, {"error": "Invalid room route"})
            return

        if action == "ops":
            try:
                since = int(query.get("since", ["0"])[0])
            except ValueError:
                since = 0
            self._send_json(200, self.store.get_ops(room_id, since_seq=max(0, since)))
            return

        if action == "snapshot":
            snap = self.store.get_snapshot(room_id)
            if snap is None:
                self._send_json(200, {"roomId": room_id, "snapshot": None})
            else:
                self._send_json(200, snap)
            return

        if action == "sse":
            self._handle_sse(room_id)
            return

        self._send_json(404, {"error": f"Unknown room endpoint: {action}"})

    def _handle_room_post(self, path: str) -> None:
        room_id, action = self._parse_room_route(path)
        if not room_id:
            self._send_json(400, {"error": "Invalid room route"})
            return

        if action == "reset":
            # Reset may have empty or JSON body
            length = int(self.headers.get("Content-Length", "0") or 0)
            if length > 0:
                self.rfile.read(length)
            self._send_json(200, self.store.reset_room(room_id))
            return

        data, err = self._read_json_body()
        if err is not None:
            self._send_json(400, {"error": err})
            return

        if action == "ops":
            if isinstance(data, dict) and "ops" in data and isinstance(data["ops"], list):
                ops = data["ops"]
            elif isinstance(data, dict) and "type" in data:
                ops = [data]
            elif isinstance(data, list):
                ops = data
            else:
                self._send_json(400, {"error": "Expected op object, list, or { ops: [...] }"})
                return
            result = self.store.append_ops(room_id, ops)
            self._send_json(200, result)
            return

        if action == "snapshot":
            if not isinstance(data, dict) or "snapshot" not in data:
                self._send_json(400, {"error": "Expected { peerId, vectorClock, snapshot, stateHash }"})
                return
            result = self.store.save_snapshot(
                room_id=room_id,
                peer_id=str(data.get("peerId", "unknown")),
                vector_clock=dict(data.get("vectorClock", {})),
                snapshot=dict(data["snapshot"]),
                state_hash=str(data.get("stateHash", "")),
            )
            self._send_json(200, result)
            return

        self._send_json(404, {"error": f"Unknown room endpoint: {action}"})

    def _handle_sse(self, room_id: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

        q = self.store.subscribe(room_id)
        try:
            hello = json.dumps({"roomId": room_id, "connectedAt": time.time()})
            self.wfile.write(f"event: connected\ndata: {hello}\n\n".encode("utf-8"))
            self.wfile.flush()

            while not getattr(self.server, "_shutting_down", False):
                try:
                    msg = q.get(timeout=5.0)
                    ev = msg["event"]
                    payload = json.dumps(msg["data"], separators=(",", ":"))
                    self.wfile.write(f"event: {ev}\ndata: {payload}\n\n".encode("utf-8"))
                    self.wfile.flush()
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.store.unsubscribe(room_id, q)

    def _serve_static(self, req_path: str) -> None:
        if req_path == "/" or req_path == "":
            rel = "index.html"
        else:
            rel = urllib.parse.unquote(req_path.lstrip("/"))

        web_real = os.path.realpath(self.web_root)
        target = os.path.realpath(os.path.join(web_real, rel))

        if not (target == web_real or target.startswith(web_real + os.sep)):
            self._send_json(403, {"error": "Forbidden"})
            return

        if os.path.isdir(target):
            target = os.path.join(target, "index.html")

        if not os.path.isfile(target):
            self._send_json(404, {"error": "File not found"})
            return

        _, ext = os.path.splitext(target.lower())
        content_type = MIME_TYPES.get(ext, "application/octet-stream")

        try:
            with open(target, "rb") as fh:
                data = fh.read()
        except OSError as exc:
            self._send_json(500, {"error": str(exc)})
            return

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)


class CollabHTTPServer(http.server.ThreadingHTTPServer):
    """Multi-threaded HTTP server holding shared SQLite store and web root."""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: Tuple[str, int],
        store: CRDTStore,
        web_root: str,
        quiet: bool = False,
    ) -> None:
        self.store = store
        self.web_root = web_root
        self.quiet = quiet
        self._shutting_down = False
        super().__init__(server_address, CollabHTTPHandler)

    def stop(self) -> None:
        self._shutting_down = True
        self.shutdown()
        self.server_close()
        self.store.close()


def create_server(
    host: str = "127.0.0.1",
    port: int = 8201,
    db_path: Optional[str] = None,
    web_root: Optional[str] = None,
    quiet: bool = False,
) -> CollabHTTPServer:
    base_dir = os.path.dirname(os.path.abspath(__file__))
    resolved_web = web_root or os.path.join(base_dir, "web")
    resolved_db = db_path or os.path.join(base_dir, "collab_crdt.db")
    store = CRDTStore(resolved_db)
    return CollabHTTPServer((host, port), store, resolved_web, quiet=quiet)


def main() -> None:
    parser = argparse.ArgumentParser(description="CollabCRDT Studio HTTP & SQLite Relay Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8201, help="Bind port (default: 8201)")
    parser.add_argument("--db", default=None, help="Path to SQLite DB file")
    parser.add_argument("--quiet", action="store_true", help="Suppress access logs")
    args = parser.parse_args()

    srv = create_server(host=args.host, port=args.port, db_path=args.db, quiet=args.quiet)
    print(f"CollabCRDT Studio listening on http://{args.host}:{args.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down CollabCRDT Studio server...")
    finally:
        srv.stop()


if __name__ == "__main__":
    main()

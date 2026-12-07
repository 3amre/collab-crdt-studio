# CollabCRDT Studio

**CollabCRDT Studio** is a local-first, offline-capable, multi-peer collaborative document editor and architecture-diagram canvas powered by a custom **Sequence CRDT (Replicated Growable Array / RGA)**, **Last-Writer-Wins Element Set (LWW-Element-Set)** with per-field LWW registers, **Vector Clocks**, a **Causal Delivery Holdback Buffer**, and collaborative **Undo/Redo**.

Built with a **strict zero-dependency stack**:
- **Backend**: Python 3 standard library (`http.server.ThreadingHTTPServer`, `sqlite3`, `json`, `threading`, `queue`, `uuid`) on `127.0.0.1:8201`.
- **Frontend**: Vanilla HTML5, CSS3, and modular ES6+ JavaScript with `IndexedDB` persistence (`localStorage` fallback).

---

## Architecture Overview

| Component | File | Responsibility |
| :--- | :--- | :--- |
| Launcher | [`run.py`](run.py) | Environment check, optional `--verify` preflight, starts HTTP/SQLite relay on `127.0.0.1:8201` |
| Relay & Snapshot Server | [`server.py`](server.py) | Serves `web/`, appends deduplicated ops to SQLite, broadcasts SSE events, stores room snapshots |
| Convergence Fuzzer | [`crdt_verifier.py`](crdt_verifier.py) | Reference Python CRDT engine + property-based fuzzer (`--self-test`) across partitioned/out-of-order peers |
| Sequence CRDT | [`web/js/crdt_text.js`](web/js/crdt_text.js) | `RGATextCRDT`, Lamport `(ts, site)` ordering, tombstones, undo/redo visibility toggles, causal GC, cursor-preserving diff |
| Canvas CRDT | [`web/js/crdt_canvas.js`](web/js/crdt_canvas.js) | `LWWCanvasCRDT` (`addSet` / `removeSet` + per-field LWW registers) and hit-testing |
| Sync & Chaos Transport | [`web/js/sync_transport.js`](web/js/sync_transport.js) | `CRDTPeerEngine`, Vector Clock holdback buffer, `LocalPersistence` (IndexedDB), `AdversarialNetworkBus`, `BackendSyncClient` |
| Studio UI | [`web/index.html`](web/index.html), [`web/css/style.css`](web/css/style.css), [`web/js/app.js`](web/js/app.js) | Split-screen 2–3 peer simulator, interactive diagram canvas, chaos presets, live CRDT & causal inspector |

---

## Quick Start

### 1. Run the Property-Based Convergence Fuzzer
```bash
python3 crdt_verifier.py --self-test
```
Runs deterministic edge-case suites plus 40 randomized split-brain/out-of-order/duplicate fuzz trials (5,700+ CRDT operations) and verifies 100% convergence including safe tombstone garbage collection.

### 2. Launch CollabCRDT Studio
```bash
python3 run.py --verify --open
```
Or simply:
```bash
python3 run.py
```
Then open **http://127.0.0.1:8201** in your browser.

---

## HTTP Relay & Snapshot API (`127.0.0.1:8201`)

- `GET /api/health` — Server uptime, operation count, active rooms, snapshot count.
- `GET /api/rooms/<room>/ops?since=<seq>` — Fetch operations after sequence `seq` for anti-entropy catch-up.
- `POST /api/rooms/<room>/ops` — Append and deduplicate (`UNIQUE(room_id, op_id)`) CRDT operations; notifies SSE listeners.
- `GET /api/rooms/<room>/snapshot` — Retrieve latest saved snapshot and vector clock.
- `POST /api/rooms/<room>/snapshot` — Persist a room snapshot and canonical state hash to SQLite.
- `GET /api/rooms/<room>/sse` — Server-Sent Events stream (`connected`, `ops`, `snapshot`, `reset`).
- `POST /api/rooms/<room>/reset` — Clear operations and snapshots for `<room>`.

---

## Key Studio Features

1. **Split-Screen 2/3-Peer Simulator**: Edit text and architecture diagrams concurrently across Peer Alpha, Peer Beta, and Peer Gamma.
2. **Adversarial Network Controls per Peer**:
   - **Online / Partitioned**: Isolate any peer to simulate split-brain offline editing, then click **Heal All & Flush**.
   - **Delay Slider (0–1500ms)**, **Out-of-Order Jitter**, and **2x Duplicate Delivery**.
3. **Live Telemetry & CRDT Inspector**:
   - **Network & Causal Log**: Watch packets enter the **Causal Holdback Buffer** and drain once causal predecessors arrive.
   - **RGA Sequence & Tombstones**: Inspect internal linked nodes, `afterId` anchors, and tombstones; trigger **Tombstone GC**.
   - **Canvas LWW-Element-Set**: Inspect `addSet`, `removeSet`, and per-field `(ts, site)` winners.
   - **Convergence Matrix**: Live canonical hash comparison across all active peers.

#!/usr/bin/env python3
"""CollabCRDT Studio — Single-command launcher.

Verifies Python 3 stdlib environment, optionally runs the CRDT convergence
self-test suite, and launches the local-first relay server on 127.0.0.1:8201.
"""

from __future__ import annotations

import argparse
import os
import sys
import webbrowser

import crdt_verifier
import server


def main() -> int:
    if sys.version_info < (3, 9):
        sys.stderr.write("Error: Python 3.9+ is required.\n")
        return 1

    parser = argparse.ArgumentParser(description="Launch CollabCRDT Studio")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8201, help="Bind port (default: 8201)")
    parser.add_argument("--db", default=None, help="SQLite database path")
    parser.add_argument("--verify", action="store_true", help="Run CRDT verifier self-test before starting")
    parser.add_argument("--open", action="store_true", help="Open CollabCRDT Studio in the default browser")
    parser.add_argument("--quiet", action="store_true", help="Suppress HTTP request logs")
    args = parser.parse_args()

    base_dir = os.path.dirname(os.path.abspath(__file__))
    web_dir = os.path.join(base_dir, "web")
    if not os.path.isdir(web_dir):
        sys.stderr.write(f"Error: Missing web directory at {web_dir}\n")
        return 1

    if args.verify:
        print("[1/2] Running CRDT property-based convergence self-test...")
        ok = crdt_verifier.run_self_test(verbose=True)
        if not ok:
            sys.stderr.write("CRDT verification failed. Aborting startup.\n")
            return 2

    url = f"http://{args.host}:{args.port}"
    print("============================================================")
    print("  CollabCRDT Studio — Local-First Collaborative Engine")
    print("============================================================")
    print(f"  Web UI       : {url}")
    print(f"  Health API   : {url}/api/health")
    print(f"  Zero Deps    : Python {sys.version.split()[0]} stdlib + SQLite + ES6")
    print("  Press Ctrl+C to stop.")
    print("============================================================")

    srv = server.create_server(host=args.host, port=args.port, db_path=args.db, quiet=args.quiet)

    if args.open:
        webbrowser.open(url)

    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping CollabCRDT Studio...")
    finally:
        srv.stop()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

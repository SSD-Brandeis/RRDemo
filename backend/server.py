#!/usr/bin/env python3
"""Local server for the demo: serves the page and runs workloads live on real
RocksDB and RangeReduce, using the binaries shipped in backend/bin/.

  python3 backend/server.py                 # then open http://localhost:8765
  python3 backend/server.py --sequential    # one engine at a time (cleaner timings)

Standard library only.
"""
import argparse
import json
import os
import platform
import sys
import threading
import time
import traceback
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rrdemo  # noqa: E402

ROOT = rrdemo.ROOT


def platform_tag():
    system = platform.system().lower()
    machine = platform.machine().lower()
    machine = {"aarch64": "arm64", "amd64": "x86_64"}.get(machine, machine)
    return f"{system}-{machine}"


def find_binaries(args):
    """Shipped binaries first, then --bin/--rr/env overrides."""
    if args.binary and args.tectonic:
        return Path(args.binary).resolve(), Path(args.tectonic).resolve()
    bin_dir = Path(args.bin or os.environ.get("RRDEMO_BIN") or rrdemo.HERE / "bin" / platform_tag())
    if args.rr:
        return rrdemo.find_tools(args.rr)
    b, t = (bin_dir / "working_version").resolve(), (bin_dir / "tectonic-cli").resolve()
    if not (b.exists() and t.exists()):
        sys.exit(f"No binaries for {platform_tag()} in {bin_dir}.\n"
                 "Use Docker (see README), or pass --rr <RangeReduce checkout> / --bin <dir>.")
    return b, t


class Job:
    def __init__(self, settings, label, sequential):
        self.sequential = sequential
        self.settings = rrdemo.normalize(settings)
        self.id = rrdemo.run_id(self.settings)
        self.label = label
        self.events = []
        self.cond = threading.Condition()
        self.finished = False
        self.result = None
        self.stop = threading.Event()
        self.started = time.time()

    def emit(self, kind, payload):
        with self.cond:
            self.events.append((kind, payload))
            self.cond.notify_all()

    def finish(self):
        with self.cond:
            self.finished = True
            self.cond.notify_all()


class State:
    job = None
    lock = threading.Lock()
    binary = tectonic = None
    sequential = False
    save = True


def run_job(job):
    try:
        run = rrdemo.record(job.settings, State.binary, State.tectonic, label=job.label,
                            sequential=job.sequential, on_event=job.emit, stop=job.stop)
        job.result = run
        saved = None
        if State.save:
            saved = rrdemo.save_run(run).name
        job.emit("done", {"id": run["id"], "saved": saved, "mode": run.get("mode")})
    except Exception as ex:
        traceback.print_exc()
        job.emit("failed", {"text": "Stopped" if job.stop.is_set() else str(ex)})
    finally:
        job.finish()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            sys.stderr.write("%s\n" % (fmt % args))

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, obj, code=200):
        body = json.dumps(obj, separators=(",", ":")).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/api/health":
            job = State.job
            return self.send_json({"ok": True, "platform": platform_tag(),
                                   "binary": State.binary.name, "busy": bool(job and not job.finished),
                                   "job": job.id if job else None, "sequential": State.sequential})
        if u.path == "/api/events":
            return self.events(q.get("id", [None])[0])
        if u.path == "/api/result":
            job = State.job
            if job and job.result and job.id == q.get("id", [None])[0]:
                return self.send_json(job.result)
            return self.send_json({"error": "no such result"}, 404)
        return super().do_GET()

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        if u.path == "/api/run":
            with State.lock:
                if State.job and not State.job.finished:
                    return self.send_json({"error": "A run is already in progress", "job": State.job.id}, 409)
                seq = body.get("sequential")
                try:
                    job = Job(body.get("settings") or {}, body.get("label"),
                              State.sequential if seq is None else bool(seq))
                except Exception as ex:
                    return self.send_json({"error": f"Bad settings: {ex}"}, 400)
                State.job = job
                threading.Thread(target=run_job, args=(job,), daemon=True).start()
            return self.send_json({"id": job.id, "sequential": job.sequential})
        if u.path == "/api/stop":
            job = State.job
            if job and not job.finished:
                job.stop.set()
            return self.send_json({"ok": True})
        return self.send_json({"error": "not found"}, 404)

    def events(self, jid):
        job = State.job
        if not job or job.id != jid:
            return self.send_json({"error": "no such run"}, 404)
        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        i = 0
        try:
            while True:
                with job.cond:
                    while i >= len(job.events) and not job.finished:
                        job.cond.wait(timeout=10)
                        if i >= len(job.events) and not job.finished:
                            break
                    batch = job.events[i:]
                    finished = job.finished
                if not batch:
                    self.wfile.write(b": keep-alive\n\n")
                for kind, payload in batch:
                    self.wfile.write(f"event: {kind}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n".encode())
                i += len(batch)
                self.wfile.flush()
                if finished and i >= len(job.events):
                    return
        except (BrokenPipeError, ConnectionResetError):
            return


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8765)))
    ap.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    ap.add_argument("--bin", help="folder with working_version and tectonic-cli")
    ap.add_argument("--binary")
    ap.add_argument("--tectonic")
    ap.add_argument("--rr", help="a RangeReduce checkout to take binaries from")
    ap.add_argument("--sequential", action="store_true",
                    default=os.environ.get("RRDEMO_SEQUENTIAL", "") not in ("", "0"),
                    help="by default, run the engines one after the other (the page can choose per run; "
                         "also RRDEMO_SEQUENTIAL=1)")
    ap.add_argument("--no-save", action="store_true", help="don't add live runs to data/runs")
    a = ap.parse_args()
    State.binary, State.tectonic = find_binaries(a)
    State.sequential, State.save = a.sequential, not a.no_save
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    print(f"RangeReduce demo: http://localhost:{a.port}  (binaries: {State.binary.parent})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

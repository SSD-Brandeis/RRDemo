#!/usr/bin/env python3
"""Run a workload on real RocksDB and on RangeReduce (or another design from the paper), the way the
demo's live runs do, and print a short summary. `server.py` uses the same functions for live runs.

  python3 backend/rrdemo.py run --preset paper
  python3 backend/rrdemo.py run --size-mb 64 --rq 300 --sel 0.1 -T 4
  python3 backend/rrdemo.py run --size-mb 64 --rq 300 --compare fsmos
  python3 backend/rrdemo.py run --spec my.spec.json

Nothing is kept: the workload, both databases and the traces live in a temporary folder
that is deleted when the run ends. Pass --out FILE to write the run's JSON yourself.

Needs only the Python standard library, the patched `working_version`
(see backend/README.md) and `tectonic-cli`.
"""
import argparse
import bisect
import datetime
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
WORK = Path(os.environ.get("RRDEMO_WORK", HERE / "work"))   # temporary run folders go here
MB = 1 << 20

# RocksDB and the designs it can be compared with, all on the same binary (the RangeReduce fork of
# RocksDB 8.5), with the flags the paper's experiment scripts use (RangeReduce scripts/run/*.sh).
# --lb is the lower bound on the ratio between adjacent levels, the RangeReduceRatio ρ: 1/T by default.
# Settings keep ρ as a multiple of 1/T (lsm["rho"] = 1 means 1/T), so --lb = rho / T. --epl is the
# entries a level must hold of a range (default B*P/2, half a file; 0 = any).
NAMES = {"rocksdb": "RocksDB", "blind": "Merge-on-Scan", "fsmos": "File-Size-Aware MoS",
         "bounded": "Bounded-Merge", "rangereduce": "RangeReduce"}
COMPARE = tuple(k for k in NAMES if k != "rocksdb")


def design_flags(engine, lsm):
    lb = f"{lsm['rho'] / lsm['T']:.6f}"
    return {
        "rocksdb":     [],
        "blind":       ["--rq", "1", "--lb", "0", "--re", "0", "--epl", "0"],
        "fsmos":       ["--rq", "1", "--lb", "0", "--re", "0"],
        "bounded":     ["--rq", "1", "--lb", lb, "--re", "0"],
        "rangereduce": ["--rq", "1", "--lb", lb, "--re", "1" if lsm["renaming"] else "0"],
    }[engine]


def engines_of(settings):
    """RocksDB, then the design it is compared with."""
    return ("rocksdb", normalize(settings)["compare"])

# Workload settings the page offers. `size_mb` is unique data; entries =
# size_mb * MB / entry_size. `upd` is updates per key, `dele` the share of those
# writes that are deletes, `sel` the fraction of keys a range query covers.
PRESETS = {
    "paper":   dict(size_mb=512, skew="uniform", upd=1,   dele=0,    rq=4000, sel=0.1),
    "overlap": dict(size_mb=512, skew="hot",     upd=1,   dele=0,    rq=4000, sel=0.05),
    "updates": dict(size_mb=512, skew="uniform", upd=3,   dele=0,    rq=2000, sel=0.1),
    "deletes": dict(size_mb=512, skew="uniform", upd=1,   dele=0.35, rq=4000, sel=0.1),
    "long":    dict(size_mb=512, skew="uniform", upd=1,   dele=0,    rq=1000, sel=0.3),
    "ycsbe":   dict(size_mb=512, skew="uniform", upd=0.1, dele=0,    rq=8000, sel=0.002),
}
DEFAULT_LSM = dict(T=6, rho=1.0, renaming=True, entry_size=128, key_frac=0.125,
                   entries_per_page=32, pages_per_file=1024)


# ----------------------------------------------------------------- settings

def normalize(settings):
    """Fill defaults. settings = {"workload": {...} or {"spec": {...}}, "lsm": {...}, "compare": design}."""
    s = json.loads(json.dumps(settings))
    s.setdefault("workload", {})
    lsm = dict(DEFAULT_LSM)
    lsm.update(s.get("lsm") or {})
    s["lsm"] = lsm
    w = s["workload"]
    if "spec" not in w:
        base = dict(PRESETS["paper"])
        base.update(w)
        s["workload"] = base
    s.setdefault("samples", 150)
    s.setdefault("compare", "rangereduce")
    if s["compare"] not in COMPARE:
        raise ValueError(f"compare must be one of {', '.join(COMPARE)}")
    return s


def run_key(settings):
    """Settings that decide a run's results, used to match recorded runs."""
    s = normalize(settings)
    w = s["workload"]
    lsm = {k: s["lsm"][k] for k in ("T", "rho", "renaming", "entry_size", "key_frac",
                                     "entries_per_page", "pages_per_file")}
    if "spec" in w:
        return {"spec_sha": hashlib.sha1(json.dumps(w["spec"], sort_keys=True).encode()).hexdigest()[:12], "lsm": lsm, "compare": s["compare"]}
    keys = ("size_mb", "entries", "skew", "upd", "dele", "rq", "sel")
    return {"workload": {k: w[k] for k in keys if k in w}, "lsm": lsm, "compare": s["compare"]}


def run_id(settings):
    return hashlib.sha1(json.dumps(run_key(settings), sort_keys=True).encode()).hexdigest()[:10]


def entries_of(w, lsm):
    return int(w.get("entries") or w["size_mb"] * MB // lsm["entry_size"])


def build_spec(settings):
    """A tectonic spec: load the keys, then interleave updates, deletes and range
    queries (the same shape as RangeReduce's scripts/generate_specs.py)."""
    s = normalize(settings)
    w, lsm = s["workload"], s["lsm"]
    if "spec" in w:
        return w["spec"]
    n = entries_of(w, lsm)
    key_len = max(4, round(lsm["entry_size"] * lsm["key_frac"]))
    val_len = max(1, lsm["entry_size"] - key_len)
    writes = round(w["upd"] * n)
    deletes = round(writes * w["dele"])
    updates = writes - deletes
    load = {"inserts": {"op_count": float(n), "key": {"uniform": {"len": key_len}},
                        "val": {"uniform": {"len": val_len}}}}
    mixed = {}
    if updates:
        mixed["updates"] = {"op_count": float(updates), "val": {"uniform": {"len": val_len}},
                            "selection": {"uniform": {"min": 0, "max": 1}}}
    if deletes:
        mixed["point_deletes"] = {"op_count": float(deletes),
                                  "selection": {"uniform": {"min": 0, "max": 1}}}
    if w["rq"]:
        rq = {"op_count": float(w["rq"]), "selectivity": float(w["sel"]), "range_format": "StartEnd"}
        if w["skew"] == "hot":   # about 80% of range queries start in the middle 15% of the keys
            rq["selection"] = {"normal": {"mean": 0.5, "std_dev": 0.06}}
        mixed["range_queries"] = rq
    groups = [load] + ([mixed] if mixed else [])
    return {"sections": [{"groups": groups}]}


# ----------------------------------------------------------------- tools

def find_tools(rr_dir=None, binary=None, tectonic=None):
    rr = Path(os.path.expanduser(rr_dir)) if rr_dir else None
    b = Path(os.path.expanduser(binary)) if binary else (rr / "bin" / "working_version" if rr else None)
    t = Path(os.path.expanduser(tectonic)) if tectonic else (rr / "bin" / "tectonic-cli" if rr else None)
    if t and not t.exists() and shutil.which("tectonic-cli"):
        t = Path(shutil.which("tectonic-cli"))
    for name, p in (("working_version", b), ("tectonic-cli", t)):
        if not p or not p.exists():
            raise SystemExit(f"Can't find {name}. Pass --rr <RangeReduce checkout> or --{'binary' if name == 'working_version' else 'tectonic'} <path>.")
    return b.resolve(), t.resolve()


def generate_workload(spec, workdir, tectonic):
    workdir.mkdir(parents=True, exist_ok=True)
    (workdir / "workload.specs.json").write_text(json.dumps(spec, indent=2))
    subprocess.run([str(tectonic), "generate", "-w", "workload.specs.json", "-o", "workload.txt"],
                   cwd=workdir, check=True, stdout=subprocess.DEVNULL)
    return workdir / "workload.txt"


class KeyMap:
    """Maps a key to its position (0..1) among the inserted keys, using a sorted
    sample of up to ~250k of them."""

    def __init__(self):
        self.sample, self.stride, self.seen = [], 1, 0
        self.sorted = None

    def add(self, key):
        self.seen += 1
        if self.seen % self.stride == 0:
            self.sample.append(key)
            if len(self.sample) >= 500_000:
                self.sample = self.sample[::2]
                self.stride *= 2

    def done(self):
        self.sorted = sorted(self.sample)
        self.sample = None

    def pos(self, key):
        if not self.sorted:
            return 0.0
        return round(bisect.bisect_left(self.sorted, key) / len(self.sorted), 5)


def scan_workload(path, every_of_total):
    """One pass over workload.txt: counts, range-query ranges, live-key counts at
    each sample point, and a key sample for positions."""
    km = KeyMap()
    counts = {c: 0 for c in "IUDQSR"}
    rqs = []                    # (op index after this op, start, end)
    entry_bytes = 0
    total = 0
    with open(path, "rb") as f:
        for line in f:
            if len(line) > 1:
                total += 1
    every = every_of_total(total)
    live_at = {0: 0}
    first_non_insert = None
    with open(path, "rb") as f:
        op = 0
        for line in f:
            parts = line.split()
            if not parts:
                continue
            c = chr(parts[0][0])
            op += 1
            if c in counts:
                counts[c] += 1
            if c == "I":
                km.add(parts[1])
                entry_bytes += len(parts[1]) + (len(parts[2]) if len(parts) > 2 else 0)
            elif first_non_insert is None:
                first_non_insert = op - 1
            if c == "S":
                rqs.append((op, parts[1], parts[2]))
            if op % every == 0 or op == total:
                live_at[op] = counts["I"] - counts["D"]
    km.done()
    mean_entry = entry_bytes / counts["I"] if counts["I"] else 0
    return dict(total=total, counts=counts, rqs=rqs, live_at=live_at, keymap=km,
                entry_bytes=mean_entry, load_ops=first_non_insert if first_non_insert is not None else total)


def engine_args(engine, settings, counts):
    s = normalize(settings)
    lsm = s["lsm"]
    args = ["-I", str(counts["I"]), "-U", str(counts["U"]), "-S", str(counts["S"]),
            "-E", str(lsm["entry_size"]), "-B", str(lsm["entries_per_page"]),
            "-P", str(lsm["pages_per_file"]), "-T", str(lsm["T"]), "--cc", "0"]
    w = s["workload"]
    if "sel" in w:
        args += ["-Y", str(w["sel"])]
    return args + design_flags(engine, lsm)


def run_engine(engine, binary, workdir, settings, counts, on_line=None, stop=None):
    """Runs working_version on workdir/workload.txt; returns the trace path.
    on_line(engine, dict) is called for every trace line as it is written."""
    edir = workdir / engine
    if edir.exists():
        shutil.rmtree(edir)
    edir.mkdir(parents=True)
    try:
        os.symlink(workdir / "workload.txt", edir / "workload.txt")
    except OSError:
        shutil.copyfile(workdir / "workload.txt", edir / "workload.txt")
    trace = edir / "trace.jsonl"
    env = dict(os.environ, RR_TRACE=str(trace), RR_TRACE_SAMPLES=str(normalize(settings)["samples"]))
    log = open(edir / "stdout.log", "w")
    proc = subprocess.Popen([str(binary)] + engine_args(engine, settings, counts), cwd=edir, env=env,
                            stdout=log, stderr=subprocess.STDOUT)
    pos = 0
    buf = b""
    while True:
        done = proc.poll() is not None
        if stop is not None and stop.is_set() and not done:
            proc.terminate()
        if on_line and trace.exists():
            with open(trace, "rb") as f:
                f.seek(pos)
                chunk = f.read()
                pos += len(chunk)
            buf += chunk
            *lines, buf = buf.split(b"\n")
            for ln in lines:
                if ln.strip():
                    on_line(engine, json.loads(ln))
        if done:
            break
        time.sleep(0.2)
    log.close()
    if proc.returncode != 0:
        tail = (edir / "stdout.log").read_text(errors="replace").strip().splitlines()[-12:]
        raise RuntimeError(f"{engine} exited with {proc.returncode}" + (":\n" + "\n".join(tail) if tail else ""))
    shutil.rmtree(edir / "db", ignore_errors=True)
    (edir / "workload.txt").unlink(missing_ok=True)
    return trace


# ----------------------------------------------------------------- summarize

def debt_entries(levels):
    """Compaction debt as the paper measures it: entries in every level above the
    deepest non-empty one, i.e. data that compactions still have to push down."""
    nonempty = [lvl for lvl, files in levels if files]
    if len(nonempty) < 2:
        return 0
    deepest = max(nonempty)
    return sum(f[4] for lvl, files in levels if lvl != deepest for f in files)


def file_rows(levels, km):
    out = []
    for lvl, files in levels:
        rows = []
        for num, lo, hi, size, n, dels in files:
            rows.append([num, km.pos(bytes.fromhex(lo)), km.pos(bytes.fromhex(hi)), size, n, dels])
        out.append([lvl, rows])
    return out


class Summary:
    """Builds one engine's part of the page JSON, line by line (live) or from a file."""

    def __init__(self, scan, entry_size):
        self.scan, self.E = scan, entry_size or scan["entry_bytes"] or 128
        self.s = {k: [] for k in ("op", "t", "debt", "pending", "sst", "live", "sa", "cr", "cw", "fw", "rrw", "files")}
        self.ops = []             # per sample: {"U": [count, ns], ...}
        self.rq = {k: [] for k in ("read", "ret", "us", "rr", "rrw")}
        self.trees, self.rrfiles = [], {}
        self.end = self.settled = None

    def _point(self, d):
        live = self._live(d["op"])
        sst = d["prop"]["total_sst"]
        files = sum(len(f) for _, f in d["levels"])
        # debt: entries above the last level x entry size (the paper's definition);
        # pending: RocksDB's own estimate, which is 0 whenever no level is over its target.
        return dict(op=d["op"], t=d["t_ms"], debt=round(debt_entries(d["levels"]) * self.E),
                    pending=d["prop"]["pending_compaction"], sst=sst, live=live,
                    sa=round(sst / (live * self.E), 4) if live else 0, cr=d["tick"]["compact_read"],
                    cw=d["tick"]["compact_write"], fw=d["tick"]["flush_write"], rrw=d["tick"]["rr_write"],
                    files=files)

    def _live(self, op):
        la = self.scan["live_at"]
        if op in la:
            return la[op]
        best = max((k for k in la if k <= op), default=0)
        return la[best]

    def add(self, d):
        t = d["type"]
        if t == "rq":
            self.rq["read"].append(d["read"]); self.rq["ret"].append(d["ret"])
            self.rq["us"].append(round(d["ns"] / 1000)); self.rq["rr"].append(d["rr"]); self.rq["rrw"].append(d["rrw"])
            for n in d["new"]:
                self.rrfiles[n] = len(self.rq["read"]) - 1
            return None
        if t not in ("sample", "end", "settled"):
            return None
        p = self._point(d)
        tree = {"op": d["op"], "levels": file_rows(d["levels"], self.scan["keymap"])}
        if t == "sample":
            for k, v in p.items():
                self.s[k].append(v)
            self.ops.append(d["ops"])
            self.trees.append(tree)
        else:
            rec = dict(p, ops=d["ops"], tree=tree)
            if t == "end":
                self.end = rec
            else:
                self.settled = rec
        return p, tree

    def result(self, max_trees=120):
        trees = self.trees
        if len(trees) > max_trees:
            step = len(trees) / max_trees
            trees = [trees[int(i * step)] for i in range(max_trees)]
        return {"samples": self.s, "ops": self.ops, "rq": self.rq, "trees": trees,
                "rrfiles": self.rrfiles, "end": self.end, "settled": self.settled}


def every_for(samples):
    return lambda total: max(1, total // samples)


def assemble(settings, scan, summaries, label=None, extra=None):
    s = normalize(settings)
    km = scan["keymap"]
    rq_x = [[op, km.pos(a), km.pos(b)] for op, a, b in scan["rqs"]]
    out = {
        "id": run_id(s), "label": label or describe(s), "key": run_key(s), "settings": s,
        "created": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "machine": {"os": f"{platform.system()} {platform.release()}", "cpu": platform.machine(),
                    "python": platform.python_version()},
        "entry_bytes": round(scan["entry_bytes"], 1), "total_ops": scan["total"],
        "load_ops": scan["load_ops"], "counts": scan["counts"], "rqs": rq_x,
        "kinds": list(engines_of(s)), "engines": {e: summaries[e].result() for e in summaries},
    }
    if extra:
        out.update(extra)
    return out


def describe(s):
    w, lsm = s["workload"], s["lsm"]
    if "spec" in w:
        return "Custom tectonic spec"
    n = entries_of(w, lsm)
    mb = n * lsm["entry_size"] / MB
    size = f"{mb / 1024:g} GB" if mb >= 1024 else f"{mb:g} MB"
    rho = f", ρ={lsm['rho']:g}/T" if s["compare"] in ("bounded", "rangereduce") else ""
    return (f"{size}, {w['upd']:g} update/key{', %d%% deletes' % round(w['dele'] * 100) if w['dele'] else ''}, "
            f"{w['rq']:,} RQs over {w['sel'] * 100:g}%{' (skewed)' if w['skew'] == 'hot' else ''}, T={lsm['T']}{rho}")


def summary_rows(run):
    E = run.get("entry_bytes") or 128
    mb = lambda b: f"{b / MB:,.1f} MB"
    rq = lambda e: e["rq"]
    return [
        ("Range queries that merged", lambda e: f"{sum(rq(e)['rr'])} of {len(rq(e)['rr'])}"),
        ("Stale data read by range queries", lambda e: mb((sum(rq(e)["read"]) - sum(rq(e)["ret"])) * E)),
        ("Range query latency, mean", lambda e: f"{sum(rq(e)['us']) / max(1, len(rq(e)['us'])) / 1000:.1f} ms"),
        ("Data written by compactions", lambda e: mb(e["end"]["cw"])),
        ("Data written back by range queries", lambda e: mb(e["end"]["rrw"])),
        ("Compaction debt", lambda e: mb(e["end"]["debt"])),
        ("Space amplification", lambda e: f"{e['end']['sa']:.3f}"),
        ("Time", lambda e: f"{e['end']['t'] / 1000:.0f} s"),
    ]


# ----------------------------------------------------------------- record

def record(settings, binary, tectonic, label=None, on_event=None, stop=None):
    """Generate the workload, run RocksDB and the compared design at the same time, return the page JSON. Everything on disk
    (workload, databases, traces) is deleted before this returns, whatever happens.
    on_event(kind, payload) gets progress for live runs."""
    WORK.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix="rrdemo-", dir=WORK))
    try:
        return _record(settings, binary, tectonic, label, on_event, stop, workdir)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def _record(settings, binary, tectonic, label, on_event, stop, workdir):
    s = normalize(settings)
    emit = on_event or (lambda kind, payload: None)
    emit("status", {"phase": "generating", "text": "Generating the workload with tectonic"})
    spec = build_spec(s)
    generate_workload(spec, workdir, tectonic)
    scan = scan_workload(workdir / "workload.txt", every_for(s["samples"]))
    emit("workload", {"total": scan["total"], "load": scan["load_ops"], "counts": scan["counts"],
                      "rqs": [[op, scan["keymap"].pos(a), scan["keymap"].pos(b)] for op, a, b in scan["rqs"]],
                      "entry_bytes": scan["entry_bytes"]})
    engines = engines_of(s)
    summaries = {e: Summary(scan, scan["entry_bytes"]) for e in engines}

    def on_line(engine, d):
        r = summaries[engine].add(d)
        if d["type"] == "rq":
            emit("rq", {"engine": engine, "i": len(summaries[engine].rq["read"]) - 1, "op": d["op"], "read": d["read"],
                        "ret": d["ret"], "us": round(d["ns"] / 1000), "rr": d["rr"], "rrw": d["rrw"], "new": d["new"]})
        elif r:
            p, tree = r
            emit("sample", {"engine": engine, "type": d["type"], "point": p, "ops": d["ops"], "tree": tree})

    errors = []

    finished = []

    def go(engine):
        try:
            run_engine(engine, binary, workdir, s, scan["counts"], on_line=on_line, stop=stop)
            finished.append(engine)
            others = [NAMES[e] for e in engines if e not in finished]
            emit("status", {"phase": "finished", "engine": engine,
                            "text": f"{NAMES[engine]} finished" + (f"; {others[0]} still running" if others else "")})
        except Exception as ex:  # reported to the caller
            errors.append(f"{engine}: {ex}")

    # Both engines run at the same time, on the same workload.
    emit("status", {"phase": "running", "text": f"Running RocksDB and {NAMES[engines[1]]}"})
    threads = [threading.Thread(target=go, args=(e,)) for e in engines]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if errors:
        raise RuntimeError("; ".join(errors))
    return assemble(s, scan, summaries, label=label)


def settings_from_args(a):
    if a.spec:
        w = {"spec": json.loads(Path(a.spec).read_text())}
    else:
        w = dict(PRESETS[a.preset])
        for k in ("size_mb", "entries", "skew", "upd", "dele", "rq", "sel"):
            v = getattr(a, k, None)
            if v is not None:
                w[k] = v
    lsm = {k: getattr(a, k) for k in ("T", "rho", "entry_size", "entries_per_page", "pages_per_file") if getattr(a, k) is not None}
    if a.no_renaming:
        lsm["renaming"] = False
    return {"workload": w, "lsm": lsm, "compare": a.compare, "samples": a.samples}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--rr", help="RangeReduce checkout (uses its bin/working_version and bin/tectonic-cli)")
        p.add_argument("--binary", help="path to the patched working_version")
        p.add_argument("--tectonic", help="path to tectonic-cli")

    r = sub.add_parser("run", aliases=["record"], help="run one workload on RocksDB and a design it is compared with")
    common(r)
    r.add_argument("--preset", default="paper", choices=sorted(PRESETS))
    r.add_argument("--spec", help="tectonic spec file to use instead of a preset")
    r.add_argument("--label")
    r.add_argument("--size-mb", dest="size_mb", type=float)
    r.add_argument("--entries", type=int, help="number of unique keys (overrides --size-mb)")
    r.add_argument("--skew", choices=["uniform", "hot"])
    r.add_argument("--upd", type=float, help="updates per key")
    r.add_argument("--dele", type=float, help="share of post-load writes that are deletes")
    r.add_argument("--rq", type=int, help="number of range queries")
    r.add_argument("--sel", type=float, help="fraction of keys each range query covers")
    r.add_argument("-T", type=int)
    r.add_argument("--rho", type=float, help="RangeReduceRatio as a multiple of 1/T (1 = 1/T)")
    r.add_argument("--entry-size", dest="entry_size", type=int)
    r.add_argument("--entries-per-page", dest="entries_per_page", type=int)
    r.add_argument("--pages-per-file", dest="pages_per_file", type=int)
    r.add_argument("--compare", default="rangereduce", choices=COMPARE,
                   help="the design to run next to RocksDB (default rangereduce)")
    r.add_argument("--no-renaming", action="store_true")
    r.add_argument("--samples", type=int, default=150)
    r.add_argument("--out", help="also write the run's JSON to this file")
    r.add_argument("--no-save", action="store_true", help=argparse.SUPPRESS)   # old flag; nothing is saved anyway

    a = ap.parse_args()
    binary, tectonic = find_tools(a.rr, a.binary, a.tectonic)
    log = lambda kind, p: print(p.get("text"), flush=True) if kind == "status" else None
    run = record(settings_from_args(a), binary, tectonic, label=a.label, on_event=log)
    if a.out:
        Path(a.out).write_text(json.dumps(run, separators=(",", ":")))
    engines = run["kinds"]
    print(f"{'':34}" + "".join(f"{NAMES[e]:>22}" for e in engines))
    for name, fn in summary_rows(run):
        print(f"{name:34}" + "".join(f"{fn(run['engines'][e]):>22}" for e in engines))


if __name__ == "__main__":
    main()

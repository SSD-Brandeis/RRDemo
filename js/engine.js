/* RangeReduce Live — LSM simulation engine.
 * Pure JS, no DOM. Runs in the page, in a Web Worker, and in Node (tests).
 *
 * Model (see docs/ASSUMPTIONS.md for the full list):
 *  - Leveled LSM-tree, levels 1..L on disk, each level one sorted run of
 *    non-overlapping files. Level i capacity = buffer * T^i.
 *  - One simulated entry stands for `kvPerEntry` real key-value pairs
 *    (default 512 x 128 B = 64 KB), so a 64-entry buffer = 4 MB, as in the paper.
 *  - Every version of every key is tracked, so stale versions and tombstones
 *    are exact, not estimated.
 *  - Engines: rocksdb, succinct, blind, fsmos, bounded, rangereduce.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RRSim = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------------ utils
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function lowerBound(arr, n, x) { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; } return lo; }
  function upperBound(arr, n, x) { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= x) lo = m + 1; else hi = m; } return lo; }

  const SEQMAX = 16777215;          // 2^24 - 1
  const SH = 33554432;              // 2^25

  // A run is {k:Int32Array, s:Int32Array, t:Uint8Array, g:Uint8Array|null, n}
  function emptyRun() { return { k: new Int32Array(0), s: new Int32Array(0), t: new Uint8Array(0), g: null, n: 0 }; }
  function sliceRun(f, lo, hi) {
    return { k: f.k.subarray(lo, hi), s: f.s.subarray(lo, hi), t: f.t.subarray(lo, hi), g: f.g ? f.g.subarray(lo, hi) : null, n: Math.max(0, hi - lo) };
  }
  function concatRuns(runs) {
    let n = 0; for (const r of runs) if (r) n += liveCount(r);
    const k = new Int32Array(n), s = new Int32Array(n), t = new Uint8Array(n); let p = 0;
    for (const r of runs) {
      if (!r) continue;
      for (let i = 0; i < r.n; i++) { if (r.g && r.g[i]) continue; k[p] = r.k[i]; s[p] = r.s[i]; t[p] = r.t[i]; p++; }
    }
    return { k, s, t, g: null, n };
  }
  function liveCount(r) { if (!r.g) return r.n; let c = 0; for (let i = 0; i < r.n; i++) if (!r.g[i]) c++; return c; }

  /** Merge runs: newest version per key wins; ghosts skipped; tombstones optionally dropped. */
  function mergeRuns(runs, dropTomb) {
    let total = 0; for (const r of runs) total += r.n;
    const buf = new Float64Array(total); let p = 0;
    for (const r of runs) {
      const rk = r.k, rs = r.s, rt = r.t, rg = r.g;
      for (let i = 0; i < r.n; i++) {
        if (rg && rg[i]) continue;
        buf[p++] = rk[i] * SH + (SEQMAX - rs[i]) * 2 + rt[i];
      }
    }
    const arr = buf.subarray(0, p); arr.sort();
    const k = new Int32Array(p), s = new Int32Array(p), t = new Uint8Array(p);
    let q = 0, prev = -1, stale = 0, tombDropped = 0;
    for (let i = 0; i < p; i++) {
      const c = arr[i]; const key = Math.floor(c / SH);
      if (key === prev) { stale++; continue; }
      prev = key;
      const rem = c - key * SH; const tb = rem % 2; const seq = SEQMAX - (rem - tb) / 2;
      if (tb && dropTomb) { tombDropped++; continue; }
      k[q] = key; s[q] = seq; t[q] = tb; q++;
    }
    return { k: k.subarray(0, q), s: s.subarray(0, q), t: t.subarray(0, q), g: null, n: q, inputs: p, stale, tombDropped };
  }

  // ----------------------------------------------------------------- config
  const DEFAULT_CFG = {
    keySpace: 8192,        // simulated key groups
    T: 6,                  // size ratio
    bufEntries: 64,        // memtable capacity, in sim entries (64 x 64 KB = 4 MB)
    fileEntries: 64,       // target file size, in sim entries
    kvPerEntry: 512,       // real KV pairs per sim entry
    kvBytes: 128,          // bytes per KV pair (16 B key + 112 B value)
    rho: null,             // RangeReduceRatio; null means 1/T
    levelRenaming: true,   // RangeReduce only
    sloEnabled: false,     // RangeReduce only
    sloMs: 40,
    readMBps: 2000,
    writeMBps: 1000,
    seekMs: 0.08,          // per file touched by a query
    mergeNsPerKV: 12,      // CPU cost of the k-way merge per KV pair
    rqWriteOnPath: 1.0,    // fraction of RQ-driven compaction I/O charged to the query
    succinctSaturation: 0.8, // SuccinctKV compacts on scans only in levels at least this full
    succinctMetaFrac: 0.03,  // SuccinctKV per-file metadata block, as a fraction of a file
    bloomFpr: 0.01,
    pageBytes: 4096,
    teEstimate: 'metadata', // 'metadata' (as in the RocksDB fork: full / half / quarter file) or 'exact'
    trackRepeats: false,    // count how often each stale version is re-read by range queries
  };

  const KINDS = {
    rocksdb:     { label: 'RocksDB', short: 'RocksDB', rq: 'none', blurb: 'Leveled LSM baseline: compacts only when a level is full.' },
    succinct:    { label: 'SuccinctKV', short: 'SuccinctKV', rq: 'succinct', blurb: 'Scan-based compaction on saturated levels; partial files kept with valid-range metadata.' },
    blind:       { label: 'Merge-on-Scan', short: 'Merge-on-Scan', rq: 'blind', blurb: 'Writes every RQ-qualifying entry into the deepest level the query touched.' },
    fsmos:       { label: 'File-Size-Aware Merge-on-Scan', short: 'File-Size-Aware MoS', rq: 'fsmos', blurb: 'Skips levels with less than half a file in range; one remainder file per run.' },
    bounded:     { label: 'Bounded-Merge', short: 'Bounded-Merge', rq: 'bounded', blurb: 'Algorithm 1: merges levels i..j only if every ratio Te[k]/Te[k+1] is at least ρ.' },
    rangereduce: { label: 'RangeReduce', short: 'RangeReduce', /* the page renames this to the demo name */ rq: 'bounded', renaming: true, slo: true, blurb: 'Bounded-Merge plus Level-Renaming, with an optional latency SLO guard.' },
  };

  function zeroStats() {
    return {
      userWrites: 0, flushes: 0, compactions: 0, trivialMoves: 0, renames: 0,
      rqCompactions: 0, sloSkips: 0, rq: 0, pq: 0,
      wFlush: 0, wComp: 0, wRQ: 0,         // entries written
      rComp: 0, rRQ: 0, rRQComp: 0,         // entries read
      rPointBytes: 0,
      rqMsSum: 0, pqMsSum: 0, rqResults: 0, rqSeeks: 0, rqWaste: 0, rqRead: 0,
      rqLat: [], rqBytes: [],
    };
  }

  let ENGINE_SEQ = 0;

  // ----------------------------------------------------------------- engine
  class Engine {
    constructor(kind, cfg) {
      if (!KINDS[kind]) throw new Error('unknown engine kind ' + kind);
      this.kind = kind; this.spec = KINDS[kind];
      this.cfg = Object.assign({}, DEFAULT_CFG, cfg || {});
      if (this.cfg.rho == null) this.cfg.rho = 1 / this.cfg.T;
      this.E = this.cfg.kvPerEntry * this.cfg.kvBytes;      // bytes per sim entry
      this.levels = [{ files: [], size: 0 }];
      this.buf = new Map();
      this.seq = 0; this.op = 0;
      const K = this.cfg.keySpace;
      this.latest = new Int32Array(K).fill(-1);
      this.dead = new Uint8Array(K);
      this.live = 0;
      this.st = zeroStats();
      this.events = []; this.emit = false;
      this.nextId = 1; this.uid = ++ENGINE_SEQ;
      this.renaming = !!this.spec.renaming && this.cfg.levelRenaming;
      this.sloOn = !!this.spec.slo && this.cfg.sloEnabled;
    }

    // --- geometry
    cap(i) { return this.cfg.bufEntries * Math.pow(this.cfg.T, i + 1); }
    recompute(i) { let s = 0; for (const f of this.levels[i].files) s += f.n; this.levels[i].size = s; }
    ovIdx(i, a, b) {
      const fs = this.levels[i] ? this.levels[i].files : [];
      let lo = 0, hi = fs.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (fs[m].max < a) lo = m + 1; else hi = m; }
      let lo2 = lo, hi2 = fs.length;
      while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (fs[m].min <= b) lo2 = m + 1; else hi2 = m; }
      return [lo, lo2];
    }
    deeperOverlap(i, a, b) {
      for (let j = i + 1; j < this.levels.length; j++) { const [lo, hi] = this.ovIdx(j, a, b); if (hi > lo) return true; }
      return false;
    }
    mkFile(run, tag) {
      const n = run.n;
      return { id: this.nextId++, k: Int32Array.from(run.k.subarray(0, n)), s: Int32Array.from(run.s.subarray(0, n)), t: Uint8Array.from(run.t.subarray(0, n)), g: null, n, min: run.k[0], max: run.k[n - 1], born: this.op, tag: tag || 'c' };
    }
    chunk(run, mode, tag) {
      const fe = this.cfg.fileEntries, out = [];
      if (!run || run.n === 0) return out;
      if (mode === 'even') {
        const parts = Math.max(1, Math.ceil(run.n / fe)); const sz = run.n / parts;
        for (let p = 0; p < parts; p++) { const lo = Math.round(p * sz), hi = Math.round((p + 1) * sz); if (hi > lo) out.push(this.mkFile(sliceRun(run, lo, hi), tag)); }
      } else {
        for (let lo = 0; lo < run.n; lo += fe) out.push(this.mkFile(sliceRun(run, lo, Math.min(run.n, lo + fe)), tag));
      }
      return out;
    }
    replace(i, lo, hi, files) {
      const lv = this.levels[i]; const removed = lv.files.slice(lo, hi);
      lv.files.splice(lo, hi - lo, ...files); this.recompute(i);
      return removed;
    }
    pushEvent(e) { if (this.emit) { this.events.push(e); if (this.events.length > 400) this.events.splice(0, this.events.length - 400); } }

    // --- writes
    put(k) { this.write(k, 0); }
    del(k) { this.write(k, 1); }
    write(k, del) {
      this.seq++; this.op++;
      const wasLive = this.latest[k] >= 0 && !this.dead[k];
      this.latest[k] = this.seq; this.dead[k] = del;
      if (del) { if (wasLive) this.live--; } else if (!wasLive) this.live++;
      this.buf.set(k, this.seq * 2 + del);
      this.st.userWrites++;
      if (this.buf.size >= this.cfg.bufEntries) this.flush();
    }
    bufferRun(a, b) {
      const keys = [];
      for (const key of this.buf.keys()) if (key >= a && key <= b) keys.push(key);
      keys.sort((x, y) => x - y);
      const n = keys.length, r = { k: new Int32Array(n), s: new Int32Array(n), t: new Uint8Array(n), g: null, n };
      for (let i = 0; i < n; i++) { const v = this.buf.get(keys[i]); r.k[i] = keys[i]; r.s[i] = v >> 1; r.t[i] = v & 1; }
      return r;
    }
    flush() {
      if (this.buf.size === 0) return;
      const run = this.bufferRun(-Infinity, Infinity); this.buf.clear();
      const [lo, hi] = this.ovIdx(0, run.k[0], run.k[run.n - 1]);
      const ov = this.levels[0].files.slice(lo, hi);
      let rd = 0; for (const f of ov) rd += f.n;
      const mn = Math.min(run.k[0], ov.length ? ov[0].min : Infinity), mx = Math.max(run.k[run.n - 1], ov.length ? ov[ov.length - 1].max : -Infinity);
      const merged = mergeRuns([run, ...ov], !this.deeperOverlap(0, mn, mx));
      const out = this.chunk(merged, 'fixed', 'f');
      this.replace(0, lo, hi, out);
      this.st.flushes++; this.st.wFlush += merged.n; this.st.rComp += rd;
      this.pushEvent({ t: 'flush', add: out.map(f => f.id), del: ov.map(f => f.id) });
      this.maybeCompact();
    }

    // --- background compaction (leveled, partial, min-overlap-ratio file pick)
    maybeCompact() {
      for (let guard = 0; guard < 100000; guard++) {
        let did = false;
        for (let i = 0; i < this.levels.length; i++) {
          if (this.levels[i].size > this.cap(i)) {
            if (i === this.levels.length - 1) {
              if (this.renaming) { this.rename(); did = true; break; }
              this.levels.push({ files: [], size: 0 });
            }
            this.compactOne(i); did = true; break;
          }
        }
        if (!did) return;
      }
    }
    rename() {
      this.levels.unshift({ files: [], size: 0 });
      this.st.renames++;
      this.pushEvent({ t: 'rename', levels: this.levels.length });
    }
    compactOne(i) {
      const lv = this.levels[i], nx = this.levels[i + 1];
      let best = -1, bestScore = Infinity;
      for (let x = 0; x < lv.files.length; x++) {
        const f = lv.files[x]; const [lo, hi] = this.ovIdx(i + 1, f.min, f.max);
        let ob = 0; for (let y = lo; y < hi; y++) ob += nx.files[y].n;
        const sc = ob / f.n;
        if (sc < bestScore || (sc === bestScore && f.born < lv.files[best].born)) { bestScore = sc; best = x; }
      }
      const f = lv.files[best];
      const [lo, hi] = this.ovIdx(i + 1, f.min, f.max);
      lv.files.splice(best, 1); this.recompute(i);
      if (hi === lo) {   // trivial move: metadata only
        nx.files.splice(lo, 0, f); this.recompute(i + 1);
        this.st.trivialMoves++;
        this.pushEvent({ t: 'move', from: i, to: i + 1, id: f.id });
        return;
      }
      const ov = nx.files.slice(lo, hi);
      let rd = f.n; for (const o of ov) rd += o.n;
      const mn = Math.min(f.min, ov[0].min), mx = Math.max(f.max, ov[ov.length - 1].max);
      const merged = mergeRuns([f, ...ov], !this.deeperOverlap(i + 1, mn, mx));
      const out = this.chunk(merged, 'fixed', 'c');
      this.replace(i + 1, lo, hi, out);
      this.st.compactions++; this.st.rComp += rd; this.st.wComp += merged.n;
      this.pushEvent({ t: 'comp', from: i, to: i + 1, add: out.map(o => o.id), del: [f.id, ...ov.map(o => o.id)] });
    }

    // --- range queries
    /** Per-level view of [a,b] using metadata and fence pointers only. */
    probe(a, b) {
      const per = []; let seeks = 0, phys = 0;
      for (let i = 0; i < this.levels.length; i++) {
        const [lo, hi] = this.ovIdx(i, a, b); let te = 0;
        const fs = this.levels[i].files;
        let est = 0;
        for (let x = lo; x < hi; x++) {
          const f = fs[x]; te += upperBound(f.k, f.n, b) - lowerBound(f.k, f.n, a);
          const sk = a <= f.min, ek = b >= f.max;            // same rule as DBImpl::HaveAnythingToCompact
          est += sk && ek ? f.n : (sk || ek) ? f.n / 2 : f.n / 4;
        }
        per.push({ lo, hi, files: hi - lo, te, est });
        seeks += hi - lo; phys += te;
      }
      return { per, seeks, entries: phys, bytes: phys * this.E };
    }
    /** Algorithm-1 style decision. Returns {merges:[{i,j}], info}. */
    plan(a, b, per) {
      const mode = this.spec.rq; const L = per.length; const te = per.map(p => this.cfg.teEstimate === 'exact' ? p.te : p.est);
      const half = this.cfg.fileEntries / 2, rho = this.cfg.rho;
      const info = { mode, te, half, rho, pass: te.map(x => x >= half), ratio: [], ratioOk: [], D: null, chosen: null };
      for (let k = 0; k < L - 1; k++) { const r = te[k + 1] > 0 ? te[k] / te[k + 1] : (te[k] > 0 ? Infinity : 0); info.ratio.push(r); info.ratioOk.push(r >= rho); }
      const merges = [];
      if (mode === 'blind') {
        const S = []; te.forEach((x, i) => { if (x > 0) S.push(i); });
        if (S.length >= 2) merges.push({ i: S[0], j: S[S.length - 1] });
      } else if (mode === 'fsmos') {
        let i = 0;
        while (i < L) {
          if (!info.pass[i]) { i++; continue; }
          let j = i; while (j + 1 < L && info.pass[j + 1]) j++;
          if (j > i) merges.push({ i, j });
          i = j + 1;
        }
      } else if (mode === 'bounded') {
        const D = [];
        for (let i = 0; i < L; i++) {
          D.push([]);
          for (let j = 0; j < L; j++) {
            if (j < i) { D[i].push(null); continue; }
            if (j === i) { D[i].push(true); continue; }
            let ok = true;
            for (let k = i; k <= j; k++) if (!info.pass[k]) { ok = false; break; }
            if (ok) for (let k = i; k < j; k++) if (!info.ratioOk[k]) { ok = false; break; }
            D[i].push(ok);
          }
        }
        info.D = D;
        let best = null;
        for (let j = L - 1; j >= 1 && !best; j--) for (let i = 0; i < j; i++) if (D[i][j]) { best = { i, j }; break; }
        if (best) { merges.push(best); info.chosen = best; }
      }
      return { merges, info };
    }
    rq(a, b, opts) {
      opts = opts || {};
      this.op++;
      const cfg = this.cfg, E = this.E;
      const pr = this.probe(a, b);
      // read: buffer + every overlapping file's in-range entries
      const runs = [this.bufferRun(a, b)];
      for (let i = 0; i < this.levels.length; i++) {
        const { lo, hi } = pr.per[i]; const fs = this.levels[i].files;
        for (let x = lo; x < hi; x++) { const f = fs[x]; const l = lowerBound(f.k, f.n, a), h = upperBound(f.k, f.n, b); if (h > l) runs.push(sliceRun(f, l, h)); }
      }
      const res = mergeRuns(runs, true);
      // everything read that is not returned: older versions, tombstones, dead regions
      let readN = 0; for (const r of runs) readN += r.n;
      const waste = readN - res.n;
      if (this.cfg.trackRepeats) {
        const lat = this.latest, seen = this.staleSeen || (this.staleSeen = new Map());
        for (const r of runs) for (let i = 0; i < r.n; i++) {
          if ((r.g && r.g[i]) || r.t[i] || lat[r.k[i]] !== r.s[i]) { const id = r.k[i] * SH + r.s[i]; seen.set(id, (seen.get(id) || 0) + 1); }
        }
      }
      const trace = opts.trace ? this.sampleTrace(a, b, pr) : null;
      const { merges, info } = this.plan(a, b, pr.per);
      let sloSkipped = false, estMs = 0;
      if (this.sloOn && merges.length) {
        estMs = pr.seeks * cfg.seekMs + 2 * pr.bytes / (Math.max(cfg.readMBps, cfg.writeMBps) * 1000);
        if (estMs > cfg.sloMs) { sloSkipped = true; merges.length = 0; this.st.sloSkips++; }
      }
      let w = 0, r = 0; const mres = [];
      const mode = this.spec.rq === 'blind' ? 'blind' : 'aware';
      for (const m of merges) { const x = this.executeMerge(m.i, m.j, a, b, mode, !!opts.trace); w += x.w; r += x.r; mres.push(x); }
      if (this.spec.rq === 'succinct') { const x = this.succinctScan(a, b); w += x.w; r += x.r; if (x.w) mres.push(x); }
      if (mres.length) this.st.rqCompactions++;
      const rdMs = pr.bytes / (cfg.readMBps * 1000);
      const cpuMs = res.inputs * cfg.kvPerEntry * cfg.mergeNsPerKV / 1e6;
      const cmpMs = cfg.rqWriteOnPath * (r * E / (cfg.readMBps * 1000) + w * E / (cfg.writeMBps * 1000));
      const ms = pr.seeks * cfg.seekMs + rdMs + cpuMs + cmpMs;
      const st = this.st;
      st.rq++; st.rRQ += pr.entries; st.rqWaste += waste; st.rqRead += readN; st.wRQ += w; st.rRQComp += r; st.rqMsSum += ms; st.rqResults += res.n; st.rqSeeks += pr.seeks;
      st.rqLat.push(ms); st.rqBytes.push(pr.bytes);
      const out = { a, b, results: res.n, readEntries: readN, wasteEntries: waste, wasteBytes: waste * E, bytes: pr.bytes, seeks: pr.seeks, ms, readMs: rdMs, cpuMs, cmpMs, wEntries: w, rEntries: r, merges: mres, info, sloSkipped, estMs, per: pr.per, trace, stale: res.stale };
      this.pushEvent({ t: 'rq', a, b, ms, bytes: pr.bytes, seeks: pr.seeks, merges: mres.map(m => ({ i: m.i, j: m.j, add: m.add, del: m.del })), slo: sloSkipped });
      this.maybeCompact();
      return out;
    }
    /** What rq(a, b) would read and decide right now, without changing anything. */
    peek(a, b) {
      const pr = this.probe(a, b);
      const runs = [this.bufferRun(a, b)];
      for (let i = 0; i < this.levels.length; i++) {
        const { lo, hi } = pr.per[i]; const fs = this.levels[i].files;
        for (let x = lo; x < hi; x++) { const f = fs[x]; const l = lowerBound(f.k, f.n, a), h = upperBound(f.k, f.n, b); if (h > l) runs.push(sliceRun(f, l, h)); }
      }
      const res = mergeRuns(runs, true);
      let readN = 0; for (const r of runs) readN += r.n;
      const { merges, info } = this.plan(a, b, pr.per);
      let sloSkipped = false, estMs = 0;
      if (this.sloOn && merges.length) {
        estMs = pr.seeks * this.cfg.seekMs + 2 * pr.bytes / (Math.max(this.cfg.readMBps, this.cfg.writeMBps) * 1000);
        if (estMs > this.cfg.sloMs) { sloSkipped = true; merges.length = 0; }
      }
      // SuccinctKV: the levels (all but the last) at least succinctSaturation full that the range touches
      const scan = this.spec.rq !== 'succinct' ? null : this.levels.slice(0, -1).map((l, i) => ({ i, fill: l.size / this.cap(i), hit: pr.per[i].hi > pr.per[i].lo }))
        .filter(x => x.hit && x.fill >= this.cfg.succinctSaturation);
      return { a, b, per: pr.per, files: pr.seeks, readEntries: readN, results: res.n, wasteEntries: readN - res.n, merges, info, sloSkipped, estMs, sloMs: this.cfg.sloMs, scan };
    }
    sampleTrace(a, b, pr) {
      // the first few distinct keys in range, with every version found per level
      const levels = []; const keys = new Set();
      const bufR = this.bufferRun(a, b);
      const take = (run, label) => { const rows = []; for (let i = 0; i < run.n && rows.length < 40; i++) rows.push({ k: run.k[i], s: run.s[i], t: run.t[i] }); levels.push({ label, rows }); rows.forEach(x => keys.add(x.k)); };
      take(bufR, 'Buffer');
      for (let i = 0; i < this.levels.length; i++) {
        const { lo, hi } = pr.per[i]; const fs = this.levels[i].files; const rows = [];
        for (let x = lo; x < hi && rows.length < 40; x++) { const f = fs[x]; const l = lowerBound(f.k, f.n, a), h = upperBound(f.k, f.n, b); for (let y = l; y < h && rows.length < 40; y++) rows.push({ k: f.k[y], s: f.s[y], t: f.t[y] }); }
        levels.push({ label: 'L' + (i + 1), rows }); rows.forEach(x => keys.add(x.k));
      }
      const ks = [...keys].sort((x, y) => x - y).slice(0, 9);
      const set = new Set(ks);
      const lat = this.latest, dead = this.dead;
      return { keys: ks, levels: levels.map(l => ({ label: l.label, rows: l.rows.filter(x => set.has(x.k)).map(x => ({ k: x.k, s: x.s, t: x.t, newest: lat[x.k] === x.s, deleted: !!dead[x.k] })) })) };
    }
    executeMerge(i, j, a, b, mode, detail) {
      let w = 0, r = 0; const inputs = []; const add = [], del = []; const remainders = [];
      let tl = null, tr = null, tlo = 0, thi = 0;
      for (let lv = i; lv <= j; lv++) {
        const [lo, hi] = this.ovIdx(lv, a, b);
        if (hi <= lo) { if (lv === j) { tlo = lo; thi = lo; } continue; }
        const fs = this.levels[lv].files; const first = fs[lo], last = fs[hi - 1];
        const left = sliceRun(first, 0, lowerBound(first.k, first.n, a));
        const right = sliceRun(last, upperBound(last.k, last.n, b), last.n);
        for (let x = lo; x < hi; x++) { const f = fs[x]; inputs.push(sliceRun(f, lowerBound(f.k, f.n, a), upperBound(f.k, f.n, b))); del.push(f.id); }
        r += left.n + right.n;
        if (lv < j) {
          let nf = [];
          if (mode === 'blind') { if (left.n) nf.push(this.mkFile(left, 'r')); if (right.n) nf.push(this.mkFile(right, 'r')); }
          else nf = this.chunk(concatRuns([left, right]), 'even', 'r');
          w += left.n + right.n;
          this.replace(lv, lo, hi, nf); nf.forEach(f => add.push(f.id));
          remainders.push({ level: lv, entries: left.n + right.n, files: nf.length });
        } else { tl = left; tr = right; tlo = lo; thi = hi; }
      }
      const merged = mergeRuns(inputs, !this.deeperOverlap(j, a, b));
      let out;
      if (mode === 'blind') {
        out = [];
        if (tl && tl.n) out.push(this.mkFile(tl, 'r'));
        out.push(...this.chunk(merged, 'fixed', 'q'));
        if (tr && tr.n) out.push(this.mkFile(tr, 'r'));
      } else out = this.chunk(concatRuns([tl, merged, tr]), 'even', 'q');
      let outN = 0; for (const f of out) outN += f.n;
      w += outN;
      this.replace(j, tlo, thi, out); out.forEach(f => add.push(f.id));
      return { i, j, w, r, add, del, inEntries: merged.inputs, outEntries: merged.n, stale: merged.stale, tombDropped: merged.tombDropped, remainders, targetFiles: out.length };
    }
    succinctScan(a, b) {
      let w = 0, r = 0; const add = [], del = []; let first = -1, lastL = -1;
      for (let lv = 0; lv < this.levels.length - 1; lv++) {
        if (this.levels[lv].size < this.cfg.succinctSaturation * this.cap(lv)) continue;
        const [lo, hi] = this.ovIdx(lv, a, b); if (hi <= lo) continue;
        const fs = this.levels[lv].files; const moving = []; const keep = []; const marks = [];
        for (let x = lo; x < hi; x++) {
          const f = fs[x]; const l = lowerBound(f.k, f.n, a), h = upperBound(f.k, f.n, b);
          if (h <= l) { keep.push(f); continue; }
          moving.push(sliceRun(f, l, h));
          if (l === 0 && h === f.n) { del.push(f.id); }
          else { marks.push([keep.length, f, l, h]); keep.push(f); }
        }
        const mv = concatRuns(moving);   // copy before marking: slices share the ghost array
        if (mv.n === 0) continue;
        // logically mutable: keep partial files, mark the moved region as dead (copy-on-write,
        // because clones share unmodified file objects)
        for (const [pos, f, l, h] of marks) {
          const g = f.g ? f.g.slice() : new Uint8Array(f.n); for (let y = l; y < h; y++) g[y] = 1;
          keep[pos] = Object.assign({}, f, { g });
        }
        this.levels[lv].files.splice(lo, hi - lo, ...keep); this.recompute(lv);
        const [nlo, nhi] = this.ovIdx(lv + 1, mv.k[0], mv.k[mv.n - 1]);
        const ov = this.levels[lv + 1].files.slice(nlo, nhi);
        for (const o of ov) { r += o.n; del.push(o.id); }
        const mn = Math.min(mv.k[0], ov.length ? ov[0].min : Infinity), mx = Math.max(mv.k[mv.n - 1], ov.length ? ov[ov.length - 1].max : -Infinity);
        const merged = mergeRuns([mv, ...ov], !this.deeperOverlap(lv + 1, mn, mx));
        const out = this.chunk(merged, 'fixed', 'q');
        this.replace(lv + 1, nlo, nhi, out); out.forEach(f => add.push(f.id));
        w += merged.n; if (first < 0) first = lv; lastL = lv + 1;
      }
      return { i: first, j: lastL, w, r, add, del };
    }

    // --- point queries (bloom filters per file)
    pq(k) {
      this.op++;
      const cfg = this.cfg; let ios = 0, found = false;
      if (this.buf.has(k)) found = true;
      for (let i = 0; i < this.levels.length && !found; i++) {
        const fs = this.levels[i].files; let lo = 0, hi = fs.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (fs[m].max < k) lo = m + 1; else hi = m; }
        if (lo >= fs.length || fs[lo].min > k) continue;
        const f = fs[lo]; const x = lowerBound(f.k, f.n, k);
        if (x < f.n && f.k[x] === k && !(f.g && f.g[x])) { ios += 1; found = true; }
        else ios += cfg.bloomFpr;
      }
      const ms = ios * (cfg.seekMs + cfg.pageBytes / (cfg.readMBps * 1000));
      this.st.pq++; this.st.pqMsSum += ms; this.st.rPointBytes += ios * cfg.pageBytes;
      return { ms, ios };
    }

    // --- observation
    metrics() {
      const st = this.st, E = this.E, L = this.levels.length; let stored = 0, files = 0, debt = 0;
      for (let i = 0; i < L; i++) { stored += this.levels[i].size; files += this.levels[i].files.length; if (i < L - 1) debt += this.levels[i].size * (L - 1 - i); }
      const meta = this.kind === 'succinct' ? files * this.cfg.succinctMetaFrac * this.cfg.fileEntries : 0;
      const live = Math.max(1, this.live);
      const writes = (st.wFlush + st.wComp + st.wRQ) * E;
      const reads = (st.rComp + st.rRQ + st.rRQComp) * E + st.rPointBytes;
      const bgMs = (st.wFlush + st.wComp) * E / (this.cfg.writeMBps * 1000) + st.rComp * E / (this.cfg.readMBps * 1000);
      const lat = st.rqLat; const n = lat.length;
      let p50 = 0, p95 = 0;
      if (n) { const srt = Float64Array.from(lat).sort(); p50 = srt[Math.floor(0.5 * (n - 1))]; p95 = srt[Math.floor(0.95 * (n - 1))]; }
      return {
        kind: this.kind, ops: this.op, levels: L, files, avgFileMB: files ? stored * E / files / 1048576 : 0,
        storedBytes: (stored + meta) * E, liveBytes: this.live * E,
        sa: (stored + meta + this.buf.size) / live,
        debtBytes: debt * E,
        writesBytes: writes, readsBytes: reads, moveBytes: writes + reads,
        compWritesBytes: (st.wFlush + st.wComp) * E, rqWritesBytes: st.wRQ * E,
        compReadsBytes: st.rComp * E, rqReadsBytes: st.rRQ * E,
        rqCount: st.rq, rqMeanMs: st.rq ? st.rqMsSum / st.rq : 0, rqP50: p50, rqP95: p95,
        rqBytesMean: st.rq ? st.rRQ * E / st.rq : 0,
        pqMeanMs: st.pq ? st.pqMsSum / st.pq : 0,
        totalMs: st.rqMsSum + st.pqMsSum + bgMs,
        compactions: st.compactions, rqCompactions: st.rqCompactions, trivialMoves: st.trivialMoves,
        renames: st.renames, sloSkips: st.sloSkips, flushes: st.flushes,
        rqWasteBytes: st.rqWaste * E, rqWasteFrac: st.rqRead ? st.rqWaste / st.rqRead : 0, rqKeptBytes: st.wRQ * E,
        staleUnique: this.staleSeen ? this.staleSeen.size : 0,
        repeatFactor: this.staleSeen && this.staleSeen.size ? st.rqWaste / this.staleSeen.size : 0,
      };
    }
    snapshot() {
      const lat = this.latest;
      return {
        kind: this.kind, op: this.op, buffer: { n: this.buf.size, cap: this.cfg.bufEntries },
        levels: this.levels.map((lv, i) => ({
          cap: this.cap(i), size: lv.size,
          files: lv.files.map(f => {
            let stale = 0, tomb = 0, ghost = 0;
            for (let x = 0; x < f.n; x++) {
              if (f.g && f.g[x]) { ghost++; continue; }
              if (f.t[x]) tomb++; else if (lat[f.k[x]] !== f.s[x]) stale++;
            }
            return { id: f.id, min: f.min, max: f.max, n: f.n, stale, tomb, ghost, born: f.born, tag: f.tag };
          }),
        })),
      };
    }
    clone() {
      const c = Object.create(Engine.prototype);
      Object.assign(c, this);
      c.cfg = Object.assign({}, this.cfg);
      c.levels = this.levels.map(lv => ({ size: lv.size, files: lv.files.map(f => f.g ? Object.assign({}, f, { g: f.g.slice() }) : f) }));
      c.buf = new Map(this.buf);
      c.latest = this.latest.slice(); c.dead = this.dead.slice();
      c.st = Object.assign({}, this.st, { rqLat: this.st.rqLat.slice(), rqBytes: this.st.rqBytes.slice() });
      c.events = []; c.emit = false; c.uid = ++ENGINE_SEQ;
      if (this.staleSeen) c.staleSeen = new Map(this.staleSeen);
      return c;
    }
    setOptions(o) {
      Object.assign(this.cfg, o);
      this.renaming = !!this.spec.renaming && this.cfg.levelRenaming;
      this.sloOn = !!this.spec.slo && this.cfg.sloEnabled;
    }
  }

  // --------------------------------------------------------------- workload
  const OPS = { ins: 'insert', upd: 'update', del: 'delete', rq: 'range query', pq: 'point query' };

  /** Phase: {name, n, mix:{ins,upd,del,rq,pq}, sel, dist:'uniform'|'hot', hotFrac, hotProb, hotCenter} */
  function* genOps(spec, seed) {
    const rnd = mulberry32(seed >>> 0 || 1);
    const K = spec.keySpace;
    const perm = new Int32Array(K); for (let i = 0; i < K; i++) perm[i] = i;
    for (let i = K - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
    let nIns = 0;
    for (let pi = 0; pi < spec.phases.length; pi++) {
      const ph = spec.phases[pi]; const mix = ph.mix;
      const tot = (mix.ins || 0) + (mix.upd || 0) + (mix.del || 0) + (mix.rq || 0) + (mix.pq || 0);
      const hotW = Math.max(1, Math.round((ph.hotFrac || 0.1) * K));
      const hotC = ph.hotCenter != null ? ph.hotCenter : 0.5;
      const hot0 = Math.max(0, Math.min(K - hotW, Math.round(hotC * K - hotW / 2)));
      const pickKey = () => {
        if (ph.dist === 'hot' && rnd() < (ph.hotProb || 0.8)) return hot0 + Math.floor(rnd() * hotW);
        return nIns > 0 && nIns < K && !ph.anyKey ? perm[Math.floor(rnd() * nIns)] : Math.floor(rnd() * K);
      };
      for (let c = 0; c < ph.n; c++) {
        let x = rnd() * tot; let op;
        if ((x -= mix.ins || 0) < 0) op = 'ins'; else if ((x -= mix.upd || 0) < 0) op = 'upd'; else if ((x -= mix.del || 0) < 0) op = 'del'; else if ((x -= mix.rq || 0) < 0) op = 'rq'; else op = 'pq';
        if (op === 'ins') { if (nIns < K) { yield { op: 'put', k: perm[nIns++], phase: pi }; continue; } op = 'upd'; }
        if ((op === 'upd' || op === 'del') && nIns === 0) { yield { op: 'put', k: perm[nIns++], phase: pi }; continue; }
        if (op === 'upd') { yield { op: 'put', k: pickKey(), phase: pi }; continue; }
        if (op === 'del') { yield { op: 'del', k: pickKey(), phase: pi }; continue; }
        if (op === 'pq') { yield { op: 'pq', k: pickKey(), phase: pi }; continue; }
        let sel = ph.sel || 0.1;
        if (ph.selMix) { let y = rnd() * ph.selMix.reduce((t, m) => t + m[1], 0); for (const m of ph.selMix) { if ((y -= m[1]) < 0) { sel = m[0]; break; } } }
        const len = Math.max(1, Math.round(sel * K));
        let a;
        if (ph.dist === 'hot' && rnd() < (ph.hotProb || 0.8)) a = hot0 + Math.floor(rnd() * Math.max(1, hotW - Math.min(len, hotW)));
        else a = Math.floor(rnd() * Math.max(1, K - len));
        yield { op: 'rq', a, b: Math.min(K - 1, a + len - 1), phase: pi };
      }
    }
  }
  function countOps(spec) { return spec.phases.reduce((s, p) => s + p.n, 0); }

  function presets(K) {
    K = K || 8192;
    const load = { name: 'Load', n: K, mix: { ins: 1 } };
    return {
      paper: { label: 'Paper default', note: 'Unique inserts, then interleaved updates and range queries (selectivity 0.1).', keySpace: K,
        phases: [load, { name: 'Updates + RQs', n: Math.round(K * 1.55), mix: { upd: 1, rq: 0.55 }, sel: 0.1 }] },
      overlap: { label: 'Overlapping RQs', note: '80% of range queries land on one hot 15% of the key space.', keySpace: K,
        phases: [load, { name: 'Hot RQs', n: Math.round(K * 1.5), mix: { upd: 1, rq: 0.5 }, sel: 0.05, dist: 'hot', hotFrac: 0.15, hotProb: 0.8, anyKey: true }] },
      updates: { label: 'Update-intensive', note: 'Three updates per inserted key, with occasional range queries.', keySpace: K,
        phases: [load, { name: 'Update burst', n: K * 3, mix: { upd: 1, rq: 0.2 }, sel: 0.1 }] },
      deletes: { label: 'Delete-heavy', note: 'A third of the writes after loading are deletes.', keySpace: K,
        phases: [load, { name: 'Deletes + RQs', n: Math.round(K * 1.5), mix: { upd: 0.65, del: 0.35, rq: 0.4 }, sel: 0.1 }] },
      ycsbe: { label: 'YCSB-E short scans', note: '95% short scans (about 0.2% of keys each), 5% inserts or updates.', keySpace: K,
        phases: [load, { name: 'Short scans', n: Math.round(K * 1.2), mix: { upd: 0.05, rq: 0.95 }, sel: 0.002 }] },
      mixed: { label: 'Mixed short and long RQs', note: 'Half the range queries are short (0.5% of keys), half are long (10%).', keySpace: K,
        phases: [load, { name: 'Mixed RQs', n: Math.round(K * 1.4), mix: { upd: 1, rq: 0.6 }, selMix: [[0.005, 1], [0.1, 1]] }] },
      long: { label: 'Long scans', note: 'Range queries over 30% of the key space between update batches.', keySpace: K,
        phases: [load, { name: 'Long RQs', n: Math.round(K * 1.3), mix: { upd: 1, rq: 0.08 }, sel: 0.3 }] },
    };
  }
  function adversarial(K) {
    K = K || 8192;
    return { label: 'Nine-epoch adversarial', keySpace: K, note: 'Approximation of the paper\'s nine-epoch workload (without its varying entry sizes).',
      phases: [
        { name: 'E1 Load', n: K, mix: { ins: 1 } },
        { name: 'E2 Updates + long RQs', n: Math.round(K * 0.6), mix: { upd: 1, rq: 0.05 }, sel: 0.2 },
        { name: 'E3 Short RQs', n: Math.round(K * 0.25), mix: { rq: 1, upd: 0.1 }, sel: 0.004 },
        { name: 'E4 Point lookups', n: Math.round(K * 0.5), mix: { pq: 1 } },
        { name: 'E5 Update burst', n: K, mix: { upd: 1 } },
        { name: 'E6 Short RQs', n: Math.round(K * 0.25), mix: { rq: 1, upd: 0.1 }, sel: 0.004 },
        { name: 'E7 Deletes + inserts', n: Math.round(K * 0.6), mix: { del: 0.5, upd: 0.5 } },
        { name: 'E8 Long RQs', n: Math.round(K * 0.06), mix: { rq: 1 }, sel: 0.25 },
        { name: 'E9 Mixed', n: Math.round(K * 0.8), mix: { upd: 0.5, rq: 0.3, pq: 0.2 }, sel: 0.02 },
      ] };
  }

  // ----------------------------------------------------------------- runner
  /** Run several engines on one op stream. Throws if any engine returns a different RQ result count. */
  function runWorkload(o) {
    const kinds = o.kinds, spec = o.spec;
    const cfgFor = k => Object.assign({}, o.cfg || {}, { keySpace: spec.keySpace }, (o.perKind && o.perKind[k]) || {});
    const engines = kinds.map(k => new Engine(k, cfgFor(k)));
    const total = countOps(spec); const every = o.sampleEvery || Math.max(1, Math.floor(total / 120));
    const timeline = []; const phases = spec.phases.map(p => ({ name: p.name, rq: engines.map(() => ({ n: 0, ms: 0, bytes: 0 })), pq: engines.map(() => ({ n: 0, ms: 0 })) }));
    let i = 0, mismatch = null;
    for (const op of genOps(spec, o.seed || 7)) {
      if (op.op === 'put') for (const e of engines) e.put(op.k);
      else if (op.op === 'del') for (const e of engines) e.del(op.k);
      else if (op.op === 'pq') engines.forEach((e, x) => { const r = e.pq(op.k); const P = phases[op.phase].pq[x]; P.n++; P.ms += r.ms; });
      else {
        let first = null;
        engines.forEach((e, x) => {
          const r = e.rq(op.a, op.b); const P = phases[op.phase].rq[x]; P.n++; P.ms += r.ms; P.bytes += r.bytes;
          if (first == null) first = r.results; else if (r.results !== first && !mismatch) mismatch = { op: i, kind: e.kind, got: r.results, want: first };
        });
      }
      i++;
      if (i % every === 0 || i === total) {
        timeline.push({ op: i, phase: op.phase, m: engines.map(e => { const m = e.metrics(); return { sa: m.sa, debt: m.debtBytes, move: m.moveBytes, rq: m.rqMeanMs, writes: m.writesBytes, files: m.files }; }) });
        if (o.onProgress) o.onProgress(i / total);
      }
    }
    if (mismatch && o.strict !== false) throw new Error('RQ result mismatch: ' + JSON.stringify(mismatch));
    return { kinds, final: engines.map(e => e.metrics()), timeline, phases, snapshots: o.snapshots ? engines.map(e => e.snapshot()) : null, mismatch, engines: o.keepEngines ? engines : null };
  }

  const RHO_STEPS = [
    { label: '1/(8T)', f: T => 1 / (8 * T) }, { label: '1/(4T)', f: T => 1 / (4 * T) }, { label: '1/(2T)', f: T => 1 / (2 * T) },
    { label: '1/T', f: T => 1 / T }, { label: '2/T', f: T => 2 / T }, { label: '4/T', f: T => 4 / T }, { label: '8/T', f: T => 8 / T },
  ];

  /** Sweep a knob. args: {values:[{label,cfg,baseCfg}], kind, spec, cfg, seed}. Each value is compared with RocksDB at baseCfg. */
  function runSweep(args, prog) {
    const out = []; const baseRuns = {};
    args.values.forEach((v, x) => {
      const keyT = JSON.stringify(v.baseCfg || {});
      if (!baseRuns[keyT]) baseRuns[keyT] = runWorkload({ kinds: ['rocksdb'], spec: args.spec, cfg: Object.assign({}, args.cfg, v.baseCfg || {}), seed: args.seed }).final[0];
      const r = runWorkload({ kinds: [args.kind], spec: args.spec, cfg: Object.assign({}, args.cfg, v.cfg), seed: args.seed });
      out.push({ label: v.label, m: r.final[0], base: baseRuns[keyT] });
      if (prog) prog((x + 1) / args.values.length);
    });
    return out;
  }

  // ----------------------------------------------------------------- worker
  if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.onmessage = (ev) => {
      const { id, job } = ev.data;
      try {
        const prog = p => self.postMessage({ id, progress: p });
        let result;
        if (job.type === 'run') {
          const r = runWorkload(Object.assign({}, job.args, { onProgress: prog }));
          delete r.engines; result = r;
        } else if (job.type === 'sweep') result = runSweep(job.args, prog);
        self.postMessage({ id, result });
      } catch (err) { self.postMessage({ id, error: String(err && err.stack || err) }); }
    };
  }

  return { Engine, KINDS, DEFAULT_CFG, genOps, countOps, presets, adversarial, runWorkload, runSweep, mergeRuns, mulberry32, RHO_STEPS, OPS };
});

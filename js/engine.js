/* RangeReduce simulator: RocksDB and the range-query compaction designs from the paper on the same operations.
 * Pure JS, no DOM. Runs in the page and in Node (test/engine.test.js).
 *
 * Model:
 *  - Leveled LSM-tree, levels 1..L on disk, each level one sorted run of
 *    non-overlapping files. Level i capacity = buffer * T^i.
 *  - One simulated entry stands for `kvPerEntry` real key-value pairs
 *    (default 512 x 128 B = 64 KB), so a 64-entry buffer = 4 MB, as in the paper.
 *  - Every version of every key is tracked, so stale versions and tombstones
 *    are exact, not estimated.
 *  - Designs, as in the paper: Merge-on-Scan; File-Size-Aware MoS; Bounded-Merge;
 *    RangeReduce = Bounded-Merge plus Level-Renaming, with an optional latency SLO.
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

  // A run is {k:Int32Array, s:Int32Array, t:Uint8Array, n}: keys, sequence numbers, tombstone flags
  function sliceRun(f, lo, hi) {
    return { k: f.k.subarray(lo, hi), s: f.s.subarray(lo, hi), t: f.t.subarray(lo, hi), n: Math.max(0, hi - lo) };
  }
  function concatRuns(runs) {
    let n = 0; for (const r of runs) if (r) n += r.n;
    const k = new Int32Array(n), s = new Int32Array(n), t = new Uint8Array(n); let p = 0;
    for (const r of runs) { if (!r) continue; k.set(r.k, p); s.set(r.s, p); t.set(r.t, p); p += r.n; }
    return { k, s, t, n };
  }

  /** Merge runs: newest version per key wins; tombstones optionally dropped. */
  function mergeRuns(runs, dropTomb) {
    let total = 0; for (const r of runs) total += r.n;
    const buf = new Float64Array(total); let p = 0;
    for (const r of runs) for (let i = 0; i < r.n; i++) buf[p++] = r.k[i] * SH + (SEQMAX - r.s[i]) * 2 + r.t[i];
    buf.sort();
    const k = new Int32Array(p), s = new Int32Array(p), t = new Uint8Array(p);
    let q = 0, prev = -1;
    for (let i = 0; i < p; i++) {
      const c = buf[i]; const key = Math.floor(c / SH);
      if (key === prev) continue;
      prev = key;
      const rem = c - key * SH; const tb = rem % 2; const seq = SEQMAX - (rem - tb) / 2;
      if (tb && dropTomb) continue;
      k[q] = key; s[q] = seq; t[q] = tb; q++;
    }
    return { k: k.subarray(0, q), s: s.subarray(0, q), t: t.subarray(0, q), n: q };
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
    sloEnabled: false,     // RangeReduce only
    sloMs: 40,
    readMBps: 2000,        // for the SLO's estimate of a merge's time
    writeMBps: 1000,
    seekMs: 0.08,          // per file touched by a query
  };

  // rq: what a range query may merge. 'none'; 'blind' (every level the range touches);
  // 'fsmos' (runs of levels that each hold half a file of it); 'bounded' (Algorithm 1)
  const KINDS = {
    rocksdb:     { name: 'RocksDB', rq: 'none' },
    blind:       { name: 'Merge-on-Scan', rq: 'blind' },
    fsmos:       { name: 'File-Size-Aware MoS', rq: 'fsmos' },
    bounded:     { name: 'Bounded-Merge', rq: 'bounded' },
    rangereduce: { name: 'RangeReduce', rq: 'bounded', renaming: true, slo: true },   // the page renames this to the demo name
  };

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
      this.st = { wFlush: 0, wComp: 0, wRQ: 0, rRQ: 0, rqWaste: 0 };   // entries written; entries read by range queries
      this.events = []; this.emit = false;
      this.nextId = 1;
      this.renaming = !!this.spec.renaming;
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
      return { id: this.nextId++, k: Int32Array.from(run.k), s: Int32Array.from(run.s), t: Uint8Array.from(run.t), n, min: run.k[0], max: run.k[n - 1], born: this.op, tag };
    }
    /** Cut a run into files: 'fixed' fills each file to the target size, 'even' spreads entries evenly. */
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
    replace(i, lo, hi, files) { this.levels[i].files.splice(lo, hi - lo, ...files); this.recompute(i); }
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
      if (this.buf.size >= this.cfg.bufEntries) this.flush();
    }
    bufferRun(a, b) {
      const keys = [];
      for (const key of this.buf.keys()) if (key >= a && key <= b) keys.push(key);
      keys.sort((x, y) => x - y);
      const n = keys.length, r = { k: new Int32Array(n), s: new Int32Array(n), t: new Uint8Array(n), n };
      for (let i = 0; i < n; i++) { const v = this.buf.get(keys[i]); r.k[i] = keys[i]; r.s[i] = v >> 1; r.t[i] = v & 1; }
      return r;
    }
    flush() {
      if (this.buf.size === 0) return;
      const run = this.bufferRun(-Infinity, Infinity); this.buf.clear();
      const [lo, hi] = this.ovIdx(0, run.k[0], run.k[run.n - 1]);
      const ov = this.levels[0].files.slice(lo, hi);
      const mn = Math.min(run.k[0], ov.length ? ov[0].min : Infinity), mx = Math.max(run.k[run.n - 1], ov.length ? ov[ov.length - 1].max : -Infinity);
      const merged = mergeRuns([run, ...ov], !this.deeperOverlap(0, mn, mx));
      this.replace(0, lo, hi, this.chunk(merged, 'fixed', 'f'));
      this.st.wFlush += merged.n;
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
    /** Level-Renaming: when the last level overflows, add an empty level on top instead of one below. */
    rename() {
      this.levels.unshift({ files: [], size: 0 });
      this.pushEvent({ t: 'rename' });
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
      if (hi === lo) { nx.files.splice(lo, 0, f); this.recompute(i + 1); return; }   // trivial move: metadata only
      const ov = nx.files.slice(lo, hi);
      const mn = Math.min(f.min, ov[0].min), mx = Math.max(f.max, ov[ov.length - 1].max);
      const merged = mergeRuns([f, ...ov], !this.deeperOverlap(i + 1, mn, mx));
      this.replace(i + 1, lo, hi, this.chunk(merged, 'fixed', 'c'));
      this.st.wComp += merged.n;
    }

    // --- range queries
    /** Per-level view of [a,b] using metadata and fence pointers only. */
    probe(a, b) {
      const per = []; let seeks = 0, phys = 0;
      for (let i = 0; i < this.levels.length; i++) {
        const [lo, hi] = this.ovIdx(i, a, b); let te = 0, est = 0;
        const fs = this.levels[i].files;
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
    /** Everything [a,b] reads (buffer and every overlapping file), and how many entries it returns. */
    read(a, b) {
      const pr = this.probe(a, b), runs = [this.bufferRun(a, b)];
      for (let i = 0; i < this.levels.length; i++) {
        const { lo, hi } = pr.per[i]; const fs = this.levels[i].files;
        for (let x = lo; x < hi; x++) { const f = fs[x]; const l = lowerBound(f.k, f.n, a), h = upperBound(f.k, f.n, b); if (h > l) runs.push(sliceRun(f, l, h)); }
      }
      let readN = 0; for (const r of runs) readN += r.n;
      return { pr, readN, results: mergeRuns(runs, true).n };
    }
    /** The levels a range query merges, from the per-level estimates of how much of the range each holds.
        Merges are {i, j}: levels i..j into level j. */
    plan(per) {
      const mode = this.spec.rq, L = per.length, te = per.map(p => p.est), half = this.cfg.fileEntries / 2, rho = this.cfg.rho;
      const pass = te.map(x => x >= half), ratio = [], ratioOk = [];
      for (let k = 0; k < L - 1; k++) { const r = te[k + 1] > 0 ? te[k] / te[k + 1] : (te[k] > 0 ? Infinity : 0); ratio.push(r); ratioOk.push(r >= rho); }
      const info = { te, half, rho, pass, ratio, ratioOk }, merges = [];
      if (mode === 'blind') {               // every level the range touches, into the deepest
        const S = []; te.forEach((x, i) => { if (x > 0) S.push(i); });
        if (S.length >= 2) merges.push({ i: S[0], j: S[S.length - 1] });
      } else if (mode === 'fsmos') {        // each run of adjacent levels that all hold half a file
        for (let i = 0; i < L;) {
          if (!pass[i]) { i++; continue; }
          let j = i; while (j + 1 < L && pass[j + 1]) j++;
          if (j > i) merges.push({ i, j });
          i = j + 1;
        }
      } else if (mode === 'bounded') {      // Algorithm 1: the deepest j, then the shallowest i, such that every level
        // i..j holds half a file of the range and each holds at least rho as much of it as the level below
        search: for (let j = L - 1; j >= 1; j--) for (let i = 0; i < j; i++) {
          let ok = true;
          for (let k = i; k <= j && ok; k++) if (!pass[k] || (k < j && !ratioOk[k])) ok = false;
          if (ok) { merges.push({ i, j }); break search; }
        }
      }
      return { merges, info };
    }
    /** The merges to do for this read, after the SLO check. */
    decide(pr) {
      const cfg = this.cfg, { merges, info } = this.plan(pr.per);
      let sloSkipped = false, estMs = 0;
      if (this.sloOn && merges.length) {
        estMs = pr.seeks * cfg.seekMs + 2 * pr.bytes / (Math.max(cfg.readMBps, cfg.writeMBps) * 1000);
        if (estMs > cfg.sloMs) sloSkipped = true;
      }
      return { merges: sloSkipped ? [] : merges, info, sloSkipped, estMs };
    }
    rq(a, b) {
      this.op++;
      const { pr, readN, results } = this.read(a, b), { merges } = this.decide(pr);
      let w = 0; const done = [];
      for (const m of merges) { const x = this.executeMerge(m.i, m.j, a, b); w += x.w; done.push(x); this.pushEvent({ t: 'rq', add: x.add }); }
      this.st.rRQ += pr.entries; this.st.rqWaste += readN - results; this.st.wRQ += w;
      this.maybeCompact();
      return { results, readEntries: readN, wasteEntries: readN - results, wEntries: w, merges: done.map(x => ({ i: x.i, j: x.j })) };
    }
    /** What rq(a, b) would read and decide right now, without changing anything. */
    peek(a, b) {
      const { pr, readN, results } = this.read(a, b);
      return Object.assign({ per: pr.per, files: pr.seeks, readEntries: readN, wasteEntries: readN - results, sloMs: this.cfg.sloMs }, this.decide(pr));
    }
    /** Merge [a,b] from levels i..j into level j; what levels i..j-1 hold outside the range stays there.
        Merge-on-Scan keeps those leftovers as they are (one file each side); the others re-cut them evenly. */
    executeMerge(i, j, a, b) {
      const blind = this.spec.rq === 'blind';
      let w = 0; const inputs = [], add = [];
      let tl = null, tr = null, tlo = 0, thi = 0;
      for (let lv = i; lv <= j; lv++) {
        const [lo, hi] = this.ovIdx(lv, a, b);
        if (hi <= lo) { if (lv === j) { tlo = lo; thi = lo; } continue; }
        const fs = this.levels[lv].files; const first = fs[lo], last = fs[hi - 1];
        const left = sliceRun(first, 0, lowerBound(first.k, first.n, a));
        const right = sliceRun(last, upperBound(last.k, last.n, b), last.n);
        for (let x = lo; x < hi; x++) { const f = fs[x]; inputs.push(sliceRun(f, lowerBound(f.k, f.n, a), upperBound(f.k, f.n, b))); }
        if (lv < j) {
          let nf = [];
          if (blind) { if (left.n) nf.push(this.mkFile(left, 'r')); if (right.n) nf.push(this.mkFile(right, 'r')); }
          else nf = this.chunk(concatRuns([left, right]), 'even', 'r');
          w += left.n + right.n;
          this.replace(lv, lo, hi, nf); nf.forEach(f => add.push(f.id));
        } else { tl = left; tr = right; tlo = lo; thi = hi; }
      }
      const merged = mergeRuns(inputs, !this.deeperOverlap(j, a, b));
      let out;
      if (blind) {
        out = [];
        if (tl && tl.n) out.push(this.mkFile(tl, 'r'));
        out.push(...this.chunk(merged, 'fixed', 'q'));
        if (tr && tr.n) out.push(this.mkFile(tr, 'r'));
      } else out = this.chunk(concatRuns([tl, merged, tr]), 'even', 'q');
      for (const f of out) w += f.n;
      this.replace(j, tlo, thi, out); out.forEach(f => add.push(f.id));
      return { i, j, w, add };
    }

    // --- observation
    metrics() {
      const st = this.st, E = this.E, L = this.levels.length; let stored = 0, files = 0, debt = 0;
      for (let i = 0; i < L; i++) { stored += this.levels[i].size; files += this.levels[i].files.length; if (i < L - 1) debt += this.levels[i].size * (L - 1 - i); }
      return {
        levels: L, files,
        sa: (stored + this.buf.size) / Math.max(1, this.live),
        debtBytes: debt * E,
        writesBytes: (st.wFlush + st.wComp + st.wRQ) * E,
        rqReadsBytes: st.rRQ * E, rqWasteBytes: st.rqWaste * E,
      };
    }
    snapshot() {
      const lat = this.latest;
      return {
        levels: this.levels.map((lv, i) => ({
          cap: this.cap(i), size: lv.size,
          files: lv.files.map(f => {
            let stale = 0, tomb = 0;
            for (let x = 0; x < f.n; x++) { if (f.t[x]) tomb++; else if (lat[f.k[x]] !== f.s[x]) stale++; }
            return { id: f.id, min: f.min, max: f.max, n: f.n, stale, tomb, tag: f.tag };
          }),
        })),
      };
    }
  }

  // --------------------------------------------------------------- workload
  /** Phase: {n, mix:{ins,upd,del,rq,pq}, sel, dist:'uniform'|'hot', hotFrac, hotProb, anyKey} */
  function* genOps(spec, seed) {
    const rnd = mulberry32(seed >>> 0 || 1);
    const K = spec.keySpace;
    const perm = new Int32Array(K); for (let i = 0; i < K; i++) perm[i] = i;
    for (let i = K - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
    let nIns = 0;
    for (const ph of spec.phases) {
      const mix = ph.mix;
      const tot = (mix.ins || 0) + (mix.upd || 0) + (mix.del || 0) + (mix.rq || 0) + (mix.pq || 0);
      const hotW = Math.max(1, Math.round((ph.hotFrac || 0.1) * K));
      const hot0 = Math.max(0, Math.min(K - hotW, Math.round(0.5 * K - hotW / 2)));
      const pickKey = () => {
        if (ph.dist === 'hot' && rnd() < (ph.hotProb || 0.8)) return hot0 + Math.floor(rnd() * hotW);
        return nIns > 0 && nIns < K && !ph.anyKey ? perm[Math.floor(rnd() * nIns)] : Math.floor(rnd() * K);
      };
      for (let c = 0; c < ph.n; c++) {
        let x = rnd() * tot; let op;
        if ((x -= mix.ins || 0) < 0) op = 'ins'; else if ((x -= mix.upd || 0) < 0) op = 'upd'; else if ((x -= mix.del || 0) < 0) op = 'del'; else if ((x -= mix.rq || 0) < 0) op = 'rq'; else op = 'pq';
        if (op === 'ins') { if (nIns < K) { yield { op: 'put', k: perm[nIns++] }; continue; } op = 'upd'; }
        if ((op === 'upd' || op === 'del') && nIns === 0) { yield { op: 'put', k: perm[nIns++] }; continue; }
        if (op === 'upd') { yield { op: 'put', k: pickKey() }; continue; }
        if (op === 'del') { yield { op: 'del', k: pickKey() }; continue; }
        if (op === 'pq') { yield { op: 'pq', k: pickKey() }; continue; }   // point queries leave the tree unchanged
        const len = Math.max(1, Math.round((ph.sel || 0.1) * K));
        let a;
        if (ph.dist === 'hot' && rnd() < (ph.hotProb || 0.8)) a = hot0 + Math.floor(rnd() * Math.max(1, hotW - Math.min(len, hotW)));
        else a = Math.floor(rnd() * Math.max(1, K - len));
        yield { op: 'rq', a, b: Math.min(K - 1, a + len - 1) };
      }
    }
  }
  function countOps(spec) { return spec.phases.reduce((s, p) => s + p.n, 0); }

  return { Engine, KINDS, DEFAULT_CFG, genOps, countOps };
});

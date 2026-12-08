/* Real runs: RocksDB and RangeReduce measured on the real engines, live, through the local
   server (backend/server.py), which drives the shipped binaries. Nothing is stored: a run's
   results live in this page until the next run or a reload. */
window.RRReal = (function () {
  'use strict';
  const RR = window.RR;
  const { $, $$, esc, COLORS, fmtB, fmtN, lineChart, chartSkeleton, drawTree } = RR;
  const KINDS = ['rocksdb', 'rangereduce'];
  const NAME = { rocksdb: 'RocksDB', rangereduce: RR.DEMO.name };
  const K = 10000;                                   // x resolution of the tree drawings
  const sw = k => `<span class="swatch" style="color:${COLORS[k]}"></span>`;

  // ------------------------------------------------------------ the local server
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) && location.protocol.startsWith('http');
  const BASES = [...new Set([local ? location.origin : null, 'http://localhost:8765'].filter(Boolean))];
  const S = { api: null, health: null };
  const timeout = ms => (window.AbortSignal && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;
  async function probe() {
    for (const b of BASES) {
      try { const r = await fetch(b + '/api/health', { cache: 'no-store', signal: timeout(1500) }); if (r.ok) { S.api = b; S.health = await r.json(); return true; } } catch (e) { /* not running */ }
    }
    S.api = null; S.health = null; return false;
  }

  // ------------------------------------------------------------ settings (the same shape backend/rrdemo.py uses)
  const LSM = { renaming: true, entry_size: 128, key_frac: 0.125, entries_per_page: 32, pages_per_file: 1024 };
  function settingsOf(p) {
    const lsm = Object.assign({ T: p.T, rho: p.rhoF }, LSM);
    const workload = p.spec ? { spec: p.spec } : { size_mb: p.K / 16, skew: p.dist === 'hot' ? 'hot' : 'uniform', upd: p.upd, dele: p.del, rq: p.rq, sel: p.sel };
    return { workload, lsm, samples: 150 };
  }
  /** The tectonic spec for the page's custom phases: one group per phase, run in order; tectonic mixes the
      operations inside a group. Updates and deletes are per key inserted so far; skewed phases pick keys from
      Normal(0.5, 0.06), as the skewed preset does. */
  function tectonicOf(phases) {
    const E = LSM.entry_size, kl = Math.max(4, Math.round(E * LSM.key_frac)), vl = Math.max(1, E - kl);
    let keys = 0; const groups = [];
    for (const x of phases) {
      const ins = Math.round(x.mb * 1048576 / E); keys += ins;
      const pick = x.dist === 'hot' ? { normal: { mean: 0.5, std_dev: 0.06 } } : { uniform: { min: 0, max: 1 } };
      const g = {}, upd = Math.round(x.upd * keys), del = Math.round(x.del * keys);
      if (ins) g.inserts = { op_count: ins, key: { uniform: { len: kl } }, val: { uniform: { len: vl } } };
      if (upd) g.updates = { op_count: upd, val: { uniform: { len: vl } }, selection: pick };
      if (del) g.point_deletes = { op_count: del, selection: pick };
      if (x.pq) g.point_queries = { op_count: x.pq, selection: pick };
      if (x.rq) g.range_queries = Object.assign({ op_count: x.rq, selectivity: x.sel, range_format: 'StartEnd' }, x.dist === 'hot' ? { selection: pick } : {});
      if (Object.keys(g).length) groups.push(g);
    }
    return { sections: [{ groups }] };
  }

  // ------------------------------------------------------------ how long a live run will take
  // A rough model fitted to measured runs of the shipped binaries: each write (insert, update,
  // delete) costs ~130 µs including the flushes and compactions it causes, a range query
  // ~0.4 µs per entry it scans, tectonic ~3 µs per operation. `speed` rescales it to this
  // machine after each finished run (kept in memory only).
  const COST = { write: 130e-6, scan: 0.4e-6, point: 20e-6, gen: 3e-6, start: 3, together: 1.15 };
  const EPL = 32 * 1024 / 2;              // RangeReduce merges only if each level holds >= half a file (B·P/2 entries) of the range
  let speed = 1;
  function shapeOf(st) {
    const w = st.workload, l = st.lsm;
    if (!w.spec) {
      const n = Math.round(w.size_mb * 1048576 / l.entry_size), writes = n + Math.round(w.upd * n);
      return { n, writes, pq: 0, ops: writes + w.rq, scan: w.rq * w.sel * n, perRq: w.sel * n, entry: l.entry_size };
    }
    let n = 0, writes = 0, rq = 0, pq = 0, scan = 0, perRq = 0;
    const num = v => typeof v === 'number' ? v : 0;
    for (const sec of w.spec.sections || []) for (const g of sec.groups || []) {
      if (g.inserts) { n += num(g.inserts.op_count); writes += num(g.inserts.op_count); }
      for (const k of ['updates', 'point_deletes', 'merges']) if (g[k]) writes += num(g[k].op_count);
      if (g.point_queries) pq += num(g.point_queries.op_count);
      if (g.range_queries) { const c = num(g.range_queries.op_count), s = typeof g.range_queries.selectivity === 'number' ? g.range_queries.selectivity : 0.01; rq += c; scan += c * s * n; perRq = Math.max(perRq, s * n); }
    }
    return { n, writes, pq, ops: writes + rq + pq, scan, perRq, entry: st.lsm.entry_size };
  }
  /** Estimated wall time (s) and disk use (bytes) of a live run, and whether RangeReduce is likely to merge. */
  function estimate(st) {
    const s = shapeOf(st);
    const engine = s.writes * COST.write + s.pq * COST.point + s.scan * 1.1 * COST.scan + COST.start;
    const seconds = (s.ops * COST.gen + COST.together * engine) * speed;   // both engines at once
    const disk = s.ops * (s.entry + 6) + 2 * s.n * s.entry * 1.5;
    return { seconds, disk, perRq: s.perRq, merges: !s.scan || s.perRq >= 2 * EPL };
  }
  function calibrate(run) {
    if (!run || !run.engines) return;
    const t = KINDS.map(k => (run.engines[k].end || {}).t || 0); if (!t[0] || !t[1]) return;
    const actual = Math.max(t[0], t[1]) / 1000;
    const s = shapeOf(run.settings), engine = s.writes * COST.write + s.scan * 1.1 * COST.scan + COST.start;
    const predicted = COST.together * engine;
    if (predicted > 5) speed = Math.min(20, Math.max(0.05, speed * 0.4 + (actual / predicted) * 0.6));
  }
  const calibrated = () => speed !== 1;

  // ------------------------------------------------------------ run data
  const emptyEngine = () => ({ samples: { op: [], t: [], debt: [], pending: [], sst: [], live: [], sa: [], cr: [], cw: [], fw: [], rrw: [], files: [] }, ops: [], rq: { read: [], ret: [], us: [], rr: [], rrw: [] }, trees: [], rrfiles: {}, end: null, settled: null });
  function prepare(run) {
    run.rqOps = run.rqs.map(r => r[0]);
    for (const k of KINDS) {
      const e = run.engines[k]; e.rqFiles = {};
      for (const [num, i] of Object.entries(e.rrfiles || {})) (e.rqFiles[i] = e.rqFiles[i] || []).push(+num);
    }
    const lv = new Set();
    for (const k of KINDS) { const e = run.engines[k]; for (const t of e.trees.concat(e.end ? [e.end.tree] : [])) for (const [l] of t.levels) lv.add(l); }
    run.levelList = [...lv].sort((a, b) => a - b);
    return run;
  }
  function upto(arr, c) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= c) lo = m + 1; else hi = m; } return lo; }

  // ------------------------------------------------------------ view state
  const V = { run: null, src: null, live: false, es: null, cur: 0, playing: false, last: 0, rate: 1, band: null, status: '', error: null, empty: null, lastStats: 0, dirtyLevels: false };
  let host = null;                                    // callbacks from app.js: { onChange, isOpen }
  const changed = () => host && host.onChange();

  function cursorOf(k) {
    const run = V.run, e = run.engines[k];
    if (!V.live) return V.cur;
    if (e.end) return run.total_ops;
    return e.samples.op.length ? e.samples.op[e.samples.op.length - 1] : 0;
  }
  function viewOf(k) {
    const run = V.run, e = run.engines[k], c = cursorOf(k);
    const fin = !!e.end && c >= run.total_ops;
    const si = upto(e.samples.op, c) - 1;
    const pt = fin ? e.end : (si >= 0 ? Object.fromEntries(Object.keys(e.samples).map(f => [f, e.samples[f][si]])) : null);
    const nrq = Math.min(e.rq.read.length, upto(run.rqOps, c));
    let tree = null;
    if (fin) tree = e.end.tree; else { let lo = 0, hi = e.trees.length; while (lo < hi) { const m = (lo + hi) >> 1; if (e.trees[m].op <= c) lo = m + 1; else hi = m; } tree = lo ? e.trees[lo - 1] : null; }
    return { e, c, fin, si, pt, nrq, tree };
  }
  function progress() {
    const run = V.run; if (!run || !run.total_ops) return 0;
    if (V.live) return Math.min(1, (cursorOf('rocksdb') + cursorOf('rangereduce')) / (2 * run.total_ops));   // load included
    const work = Math.max(1, run.total_ops - run.load_ops);
    return Math.max(0, Math.min(1, (cursorOf('rocksdb') - run.load_ops) / work));
  }

  // ------------------------------------------------------------ start a run on the local server
  async function start(p, opts) {
    stop(true);
    opts = opts || {};
    V.empty = null; V.error = null;
    if (!S.api) await probe();
    if (!S.api) { V.run = null; V.empty = 'noserver'; changed(); return false; }
    return startLive(settingsOf(p), opts.label);
  }
  async function startLive(st, label) {
    V.status = 'Starting…'; changed();
    let r, j;
    const body = { settings: st, label };
    try { r = await fetch(S.api + '/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); j = await r.json(); }
    catch (e) { V.error = 'Lost the local server. Is it still running?'; await probe(); changed(); return false; }
    if (!r.ok) { V.error = j.error || 'The server refused the run.'; changed(); return false; }
    V.run = { id: j.id, label: label || '', settings: st, total_ops: 0, load_ops: 0, rqs: [], rqOps: [], entry_bytes: st.lsm.entry_size, engines: { rocksdb: emptyEngine(), rangereduce: emptyEngine() }, levelList: [], created: new Date().toISOString(), machine: { os: 'this machine' } };
    for (const k of KINDS) V.run.engines[k].rqFiles = {};
    V.src = 'live'; V.live = true; V.playing = true;
    const es = new EventSource(S.api + '/api/events?id=' + encodeURIComponent(j.id)); V.es = es;
    const on = (name, fn) => es.addEventListener(name, ev => { fn(JSON.parse(ev.data)); changed(); });
    on('status', d => { V.status = d.text; });
    on('workload', d => { Object.assign(V.run, { total_ops: d.total, load_ops: d.load, counts: d.counts, rqs: d.rqs, entry_bytes: d.entry_bytes }); V.run.rqOps = d.rqs.map(x => x[0]); });
    on('sample', d => {
      const e = V.run.engines[d.engine];
      if (d.type === 'sample') { for (const f in e.samples) e.samples[f].push(d.point[f]); e.ops.push(d.ops); e.trees.push(d.tree); if (e.trees.length > 600) e.trees = e.trees.filter((_, i) => i % 2 === 0 || i === e.trees.length - 1); }
      else e[d.type] = Object.assign({}, d.point, { ops: d.ops, tree: d.tree });
      for (const [l] of d.tree.levels) if (!V.run.levelList.includes(l)) { V.run.levelList.push(l); V.run.levelList.sort((a, b) => a - b); }
    });
    on('rq', d => {
      const e = V.run.engines[d.engine];
      e.rq.read.push(d.read); e.rq.ret.push(d.ret); e.rq.us.push(d.us); e.rq.rr.push(d.rr); e.rq.rrw.push(d.rrw);
      if (d.new && d.new.length) { e.rqFiles[d.i] = d.new; for (const n of d.new) e.rrfiles[n] = d.i; }
      const q = V.run.rqs[d.i]; if (q) V.band = { a: q[1] * K, b: q[2] * K, t: performance.now() };
    });
    on('done', async () => {
      es.close(); V.es = null;
      try { const rr = await fetch(S.api + '/api/result?id=' + encodeURIComponent(j.id), { cache: 'no-store' }); if (rr.ok) { V.run = prepare(await rr.json()); } } catch (e) { /* keep the streamed data */ }
      V.live = false; V.src = 'live-done'; V.cur = V.run.total_ops; V.playing = false; V.status = '';
      calibrate(V.run);
      changed();
    });
    on('failed', d => { es.close(); V.es = null; V.live = false; V.playing = false; V.error = d.text === 'Stopped' ? null : d.text; V.status = d.text === 'Stopped' ? 'Stopped' : ''; });
    es.onerror = () => { if (es.readyState === 2 && V.live) { V.live = false; V.playing = false; V.error = 'Lost the connection to the local server.'; changed(); } };
    return true;
  }
  function stop(silent) {
    if (V.es) { V.es.close(); V.es = null; if (S.api && V.live) fetch(S.api + '/api/stop', { method: 'POST' }).catch(() => {}); }
    V.live = false; V.playing = false; if (!silent) changed();
  }
  function reset() { stop(true); V.run = null; V.empty = null; V.error = null; V.status = ''; changed(); }
  function play() { if (!V.run || V.live) return; if (V.cur >= V.run.total_ops) V.cur = V.run.load_ops; V.playing = true; V.last = 0; changed(); }
  function pause() { if (V.live) return; V.playing = false; changed(); }
  function finish() { if (!V.run || V.live) return; V.cur = V.run.total_ops; V.playing = false; changed(); draw(); stats(true); }

  function status() {
    const run = V.run, ran = !!run;
    const end = !!run && !V.live && V.cur >= run.total_ops;
    return { ran, end, playing: V.live || V.playing, live: V.live, pct: Math.round(progress() * 100), empty: V.empty, error: V.error, status: V.status, src: V.src };
  }

  // ------------------------------------------------------------ drawing: the two trees
  function snapOf(k, tree) {
    const run = V.run, e = run.engines[k], l = run.settings.lsm, buf = l.entries_per_page * l.pages_per_file * l.entry_size;
    const byLevel = new Map((tree ? tree.levels : []).map(x => [x[0], x[1]]));
    return {
      levels: run.levelList.map(lvl => {
        const files = byLevel.get(lvl); if (!files) return null;
        return { lvl, cap: lvl === 0 ? buf : buf * Math.pow(l.T, lvl), size: files.reduce((a, f) => a + f[3], 0),
          files: files.map(f => ({ id: f[0], min: f[1] * K, max: f[2] * K - 1, n: Math.max(1, f[4]), stale: 0, tomb: Math.min(f[5], f[4]), ghost: 0, size: f[3], tag: e.rrfiles[f[0]] !== undefined ? 'q' : '' })) };
      }),
    };
  }
  function tipFor(k) {
    return h => { const f = h.f; return `${NAME[k]}\nLevel ${h.lv.lvl}, file ${f.id}\nKeys ${Math.round(f.min / K * 100)}% to ${Math.round((f.max + 1) / K * 100)}%\n${fmtB(f.size)}, ${fmtN(f.n)} entries${f.tomb ? `, ${fmtN(f.tomb)} tombstones` : ''}${f.tag === 'q' ? '\nWritten by a range query' : ''}`; };
  }
  function draw(now) {
    if (!V.run) return; now = now || performance.now();
    const run = V.run, rows = Math.max(3, run.levelList.length), l = run.settings.lsm;
    const labels = run.levelList.map(x => 'L' + x); let nx = run.levelList.length ? run.levelList[run.levelList.length - 1] + 1 : 0; while (labels.length < rows) labels.push('L' + nx++);
    $$('#twins .twin').forEach((el, i) => {
      const k = KINDS[i], v = viewOf(k), snap = snapOf(k, v.tree);
      el.querySelector('.treebox').style.height = (rows * 46 + 12) + 'px';
      el.querySelector('em').classList.remove('on');
      const hl = new Map(); for (const lv of snap.levels) if (lv) for (const f of lv.files) if (f.tag === 'q') hl.set(f.id, { static: true });
      const band = V.band ? { a: V.band.a, b: V.band.b, alpha: Math.max(0, 1 - (now - V.band.t) / 1500) } : null;
      drawTree(el.querySelector('canvas'), snap, { color: COLORS[k], K, rows, hl, now, band, labels, fileEntries: l.entries_per_page * l.pages_per_file, tipFn: tipFor(k) });
    });
  }

  // ------------------------------------------------------------ the numbers: table and plots
  const sum = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s; };
  function pctl(a, n, p) { if (!n) return 0; const b = a.slice(0, n).sort((x, y) => x - y); return b[Math.min(n - 1, Math.floor(p * (n - 1) + 0.5))]; }
  function thin(pts, max) { if (pts.length <= max) return pts; const out = [], step = pts.length / max; for (let i = 0; i < max; i++) out.push(pts[Math.floor(i * step)]); out.push(pts[pts.length - 1]); return out; }
  function rolling(xs, ys, n, w) { const out = []; let s = 0; for (let i = 0; i < n; i++) { s += ys[i]; if (i >= w) s -= ys[i - w]; if (i >= w - 1) out.push([xs[i], s / w]); } return out; }
  const msf = v => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ms';
  const secf = ms => ms >= 60000 ? `${Math.floor(ms / 60000)} min ${Math.round(ms % 60000 / 1000)} s` : (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' s';

  function stats(force) {
    if (!V.run || !V.run.total_ops) return;
    const now = performance.now(); if (!force && now - V.lastStats < 400) return; V.lastStats = now;
    const run = V.run, E = run.entry_bytes || 128, L0 = run.load_ops, work = run.total_ops - L0;
    const pct = progress();
    RR.setProgress(pct);
    const vs = KINDS.map(viewOf);
    const M = vs.map(v => {
      const q = v.e.rq, n = v.nrq, p = v.pt || {}, rd = sum(q.read, n), rt = sum(q.ret, n);
      return { n, read: rd * E, stale: (rd - rt) * E, lat: n ? sum(q.us, n) / n / 1000 : NaN, p99: pctl(q.us, n, 0.99) / 1000, trig: sum(q.rr, n), rrw: sum(q.rrw, n),
        cw: p.cw || 0, fw: p.fw || 0, total: (p.cw || 0) + (p.fw || 0) + (p.rrw || 0), debt: p.debt || 0, sa: p.sa || 0, files: p.files || 0, levels: v.tree ? v.tree.levels.length : 0, t: p.t || 0 };
    });
    const nrqAll = run.rqs.length;
    const rows = [
      ['RQs run', m => `${fmtN(m.n)} of ${fmtN(nrqAll)}`, null],
      ['Data read by RQs', m => fmtB(m.read), 'read'],
      ['Stale data read by RQs', m => fmtB(m.stale), 'stale'],
      ['RQ latency, mean', m => isFinite(m.lat) ? msf(m.lat) : '–', 'lat'],
      ['RQ latency, p99', m => m.n ? msf(m.p99) : '–', 'p99'],
      ['RQs that merged', (m, k) => k === 'rocksdb' ? '–' : `${fmtN(m.trig)} (${m.n ? Math.round(m.trig / m.n * 100) : 0}%)`, null],
      ['Data written by RQs', (m, k) => k === 'rocksdb' ? '–' : fmtB(m.rrw), null],
      ['Written by compactions', m => fmtB(m.cw), 'cw'],
      ['Written by flushes', m => fmtB(m.fw), null],
      ['Total data written', m => fmtB(m.total), 'total'],
      ['Compaction debt', m => fmtB(m.debt), 'debt'],
      ['Space amplification', m => m.sa ? m.sa.toFixed(3) : '–', 'sa'],
      ['Files', m => fmtN(m.files), 'files'],
      ['Levels', m => fmtN(m.levels), null],
      ['Time', m => secf(m.t), null],
    ];
    const done = vs.map(v => Math.max(0, v.c - L0));
    const cap = `Total operations: ${fmtN(work)}`;
    $('#w-stats').innerHTML = `<caption>${esc(cap)}</caption><thead><tr><th></th>${KINDS.map(k => `<th>${sw(k)}${esc(NAME[k])}</th>`).join('')}</tr></thead><tbody>` +
      rows.map(([label, f, key]) => {
        const vals = key ? M.map(m => m[key]) : null; const best = vals && vals.every(isFinite) ? Math.min(...vals) : null; const tie = vals && vals.every(x => x === vals[0]);
        return `<tr><td>${esc(label)}</td>${M.map((m, i) => `<td class="${key && !tie && best !== null && vals[i] === best && done[0] > 0 ? 'win' : ''}">${esc(f(m, KINDS[i]))}</td>`).join('')}</tr>`;
      }).join('') + '</tbody>';

    // plots: placeholders while the run is going, the real thing once it's done
    const nb = $('#r-cards-note');
    if (V.live) { $$('.res-cards .card.real-only .chart').forEach(chartSkeleton); if (nb) nb.textContent = 'The plots appear when both engines finish.'; return; }
    const series = fn => KINDS.map((k, i) => ({ kind: k, name: NAME[k], pts: fn(vs[i], k) }));
    const rqX = (v) => run.rqOps.slice(0, v.nrq).map(o => o - L0);
    const w = Math.max(5, Math.round(nrqAll / 40));
    if (nb) nb.textContent = `Latency and entries read are rolling means over ${w} range queries (RQs). The latency CDF stops at the 99th percentile.`;
    const common = { xfmt: v => `${fmtN(Math.round(v))} operations`, xlabel: 'Operations', xkind: 'count', legend: false };
    lineChart($('#r-lat'), Object.assign({ series: series(v => thin(rolling(rqX(v), v.e.rq.us.map(u => u / 1000), v.nrq, w), 300)), yfmt: x => msf(x), ylabel: 'RQ latency', yunit: 'ms', label: `Range query latency, rolling mean of ${w} queries` }, common));
    lineChart($('#r-cdf'), { series: series(v => { const n = v.nrq; if (!n) return []; const b = v.e.rq.us.slice(0, n).sort((x, y) => x - y), top = Math.floor((n - 1) * 0.99); const pts = []; const step = Math.max(1, Math.floor(top / 200)); for (let i = 0; i <= top; i += step) pts.push([b[i] / 1000, (i + 1) / n]); pts.push([b[top] / 1000, (top + 1) / n]); return pts; }),
      yfmt: x => (x * 100).toFixed(0) + '% of queries', ytick: x => String(+(x * 100).toFixed(4)), ylabel: 'RQs at or below', yunit: '%', xfmt: x => msf(x), xlabel: 'RQ latency', xunit: 'ms', legend: false, label: 'Range query latency CDF, up to the 99th percentile' });
    lineChart($('#r-read'), Object.assign({ series: series(v => thin(rolling(rqX(v), v.e.rq.read, v.nrq, w), 300)), yfmt: x => fmtN(x) + ' entries', ylabel: 'Entries read per RQ', ykind: 'count', label: `Entries read per range query, rolling mean of ${w} queries` }, common));
    lineChart($('#r-waste'), Object.assign({ series: series(v => { const out = []; let s = 0; const xs = rqX(v); for (let i = 0; i < v.nrq; i++) { s += (v.e.rq.read[i] - v.e.rq.ret[i]) * E; out.push([xs[i], s]); } return thin(out, 300); }), yfmt: fmtB, bytes: true, ylabel: 'Stale data read by RQs', label: 'Stale data read by range queries, cumulative' }, common));
    const samp = (v, fn) => { const s = v.e.samples, pts = []; for (let i = 0; i <= v.si; i++) if (s.op[i] >= L0) pts.push([s.op[i] - L0, fn(s, i)]); if (v.fin && v.e.end) pts.push([work, fn(Object.fromEntries(Object.keys(s).map(f => [f, [v.e.end[f]]])), 0)]); return pts; };
    lineChart($('#r-debt'), Object.assign({ series: series(v => samp(v, (s, i) => s.debt[i])), yfmt: fmtB, bytes: true, ylabel: 'Compaction debt', label: 'Compaction debt: data above the last level' }, common));
    const saPts = series(v => samp(v, (s, i) => s.sa[i]));
    let saMin = Infinity; for (const s of saPts) for (const p of s.pts) if (p[1] > 0) saMin = Math.min(saMin, p[1]);
    lineChart($('#r-sa'), Object.assign({ series: saPts, yfmt: x => x.toFixed(3), ylabel: 'Space amplification', ymin: isFinite(saMin) ? Math.max(0, Math.floor(saMin * 10) / 10 - 0.1) : 1, label: 'Space amplification' }, common));
    lineChart($('#r-disk'), Object.assign({ series: series(v => samp(v, (s, i) => s.sst[i])), yfmt: fmtB, bytes: true, ylabel: 'Data on disk', label: 'Data on disk: all SST files' }, common));
    lineChart($('#r-writes'), Object.assign({ series: series(v => samp(v, (s, i) => s.cw[i] + s.fw[i] + s.rrw[i])), yfmt: fmtB, bytes: true, ylabel: 'Data written', label: 'Data written by flushes, compactions and range queries, cumulative' }, common));
    lineChart($('#r-tput'), Object.assign({ series: series(v => { const s = v.e.samples, pts = []; for (let i = 1; i <= v.si; i++) { if (s.op[i] < L0) continue; const dt = s.t[i] - s.t[i - 1]; if (dt > 0) pts.push([s.op[i] - L0, (s.op[i] - s.op[i - 1]) / dt * 1000]); } const sm = []; for (let i = 0; i < pts.length; i++) { const a = pts.slice(Math.max(0, i - 2), i + 1); sm.push([pts[i][0], a.reduce((x, p) => x + p[1], 0) / a.length]); } return sm; }), yfmt: x => fmtN(x) + ' ops/s', ylabel: 'Throughput', ykind: 'count', yunit: 'ops/s', label: 'Throughput, operations per second' }, common));
    lineChart($('#r-files'), Object.assign({ series: series(v => samp(v, (s, i) => s.files[i])), yfmt: x => fmtN(x) + ' files', ylabel: 'Files on disk', label: 'Files on disk' }, common));
  }

  function note() {
    const el = $('#real-note'); if (!el) return;
    const run = V.run;
    if (V.error) { el.className = 'real-note warn'; el.innerHTML = esc(V.error); return; }
    if (V.live) {
      const st = (V.status || '').replace(/\.$/, '');
      el.className = 'real-note';
      el.innerHTML = `${st ? `<b>${esc(st)}.</b> ` : ''}Both engines share this machine, so latency and throughput include contention.`;
      return;
    }
    if (!run) { el.className = 'real-note'; el.textContent = V.status || ''; return; }
    el.className = 'real-note'; el.innerHTML = `RocksDB 8.5 and ${esc(RR.DEMO.name)}${run.label ? ` (${esc(run.label)})` : ''} on ${esc(run.machine ? `${run.machine.os} ${run.machine.cpu || ''}`.trim() : 'this machine')}, run side by side on the same tectonic workload. Each box is an SST file: its width is the file's key range, its height how many entries it holds.`;
  }

  function loop(now) {
    if (V.playing && V.run && !V.live) {
      const dt = V.last ? Math.min(100, now - V.last) : 16;
      const before = V.cur; V.cur = Math.min(V.run.total_ops, V.cur + dt / 1000 * V.rate);
      const i0 = upto(V.run.rqOps, before), i1 = upto(V.run.rqOps, V.cur);
      if (i1 > i0) { const q = V.run.rqs[i1 - 1]; V.band = { a: q[1] * K, b: q[2] * K, t: now }; }
      if (V.cur >= V.run.total_ops) { V.playing = false; stats(true); changed(); }
    }
    V.last = now;
    if ((V.playing || V.live) && now - (V.lastChange || 0) > 500) { V.lastChange = now; changed(); }
    if (V.run && host && host.isOpen() && host.mode() === 'real') { draw(now); stats(false); note(); }
    requestAnimationFrame(loop);
  }

  function init(h) { host = h; requestAnimationFrame(loop); }
  return { init, probe, state: S, view: V, settingsOf, tectonicOf, estimate, calibrated, start, stop, reset, play, pause, finish, status, draw, stats, note };
})();

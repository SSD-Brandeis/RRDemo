/* Real runs: RocksDB and RangeReduce measured on the real engines.
   A run is either replayed from data/runs/ (recorded with backend/rrdemo.py) or run live
   through the local server (backend/server.py), which drives the shipped binaries. */
window.RRReal = (function () {
  'use strict';
  const RR = window.RR;
  const { $, $$, esc, COLORS, fmtB, fmtN, lineChart, drawTree } = RR;
  const KINDS = ['rocksdb', 'rangereduce'];
  const NAME = { rocksdb: 'RocksDB', rangereduce: RR.DEMO.name };
  const K = 10000;                                   // x resolution of the tree drawings
  const sw = k => `<span class="swatch" style="color:${COLORS[k]}"></span>`;

  // ------------------------------------------------------------ the local server and the recorded runs
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) && location.protocol.startsWith('http');
  const BASES = [...new Set([local ? location.origin : null, 'http://localhost:8765'].filter(Boolean))];
  const S = { api: null, health: null, index: { runs: [] } };
  const timeout = ms => (window.AbortSignal && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;
  async function probe() {
    for (const b of BASES) {
      try { const r = await fetch(b + '/api/health', { cache: 'no-store', signal: timeout(1500) }); if (r.ok) { S.api = b; S.health = await r.json(); return true; } } catch (e) { /* not running */ }
    }
    S.api = null; S.health = null; return false;
  }
  async function loadIndex() {
    try { const r = await fetch('data/runs/index.json', { cache: 'no-store' }); S.index = r.ok ? await r.json() : { runs: [] }; } catch (e) { S.index = { runs: [] }; }
    return S.index;
  }

  // ------------------------------------------------------------ settings (the same shape backend/rrdemo.py uses)
  const LSM = { renaming: true, entry_size: 128, key_frac: 0.125, entries_per_page: 32, pages_per_file: 1024 };
  function settingsOf(p) {
    const lsm = Object.assign({ T: p.T, rho: p.rhoF }, LSM);
    const workload = p.spec ? { spec: p.spec } : { size_mb: p.K / 16, skew: p.dist === 'hot' ? 'hot' : 'uniform', upd: p.upd, dele: p.del, rq: p.rq, sel: p.sel };
    return { workload, lsm, samples: 150 };
  }
  /** The tectonic spec rrdemo.build_spec() makes for these settings, to start a custom spec from. */
  function specOf(st) {
    const w = st.workload, l = st.lsm, n = Math.round(w.size_mb * 1048576 / l.entry_size);
    const kl = Math.max(4, Math.round(l.entry_size * l.key_frac)), vl = Math.max(1, l.entry_size - kl);
    const writes = Math.round(w.upd * n), dels = Math.round(writes * w.dele), ups = writes - dels;
    const mixed = {};
    if (ups) mixed.updates = { op_count: ups, val: { uniform: { len: vl } }, selection: { uniform: { min: 0, max: 1 } } };
    if (dels) mixed.point_deletes = { op_count: dels, selection: { uniform: { min: 0, max: 1 } } };
    if (w.rq) { mixed.range_queries = { op_count: w.rq, selectivity: w.sel, range_format: 'StartEnd' }; if (w.skew === 'hot') mixed.range_queries.selection = { normal: { mean: 0.5, std_dev: 0.06 } }; }
    return { sections: [{ groups: [{ inserts: { op_count: n, key: { uniform: { len: kl } }, val: { uniform: { len: vl } } } }, mixed] }] };
  }
  const near = (a, b) => (typeof a === 'number' && typeof b === 'number') ? Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) : a === b;
  function matches(st, key) {
    if (!key || !key.workload || st.workload.spec || 'entries' in key.workload) return false;
    for (const k of ['size_mb', 'skew', 'upd', 'dele', 'rq', 'sel']) if (!near(st.workload[k], key.workload[k])) return false;
    for (const k of ['T', 'rho', 'renaming', 'entry_size', 'key_frac', 'entries_per_page', 'pages_per_file']) if (!near(st.lsm[k], key.lsm[k])) return false;
    return true;
  }
  const findRecorded = st => S.index.runs.slice().reverse().find(r => matches(st, r.key)) || null;
  const runById = id => S.index.runs.find(r => r.id === id) || null;

  // ------------------------------------------------------------ run data
  const emptyEngine = () => ({ samples: { op: [], t: [], debt: [], sst: [], live: [], sa: [], cr: [], cw: [], fw: [], rrw: [], files: [] }, ops: [], rq: { read: [], ret: [], us: [], rr: [], rrw: [] }, trees: [], rrfiles: {}, end: null, settled: null });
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

  // ------------------------------------------------------------ start a run: recorded, or live on the server
  async function start(p, opts) {
    stop(true);
    opts = opts || {};
    const st = settingsOf(p);
    V.empty = null; V.error = null;
    if (S.api && !opts.preferRecorded) return startLive(st, opts.label, opts.sequential);
    const rec = opts.pick ? runById(opts.pick) : (st.workload.spec ? null : findRecorded(st));
    if (!rec) { V.run = null; V.empty = st.workload.spec ? 'spec' : 'nomatch'; changed(); return false; }
    V.status = 'Loading the recorded run…'; changed();
    const r = await fetch('data/runs/' + rec.file, { cache: 'no-store' });
    if (!r.ok) { V.error = `Couldn't load ${rec.file} (${r.status}).`; changed(); return false; }
    V.run = prepare(await r.json()); V.src = 'recorded'; V.live = false;
    V.cur = V.run.load_ops; V.rate = Math.max(1, (V.run.total_ops - V.run.load_ops) / 24); V.status = '';
    play(); return true;
  }
  async function startLive(st, label, sequential) {
    V.status = 'Starting…'; changed();
    let r, j;
    const body = { settings: st, label }; if (typeof sequential === 'boolean') body.sequential = sequential;
    try { r = await fetch(S.api + '/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); j = await r.json(); }
    catch (e) { V.error = 'Lost the local server. Is it still running?'; await probe(); changed(); return false; }
    if (!r.ok) { V.error = j.error || 'The server refused the run.'; changed(); return false; }
    V.run = { id: j.id, label: label || '', settings: st, total_ops: 0, load_ops: 0, rqs: [], rqOps: [], entry_bytes: st.lsm.entry_size, engines: { rocksdb: emptyEngine(), rangereduce: emptyEngine() }, levelList: [], created: new Date().toISOString(), machine: { os: 'this machine' } };
    for (const k of KINDS) V.run.engines[k].rqFiles = {};
    V.src = 'live'; V.live = true; V.playing = true; V.sequential = !!j.sequential;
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
      await loadIndex(); changed();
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
  const xf = v => Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(Math.abs(v) >= 1e7 ? 0 : 1) + 'M' : Math.abs(v) >= 1000 ? (v / 1000).toFixed(Math.abs(v) >= 10000 ? 0 : 1) + 'k' : fmtN(v);
  const msf = v => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ms';
  const secf = ms => ms >= 60000 ? `${Math.floor(ms / 60000)} min ${Math.round(ms % 60000 / 1000)} s` : (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' s';

  function stats(force) {
    if (!V.run || !V.run.total_ops) return;
    const now = performance.now(); if (!force && now - V.lastStats < 400) return; V.lastStats = now;
    const run = V.run, E = run.entry_bytes || 128, L0 = run.load_ops, work = run.total_ops - L0;
    const pct = progress();
    $('#w-bar').style.width = (pct * 100).toFixed(1) + '%'; $('#w-pct').textContent = (pct * 100).toFixed(0) + '%';
    const vs = KINDS.map(viewOf);
    const M = vs.map(v => {
      const q = v.e.rq, n = v.nrq, p = v.pt || {}, rd = sum(q.read, n), rt = sum(q.ret, n);
      return { n, read: rd * E, stale: (rd - rt) * E, lat: n ? sum(q.us, n) / n / 1000 : NaN, p99: pctl(q.us, n, 0.99) / 1000, trig: sum(q.rr, n), rrw: sum(q.rrw, n),
        cw: p.cw || 0, fw: p.fw || 0, total: (p.cw || 0) + (p.fw || 0) + (p.rrw || 0), debt: p.debt || 0, sa: p.sa || 0, files: p.files || 0, levels: v.tree ? v.tree.levels.length : 0, t: p.t || 0 };
    });
    const nrqAll = run.rqs.length;
    const rows = [
      ['Range queries run', m => `${fmtN(m.n)} of ${fmtN(nrqAll)}`, null],
      ['Data read by range queries', m => fmtB(m.read), 'read'],
      ['Stale data read by range queries', m => fmtB(m.stale), 'stale'],
      ['Range query latency, mean', m => isFinite(m.lat) ? msf(m.lat) : '–', 'lat'],
      ['Range query latency, 99th percentile', m => m.n ? msf(m.p99) : '–', 'p99'],
      ['Range queries that merged', (m, k) => k === 'rocksdb' ? '–' : `${fmtN(m.trig)} (${m.n ? Math.round(m.trig / m.n * 100) : 0}%)`, null],
      ['Data written back by range queries', (m, k) => k === 'rocksdb' ? '–' : fmtB(m.rrw), null],
      ['Data written by compactions', m => fmtB(m.cw), 'cw'],
      ['Data written by flushes', m => fmtB(m.fw), null],
      ['Total data written', m => fmtB(m.total), 'total'],
      ['Compaction debt', m => fmtB(m.debt), 'debt'],
      ['Space amplification', m => m.sa ? m.sa.toFixed(3) : '–', 'sa'],
      ['Files', m => fmtN(m.files), 'files'],
      ['Levels', m => fmtN(m.levels), null],
      ['Time', m => secf(m.t), null],
    ];
    const done = vs.map(v => Math.max(0, v.c - L0));
    const where = (v, k) => !v.e.samples.op.length ? 'waiting to start' : v.c < L0 ? `loading the data, ${fmtN(v.c)} of ${fmtN(L0)} inserts` : v.fin ? 'finished' : `${fmtN(v.c - L0)} of ${fmtN(work)} workload operations`;
    const cap = V.live ? `Live on this machine. ${KINDS.map((k, i) => `${NAME[k]}: ${where(vs[i], k)}`).join('; ')}. The numbers cover the workload after the initial load.`
      : `After ${fmtN(Math.min(done[0], work))} of ${fmtN(work)} workload operations (the initial load is not counted). Lower value in bold.`;
    $('#w-stats').innerHTML = `<caption>${esc(cap)}</caption><thead><tr><th></th>${KINDS.map(k => `<th>${sw(k)}${esc(NAME[k])}</th>`).join('')}</tr></thead><tbody>` +
      rows.map(([label, f, key]) => {
        const vals = key ? M.map(m => m[key]) : null; const best = vals && vals.every(isFinite) ? Math.min(...vals) : null; const tie = vals && vals.every(x => x === vals[0]);
        return `<tr><td>${esc(label)}</td>${M.map((m, i) => `<td class="${key && !tie && best !== null && vals[i] === best && done[0] > 0 ? 'win' : ''}">${esc(f(m, KINDS[i]))}</td>`).join('')}</tr>`;
      }).join('') + '</tbody>';

    // plots
    const series = fn => KINDS.map((k, i) => ({ kind: k, name: NAME[k], pts: fn(vs[i], k) }));
    const rqX = (v) => run.rqOps.slice(0, v.nrq).map(o => o - L0);
    const w = Math.max(5, Math.round(nrqAll / 40));
    const common = { xfmt: xf, xlabel: 'Workload operations', legend: false };
    lineChart($('#r-lat'), Object.assign({ series: series(v => thin(rolling(rqX(v), v.e.rq.us.map(u => u / 1000), v.nrq, w), 300)), yfmt: (x, t) => msf(x), label: `Range query latency, rolling mean of ${w} queries` }, common));
    lineChart($('#r-cdf'), { series: series(v => { const n = v.nrq; if (!n) return []; const b = v.e.rq.us.slice(0, n).sort((x, y) => x - y), top = Math.floor((n - 1) * 0.99); const pts = []; const step = Math.max(1, Math.floor(top / 200)); for (let i = 0; i <= top; i += step) pts.push([b[i] / 1000, (i + 1) / n]); pts.push([b[top] / 1000, (top + 1) / n]); return pts; }),
      yfmt: (x, t) => t ? (x * 100).toFixed(0) + '% of queries' : x.toFixed(1), xfmt: x => msf(x), xlabel: 'Latency, up to the 99th percentile', legend: false, label: 'Range query latency CDF' });
    lineChart($('#r-read'), Object.assign({ series: series(v => thin(rolling(rqX(v), v.e.rq.read, v.nrq, w), 300)), yfmt: (x, t) => t ? fmtN(x) + ' entries' : xf(x), label: `Entries read per range query, rolling mean of ${w} queries` }, common));
    lineChart($('#r-waste'), Object.assign({ series: series(v => { const out = []; let s = 0; const xs = rqX(v); for (let i = 0; i < v.nrq; i++) { s += (v.e.rq.read[i] - v.e.rq.ret[i]) * E; out.push([xs[i], s]); } return thin(out, 300); }), yfmt: fmtB, bytes: true, label: 'Stale data read by range queries, cumulative' }, common));
    const samp = (v, fn) => { const s = v.e.samples, pts = []; for (let i = 0; i <= v.si; i++) if (s.op[i] >= L0) pts.push([s.op[i] - L0, fn(s, i)]); if (v.fin && v.e.end) pts.push([work, fn(Object.fromEntries(Object.keys(s).map(f => [f, [v.e.end[f]]])), 0)]); return pts; };
    lineChart($('#r-debt'), Object.assign({ series: series(v => samp(v, (s, i) => s.debt[i])), yfmt: fmtB, bytes: true, label: 'Compaction debt' }, common));
    const saPts = series(v => samp(v, (s, i) => s.sa[i]));
    let saMin = Infinity; for (const s of saPts) for (const p of s.pts) if (p[1] > 0) saMin = Math.min(saMin, p[1]);
    lineChart($('#r-sa'), Object.assign({ series: saPts, yfmt: (x, t) => t ? x.toFixed(3) : x.toFixed(2), ymin: isFinite(saMin) ? Math.max(0, Math.floor(saMin * 10) / 10 - 0.1) : 1, label: 'Space amplification' }, common));
    lineChart($('#r-writes'), Object.assign({ series: series(v => samp(v, (s, i) => s.cw[i] + s.fw[i] + s.rrw[i])), yfmt: fmtB, bytes: true, label: 'Data written by flushes, compactions and range queries, cumulative' }, common));
    lineChart($('#r-tput'), Object.assign({ series: series(v => { const s = v.e.samples, pts = []; for (let i = 1; i <= v.si; i++) { if (s.op[i] < L0) continue; const dt = s.t[i] - s.t[i - 1]; if (dt > 0) pts.push([s.op[i] - L0, (s.op[i] - s.op[i - 1]) / dt * 1000]); } const sm = []; for (let i = 0; i < pts.length; i++) { const a = pts.slice(Math.max(0, i - 2), i + 1); sm.push([pts[i][0], a.reduce((x, p) => x + p[1], 0) / a.length]); } return sm; }), yfmt: (x, t) => t ? fmtN(x) + ' ops/s' : xf(x), label: 'Throughput, operations per second' }, common));
    lineChart($('#r-files'), Object.assign({ series: series(v => samp(v, (s, i) => s.files[i])), yfmt: (x, t) => t ? fmtN(x) + ' files' : fmtN(x), label: 'Files on disk' }, common));
  }

  function note() {
    const el = $('#real-note'); if (!el) return;
    const run = V.run;
    if (V.error) { el.className = 'real-note warn'; el.innerHTML = esc(V.error); return; }
    if (V.live) {
      const st = (V.status || '').replace(/\.$/, '');
      el.className = 'real-note';
      el.innerHTML = `<b>Running live on this machine.</b> ${st ? esc(st) + '. ' : ''}${V.sequential ? 'The engines run one after the other, so neither slows the other down.' : 'Both engines run at the same time and share the machine, so their latencies and throughput include contention.'}`;
      return;
    }
    if (!run) { el.className = 'real-note'; el.textContent = V.status || ''; return; }
    const when = run.created ? new Date(run.created).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '';
    const how = run.mode === 'side by side' ? 'Both engines ran at the same time on the same workload.' : 'Both engines ran the same tectonic workload, one after the other.';
    el.className = 'real-note'; el.innerHTML = `<b>Measured on RocksDB 8.5 and ${esc(RR.DEMO.name)}</b>${run.label ? `: ${esc(run.label)}` : ''}. Recorded ${esc(when)} on ${esc(run.machine ? `${run.machine.os} ${run.machine.cpu || ''}` : 'an unknown machine')}. ${how}`;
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
  return { init, probe, loadIndex, state: S, view: V, settingsOf, specOf, findRecorded, runById, start, stop, reset, play, pause, finish, status, draw, stats, note };
})();

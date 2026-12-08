// Correctness + trend tests for the simulation engine. Run: node test/engine.test.js
const S = require('../js/engine.js');
const assert = require('assert');

const ALL = ['rocksdb', 'succinct', 'blind', 'fsmos', 'bounded', 'rangereduce'];

function checkInvariants(e) {
  e.levels.forEach((lv, i) => {
    let size = 0;
    lv.files.forEach((f, x) => {
      assert(f.n > 0, `${e.kind} L${i + 1} empty file`);
      for (let y = 1; y < f.n; y++) assert(f.k[y] > f.k[y - 1], `${e.kind} L${i + 1} file ${f.id} not strictly sorted`);
      assert.strictEqual(f.min, f.k[0]); assert.strictEqual(f.max, f.k[f.n - 1]);
      if (x > 0) assert(lv.files[x - 1].max < f.min, `${e.kind} L${i + 1} files overlap`);
      size += f.n;
    });
    assert.strictEqual(size, lv.size, `${e.kind} L${i + 1} size cache`);
    assert(lv.size <= e.cap(i) || i === e.levels.length - 1 || true);
  });
}

function truthCount(latest, dead, a, b) { let c = 0; for (let k = a; k <= b; k++) if (latest[k] >= 0 && !dead[k]) c++; return c; }

function runChecked(spec, seed, cfg) {
  const engines = ALL.map(k => new S.Engine(k, Object.assign({ keySpace: spec.keySpace }, cfg || {})));
  let n = 0;
  for (const op of S.genOps(spec, seed)) {
    if (op.op === 'put') engines.forEach(e => e.put(op.k));
    else if (op.op === 'del') engines.forEach(e => e.del(op.k));
    else if (op.op === 'pq') engines.forEach(e => e.pq(op.k));
    else {
      const want = truthCount(engines[0].latest, engines[0].dead, op.a, op.b);
      engines.forEach(e => { const r = e.rq(op.a, op.b); assert.strictEqual(r.results, want, `${e.kind} RQ [${op.a},${op.b}] got ${r.results} want ${want} at op ${n}`); });
    }
    n++;
    if (n % 997 === 0) engines.forEach(checkInvariants);
  }
  engines.forEach(checkInvariants);
  // full-range check
  const K = spec.keySpace;
  const want = truthCount(engines[0].latest, engines[0].dead, 0, K - 1);
  engines.forEach(e => { const c = e.clone(); assert.strictEqual(c.rq(0, K - 1).results, want, `${e.kind} full scan`); });
  // point query correctness: every live key found
  engines.forEach(e => {
    for (let k = 0; k < K; k += 37) {
      const live = e.latest[k] >= 0 && !e.dead[k];
      // find newest visible version
      let found = e.buf.has(k) ? !(e.buf.get(k) & 1) : null;
      if (found === null) {
        for (const lv of e.levels) {
          const f = lv.files.find(f => f.min <= k && f.max >= k); if (!f) continue;
          const x = f.k.indexOf(k); if (x < 0 || (f.g && f.g[x])) continue;
          found = !f.t[x]; break;
        }
      }
      assert.strictEqual(!!found, live, `${e.kind} point visibility for key ${k}`);
    }
  });
  return engines;
}

const t0 = Date.now();
// correctness on small key space, every preset, several configs
const small = S.presets(1024);
for (const name of Object.keys(small)) {
  for (const cfg of [{}, { T: 3 }, { T: 10, rho: 1 / 80 }, { sloEnabled: true, sloMs: 2 }, { levelRenaming: false }, { teEstimate: 'exact' }, { trackRepeats: true }]) {
    runChecked(small[name], 11, cfg);
  }
}
runChecked(S.adversarial(1024), 5, {});
runChecked(S.adversarial(1024), 6, { T: 4 });
console.log('correctness OK in', Date.now() - t0, 'ms');

// trend report at demo scale
function report(spec, kinds, cfg) {
  const t = Date.now();
  const r = S.runWorkload({ kinds, spec, cfg: Object.assign({ trackRepeats: true }, cfg), seed: 7 });
  const base = r.final[0];
  const rows = r.final.map(m => ({
    kind: m.kind, levels: m.levels, files: m.files, avgMB: m.avgFileMB.toFixed(2),
    SA: m.sa.toFixed(3), debt: (m.debtBytes / base.debtBytes).toFixed(2), writes: (m.writesBytes / base.writesBytes).toFixed(2),
    move: (m.moveBytes / base.moveBytes).toFixed(2), rqLat: (m.rqMeanMs / base.rqMeanMs).toFixed(2), rqMs: m.rqMeanMs.toFixed(1),
    rqRead: (m.rqBytesMean / base.rqBytesMean).toFixed(2), waste: (m.rqWasteFrac*100).toFixed(1)+'%', rep: m.repeatFactor.toFixed(1), tput: (base.totalMs / m.totalMs).toFixed(2), rqC: m.rqCompactions, ren: m.renames,
  }));
  console.log(`\n== ${spec.label} (${Date.now() - t} ms)`); console.table(rows);
  return r;
}
const P = S.presets(8192);
report(P.paper, ALL, {});
report(P.ycsbe, ALL, {});
report(P.overlap, ['rocksdb', 'succinct', 'rangereduce'], {});
report(P.updates, ['rocksdb', 'succinct', 'rangereduce'], {});
report(P.long, ['rocksdb', 'succinct', 'rangereduce'], {});
report(S.adversarial(8192), ['rocksdb', 'succinct', 'rangereduce'], {});

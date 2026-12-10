// Correctness tests for the simulator: every range query's answer against ground truth, the tree's
// invariants, and point visibility, on every engine. Run: node test/engine.test.js
const S = require('../js/engine.js');
const assert = require('assert');

const KINDS = Object.keys(S.KINDS);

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
  });
}

function truthCount(latest, dead, a, b) { let c = 0; for (let k = a; k <= b; k++) if (latest[k] >= 0 && !dead[k]) c++; return c; }

function runChecked(spec, seed, cfg) {
  const engines = KINDS.map(k => new S.Engine(k, Object.assign({ keySpace: spec.keySpace }, cfg)));
  let n = 0;
  for (const op of S.genOps(spec, seed)) {
    if (op.op === 'put') engines.forEach(e => e.put(op.k));
    else if (op.op === 'del') engines.forEach(e => e.del(op.k));
    else if (op.op === 'rq') {
      const want = truthCount(engines[0].latest, engines[0].dead, op.a, op.b);
      engines.forEach(e => {
        const p = e.peek(op.a, op.b), r = e.rq(op.a, op.b);
        assert.strictEqual(r.results, want, `${e.kind} RQ [${op.a},${op.b}] got ${r.results} want ${want} at op ${n}`);
        assert.strictEqual(p.readEntries, r.readEntries, `${e.kind} peek and rq read different data at op ${n}`);
        assert.deepStrictEqual(p.merges, r.merges, `${e.kind} peek and rq decided differently at op ${n}`);
        if (e.kind === 'rocksdb') assert.strictEqual(r.merges.length, 0, 'RocksDB merged on a read');
      });
    }
    n++;
    if (n % 997 === 0) engines.forEach(checkInvariants);
  }
  engines.forEach(checkInvariants);
  const K = spec.keySpace, want = truthCount(engines[0].latest, engines[0].dead, 0, K - 1);
  engines.forEach(e => {
    // point visibility: the newest version of every key decides whether it is live
    for (let k = 0; k < K; k += 37) {
      const live = e.latest[k] >= 0 && !e.dead[k];
      let found = e.buf.has(k) ? !(e.buf.get(k) & 1) : null;
      if (found === null) for (const lv of e.levels) {
        const f = lv.files.find(f => f.min <= k && f.max >= k); if (!f) continue;
        const x = f.k.indexOf(k); if (x < 0) continue;
        found = !f.t[x]; break;
      }
      assert.strictEqual(!!found, live, `${e.kind} point visibility for key ${k}`);
    }
    assert.strictEqual(e.rq(0, K - 1).results, want, `${e.kind} full scan`);
  });
}

// The page's presets, at a small key space, plus a multi-phase mix with point queries and deletes
const K = 1024, load = { n: K, mix: { ins: 1 } };
const WORKLOADS = {
  paper: [load, { n: K * 1.5, mix: { upd: 1, rq: 0.5 }, sel: 0.1 }],
  overlap: [load, { n: K * 1.5, mix: { upd: 1, rq: 0.5 }, sel: 0.05, dist: 'hot', hotFrac: 0.15, hotProb: 0.8, anyKey: true }],
  updates: [load, { n: K * 3, mix: { upd: 1, rq: 0.2 }, sel: 0.1 }],
  deletes: [load, { n: K * 1.5, mix: { upd: 0.65, del: 0.35, rq: 0.4 }, sel: 0.1 }],
  long: [load, { n: K * 1.3, mix: { upd: 1, rq: 0.1 }, sel: 0.3 }],
  ycsbe: [load, { n: K * 1.2, mix: { upd: 0.05, rq: 0.95 }, sel: 0.002 }],
  phases: [load, { n: K * 0.6, mix: { upd: 1, rq: 0.05 }, sel: 0.2 }, { n: K * 0.5, mix: { pq: 1, rq: 0.2 }, sel: 0.004 },
    { n: K, mix: { upd: 1 } }, { n: K * 0.6, mix: { del: 0.5, upd: 0.5 } }, { n: K * 0.8, mix: { upd: 0.5, rq: 0.3, pq: 0.2 }, sel: 0.02 }],
};

const t0 = Date.now();
for (const [name, phases] of Object.entries(WORKLOADS)) {
  const spec = { keySpace: K, phases: phases.map(p => Object.assign({}, p, { n: Math.round(p.n) })) };
  for (const cfg of [{}, { T: 3 }, { T: 10, rho: 1 / 80 }, { sloEnabled: true, sloMs: 2 }]) {
    try { runChecked(spec, 11, cfg); } catch (e) { e.message = `${name} ${JSON.stringify(cfg)}: ${e.message}`; throw e; }
  }
}
console.log('correctness OK in', Date.now() - t0, 'ms');

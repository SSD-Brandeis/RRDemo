/* Overview figure: the same hand-made 20-key LSM-tree in RocksDB and in RangeReduce, answering the
   same four range queries side by side, on a loop:
     RQ1 keys 6–15 (new), RQ2 keys 6–15 (identical), RQ3 keys 9–18 (overlapping), RQ4 keys 1–5 (different).
   Illustration only; the table under the text and the demo below come from the simulator.
   Toy merge rule, mirroring the real one: a level qualifies if it holds at least MIN keys of the range
   (stand-in for "half a file"), and RangeReduce merges when two or more adjacent levels qualify. */
(function () {
  'use strict';
  const { $, $$, esc, DEMO, reduceMotion } = window.RR;
  const NK = 20, MIN = 2;
  // memory (merge area) on top, the levels on disk underneath
  const MERGE_TOP = 10, GAP = 32, SEP = 116, LANE = { 1: 128, 2: 172, 3: 216 }, LANE_H = 34, CELL_H = 28, LEFT = 52, RIGHT = 6, LBL = 6;
  const SCRIPT = [
    { q: [6, 15], kind: 'new range' },
    { q: [6, 15], kind: 'identical' },
    { q: [9, 18], kind: 'overlapping' },
    { q: [1, 5], kind: 'different' },
  ];
  const ENG = ['rocks', 'rr'];
  const placeSide = (id, top, bottom) => { const b = document.getElementById(id); if (b) Object.assign(b.style, { top: (top + 2) + 'px', height: (bottom - top) + 'px' }); };
  placeSide('side-ram', MERGE_TOP - 4, SEP - 8); placeSide('side-disk', LANE[1] - 4, LANE[3] + LANE_H + 4);
  const CANCEL = { cancel: true };

  // ------------------------------------------------------------ model (pure)
  function seed() {
    const E = []; let id = 0; const add = (lv, k, v, tomb) => E.push({ id: 's' + (id++), lv, k, v, tomb: !!tomb });
    [2, 4, 7, 9, 14, 15, 18].forEach(k => add(1, k, 3, k === 14));
    [2, 5, 7, 9, 11, 12, 14, 17, 20].forEach(k => add(2, k, 2));
    for (let k = 1; k <= NK; k++) add(3, k, 1);
    return E;
  }
  function classify(list) {
    const newest = {}; for (const e of list) newest[e.k] = Math.max(newest[e.k] || 0, e.v);
    for (const e of list) e.status = e.tomb ? 'tomb' : (e.v === newest[e.k] ? 'cur' : 'old');
  }
  const inR = (e, q) => e.k >= q[0] && e.k <= q[1];
  function probe(entries, q) {
    classify(entries);
    const r = entries.filter(e => inR(e, q)); const per = { 1: 0, 2: 0, 3: 0 }; for (const e of r) per[e.lv]++;
    const live = r.filter(e => e.status === 'cur').length;
    const levels = [1, 2, 3].filter(l => per[l] > 0);
    return { read: r.length, live, stale: r.length - live, per, levels };
  }
  /** What the engine does with the merged range: { keep, levels, target, reason }. */
  function decide(eng, p) {
    if (eng === 'rocks') return { keep: false, reason: 'rocks' };
    if (p.levels.length < 2) return { keep: false, reason: 'one-level' };
    const pass = p.levels.filter(l => p.per[l] >= MIN);
    const adjacent = pass.every((l, i) => i === 0 || l === pass[i - 1] + 1);
    if (pass.length < 2 || !adjacent) return { keep: false, reason: 'check' };
    return { keep: true, levels: pass, target: pass[pass.length - 1], reason: 'keep' };
  }
  /** Survivors of merging the range across the chosen levels (newest version per key; tombstones vanish at the bottom). */
  function survivors(entries, q, d) {
    const src = entries.filter(e => inR(e, q) && d.levels.includes(e.lv)); const best = {};
    for (const e of src) if (!best[e.k] || e.v > best[e.k].v) best[e.k] = e;
    return Object.values(best).filter(e => !(e.tomb && d.target === 3)).sort((a, b) => a.k - b.k);
  }
  function applyModel(entries, q, d) {
    if (!d.keep) return entries;
    const surv = survivors(entries, q, d);
    const rest = entries.filter(e => !(inR(e, q) && d.levels.includes(e.lv)));
    return rest.concat(surv.map(s => ({ id: s.id + 'r', lv: d.target, k: s.k, v: s.v, tomb: s.tomb, rr: true })));
  }

  // ------------------------------------------------------------ one board (DOM)
  class Board {
    constructor(el, eng) { this.el = el; this.eng = eng; this.entries = []; this.copies = []; new ResizeObserver(() => this.layout(false)).observe(el); }
    reset(entries) {
      this.entries = entries.map(e => Object.assign({}, e)); this.copies = []; const el = this.el; el.innerHTML = '';
      el.insertAdjacentHTML('beforeend', `<div class="toy-sep" style="top:${SEP}px"></div>`);
      for (const lv of [1, 2, 3]) {
        // level names only on the left board (RocksDB); the right board lines up with it
        el.insertAdjacentHTML('beforeend', `<div class="toy-lane" style="left:${LEFT - 4}px;top:${LANE[lv]}px"></div>` + (this.eng === 'rocks' ? `<div class="toy-row-label" style="left:${LBL}px;top:${LANE[lv] + 7}px">L${lv}</div>` : ''));
      }
      this.band = document.createElement('div'); this.band.className = 'qband'; this.band.style.opacity = 0; el.appendChild(this.band);
      for (const e of this.entries) this.addCell(e);
      this.layout(false);
    }
    addCell(e) { const d = document.createElement('div'); d.className = 'cell'; d.textContent = e.tomb ? '×' : e.k; e.el = d; this.el.appendChild(d); }
    geo() { const W = this.el.clientWidth || 500; const cw = (W - LEFT - RIGHT) / NK; const w = Math.max(4, cw - 2); return { cw, w, x: k => LEFT + (k - 1) * cw + (cw - w) / 2 }; }
    place(e, g) {
      let y;
      if (e.pos === 'merge' || e.pos === 'answer') y = MERGE_TOP + (e.pos === 'answer' ? 0 : e.stack * GAP);
      else if (e.pos === 'drop') y = MERGE_TOP + e.stack * GAP + 16;
      else if (e.pos === 'gone') y = MERGE_TOP - 24;
      else y = LANE[e.lv] + (LANE_H - CELL_H) / 2;
      const el = e.el; el.style.width = g.w + 'px'; el.style.fontSize = g.w < 12 ? '0px' : (g.w < 19 ? '12px' : '');
      el.style.transform = `translate(${g.x(e.k).toFixed(1)}px, ${y}px)`;
      el.className = 'cell ' + e.status + (e.inq ? ' inq' : '') + (e.cross ? ' cross' : '') + (e.rr ? ' rr' : '');
      el.style.opacity = e.hidden ? 0 : 1;
    }
    layout(animate) {
      if (!this.band) return;
      this.el.classList.toggle('notrans', !animate);
      classify(this.entries); const g = this.geo();
      for (const e of this.entries) this.place(e, g); for (const c of this.copies) this.place(c, g);
      if (this.q) { const x0 = g.x(this.q[0]) - 4, x1 = g.x(this.q[1]) + g.w + 4; Object.assign(this.band.style, { left: x0 + 'px', width: (x1 - x0) + 'px', top: (LANE[1] - 4) + 'px', height: (LANE[3] + LANE_H - LANE[1] + 8) + 'px' }); }
      if (!animate) requestAnimationFrame(() => this.el.classList.remove('notrans'));
    }
    read(q) {
      const fresh = !this.q; this.q = q; for (const e of this.entries) e.inq = inR(e, q);
      if (fresh) this.layout(false); this.band.style.opacity = 1; this.layout(true);
    }
    mergeStart() {
      const q = this.q, byKey = {};
      for (const e of this.entries.filter(e => inR(e, q))) (byKey[e.k] = byKey[e.k] || []).push(e);
      this.copies = [];
      for (const k in byKey) byKey[k].sort((a, b) => b.v - a.v).forEach((e, i) => {
        const c = { k: e.k, v: e.v, tomb: e.tomb, status: e.status, lv: e.lv, stack: i, pos: 'tree' }; this.addCell(c); this.copies.push(c);
      });
      this.layout(false);
    }
    mergeMove() { for (const c of this.copies) c.pos = 'merge'; this.layout(true); }
    mergeCross() { for (const c of this.copies) c.cross = c.status !== 'cur'; this.layout(true); }
    answer() { for (const c of this.copies) { if (c.status !== 'cur') { c.pos = 'drop'; c.hidden = true; } else c.pos = 'answer'; } this.layout(true); }
    finish(d) {
      for (const e of this.entries) e.inq = false;
      if (d.keep) {
        const surv = new Set(survivors(this.entries, this.q, d).map(s => s.k));
        for (const e of this.entries) if (inR(e, this.q) && d.levels.includes(e.lv)) e.hidden = true;
        for (const c of this.copies) { if (c.status === 'cur' && surv.has(c.k)) { c.pos = 'tree'; c.lv = d.target; c.cross = false; c.rr = true; } else c.hidden = true; }
      } else for (const c of this.copies) { c.pos = 'gone'; c.hidden = true; }
      this.layout(true);
    }
    settle(d) {
      if (d.keep) {
        const q = this.q, gone = this.entries.filter(e => inR(e, q) && d.levels.includes(e.lv));
        gone.forEach(e => e.el.remove()); this.entries = this.entries.filter(e => !gone.includes(e));
        for (const c of this.copies) { if (c.rr && !c.hidden) this.entries.push({ id: 'c' + c.k + c.v, lv: d.target, k: c.k, v: c.v, tomb: false, rr: true, el: c.el }); else c.el.remove(); }
      } else this.copies.forEach(c => c.el.remove());
      this.copies = []; this.band.style.opacity = 0; this.layout(false);
    }
  }

  // ------------------------------------------------------------ director
  const boards = { rocks: new Board($('#board-rocks'), 'rocks'), rr: new Board($('#board-rr'), 'rr') };
  const playBtn = $('#duo-play');
  let gen = 0, paused = true, started = false, visible = true, cur = 0, results = [];
  const N = DEMO.name;

  function wait(ms, my) {
    return new Promise((res, rej) => {
      let left = ms * 1.25, last = performance.now();
      const tick = now => {
        if (my !== gen) { rej(CANCEL); return; }
        if (!paused && visible) left -= now - last; last = now;
        if (left <= 0) res(); else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }
  const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  // ---- the table under both boards
  const ROWS = [['Entries read', 'read', true], ['Stale reads', 'stale', true], ['Written back', 'kept', false]];
  function table() {
    if (!$('#duo-table')) return;  // the per-query table was removed; the message boxes carry the numbers
    const engName = eng => eng === 'rr' ? esc(N) : 'RocksDB';
    const cols = SCRIPT.map((s, i) => ({ i, cur: i === cur })).concat([{ i: -1, cur: false }]);
    let h = '<thead><tr><th rowspan="2"></th>' + SCRIPT.map((s, i) => `<th colspan="2" class="q g${i === cur ? ' q-cur' : ''}"><button type="button" data-q="${i}" title="Jump to RQ${i + 1}">RQ${i + 1} (keys ${s.q[0]} to ${s.q[1]})</button></th>`).join('') + '<th colspan="2" class="q g">Total</th></tr><tr class="sub">';
    for (const c of cols) ENG.forEach((eng, j) => { h += `<th class="${j === 0 ? 'g' : ''}${c.cur ? ' q-cur' : ''}">${engName(eng)}</th>`; });
    h += '</tr></thead><tbody>';
    for (const [label, key, low] of ROWS) {
      h += `<tr><td>${label}</td>`;
      for (const c of cols) {
        const val = eng => {
          if (c.i >= 0) { const r = results[c.i]; return r && r[eng][key] != null ? r[eng][key] : null; }
          let t = 0, any = false; SCRIPT.forEach((_, i) => { const r = results[i]; if (r && r[eng][key] != null) { t += r[eng][key]; any = true; } }); return any ? t : null;
        };
        const v = { rocks: val('rocks'), rr: val('rr') };
        ENG.forEach((eng, j) => {
          const x = v[eng], o = v[eng === 'rr' ? 'rocks' : 'rr'];
          const cls = [j === 0 ? 'g' : '', c.cur ? 'q-cur' : '', x == null ? 'blank' : '', low && x != null && o != null && x < o ? 'win' : ''].filter(Boolean).join(' ');
          h += `<td class="${cls}">${x == null ? '–' : x}</td>`;
        });
      }
      h += '</tr>';
    }
    $('#duo-table').innerHTML = h + '</tbody>';
  }
  const setRes = (i, eng, key, v) => { results[i] = results[i] || { rocks: {}, rr: {} }; results[i][eng][key] = v; };

  // ---- the message boxes under the boards: one per query, added as each query finishes, kept until restart
  const msgs = $('#duo-msgs');
  // the user's wording, with the numbers filled in from the model so they always match the boards
  function msgText(i, P, D) {
    const r = P.rocks, q = P.rr, d = D.rr, st = n => n ? `${n} stale` : 'none stale';
    switch (SCRIPT[i].kind) {
      case 'new range': return `Both engines read ${r.read} entries, of which ${r.stale} are stale. RocksDB discards the merge; ${N} piggybacks it, writing ${q.live} entries to L${d.target}.`;
      case 'identical': return `The same query comes to the system. RocksDB reads ${r.read} (${st(r.stale)}); ${N} reads ${q.read} (${st(q.stale)}). The earlier merge pays off.`;
      case 'overlapping': return `RocksDB reads ${r.read} (${st(r.stale)}); ${N} reads ${q.read} (${st(q.stale)}) and skips the rewrite to avoid rewriting data written by RQ1 at the same level (L3).`;
      default: return `Both engines read ${r.read} entries, ${r.stale} of them stale. RocksDB discards the merge; ${N} piggybacks it, writing ${q.live} entries to L${d.target}.`;
    }
  }
  // five slots, titled up front; each fills in (left to right) when its query finishes
  const TITLES = SCRIPT.map((q, i) => `RQ${i + 1} (keys ${q.q[0]} to ${q.q[1]})`);
  function resetMsgs() { msgs.innerHTML = TITLES.map((t, i) => `<div class="msg slot"><h4>${esc(t)}</h4><p></p></div>`).join(''); }
  function addMsg(i, text) { const b = msgs.children[i]; b.querySelector('p').textContent = text; b.classList.add('in'); }
  const queryMsg = (i, P, D) => addMsg(i, msgText(i, P, D));

  async function playQuery(i, my) {
    const s = SCRIPT[i]; cur = i; table();
    const P = {}, D = {}; for (const eng of ENG) { P[eng] = probe(boards[eng].entries, s.q); D[eng] = decide(eng, P[eng]); }
    for (const eng of ENG) { boards[eng].read(s.q); setRes(i, eng, 'read', P[eng].read); }
    table(); await wait(2400, my);
    for (const eng of ENG) boards[eng].mergeStart(); await frame();
    for (const eng of ENG) boards[eng].mergeMove();
    await wait(900, my);
    for (const eng of ENG) { boards[eng].mergeCross(); setRes(i, eng, 'stale', P[eng].stale); }
    table(); await wait(2400, my);
    for (const eng of ENG) boards[eng].answer();
    await wait(1400, my);
    for (const eng of ENG) { boards[eng].finish(D[eng]); setRes(i, eng, 'kept', D[eng].keep ? P[eng].live : 0); }
    table(); await wait(900, my);
    for (const eng of ENG) boards[eng].settle(D[eng]);
    queryMsg(i, P, D);
    await wait(2200, my);
  }
  function fastForward(n) {
    // replay queries 0..n-1 without animation (for jumping to a query); their messages appear at once
    let E = { rocks: seed(), rr: seed() };
    for (let i = 0; i < n; i++) {
      const s = SCRIPT[i], P = {}, D = {};
      for (const eng of ENG) { P[eng] = probe(E[eng], s.q); D[eng] = decide(eng, P[eng]); setRes(i, eng, 'read', P[eng].read); setRes(i, eng, 'stale', P[eng].stale); setRes(i, eng, 'kept', D[eng].keep ? P[eng].live : 0); E[eng] = applyModel(E[eng], s.q, D[eng]); }
      queryMsg(i, P, D);
    }
    for (const eng of ENG) { boards[eng].q = null; boards[eng].reset(E[eng]); }
  }
  let finished = false;
  async function run(from) {
    const my = ++gen; results = []; resetMsgs(); finished = false; fastForward(from); cur = from; table();
    try {
      await wait(from === 0 ? 600 : 300, my);
      for (let i = from; i < SCRIPT.length; i++) await playQuery(i, my);
      // one pass only: stop on the final state, with every message still showing
      cur = -1; table(); finished = true; setPaused(true);
    } catch (e) { if (e !== CANCEL) throw e; }
  }
  const hint = $('#play-hint');
  function setPaused(p) {
    paused = p; playBtn.innerHTML = `<svg class="ico fill" aria-hidden="true"><use href="#${p ? 'i-play' : 'i-pause'}"/></svg>`;
    const label = p ? (finished ? 'Play again from the start' : 'Play the animation') : 'Pause the animation';
    playBtn.setAttribute('aria-label', label); playBtn.title = p ? (finished ? 'Play again' : 'Play') : 'Pause';
    if (!p && !started) { started = true; if (hint) hint.hidden = true; playBtn.classList.remove('attn'); }
  }
  playBtn.addEventListener('click', () => { if (paused && finished) { setPaused(false); run(0); } else setPaused(!paused); });
  $('#duo-restart').addEventListener('click', () => { setPaused(false); run(0); });
  new IntersectionObserver(es => { for (const e of es) visible = e.isIntersecting; }, { threshold: 0.2 }).observe($('#duo'));
  // plays on its own once the figure is on screen (time only advances while it is visible); one pass, then it stops
  setPaused(reduceMotion);
  for (const eng of ENG) { boards[eng].q = null; boards[eng].reset(seed()); }
  run(0);
})();

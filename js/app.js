/* Page logic: navbar, and "RangeReduce in Action": configure a workload, tune the LSM, run it on RocksDB and RangeReduce. */
(function () {
  'use strict';
  const RR = window.RR, S = RR.S;
  const { $, $$, esc, DEMO, COLORS, ENTRY, fmtB, fmtN, fmtMs, fmtPct, drawTree, wireTreeTips, lineChart, legendHTML } = RR;
  const LABEL = k => S.KINDS[k].short;
  const sw = k => `<span class="swatch" style="color:${COLORS[k]}"></span>`;

  // ------------------------------------------------------------ navbar: mark the section in view; hidden until the reader scrolls
  const navLinks = $$('.nav ul a'); const sections = navLinks.map(a => $(a.getAttribute('href')));
  const markNav = () => { let cur = -1; sections.forEach((s, i) => { if (s && s.getBoundingClientRect().top <= 140) cur = i; }); navLinks.forEach((a, i) => a.classList.toggle('on', i === cur)); };
  addEventListener('scroll', markNav, { passive: true }); markNav();
  const nav = $('.nav'); const showNav = () => nav.classList.toggle('show', scrollY > 8);
  addEventListener('scroll', showNav, { passive: true }); showNav();
  // the "Run on" tab sticks under the navbar (CSS); match the navbar's black while it is stuck there
  const rail = $('.modetab-rail');
  const navH = () => document.documentElement.style.setProperty('--nav-h', nav.offsetHeight + 'px');
  const markStuck = () => rail.classList.toggle('stuck', nav.classList.contains('show') && rail.getBoundingClientRect().top <= nav.offsetHeight + 1);
  addEventListener('scroll', markStuck, { passive: true }); addEventListener('resize', () => { navH(); markStuck(); }); navH(); markStuck();

  // ------------------------------------------------------------ horizontal steps: one pane open at a time
  const PANES = { work: $('#hs-work'), tune: $('#hs-tune'), res: $('#hs-res') };
  let openPane = null;
  function setPane(name) {
    openPane = name;
    for (const k in PANES) { const on = k === name; PANES[k].setAttribute('aria-expanded', on); $('#pane-' + k).hidden = !on; }
    $$('#vrail li').forEach(li => li.classList.toggle('open', li.dataset.k === name || (li.dataset.k === 'work' && name === 'tune')));
    if (name === 'res') requestAnimationFrame(() => { if (mode === 'real') { Real.draw(); Real.stats(true); Real.note(); realEmpty(); } else { wDraw(performance.now()); wStats(true); } });
  }
  for (const k in PANES) PANES[k].addEventListener('click', () => setPane(openPane === k ? null : k));
  // the rail on the left groups the row into three steps (Configure = workload + LSM tuning, Run, Results) and shows progress
  $$('#vrail li').forEach(li => li.querySelector('button').addEventListener('click', () => {
    const k = li.dataset.k; if (k === 'run') $('#w-run').click(); else if (!PANES[k].disabled) PANES[k].click();
  }));
  /** A small button in the results toolbar: set its icon and its label. */
  function tool(btn, icon, label) { btn.querySelector('use').setAttribute('href', '#' + icon); btn.querySelector('span').textContent = label; }
  function stepState() {
    if (mode === 'real') return realStepState();
    const ran = W.done > W.loadN, end = W.done >= W.total;
    $('#hs-res').disabled = !ran;
    $('#hs-res-sum').textContent = ran ? (end ? 'Final numbers' : 'Updating as it runs') : 'Run first';
    $('#hs-run-label').textContent = W.playing ? 'Running…' : end ? 'Run again' : ran ? 'Resume' : 'Run workload';
    const pct = Math.round((W.done - W.loadN) / Math.max(1, W.total - W.loadN) * 100);
    $('#hs-run-sum').textContent = W.playing ? `${pct}% done` : end ? 'Finished' : ran ? `Paused at ${pct}%` : 'On both engines';
    $('#w-run .num use').setAttribute('href', end ? '#i-restart' : '#i-play');
    $('#w-run').classList.toggle('done', end);
    tool($('#w-pause'), W.playing ? 'i-pause' : 'i-play', W.playing ? 'Pause' : end ? 'Finished' : 'Resume');
    tool($('#w-reset'), 'i-restart', 'Reset');
    $('#w-pause').disabled = end; $('#w-finish').disabled = end;
    const st = { work: 'done', tune: 'done', run: ran ? 'done' : 'cur', res: end ? 'done' : ran ? 'cur' : '' };
    $$('#vrail li').forEach(li => { const v = st[li.dataset.k]; li.classList.toggle('done', v === 'done'); li.classList.toggle('cur', v === 'cur'); });
    $('#vrail li[data-k="res"] button').disabled = !ran;
  }

  // ------------------------------------------------------------ 1. the workload
  // Presets fill the fields; any field can then be changed (the preset then reads "Custom").
  const PRESETS = {
    paper: { label: 'Paper default', K: 8192, dist: 'uniform', upd: '1', del: '0', rq: '4000', sel: '0.1', note: 'Unique inserts, then updates interleaved with range queries over 10% of the keys.' },
    overlap: { label: 'Overlapping range queries', K: 8192, dist: 'hot', upd: '1', del: '0', rq: '4000', sel: '0.05', note: '80% of range queries land on one hot 15% of the key space, so they overlap often.' },
    updates: { label: 'Update-intensive', K: 8192, dist: 'uniform', upd: '3', del: '0', rq: '2000', sel: '0.1', note: 'Three updates per key leave many stale versions for range queries to read.' },
    deletes: { label: 'Delete-heavy', K: 8192, dist: 'uniform', upd: '1', del: '0.35', rq: '4000', sel: '0.1', note: 'About a third of the writes after loading are deletes, which leave tombstones.' },
    long: { label: 'Long scans', K: 8192, dist: 'uniform', upd: '1', del: '0', rq: '1000', sel: '0.3', note: 'Fewer, longer range queries, each over 30% of the keys.' },
    ycsbe: { label: 'YCSB-E short scans', K: 8192, dist: 'uniform', upd: '0.1', del: '0', rq: '8000', sel: '0.002', note: 'Mostly short scans over 0.2% of the keys, with few writes.' },
  };
  const W = { kinds: ['rocksdb', 'rangereduce'], dist: 'uniform', preset: 'paper', engines: null, gen: null, total: 0, done: 0, loadN: 0, playing: false, samples: [], hl: {}, band: null, rename: {}, lastStats: 0, last: 0, acc: 0, rate: 220 };
  const presetSel = $('#w-preset');
  presetSel.innerHTML = Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('') + '<option value="custom" hidden>Custom</option>';
  const optText = id => { const s = $('#' + id); return s.options[s.selectedIndex].text; };
  function setDist(d) { W.dist = d; $$('[data-dist]').forEach(x => x.setAttribute('aria-pressed', x.dataset.dist === d)); }
  function applyPreset(k) {
    const p = PRESETS[k]; W.preset = k; presetSel.value = k;
    $('#w-size').value = String(p.K); setDist(p.dist); $('#w-upd').value = p.upd; $('#w-del').value = p.del; $('#w-rq').value = p.rq; $('#w-sel').value = p.sel;
  }
  const rqVal = () => $('#w-rq').value === 'other' ? Math.max(1, Math.round(+$('#w-rq-other').value || 1)) : +$('#w-rq').value;
  const selVal = () => $('#w-sel').value === 'other' ? Math.min(1, Math.max(1e-6, (+$('#w-sel-other').value || 0) / 100)) : +$('#w-sel').value;
  function params() {
    const p = { K: +$('#w-size').value, dist: W.dist, upd: +$('#w-upd').value, del: +$('#w-del').value, rq: rqVal(), sel: selVal(), T: +$('#t-T').value, rhoF: +$('#t-rho').value, slo: mode === 'real' ? 0 : +$('#t-slo').value };
    if (W.preset === 'phases') {
      const ph = W.phases, q = ph.find(x => x.rq > 0);
      Object.assign(p, { phases: ph.map(x => Object.assign({}, x)), K: Math.max(16, ph.reduce((t, x) => t + x.mb * 16, 0)), sel: q ? q.sel : 0.1, rq: ph.reduce((t, x) => t + x.rq, 0) });
    }
    return p;
  }
  function specFor(p) {
    if (p.phases) {
      // a key in the simulator stands for 64 KB of data (16 per MB); updates and deletes are per key inserted so far
      let keys = 0; const phases = [];
      p.phases.forEach((x, i) => {
        const ins = Math.round(x.mb * 16); keys += ins;
        const mix = { ins, upd: Math.round(x.upd * keys), del: Math.round(x.del * keys), pq: x.pq, rq: x.rq };
        const n = mix.ins + mix.upd + mix.del + mix.pq + mix.rq;
        if (n) phases.push({ name: `Phase ${i + 1}`, n, mix, sel: x.sel, dist: x.dist, hotFrac: 0.15, hotProb: 0.8, anyKey: x.dist === 'hot' });
      });
      const first = phases[0], load = first && first.mix.ins === first.n ? first.n : 0;
      return { keySpace: Math.max(1, keys), phases, loadN: load };
    }
    const U = Math.round(p.upd * p.K), R = p.rq;
    return { keySpace: p.K, phases: [{ name: 'Load', n: p.K, mix: { ins: 1 } },
      { name: 'Workload', n: U + R, mix: { upd: U * (1 - p.del), del: U * p.del, rq: R }, sel: p.sel, dist: p.dist, hotFrac: 0.15, hotProb: 0.8, anyKey: p.dist === 'hot' }] };
  }
  const selText = p => $('#w-sel').value === 'other' ? `${+(p.sel * 100).toPrecision(3)}% of the keys` : optText('w-sel');
  const tuneSum = p => `T = ${p.T}, ρ = ${optText('t-rho')}${p.slo ? `, ${p.slo} ms SLO` : ''}${mode === 'sim' && W.kinds[0] !== 'rocksdb' ? `, vs ${LABEL(W.kinds[0])}` : ''}`;
  function sums() {
    const p = params();
    if (W.preset === 'phases') {
      const mb = W.phases.reduce((t, x) => t + x.mb, 0), err = phasesError();
      $('#hs-work-sum').textContent = `${W.phases.length} phase${W.phases.length === 1 ? '' : 's'}, ${fmtMB(mb)}`;
      $('#hs-tune-sum').textContent = tuneSum(p);
      const note = $('#w-note'); note.classList.toggle('bad', !!err);
      note.textContent = err || 'Phases run in order, and the operations within a phase are mixed at random. Updates and deletes per key count the keys inserted so far.';
      return;
    }
    $('#hs-work-sum').textContent = `${W.preset === 'custom' ? 'Custom' : PRESETS[W.preset].label}, ${optText('w-size')}`;
    $('#hs-tune-sum').textContent = tuneSum(p);
    const full = `${optText('w-size')} of data, ${p.upd} update${p.upd === 1 ? '' : 's'} per key${p.del ? `, ${Math.round(p.del * 100)}% deletes` : ''}, ${fmtN(p.rq)} range queries over ${selText(p).replace(' of the keys', '')} of the keys${p.dist === 'hot' ? ', skewed' : ''}.`;
    $('#w-note').textContent = (W.preset === 'custom' ? `Your own mix: ${full}` : PRESETS[W.preset].note) + ' The data is loaded first.';
  }
  function changed(custom) { if (custom) { W.preset = 'custom'; presetSel.value = 'custom'; } sums(); wReset(); stepState(); if (mode === 'real') { Real.reset(); advise(); } }
  function showOther() {
    $('#w-rq-other').hidden = $('#w-rq').value !== 'other';
    $('#w-sel-other-wrap').hidden = $('#w-sel').value !== 'other';
  }
  // ------------------------------------------------------------ custom phases: a workload built from form fields
  // Each phase: new data (MB), updates and deletes per key inserted so far, point and range queries, the share of
  // the keys each range query covers, and how keys are picked. Real runs turn it into a tectonic spec (real.js).
  const MB_OPTS = [0, 64, 128, 256, 512, 1024];
  const fmtMB = mb => mb >= 1024 ? `${+(mb / 1024).toFixed(2)} GB` : `${mb} MB`;
  W.phases = null;
  function phasesFromForm() {
    const p = params();
    const a = { mb: p.K / 16, upd: 0, del: 0, pq: 0, rq: 0, sel: p.sel, dist: p.dist };
    const b = { mb: 0, upd: +(p.upd * (1 - p.del)).toFixed(2), del: +(p.upd * p.del).toFixed(2), pq: 0, rq: p.rq, sel: p.sel, dist: p.dist };
    return [a, b];
  }
  function phasesError() {
    const ph = W.phases; if (!ph || !ph.length) return 'Add a phase.';
    if (!ph[0].mb) return 'The first phase needs new data: there is nothing to update or query yet.';
    const mb = ph.reduce((t, x) => t + x.mb, 0);
    if (mb > 2048) return `That is ${fmtMB(mb)} of new data in all; keep it to 2 GB or less.`;
    if (ph.some(x => x.rq > 0 && !(x.sel > 0))) return 'Give each phase with range queries a size above 0%.';
    return '';
  }
  const num = (v, lo, hi) => Math.min(hi, Math.max(lo, isFinite(+v) ? +v : 0));
  function renderPhases() {
    const body = $('#w-ph-body'), one = W.phases.length === 1;
    body.innerHTML = W.phases.map((x, i) => `<tr data-i="${i}">
      <th scope="row">${i + 1}</th>
      <td><select data-f="mb" aria-label="Phase ${i + 1}: new data">${MB_OPTS.map(v => `<option value="${v}"${v === x.mb ? ' selected' : ''}>${v ? fmtMB(v) : 'none'}</option>`).join('')}</select></td>
      <td><input type="number" data-f="upd" min="0" max="20" step="0.1" value="${x.upd}" aria-label="Phase ${i + 1}: updates per key"></td>
      <td><input type="number" data-f="del" min="0" max="5" step="0.05" value="${x.del}" aria-label="Phase ${i + 1}: deletes per key"></td>
      <td><input type="number" data-f="pq" min="0" max="1000000" step="100" value="${x.pq}" aria-label="Phase ${i + 1}: point queries"></td>
      <td><input type="number" data-f="rq" min="0" max="1000000" step="100" value="${x.rq}" aria-label="Phase ${i + 1}: range queries"></td>
      <td><span class="unit"><input type="number" data-f="sel" min="0.01" max="100" step="any" value="${+(x.sel * 100).toPrecision(4)}" aria-label="Phase ${i + 1}: share of the keys each range query covers">%</span></td>
      <td><select data-f="dist" aria-label="Phase ${i + 1}: how keys are picked"><option value="uniform"${x.dist === 'uniform' ? ' selected' : ''}>Uniform</option><option value="hot"${x.dist === 'hot' ? ' selected' : ''}>Skewed</option></select></td>
      <td><button type="button" class="ph-del" data-del="${i}" aria-label="Remove phase ${i + 1}" title="Remove phase ${i + 1}"${one ? ' disabled' : ''}>&times;</button></td></tr>`).join('');
    $('#w-ph-add').disabled = W.phases.length >= 6;
  }
  function phasesChanged() { sums(); wReset(); stepState(); if (mode === 'real') { Real.reset(); advise(); } }
  $('#w-ph-body').addEventListener('change', ev => {
    const el = ev.target, f = el.dataset.f, tr = el.closest('tr'); if (!f || !tr) return;
    const x = W.phases[+tr.dataset.i];
    if (f === 'mb') x.mb = +el.value;
    else if (f === 'dist') x.dist = el.value;
    else if (f === 'sel') { x.sel = num(el.value, 0.01, 100) / 100; el.value = +(x.sel * 100).toPrecision(4); }
    else { x[f] = f === 'pq' || f === 'rq' ? Math.round(num(el.value, 0, 1e6)) : num(el.value, 0, f === 'del' ? 5 : 20); el.value = x[f]; }
    phasesChanged();
  });
  $('#w-ph-body').addEventListener('click', ev => {
    const b = ev.target.closest('[data-del]'); if (!b || W.phases.length < 2) return;
    W.phases.splice(+b.dataset.del, 1); renderPhases(); phasesChanged();
  });
  $('#w-ph-add').addEventListener('click', () => {
    const last = W.phases[W.phases.length - 1];
    W.phases.push({ mb: 0, upd: 0, del: 0, pq: 0, rq: last.rq || 500, sel: last.sel || 0.1, dist: last.dist || 'uniform' });
    renderPhases(); phasesChanged();
  });
  function phasesMode(on) {
    $('#w-phases').hidden = !on; $$('#pane-work .form-only').forEach(el => { el.hidden = on; });
    if (on) { W.phases = phasesFromForm(); renderPhases(); }
    $('#w-note').classList.remove('bad');
  }
  presetSel.addEventListener('change', () => {
    if (presetSel.value === 'phases') { phasesMode(true); W.preset = 'phases'; changed(false); return; }
    phasesMode(false); applyPreset(presetSel.value); changed(false);
  });
  ['w-size', 'w-upd', 'w-del', 'w-rq', 'w-sel'].forEach(id => $('#' + id).addEventListener('change', () => { showOther(); changed(true); }));
  ['w-rq-other', 'w-sel-other'].forEach(id => $('#' + id).addEventListener('change', () => changed(true)));
  $$('[data-dist]').forEach(b => b.addEventListener('click', () => { setDist(b.dataset.dist); changed(true); }));
  ['t-T', 't-rho', 't-slo'].forEach(id => $('#' + id).addEventListener('change', () => changed(false)));

  // ------------------------------------------------------------ 3–5. run it, watch both trees, compare
  // The simulator compares RangeReduce with any engine from the paper; real runs are RocksDB only.
  const REAL_KINDS = ['rocksdb', 'rangereduce'];
  const CMP_NOTE = {
    rocksdb: 'RocksDB compacts only when a level is full. Range queries never write.',
    succinct: 'SuccinctKV compacts on a range query only in levels at least 80% full: it moves the queried range down one level and keeps the rest of each file.',
    blind: 'Merge-on-Scan writes everything a range query reads into the deepest level it touched, however little of the range each level holds.',
    fsmos: 'File-Size-Aware MoS merges only adjacent levels that each hold at least half a file of the range.',
    bounded: 'Bounded-Merge adds the ρ rule to File-Size-Aware MoS. It is ' + DEMO.name + ' without Level-Renaming and the SLO.',
  };
  $('#twins').innerHTML = W.kinds.map(() => `<div class="twin"><h3><span></span><em>levels renamed</em></h3><div class="treebox"><canvas></canvas></div></div>`).join('');
  $$('#twins canvas').forEach((cv, i) => wireTreeTips(cv, () => LABEL(mode === 'real' ? REAL_KINDS[i] : W.kinds[i])));
  function labelKinds(kinds) {
    $$('#twins .twin').forEach((el, i) => { const k = kinds[i]; el.querySelector('h3 span').innerHTML = sw(k) + esc(LABEL(k)); el.querySelector('canvas').setAttribute('aria-label', LABEL(k) + ' LSM-tree'); });
    $('#key-live').style.background = `linear-gradient(90deg, ${COLORS[kinds[0]]} 50%, ${COLORS[kinds[1]]} 50%)`;
    $('#w-legend').innerHTML = legendHTML(kinds, kinds.map(LABEL));
    $('#t-cmp-note').textContent = CMP_NOTE[W.kinds[0]];
  }
  labelKinds(W.kinds);
  $('#t-cmp').addEventListener('change', e => { W.kinds = [e.target.value, 'rangereduce']; labelKinds(W.kinds); changed(false); });

  function wReset() {
    const p = params(), spec = specFor(p);
    W.K = p.K; W.engines = W.kinds.map(k => new S.Engine(k, { keySpace: p.K, T: p.T, rho: p.rhoF / p.T, sloEnabled: p.slo > 0, sloMs: p.slo || 40 }));
    W.gen = S.genOps(spec, 7); W.total = S.countOps(spec); W.done = 0; W.samples = []; W.band = null; W.rename = {}; W.xsel = null; W.xlast = null; W.sel = p.sel; $('#xq-a').value = ''; $('#xq-b').value = ''; setTab('wl');
    W.kinds.forEach(k => { W.hl[k] = new Map(); });
    const loadN = spec.loadN != null ? spec.loadN : spec.phases[0].n;
    for (let i = 0; i < loadN; i++) { const n = W.gen.next(); if (n.done) break; RR.applyOp(W.engines, n.value); W.done++; }
    W.engines.forEach(e => { e.events.length = 0; e.emit = true; });
    W.every = Math.max(10, Math.round(W.total / 400)); W.loadN = W.done;
    sample(); W.playing = false; if (openPane === 'res') setPane(null); stepState(); wStats(true); xqRender();
  }
  function sample() { const s = { op: W.done }; W.engines.forEach((e, i) => { const m = e.metrics(); s[W.kinds[i]] = { waste: m.rqWasteBytes, debt: m.debtBytes, sa: m.sa, disk: staleOnDisk(e), writes: m.writesBytes }; }); W.samples.push(s); if (W.samples.length > 500) W.samples = W.samples.filter((_, i) => i % 2 === 0 || i === W.samples.length - 1); }
  function wOp() { const n = W.gen.next(); if (n.done) { wFinished(); return false; } const res = RR.applyOp(W.engines, n.value); W.done++; if (res) W.band = { a: n.value.a, b: n.value.b, t: performance.now() }; if (W.done % W.every === 0) sample(); return n.value.op === 'rq'; }
  function drain() { const now = performance.now(); W.engines.forEach((e, i) => { const k = W.kinds[i], hl = W.hl[k]; for (const ev of e.events) { if (ev.t === 'rq') for (const m of ev.merges) for (const id of m.add) hl.set(id, { t: now }); else if (ev.t === 'rename') W.rename[k] = now; } e.events.length = 0; if (hl.size > 400) for (const [id, v] of hl) if (now - v.t > 2400) hl.delete(id); }); }
  function wDraw(now) {
    const rows = Math.max(3, ...W.engines.map(e => e.levels.length));
    $$('#twins .twin').forEach((el, i) => {
      const k = W.kinds[i], e = W.engines[i]; el.querySelector('.treebox').style.height = (rows * 46 + 12) + 'px';
      const band = W.tab === 'xq' && W.xsel ? { a: W.xsel.a, b: W.xsel.b, alpha: 1 } : W.band ? { a: W.band.a, b: W.band.b, alpha: Math.max(0, 1 - (now - W.band.t) / 1500) } : null;
      drawTree(el.querySelector('canvas'), e.snapshot(), { color: COLORS[k], K: W.K, rows, hl: W.hl[k], now, band });
      el.querySelector('em').classList.toggle('on', !!(W.rename[k] && now - W.rename[k] < 2500));
    });
  }
  // ------------------------------------------------------------ Results: the workload's numbers, or "Try a range query"
  // The trees stay; the "Try a range query" button swaps the table and plots for the explorer. There you pick a range on the
  // trees (or type it), see what each engine would read and how RangeReduce decides (Engine.peek, which
  // changes nothing), then run it on both engines.
  W.tab = 'wl';
  function setTab(t) {
    if (mode !== 'sim') t = 'wl';
    W.tab = t; $('#pane-res').dataset.tab = t;
    $('#xq-toggle').setAttribute('aria-pressed', t === 'xq');
    if (!W.engines) return;
    if (t === 'xq') {
      if (W.playing) wPause();
      // start from a range the size of the workload's queries, in the middle of the key space
      if (!W.xsel) { const w = Math.min(0.3, Math.max(0.02, W.sel || 0.1)) * W.K; W.xsel = { a: Math.round((W.K - w) / 2), b: Math.round((W.K + w) / 2) - 1 }; $('#xq-a').value = pct(W.xsel.a); $('#xq-b').value = pct(W.xsel.b + 1); }
      xqRender();
    }
    wDraw(performance.now());
  }
  $('#xq-toggle').addEventListener('click', () => setTab(W.tab === 'xq' ? 'wl' : 'xq'));
  const pct = k => +(k / W.K * 100).toFixed(1);
  function xqSet(a, b, fromInputs) {
    a = Math.max(0, Math.min(W.K - 1, Math.round(a))); b = Math.max(0, Math.min(W.K - 1, Math.round(b)));
    if (b < a) [a, b] = [b, a];
    W.xsel = { a, b };
    if (!fromInputs) { $('#xq-a').value = pct(a); $('#xq-b').value = pct(b + 1); }
    if (W.playing) wPause();
    wDraw(performance.now()); xqRender();
  }
  function xqFromInputs() {
    const a = +$('#xq-a').value, b = +$('#xq-b').value;
    if (!isFinite(a) || !isFinite(b) || $('#xq-a').value === '' || $('#xq-b').value === '') return;
    xqSet(Math.min(a, b) / 100 * W.K, Math.max(a, b) / 100 * W.K - 1, true);
  }
  $('#xq-a').addEventListener('change', xqFromInputs);
  $('#xq-b').addEventListener('change', xqFromInputs);
  // drag across a tree to choose the range
  $$('#twins canvas').forEach(cv => {
    let start = null;
    const keyAt = ev => { const g = cv._geo, r = cv.getBoundingClientRect(); if (!g) return null; return Math.max(0, Math.min(W.K - 1, (ev.clientX - r.left - g.gl) / g.w * W.K)); };
    cv.addEventListener('pointerdown', ev => { if (mode !== 'sim' || W.tab !== 'xq') return; const k = keyAt(ev); if (k == null) return; start = k; cv.setPointerCapture(ev.pointerId); xqSet(k, k); ev.preventDefault(); });
    cv.addEventListener('pointermove', ev => { if (start == null) return; const k = keyAt(ev); if (k != null) xqSet(start, k); });
    const end = () => { start = null; };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  });
  const lv = i => 'L' + (i + 1);
  function verdict(p) {
    if (p.sloSkipped) return `Won't merge: the merge would take about ${fmtMs(p.estMs)}, over the ${p.sloMs} ms SLO.`;
    if (p.merges.length) { const m = p.merges[0]; return `Will merge ${lv(m.i)}–${lv(m.j)} into ${lv(m.j)}, dropping the stale versions it reads.`; }
    const inf = p.info, nz = inf.te.filter(x => x > 0).length;
    if (nz < 2) return "Won't merge: the range lives in one level only, so there is nothing to merge.";
    if (inf.pass.filter(Boolean).length < 2) return "Won't merge: fewer than two levels hold half a file of this range.";
    for (let k = 0; k < inf.ratioOk.length; k++) if (inf.pass[k] && inf.pass[k + 1] && !inf.ratioOk[k]) return `Won't merge: ${lv(k)} holds too little of the range next to ${lv(k + 1)} (${inf.ratio[k].toFixed(2)} of it, below ρ = ${inf.rho.toFixed(2)}).`;
    return "Won't merge: the levels that qualify are not next to each other.";
  }
  function readLine(p, E) {
    const levels = p.per.filter(x => x.files).length, share = p.readEntries ? p.wasteEntries / p.readEntries : 0;
    return `Reads <b>${fmtB(p.readEntries * E)}</b> from ${fmtN(p.files)} file${p.files === 1 ? '' : 's'} in ${levels} level${levels === 1 ? '' : 's'}; <b>${fmtB(p.wasteEntries * E)}</b> of it (${Math.round(share * 100)}%) is stale.`;
  }
  /** One engine's levels for the range, with the columns its merge rule looks at. */
  function levelTable(k, p, E) {
    const inf = p.info, rule = S.KINDS[k].rq, tick = ok => ok ? '<span class="ok">yes</span>' : '<span class="no">no</span>';
    const inMerge = i => rule === 'succinct' ? p.scan.some(x => x.i === i) : p.merges.some(m => i >= m.i && i <= m.j);
    const cols = [['Level', i => lv(i)], ['Range in level, from file metadata', i => fmtB(inf.te[i] * E)]];
    if (rule === 'succinct') {
      const e = W.engines[W.kinds.indexOf(k)], sat = e.cfg.succinctSaturation;
      cols.push(['How full the level is', i => i < e.levels.length - 1 ? fmtPct(e.levels[i].size / e.cap(i)) : 'last level'], [`At least ${Math.round(sat * 100)}% full`, i => i < e.levels.length - 1 ? tick(e.levels[i].size >= sat * e.cap(i)) : '–']);
    }
    if (rule === 'fsmos' || rule === 'bounded') cols.push([`At least half a file (${fmtB(inf.half * E)})`, i => tick(inf.pass[i])]);
    if (rule === 'bounded') cols.push(['Share of next level, at least ρ', i => i < inf.ratio.length ? `${isFinite(inf.ratio[i]) ? inf.ratio[i].toFixed(2) : '∞'} ${inf.ratioOk[i] ? '≥' : '<'} ${inf.rho.toFixed(2)} ${tick(inf.ratioOk[i])}` : '–']);
    return `<table class="xq-table"><thead><tr>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr></thead><tbody>${inf.te.map((_, i) => `<tr class="${inMerge(i) ? 'in' : ''}">${cols.map(c => `<td>${c[1](i)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }
  /** What one engine will do with the range, in one sentence. */
  function verdictFor(k, p) {
    const rule = S.KINDS[k].rq, nz = p.info.te.filter(x => x > 0).length;
    if (rule === 'none') return 'Never merges on a read: the merged result is thrown away, so the next query reads the same stale data.';
    if (rule === 'succinct') return p.scan.length ? `Will move the range out of ${p.scan.map(x => lv(x.i)).join(' and ')} into the level below, keeping the rest of each file.` : "Won't merge: no level the range touches is at least 80% full.";
    if (rule === 'bounded') return verdict(p);
    if (p.merges.length) {
      const list = p.merges.map(m => `${lv(m.i)}–${lv(m.j)} into ${lv(m.j)}`).join(' and ');
      return rule === 'blind' ? `Will merge ${list}, writing every entry of the range there, even from levels that hold only a sliver of it.` : `Will merge ${list}, dropping the stale versions it reads.`;
    }
    if (nz < 2) return "Won't merge: the range lives in one level only, so there is nothing to merge.";
    return "Won't merge: no two adjacent levels each hold half a file of this range.";
  }
  function xqRender() {
    const box = $('#xq'); if (!box) return;
    const body = $('#xq-body'); $('#xq-run').disabled = !W.xsel;
    if (!W.engines || !W.xsel) { body.innerHTML = '<p class="xq-empty">Pick a range to see what each engine would do.</p>'; return; }
    const { a, b } = W.xsel, E = W.engines[0].E;
    const peeks = W.engines.map(e => e.peek(a, b));
    const last = W.xlast;
    const lastOne = (k, r) => {
      const to = [...new Set(r.merges.map(m => m.j))].filter(j => j >= 0).map(lv).join(' and ');
      return `${esc(LABEL(k))} read ${fmtB(r.readEntries * E)} (${fmtB(r.wasteEntries * E)} stale)${r.wEntries ? ` and wrote ${fmtB(r.wEntries * E)}${to ? ' to ' + to : ''}` : ''}.`;
    };
    const lastHTML = last ? `<p class="xq-last"><b>Last query, keys ${pct(last.a)}% to ${pct(last.b + 1)}%:</b> ${last.kinds.map((k, i) => lastOne(k, last.res[i])).join(' ')}</p>` : '';
    body.innerHTML = lastHTML + `<div class="xq-cols">${W.kinds.map((k, i) => `
      <div class="xq-col"><h5>${sw(k)}${esc(LABEL(k))}</h5><p>${readLine(peeks[i], E)}</p>${S.KINDS[k].rq === 'none' ? '' : levelTable(k, peeks[i], E)}
        <p class="xq-verdict">${esc(verdictFor(k, peeks[i]))}</p></div>`).join('')}
    </div>`;
  }
  $('#xq-run').addEventListener('click', () => {
    if (!W.xsel || !W.engines) return;
    if (W.playing) wPause();
    const { a, b } = W.xsel;
    const res = W.engines.map(e => e.rq(a, b));
    W.xlast = { a, b, res, kinds: W.kinds.slice() };
    drain(); wDraw(performance.now()); wStats(true); xqRender();
  });

  function staleOnDisk(e) { let s = 0; for (const lv of e.snapshot().levels) for (const f of lv.files) s += f.stale + f.tomb + f.ghost; return s * ENTRY; }
  function wStats(force) {
    const now = performance.now(); if (!force && now - W.lastStats < 400) return; W.lastStats = now;
    const work = W.total - W.loadN, pct = work ? (W.done - W.loadN) / work : 0;
    RR.setProgress(pct);
    const M = W.engines.map(e => Object.assign(e.metrics(), { staleDisk: staleOnDisk(e) }));
    const F = [['Stale data on disk', 'staleDisk', fmtB], ['Stale data read by RQs', 'rqWasteBytes', fmtB], ['Data read by RQs', 'rqReadsBytes', fmtB], ['Compaction debt', 'debtBytes', fmtB], ['Space amplification', 'sa', v => v.toFixed(3)], ['Data written', 'writesBytes', fmtB], ['Files', 'files', fmtN], ['Levels', 'levels', fmtN]];
    $('#w-stats').innerHTML = `<caption>Total operations: ${fmtN(work)}</caption><thead><tr><th></th>${W.kinds.map(k => `<th>${sw(k)}${esc(LABEL(k))}</th>`).join('')}</tr></thead><tbody>` +
      F.map(([l, key, f]) => { const v = M.map(m => m[key]); const best = Math.min(...v); const tie = v.every(x => x === v[0]); return `<tr><td>${l}</td>${v.map(x => `<td class="${!tie && x === best ? 'win' : ''}">${f(x)}</td>`).join('')}</tr>`; }).join('') + '</tbody>';
    const ser = key => W.kinds.map(k => ({ kind: k, name: LABEL(k), pts: W.samples.map(s => [s.op - W.loadN, s[k][key]]) }));
    const ax = { xfmt: v => `${fmtN(Math.round(v))} operations`, xlabel: 'Operations', xkind: 'count', legend: false };
    lineChart($('#p-waste'), Object.assign({ series: ser('waste'), yfmt: fmtB, bytes: true, ylabel: 'Stale data read by RQs', label: 'Stale data read by range queries' }, ax));
    lineChart($('#p-debt'), Object.assign({ series: ser('debt'), yfmt: fmtB, bytes: true, ylabel: 'Compaction debt', label: 'Compaction debt' }, ax));
    lineChart($('#p-sa'), Object.assign({ series: ser('sa'), yfmt: v => v.toFixed(3), ymin: 1, ylabel: 'Space amplification', label: 'Space amplification' }, ax));
    lineChart($('#p-disk'), Object.assign({ series: ser('disk'), yfmt: fmtB, bytes: true, ylabel: 'Stale data on disk', label: 'Stale data on disk' }, ax));
    lineChart($('#p-writes'), Object.assign({ series: ser('writes'), yfmt: fmtB, bytes: true, ylabel: 'Data written', label: 'Data written by flushes, compactions and range queries' }, ax));
  }
  function wPlay() { if (W.done >= W.total) return; W.playing = true; W.last = 0; stepState(); }
  function wPause() { W.playing = false; stepState(); }
  function wFinished() { W.playing = false; sample(); wStats(true); stepState(); }
  function wFinish() {
    W.playing = false; const btn = $('#w-finish'); btn.disabled = true;
    const go = () => { const t0 = performance.now(); while (performance.now() - t0 < 24) { if (W.done >= W.total) break; wOp(); } W.engines.forEach(e => { e.events.length = 0; }); wStats(true); stepState(); if (W.done < W.total) setTimeout(go, 0); else { wFinished(); wDraw(performance.now()); } };
    go();
  }
  function loop(now) {
    if (W.playing) {
      const dt = W.last ? Math.min(100, now - W.last) : 16; W.acc += dt / 1000 * W.rate; let n = Math.floor(W.acc); W.acc -= n;
      const t0 = performance.now(); while (n-- > 0 && performance.now() - t0 < 10) { if (W.done >= W.total) { wFinished(); break; } wOp(); }
      drain(); if (openPane === 'res' && mode === 'sim') { wDraw(now); wStats(false); if (W.tab === 'xq' && W.xsel && now - (W.xqT || 0) > 500) { W.xqT = now; xqRender(); } } if (now - (W.lastStep || 0) > 500) { W.lastStep = now; stepState(); }
    } else if (W.band && now - W.band.t < 1600 && openPane === 'res' && mode === 'sim') wDraw(now);
    W.last = now; requestAnimationFrame(loop);
  }
  // step 3 starts (or restarts) the run and opens the results, trees included
  $('#w-run').addEventListener('click', () => {
    if (mode === 'real') { realRun(); return; }
    if (W.preset === 'phases' && phasesError()) { setPane('work'); return; }
    if (W.done >= W.total) wReset(); setTab('wl'); if (!W.playing) wPlay(); setPane('res');
  });
  $('#w-pause').addEventListener('click', () => {
    if (mode === 'real') { const st = Real.status(); if (st.live) return; if (st.playing) Real.pause(); else Real.play(); return; }
    if (W.playing) wPause(); else { setTab('wl'); wPlay(); }
  });
  // simulation speed: one small button that steps through these, from the default 220 operations a second
  const SPEEDS = [0.5, 1, 2, 4, 8], BASE_RATE = W.rate;
  W.speed = 1;
  $('#w-speed').addEventListener('click', () => {
    W.speed = SPEEDS[(SPEEDS.indexOf(W.speed) + 1) % SPEEDS.length]; W.rate = BASE_RATE * W.speed; W.acc = 0;
    $('#w-speed span').textContent = `Speed ${W.speed}×`;
  });
  $('#w-finish').addEventListener('click', () => { if (mode === 'real') Real.finish(); else { setTab('wl'); wFinish(); } });
  $('#w-reset').addEventListener('click', () => { if (mode === 'real') { Real.reset(); setPane(null); } else wReset(); });
  addEventListener('resize', () => wDraw(performance.now()));

  // ------------------------------------------------------------ Simulator or real RocksDB
  const Real = window.RRReal;
  let mode = 'sim';
  presetSel.insertAdjacentHTML('beforeend', '<option value="phases">Custom phases…</option>');
  document.body.dataset.mode = 'sim';
  function setMode(m) {
    mode = m; document.body.dataset.mode = m;
    $$('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === m));
    $$('.sim-only').forEach(el => { el.hidden = m !== 'sim'; });
    $$('.real-only').forEach(el => { el.hidden = m !== 'real'; });
    $$('#pane-res .twins, #pane-res .res-cards, #pane-res .chart-legend, #pane-res .restool').forEach(x => { x.hidden = false; });
    $$('#twins .twin em').forEach(e => e.classList.remove('on'));
    labelKinds(m === 'real' ? REAL_KINDS : W.kinds);
    if (openPane === 'res') setPane(null);
    Real.reset(); wReset(); setTab('wl'); sums(); modeStatus(); stepState();
    if (m === 'real') refreshReal();
  }
  $$('[data-mode]').forEach(b => b.addEventListener('click', () => { if (b.dataset.mode !== mode) setMode(b.dataset.mode); }));
  async function refreshReal() { await Real.probe(); modeStatus(); stepState(); advise(); }

  // How long the live run will take, and a quicker setup when it's long or RangeReduce won't merge
  const LONG = 300;                                     // seconds
  const fmtDur = s => s < 60 ? 'under a minute' : s < 90 * 60 ? `about ${Math.max(1, Math.round(s / 60))} min` : `about ${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`;
  const fmtGB = b => b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`;
  function liveSettings() {
    const p = params();
    if (W.preset === 'phases') { if (phasesError()) return null; p.spec = Real.tectonicOf(p.phases); }
    return p;
  }
  /** A quicker version of p that keeps its character (skew, deletes, T, ρ) and still lets RangeReduce merge. */
  function quicker(p) {
    const q = Object.assign({}, p, { K: 1024, upd: Math.min(p.upd, 1), rq: Math.min(p.rq, 500) });
    const n = 64 * 1048576 / 128;
    if (n * q.sel < 2 * 16384) q.sel = [0.1, 0.3].find(s => n * s >= 2 * 16384);
    return { q, est: Real.estimate(Real.settingsOf(q)) };
  }
  function describe(p) {
    return `${p.K / 16 >= 1024 ? p.K / 16 / 1024 + ' GB' : p.K / 16 + ' MB'} of data, ${p.upd} update${p.upd === 1 ? '' : 's'} per key, ${fmtN(p.rq)} range queries over ${+(p.sel * 100).toPrecision(3)}% of the keys`;
  }
  function applySettings(q) {
    const setSel = (id, v) => { const sel = $('#' + id), o = [...sel.options].find(o => o.value !== 'other' && +o.value === +v); if (o) sel.value = o.value; else if ([...sel.options].some(o => o.value === 'other')) { sel.value = 'other'; } return !!o; };
    setSel('w-size', q.K); setSel('w-upd', q.upd);
    if (!setSel('w-rq', q.rq)) $('#w-rq-other').value = q.rq;
    if (!setSel('w-sel', q.sel)) $('#w-sel-other').value = +(q.sel * 100).toPrecision(4);
    showOther(); changed(true);
  }
  function advise() {
    const box = $('#real-advice');
    const st = Real.status(), p = mode === 'real' && Real.state.api && !st.live ? liveSettings() : null;
    if (!p) { box.hidden = true; return; }
    const est = Real.estimate(Real.settingsOf(p));
    const where = Real.calibrated() ? 'on this machine' : 'on a typical laptop';
    const long = est.seconds > LONG, noMerge = !est.merges;
    if (!long && !noMerge) { box.hidden = true; return; }
    let html = '<svg class="ico" aria-hidden="true"><use href="#i-clock"/></svg><div>';
    if (long) html += `<p><b>This live run will take ${fmtDur(est.seconds)}</b> ${where}, and needs about ${fmtGB(est.disk)} of free disk space.</p>`;
    if (noMerge) html += `<p>${long ? 'Also, each' : 'Each'} range query covers about ${fmtN(Math.round(est.perRq))} entries. ${esc(DEMO.name)} merges only when every level involved holds at least ${fmtN(16384)} entries of the range, so with these settings it will rarely or never merge.</p>`;
    if (W.preset === 'phases') { html += '<p>To finish sooner, use less new data or fewer operations in the phases.</p></div>'; box.innerHTML = html; box.hidden = false; return; }
    const s = quicker(p);
    html += long ? `<p>For a live demo, try ${esc(describe(s.q))}: ${fmtDur(s.est.seconds)}, and ${esc(DEMO.name)} still merges.</p>`
      : `<p>To see it merge, try ${esc(describe(s.q))} (${fmtDur(s.est.seconds)}).</p>`;
    html += '</div><button type="button" class="btn" id="advice-use">Use these settings</button>';
    box.innerHTML = html; box.hidden = false;
    $('#advice-use').addEventListener('click', () => applySettings(s.q));
  }
  $$('#pane-tune select').forEach(el => el.addEventListener('change', () => { if (mode === 'real') advise(); }));
  function modeStatus() {
    const el = $('#mode-status');
    const st = Real.state, busy = st.api && st.health && st.health.busy && !Real.status().live;
    el.hidden = mode === 'sim' || (st.api && !busy);
    if (el.hidden) return;
    if (busy) el.textContent = 'The local server is busy with another run.';
    else el.innerHTML = 'Real runs need the local server: run <code>./start.sh</code> in the demo folder, then open <a href="http://localhost:8765">localhost:8765</a>.';
  }
  setInterval(() => { if (mode === 'real' && !Real.status().live) Real.probe().then(() => { modeStatus(); stepState(); advise(); }); }, 8000);
  async function realRun() {
    // without the local server there is nothing to run: point at the one line that says how to start it
    if (!Real.state.api && !(await Real.probe())) { modeStatus(); stepState(); const el = $('#mode-status'); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); return; }
    const p = params(); const opts = {};
    if (W.preset === 'phases') {
      if (phasesError()) { setPane('work'); return; }
      p.spec = Real.tectonicOf(p.phases); opts.label = 'Custom phases';
    }
    setPane('res');
    await Real.start(p, opts);
    setPane('res');
  }
  function realEmpty() {
    const st = Real.status(), el = $('#real-note');
    const empty = !!st.empty && !st.ran;
    $$('#pane-res .twins, #pane-res .treekey.real-only, #pane-res .res-cards, #pane-res .chart-legend, #pane-res .restool').forEach(x => { x.hidden = empty; });
    if (!empty) return;
    el.className = 'real-note warn';
    el.innerHTML = 'Real runs need the local server, which runs RocksDB and ' + esc(RR.DEMO.name) + ' on this machine. In the demo folder, run <code>./start.sh</code> and open <a href="http://localhost:8765">localhost:8765</a>.';
  }
  function realStepState() {
    const st = Real.status();
    $('#hs-res').disabled = !st.ran && !st.empty && !st.error;
    $('#hs-res-sum').textContent = st.error ? 'Something went wrong' : st.empty ? 'Needs the local server' : st.live ? 'Updating as it runs' : st.ran ? (st.end ? 'Final numbers' : 'Replaying the run') : 'Run first';
    $('#hs-run-label').textContent = st.live ? 'Running…' : st.playing ? 'Replaying…' : st.end ? 'Run again' : st.ran ? 'Resume' : 'Run workload';
    $('#hs-run-sum').textContent = st.live ? `${st.pct}%, ${st.status || 'live'}` : st.playing ? `${st.pct}% done` : st.end ? 'Finished' : st.ran ? `Paused at ${st.pct}%` : (Real.state.api ? (() => { const p = liveSettings(); return p ? `Live, ${fmtDur(Real.estimate(Real.settingsOf(p)).seconds)}` : 'Live, on both engines'; })() : 'Needs the local server');
    $('#w-run .num use').setAttribute('href', st.end ? '#i-restart' : '#i-play');
    $('#w-run').classList.toggle('done', st.end);
    tool($('#w-pause'), st.playing ? 'i-pause' : 'i-play', st.live ? 'Live' : st.playing ? 'Pause' : st.end ? 'Finished' : 'Replay');
    $('#w-pause').disabled = st.end || st.live; $('#w-finish').disabled = st.end || st.live || !st.ran;
    tool($('#w-reset'), st.live ? 'i-stop' : 'i-restart', st.live ? 'Stop' : 'Reset');
    const s2 = { work: 'done', tune: 'done', run: st.ran ? 'done' : 'cur', res: st.end ? 'done' : st.ran ? 'cur' : '' };
    $$('#vrail li').forEach(li => { const v = s2[li.dataset.k]; li.classList.toggle('done', v === 'done'); li.classList.toggle('cur', v === 'cur'); });
    $('#vrail li[data-k="res"] button').disabled = $('#hs-res').disabled;
    if (openPane === 'res') realEmpty();
  }
  Real.init({ onChange: () => { if (mode === 'real') { stepState(); advise(); if (openPane === 'res') Real.note(); } }, isOpen: () => openPane === 'res', mode: () => mode });
  $('#key-live-real').style.background = `linear-gradient(90deg, ${COLORS.rocksdb} 50%, ${COLORS.rangereduce} 50%)`;

  applyPreset('paper'); sums(); wReset(); requestAnimationFrame(loop);
  if (/[?&#]real\b/.test(location.search + location.hash)) setMode('real');
})();

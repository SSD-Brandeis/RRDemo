/* Page logic: navbar, and "RangeReduce in Action": configure a workload, tune the LSM, run it on RocksDB and RangeReduce. */
(function () {
  'use strict';
  const RR = window.RR, S = RR.S;
  const { $, $$, esc, DEMO, COLORS, ENTRY, fmtB, fmtN, drawTree, wireTreeTips, lineChart, legendHTML } = RR;
  const LABEL = k => S.KINDS[k].short;
  const sw = k => `<span class="swatch" style="color:${COLORS[k]}"></span>`;

  // ------------------------------------------------------------ navbar: mark the section in view; hidden until the reader scrolls
  const navLinks = $$('.nav ul a'); const sections = navLinks.map(a => $(a.getAttribute('href')));
  const markNav = () => { let cur = -1; sections.forEach((s, i) => { if (s && s.getBoundingClientRect().top <= 140) cur = i; }); navLinks.forEach((a, i) => a.classList.toggle('on', i === cur)); };
  addEventListener('scroll', markNav, { passive: true }); markNav();
  const nav = $('.nav'); const showNav = () => nav.classList.toggle('show', scrollY > 8);
  addEventListener('scroll', showNav, { passive: true }); showNav();

  // ------------------------------------------------------------ horizontal steps: one pane open at a time
  const PANES = { work: $('#hs-work'), tune: $('#hs-tune'), res: $('#hs-res') };
  let openPane = null;
  function setPane(name) {
    openPane = name;
    for (const k in PANES) { const on = k === name; PANES[k].setAttribute('aria-expanded', on); $('#pane-' + k).hidden = !on; }
    $$('#vrail li').forEach(li => li.classList.toggle('open', li.dataset.k === name));
    if (name === 'res') requestAnimationFrame(() => { wDraw(performance.now()); wStats(true); });
  }
  for (const k in PANES) PANES[k].addEventListener('click', () => setPane(openPane === k ? null : k));
  // the vertical rail on the left mirrors the row: same actions, and it shows progress
  $$('#vrail li').forEach(li => li.querySelector('button').addEventListener('click', () => {
    const k = li.dataset.k; if (k === 'run') $('#w-run').click(); else if (!PANES[k].disabled) PANES[k].click();
  }));
  function stepState() {
    const ran = W.done > W.loadN, end = W.done >= W.total;
    $('#hs-res').disabled = !ran;
    $('#hs-res-sum').textContent = ran ? (end ? 'Final numbers' : 'Updating as it runs') : 'Run the workload first';
    $('#hs-run-label').textContent = W.playing ? 'Running…' : end ? 'Run again' : ran ? 'Resume' : 'Run the workload';
    const pct = Math.round((W.done - W.loadN) / Math.max(1, W.total - W.loadN) * 100);
    $('#hs-run-sum').textContent = W.playing ? `${pct}% of the operations` : end ? 'Finished' : ran ? `Paused at ${pct}%` : 'On both engines';
    $('#w-run .num use').setAttribute('href', end ? '#i-restart' : '#i-play');
    $('#w-run').classList.toggle('done', end);
    $('#w-pause').innerHTML = `<svg class="ico" aria-hidden="true"><use href="#${W.playing ? 'i-pause' : 'i-play'}"/></svg>${W.playing ? 'Pause' : end ? 'Finished' : 'Resume'}`;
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
  function params() { return { K: +$('#w-size').value, dist: W.dist, upd: +$('#w-upd').value, del: +$('#w-del').value, rq: +$('#w-rq').value, sel: +$('#w-sel').value, T: +$('#t-T').value, rhoF: +$('#t-rho').value, slo: +$('#t-slo').value }; }
  function specFor(p) {
    const U = Math.round(p.upd * p.K), R = p.rq;
    return { keySpace: p.K, phases: [{ name: 'Load', n: p.K, mix: { ins: 1 } },
      { name: 'Workload', n: U + R, mix: { upd: U * (1 - p.del), del: U * p.del, rq: R }, sel: p.sel, dist: p.dist, hotFrac: 0.15, hotProb: 0.8, anyKey: p.dist === 'hot' }] };
  }
  function sums() {
    const p = params();
    $('#hs-work-sum').textContent = `${W.preset === 'custom' ? 'Custom' : PRESETS[W.preset].label}, ${optText('w-size')}`;
    $('#hs-tune-sum').textContent = `T = ${p.T}, ρ = ${optText('t-rho')}${p.slo ? `, ${p.slo} ms SLO` : ''}`;
    const full = `${optText('w-size')} of data, ${p.upd} update${p.upd === 1 ? '' : 's'} per key${p.del ? `, ${Math.round(p.del * 100)}% deletes` : ''}, ${fmtN(p.rq)} range queries over ${optText('w-sel').replace(' of the keys', '')} of the keys${p.dist === 'hot' ? ', skewed' : ''}.`;
    $('#w-note').textContent = (W.preset === 'custom' ? `Your own mix: ${full}` : PRESETS[W.preset].note) + ' The data is loaded first.';
  }
  function changed(custom) { if (custom) { W.preset = 'custom'; presetSel.value = 'custom'; } sums(); wReset(); }
  presetSel.addEventListener('change', () => { applyPreset(presetSel.value); changed(false); });
  ['w-size', 'w-upd', 'w-del', 'w-rq', 'w-sel'].forEach(id => $('#' + id).addEventListener('change', () => changed(true)));
  $$('[data-dist]').forEach(b => b.addEventListener('click', () => { setDist(b.dataset.dist); changed(true); }));
  ['t-T', 't-rho', 't-slo'].forEach(id => $('#' + id).addEventListener('change', () => changed(false)));

  // ------------------------------------------------------------ 3–5. run it, watch both trees, compare
  $('#key-live').style.background = `linear-gradient(90deg, ${COLORS.rocksdb} 50%, ${COLORS.rangereduce} 50%)`;
  $('#twins').innerHTML = W.kinds.map(k => `<div class="twin"><h3><span>${sw(k)}${esc(LABEL(k))}</span><em>levels renamed</em></h3><div class="treebox"><canvas aria-label="${esc(LABEL(k))} LSM-tree"></canvas></div></div>`).join('');
  $('#w-legend').innerHTML = legendHTML(W.kinds, W.kinds.map(LABEL));
  $$('#twins canvas').forEach((cv, i) => wireTreeTips(cv, LABEL(W.kinds[i])));

  function wReset() {
    const p = params(), spec = specFor(p);
    W.K = p.K; W.engines = W.kinds.map(k => new S.Engine(k, { keySpace: p.K, T: p.T, rho: p.rhoF / p.T, sloEnabled: p.slo > 0, sloMs: p.slo || 40 }));
    W.gen = S.genOps(spec, 7); W.total = S.countOps(spec); W.done = 0; W.samples = []; W.band = null; W.rename = {};
    W.kinds.forEach(k => { W.hl[k] = new Map(); });
    for (let i = 0; i < spec.phases[0].n; i++) { const n = W.gen.next(); if (n.done) break; RR.applyOp(W.engines, n.value); W.done++; }
    W.engines.forEach(e => { e.events.length = 0; e.emit = true; });
    W.every = Math.max(10, Math.round(W.total / 400)); W.loadN = W.done;
    sample(); W.playing = false; if (openPane === 'res') setPane(null); stepState(); wStats(true);
  }
  function sample() { const s = { op: W.done }; W.engines.forEach((e, i) => { const m = e.metrics(); s[W.kinds[i]] = { waste: m.rqWasteBytes, debt: m.debtBytes, sa: m.sa }; }); W.samples.push(s); if (W.samples.length > 500) W.samples = W.samples.filter((_, i) => i % 2 === 0 || i === W.samples.length - 1); }
  function wOp() { const n = W.gen.next(); if (n.done) { wFinished(); return false; } const res = RR.applyOp(W.engines, n.value); W.done++; if (res) W.band = { a: n.value.a, b: n.value.b, t: performance.now() }; if (W.done % W.every === 0) sample(); return n.value.op === 'rq'; }
  function drain() { const now = performance.now(); W.engines.forEach((e, i) => { const k = W.kinds[i], hl = W.hl[k]; for (const ev of e.events) { if (ev.t === 'rq') for (const m of ev.merges) for (const id of m.add) hl.set(id, { t: now }); else if (ev.t === 'rename') W.rename[k] = now; } e.events.length = 0; if (hl.size > 400) for (const [id, v] of hl) if (now - v.t > 2400) hl.delete(id); }); }
  function wDraw(now) {
    const rows = Math.max(3, ...W.engines.map(e => e.levels.length));
    $$('#twins .twin').forEach((el, i) => {
      const k = W.kinds[i], e = W.engines[i]; el.querySelector('.treebox').style.height = (rows * 46 + 12) + 'px';
      const band = W.band ? { a: W.band.a, b: W.band.b, alpha: Math.max(0, 1 - (now - W.band.t) / 1500) } : null;
      drawTree(el.querySelector('canvas'), e.snapshot(), { color: COLORS[k], K: W.K, rows, hl: W.hl[k], now, band });
      el.querySelector('em').classList.toggle('on', !!(W.rename[k] && now - W.rename[k] < 2500));
    });
  }
  function staleOnDisk(e) { let s = 0; for (const lv of e.snapshot().levels) for (const f of lv.files) s += f.stale + f.tomb + f.ghost; return s * ENTRY; }
  function wStats(force) {
    const now = performance.now(); if (!force && now - W.lastStats < 400) return; W.lastStats = now;
    const work = W.total - W.loadN, pct = work ? (W.done - W.loadN) / work : 0;
    $('#w-bar').style.width = (pct * 100).toFixed(1) + '%'; $('#w-pct').textContent = (pct * 100).toFixed(0) + '%';
    const M = W.engines.map(e => Object.assign(e.metrics(), { staleDisk: staleOnDisk(e) }));
    const F = [['Stale data on disk', 'staleDisk', fmtB], ['Stale data read by range queries', 'rqWasteBytes', fmtB], ['Data read by range queries', 'rqReadsBytes', fmtB], ['Compaction debt', 'debtBytes', fmtB], ['Space amplification', 'sa', v => v.toFixed(3)], ['Files', 'files', fmtN], ['Levels', 'levels', fmtN]];
    $('#w-stats').innerHTML = `<caption>After ${fmtN(W.done - W.loadN)} of ${fmtN(work)} workload operations (the initial load is not counted). Lower value in bold.</caption><thead><tr><th></th>${W.kinds.map(k => `<th>${sw(k)}${esc(LABEL(k))}</th>`).join('')}</tr></thead><tbody>` +
      F.map(([l, key, f]) => { const v = M.map(m => m[key]); const best = Math.min(...v); const tie = v.every(x => x === v[0]); return `<tr><td>${l}</td>${v.map(x => `<td class="${!tie && x === best ? 'win' : ''}">${f(x)}</td>`).join('')}</tr>`; }).join('') + '</tbody>';
    const ser = key => W.kinds.map(k => ({ kind: k, name: LABEL(k), pts: W.samples.map(s => [s.op - W.loadN, s[k][key]]) }));
    const xf = v => v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + 'k' : fmtN(v);
    lineChart($('#p-waste'), { series: ser('waste'), yfmt: fmtB, bytes: true, xfmt: xf, xlabel: 'Workload operations', legend: false, label: 'Stale data read by range queries' });
    lineChart($('#p-debt'), { series: ser('debt'), yfmt: fmtB, bytes: true, xfmt: xf, xlabel: 'Workload operations', legend: false, label: 'Compaction debt' });
    lineChart($('#p-sa'), { series: ser('sa'), yfmt: (v, t) => t ? v.toFixed(3) : v.toFixed(2), xfmt: xf, xlabel: 'Workload operations', ymin: 1, legend: false, label: 'Space amplification' });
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
      drain(); if (openPane === 'res') wDraw(now); wStats(false); if (now - (W.lastStep || 0) > 500) { W.lastStep = now; stepState(); }
    } else if (W.band && now - W.band.t < 1600 && openPane === 'res') wDraw(now);
    W.last = now; requestAnimationFrame(loop);
  }
  // step 3 starts (or restarts) the run and opens the results, trees included
  $('#w-run').addEventListener('click', () => { if (W.done >= W.total) wReset(); if (!W.playing) wPlay(); setPane('res'); });
  $('#w-pause').addEventListener('click', () => { if (W.playing) wPause(); else wPlay(); });
  $('#w-finish').addEventListener('click', wFinish);
  $('#w-reset').addEventListener('click', wReset);
  addEventListener('resize', () => wDraw(performance.now()));

  applyPreset('paper'); sums(); wReset(); requestAnimationFrame(loop);
})();

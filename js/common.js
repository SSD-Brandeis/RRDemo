/* Shared helpers: demo name, paper styles, formatting, tree renderer, paper-style line charts, incremental runner. */
window.RR = (function () {
  'use strict';
  const S = window.RRSim;

  // ---- The demo's name lives here. Change it once and the whole page follows.
  const DEMO = { name: 'RangeReduce' };
  S.KINDS.rangereduce.label = DEMO.name;
  S.KINDS.rangereduce.short = DEMO.name;
  document.querySelectorAll('[data-name]').forEach(el => { el.textContent = DEMO.name; });
  document.title = DEMO.name + ': Query-Driven LSM Compactions';

  // ---- Engine styles, taken from the paper's plotter/plotstyles.py
  const COLORS = { rocksdb: '#808080', succinct: '#0077ff', blind: '#9c27b0', fsmos: '#ff7f0e', bounded: '#00c853', rangereduce: '#ff1744' };
  const DASH = { rocksdb: '', succinct: '8 3 2 3', blind: '2 3', fsmos: '6 3', bounded: '10 3 2 3 2 3', rangereduce: '9 3' };
  const MARK = { rocksdb: 'tri', succinct: 'sq', blind: 'tridown', fsmos: 'plus', bounded: 'x', rangereduce: 'circ' };
  const SERIF = '"Libertinus Serif", "Linux Libertine O", Georgia, serif';
  const ENTRY = S.DEFAULT_CFG.kvPerEntry * S.DEFAULT_CFG.kvBytes;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---- formatting
  const fmtB = b => { if (!isFinite(b)) return '–'; if (b === 0) return '0 B'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (Math.abs(b) >= 1024 && i < u.length - 1) { b /= 1024; i++; } return (Math.abs(b) >= 100 ? b.toFixed(0) : Math.abs(b) >= 10 ? b.toFixed(1) : b.toFixed(2)) + ' ' + u[i]; };
  const fmtMs = ms => (ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2)) + ' ms';
  const fmtN = n => Math.round(n).toLocaleString('en-US');
  const fmtPct = f => (f * 100).toFixed(f < 0.1 ? 1 : 0) + '%';
  const keyPct = (k, K) => Math.round(k / K * 100) + '%';

  // ---- tooltip
  const tip = $('#tip');
  function showTip(text, x, y) { tip.textContent = text; tip.hidden = false; const r = tip.getBoundingClientRect(); let L = x + 14, T = y + 14; if (L + r.width > innerWidth - 8) L = x - r.width - 14; if (T + r.height > innerHeight - 8) T = y - r.height - 14; tip.style.left = Math.max(8, L) + 'px'; tip.style.top = Math.max(8, T) + 'px'; }
  function hideTip() { tip.hidden = true; }

  // ---- tree renderer (canvas)
  let hatchCanvas = null;
  function hatch(ctx) {
    if (!hatchCanvas) {
      hatchCanvas = document.createElement('canvas'); hatchCanvas.width = hatchCanvas.height = 6; const x = hatchCanvas.getContext('2d');
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, 6, 6); x.strokeStyle = '#9a9a9a'; x.lineWidth = 1.2;
      x.beginPath(); x.moveTo(-1, 7); x.lineTo(7, -1); x.moveTo(-1, 1); x.lineTo(1, -1); x.moveTo(5, 7); x.lineTo(7, 5); x.stroke();
    }
    return ctx.createPattern(hatchCanvas, 'repeat');
  }
  /** o: {color, K, rows, hl:Map(id->{t,static}), now, band:{a,b,alpha}, compact, fileEntries} */
  function drawTree(cv, snap, o) {
    const dpr = Math.min(2, devicePixelRatio || 1); const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const narrow = W < 420;
    const gl = o.compact ? 20 : 30, gr = o.compact ? 0 : (narrow ? 28 : 50);
    const w = W - gl - gr, K = o.K, X = k => gl + k / K * w;
    const rows = Math.max(1, o.rows), rowH = (H - 1) / rows;
    const pat = hatch(ctx), fe = o.fileEntries || 64;
    ctx.font = `italic ${o.compact ? 12 : 14}px ${SERIF}`; ctx.textBaseline = 'middle';
    cv._geo = { gl, w, rowH, rows, K, snap, tipFn: o.tipFn || null };
    for (let i = 0; i < rows; i++) {
      const y = i * rowH, lv = snap.levels[i];
      ctx.fillStyle = '#f4f4f4'; ctx.fillRect(gl, y + 1, w, rowH - 2);
      ctx.fillStyle = '#666'; ctx.textAlign = 'right'; ctx.fillText(o.labels ? o.labels[i] : 'L' + (i + 1), gl - 5, y + rowH / 2);
      if (!lv) continue;
      const h = rowH - 4, yb = y + 2;
      for (const f of lv.files) {
        const x0 = X(f.min), x1 = X(f.max + 1); let wd = x1 - x0; if (wd > 3) wd -= 1; if (wd < 1) wd = 1;
        const hh = Math.max(2, h * Math.min(1, f.n / fe));
        const live = f.n - f.stale - f.tomb - f.ghost;
        const hl = live / f.n * hh, hs = (f.stale + f.tomb + f.ghost) / f.n * hh;
        ctx.fillStyle = o.color; ctx.fillRect(x0, yb + h - hl, wd, hl);
        if (hs > 0) { ctx.fillStyle = pat; ctx.fillRect(x0, yb + h - hl - hs, wd, hs); }
        const H1 = o.hl && o.hl.get(f.id);
        if (H1) {
          const age = (o.now || 0) - H1.t;
          if (H1.static || age < 2200) { ctx.globalAlpha = H1.static ? 1 : 1 - age / 2200; ctx.strokeStyle = '#1a1a1a'; ctx.lineWidth = 1.5; ctx.strokeRect(x0 - 1, yb - 1, wd + 2, h + 2); ctx.globalAlpha = 1; }
        }
      }
      if (gr) {
        const frac = lv.size / lv.cap, mx = gl + w + 8, mw = gr - (narrow ? 12 : 38);
        ctx.fillStyle = '#e4e4e4'; ctx.fillRect(mx, y + rowH / 2 - 2, mw, 4);
        ctx.fillStyle = '#555'; ctx.fillRect(mx, y + rowH / 2 - 2, mw * Math.min(1, frac), 4);
        if (!narrow) { ctx.textAlign = 'right'; ctx.font = `13px ${SERIF}`; ctx.fillText(Math.round(frac * 100) + '%', W - 1, y + rowH / 2); ctx.font = `italic 14px ${SERIF}`; }
      }
    }
    if (o.band && o.band.alpha > 0.01) {
      const x0 = X(o.band.a), x1 = Math.max(x0 + 2, X(o.band.b + 1));
      ctx.globalAlpha = o.band.alpha * 0.07; ctx.fillStyle = '#000'; ctx.fillRect(x0, 0, x1 - x0, H);
      ctx.globalAlpha = o.band.alpha; ctx.strokeStyle = '#1a1a1a'; ctx.lineWidth = 1.2; ctx.setLineDash([3, 2]);
      ctx.beginPath(); ctx.moveTo(x0, 0); ctx.lineTo(x0, H); ctx.moveTo(x1, 0); ctx.lineTo(x1, H); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
  }
  function fileAt(cv, ev) {
    const g = cv._geo; if (!g) return null; const r = cv.getBoundingClientRect(); const x = ev.clientX - r.left, y = ev.clientY - r.top;
    const i = Math.floor(y / g.rowH); const lv = g.snap.levels[i]; if (!lv) return null;
    const key = (x - g.gl) / g.w * g.K; const f = lv.files.find(f => f.min <= key && key < f.max + 1);
    return f ? { f, level: i, lv } : null;
  }
  function wireTreeTips(cv, label) {
    cv.addEventListener('pointermove', ev => {
      const h = fileAt(cv, ev); if (!h) { hideTip(); return; }
      if (cv._geo.tipFn) { showTip(cv._geo.tipFn(h), ev.clientX, ev.clientY); return; }
      const f = h.f, st = f.stale + f.tomb + f.ghost; const K = cv._geo.K;
      const lab = typeof label === 'function' ? label() : label;
      showTip(`${lab ? lab + '\n' : ''}Level ${h.level + 1}, keys ${keyPct(f.min, K)} to ${keyPct(f.max + 1, K)}\n${fmtB(f.n * ENTRY)} on disk${st ? `, ${fmtPct(st / f.n)} stale` : ''}${f.tag === 'q' ? '\nWritten by a range query' : ''}`, ev.clientX, ev.clientY);
    });
    cv.addEventListener('pointerleave', hideTip);
  }

  // ---- paper-style line chart (SVG): framed axes, Libertine labels, dash patterns and markers from the paper
  function niceTicks(max, n) { if (max <= 0) return [0]; const raw = max / n; const p = Math.pow(10, Math.floor(Math.log10(raw))); const m = raw / p; const st = (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p; const out = []; for (let v = 0; v <= max * 1.0001; v += st) out.push(v); return out; }
  function marker(kind, x, y, color) {
    const s = 4.5;
    if (kind === 'tri') return `<path d="M${x} ${y - s - 1}L${x + s + 1} ${y + s}L${x - s - 1} ${y + s}Z" fill="#fff" stroke="${color}" stroke-width="1.5"/>`;
    if (kind === 'tridown') return `<path d="M${x} ${y + s + 1}L${x + s + 1} ${y - s}L${x - s - 1} ${y - s}Z" fill="#fff" stroke="${color}" stroke-width="1.5"/>`;
    if (kind === 'plus') return `<path d="M${x - s - 1} ${y}H${x + s + 1}M${x} ${y - s - 1}V${y + s + 1}" stroke="${color}" stroke-width="2"/>`;
    if (kind === 'x') return `<path d="M${x - s} ${y - s}L${x + s} ${y + s}M${x + s} ${y - s}L${x - s} ${y + s}" stroke="${color}" stroke-width="2"/>`;
    if (kind === 'sq') return `<rect x="${x - s}" y="${y - s}" width="${2 * s}" height="${2 * s}" fill="#fff" stroke="${color}" stroke-width="1.5"/>`;
    return `<circle cx="${x}" cy="${y}" r="${s}" fill="#fff" stroke="${color}" stroke-width="1.5"/>`;
  }
  /** cfg: {series:[{kind,name,pts:[[x,y]]}], yfmt, xfmt, xlabel, ylabel, bytes, ymin, xmin, xticks, label} */
  /** A divisor and unit name for an axis: bytes scale by 1024 (B … TB), counts by thousands (k) or
      millions (M), optionally of a unit, e.g. "k ops/s"; anything else is unscaled. */
  function axisScale(max, kind, unit) {
    if (kind === 'bytes') { const U = ['B', 'KB', 'MB', 'GB', 'TB']; let u = 1, i = 0; while (max / u >= 1024 && i < U.length - 1) { u *= 1024; i++; } return [u, U[i]]; }
    if (kind === 'count') { if (max >= 1e6) return [1e6, unit ? 'M ' + unit : 'M']; if (max >= 1e4) return [1e3, unit ? 'k ' + unit : 'k']; }
    return [1, unit || ''];
  }
  const tickNum = v => String(+v.toFixed(6));
  /** Charts: with ylabel/xlabel, ticks are plain numbers and the unit goes in the axis label,
      "Label (unit)". ykind/xkind 'bytes' or 'count' pick the unit; yunit/xunit name it otherwise.
      yfmt/xfmt still format values (with units) in the hover tooltip. */
  function lineChart(el, cfg) {
    el._cfg = cfg;
    if (el.classList.contains('skeleton')) { el.classList.remove('skeleton'); el.innerHTML = ''; }
    if (!el._init) {
      el._init = true; new ResizeObserver(() => renderLine(el)).observe(el);
      el.addEventListener('pointermove', ev => hoverLine(el, ev));
      el.addEventListener('pointerleave', () => { hideTip(); const c = el.querySelector('.xh'); if (c) c.setAttribute('opacity', 0); });
    }
    renderLine(el);
  }
  function renderLine(el) {
    const c = el._cfg; if (!c || el.classList.contains('skeleton')) return; const W = el.clientWidth, H = el.clientHeight; if (!W || !H) return;
    const narrow = W < 380; const ml = c.ylabel ? 64 : 60, mr = 12, mt = c.legend === false ? 12 : 36, mb = c.xlabel ? 48 : 30; const pw = W - ml - mr, ph = H - mt - mb;
    let xmax = 0, ymax = 0; const ymin = c.ymin || 0, xmin = c.xmin || 0;
    for (const s of c.series) for (const p of s.pts) { if (p[0] > xmax) xmax = p[0]; if (p[1] > ymax) ymax = p[1]; }
    if (ymax <= ymin) ymax = ymin + 1;
    const ykind = c.ykind || (c.bytes ? 'bytes' : ''), [yu, yun] = axisScale(ymax - ymin, ykind, c.yunit);
    let yt = niceTicks((ymax - ymin) / yu, 4).map(v => v * yu + ymin);
    if (ymin && yt.length > 1) {   // a non-zero floor: ticks on round values above it (1.0, 1.2, …), not floor + k·step
      const st = yt[1] - yt[0]; yt = [];
      for (let v = Math.ceil(ymin / st - 1e-9) * st; v <= ymax * 1.0001; v += st) yt.push(+v.toFixed(10));
    }
    const ytick = v => c.ytick ? c.ytick(v) : c.ylabel ? tickNum(v / yu) : c.yfmt(v);
    const ytop = Math.max(ymax * 1.04, yt[yt.length - 1]);
    const xs = v => ml + (xmax > xmin ? (v - xmin) / (xmax - xmin) * pw : 0), ys = v => mt + ph - (v - ymin) / (ytop - ymin) * ph;
    el._geo = { xs, ml, pw, xmax, xmin };
    let g = `<rect x="${ml}" y="${mt}" width="${pw}" height="${ph}" fill="none" stroke="#1a1a1a" stroke-width="1"/>`;
    for (const v of yt) { const y = ys(v); if (y < mt - 0.5) continue; g += `<line x1="${ml - 4}" x2="${ml}" y1="${y}" y2="${y}" stroke="#1a1a1a"/><text x="${ml - 7}" y="${y + 5}" text-anchor="end">${esc(ytick(v))}</text>`; }
    const [xu, xun] = axisScale(xmax, c.xkind || '', c.xunit);
    const xt = c.xticks || niceTicks(xmax / xu, narrow ? 2 : 4).map(v => v * xu).filter(v => v >= xmin);
    const xtick = v => c.xtick ? c.xtick(v) : (c.xkind || c.xunit) ? tickNum(v / xu) : c.xfmt(v);
    for (const v of xt) { const x = xs(v); g += `<line x1="${x}" x2="${x}" y1="${mt + ph}" y2="${mt + ph + 4}" stroke="#1a1a1a"/><text x="${x}" y="${mt + ph + 20}" text-anchor="middle">${esc(xtick(v))}</text>`; }
    if (c.xlabel) g += `<text x="${ml + pw / 2}" y="${H - 6}" text-anchor="middle">${esc(c.xlabel + (xun ? ` (${xun})` : ''))}</text>`;
    if (c.ylabel) g += `<text transform="translate(15 ${mt + ph / 2}) rotate(-90)" text-anchor="middle">${esc(c.ylabel + (yun ? ` (${yun})` : ''))}</text>`;
    g += `<clipPath id="clip-${el.id}"><rect x="${ml}" y="${mt}" width="${pw}" height="${ph}"/></clipPath>`;
    for (const s of c.series) {
      if (!s.pts.length) continue; const col = COLORS[s.kind];
      g += `<path clip-path="url(#clip-${el.id})" d="${s.pts.map((p, i) => (i ? 'L' : 'M') + xs(p[0]).toFixed(1) + ' ' + ys(p[1]).toFixed(1)).join('')}" fill="none" stroke="${col}" stroke-width="2" stroke-dasharray="${DASH[s.kind]}" stroke-linejoin="round"/>`;
      const every = Math.max(1, Math.round(s.pts.length / 8));
      s.pts.forEach((p, i) => { if (i % every === 0 || i === s.pts.length - 1) g += marker(MARK[s.kind], xs(p[0]), ys(p[1]), col); });
    }
    // legend in a row above the frame, like the paper's shared legends
    let lx = ml; const ly = 14;
    if (c.legend !== false) {
    g += '<g class="lg">';
    for (const s of c.series) {
      const col = COLORS[s.kind];
      g += `<line x1="${lx}" x2="${lx + 30}" y1="${ly}" y2="${ly}" stroke="${col}" stroke-width="2" stroke-dasharray="${DASH[s.kind]}"/>${marker(MARK[s.kind], lx + 15, ly, col)}<text x="${lx + 37}" y="${ly + 5}">${esc(s.name)}</text>`;
      lx += 37 + s.name.length * 7.4 + 22;
    }
    g += '</g>';
    }
    g += `<line class="xh" x1="0" x2="0" y1="${mt}" y2="${mt + ph}" stroke="#888" stroke-dasharray="2 2" opacity="0"/>`;
    el.innerHTML = `<svg role="img" aria-label="${esc(c.label || '')}">${g}</svg>`;
  }
  function hoverLine(el, ev) {
    const c = el._cfg, G = el._geo; if (!c || !G) return; const r = el.getBoundingClientRect(); const x = ev.clientX - r.left;
    if (x < G.ml - 4 || x > G.ml + G.pw + 4) { hideTip(); return; }
    const xv = G.xmin + (x - G.ml) / G.pw * (G.xmax - G.xmin); const lines = []; let bx = null;
    for (const s of c.series) { let p = null, d = Infinity; for (const q of s.pts) { const dd = Math.abs(q[0] - xv); if (dd < d) { d = dd; p = q; } } if (p) { if (bx == null) bx = p[0]; lines.push(`${s.name}: ${c.yfmt(p[1], true)}`); } }
    if (bx == null) return; lines.unshift(c.xfmt(bx, true));
    const xh = el.querySelector('.xh'); if (xh) { xh.setAttribute('x1', G.xs(bx)); xh.setAttribute('x2', G.xs(bx)); xh.setAttribute('opacity', 1); }
    showTip(lines.join('\n'), ev.clientX, ev.clientY);
  }

  /** Loading placeholder for a chart while a run is still going: grey blocks with a sweep. */
  function chartSkeleton(el) {
    if (el.classList.contains('skeleton')) return;
    el.classList.add('skeleton'); hideTip();
    el.innerHTML = '<div class="sk" aria-hidden="true"><i class="sk-y"></i><i class="sk-plot"></i><i class="sk-x"></i></div>';
  }

  /** A shared legend for a grid of charts: the paper's line style and marker for each engine. */
  function legendHTML(kinds, names) {
    return kinds.map((k, i) => `<span><svg viewBox="0 0 34 12" aria-hidden="true"><line x1="0" x2="34" y1="6" y2="6" stroke="${COLORS[k]}" stroke-width="2" stroke-dasharray="${DASH[k]}"/>${marker(MARK[k], 17, 6, COLORS[k])}</svg>${esc(names[i])}</span>`).join('');
  }

  // ---- incremental runner: keeps the page responsive while engines are built
  function runIncremental(kinds, spec, cfg, onProgress, sliceMs) {
    const engines = kinds.map(k => new S.Engine(k, Object.assign({ keySpace: spec.keySpace }, cfg)));
    const gen = S.genOps(spec, cfg.seed || 7); const total = S.countOps(spec); let done = 0;
    return new Promise(resolve => {
      const step = () => {
        const t0 = performance.now();
        while (performance.now() - t0 < (sliceMs || 28)) {
          const n = gen.next(); if (n.done) { onProgress && onProgress(1); resolve(engines); return; }
          applyOp(engines, n.value); done++;
        }
        onProgress && onProgress(done / total); setTimeout(step, 0);
      };
      step();
    });
  }
  /** The progress oval in the results toolbar (0..1). */
  function setProgress(f) {
    f = Math.max(0, Math.min(1, +f || 0));
    const c = document.getElementById('w-ring-fg');            // an oval outline, pathLength 100, filling clockwise from the top
    if (c) c.style.strokeDashoffset = (100 * (1 - f)).toFixed(2);
    const t = document.getElementById('w-pct'); if (t) t.textContent = Math.round(f * 100) + '%';
    const r = document.getElementById('w-ring'); if (r) r.setAttribute('aria-valuenow', Math.round(f * 100));
  }
  function applyOp(engines, op) {
    if (op.op === 'put') for (const e of engines) e.put(op.k);
    else if (op.op === 'del') for (const e of engines) e.del(op.k);
    else if (op.op === 'pq') for (const e of engines) e.pq(op.k);
    else return engines.map(e => e.rq(op.a, op.b));
    return null;
  }

  /** Why an engine did or did not compact on this query, in one sentence. */
  function explain(kind, r) {
    const sp = S.KINDS[kind];
    if (sp.rq === 'none') return 'Read only: RocksDB never compacts on a read.';
    if (r.sloSkipped) return `Skipped the merge to stay inside the latency SLO (estimated ${fmtMs(r.estMs)}).`;
    if (r.merges.length) {
      const m = r.merges[0];
      if (kind === 'succinct') return `Moved the scanned range from L${m.i + 1} down to L${m.j + 1}.`;
      return `Merged L${m.i + 1}–L${m.j + 1} into L${m.j + 1}.`;
    }
    if (kind === 'succinct') return 'No level in the range was full enough for SuccinctKV to compact.';
    const inf = r.info, passN = inf.pass.filter(Boolean).length;
    if (passN < 2) return 'Did not merge: fewer than two levels hold half a file of this range.';
    for (let k = 0; k < inf.ratioOk.length; k++) if (inf.pass[k] && inf.pass[k + 1] && !inf.ratioOk[k]) return `Did not merge: L${k + 1} holds too little next to L${k + 2} (ratio ${inf.ratio[k].toFixed(2)}, below ρ = ${inf.rho.toFixed(2)}).`;
    return 'Did not merge: the qualifying levels are not adjacent.';
  }

  return { S, DEMO, COLORS, DASH, MARK, ENTRY, $, $$, esc, reduceMotion, fmtB, fmtMs, fmtN, fmtPct, keyPct, showTip, hideTip, drawTree, wireTreeTips, lineChart, chartSkeleton, legendHTML, runIncremental, applyOp, setProgress, explain };
})();

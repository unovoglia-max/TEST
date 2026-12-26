// A small SVG line chart, shared by the temperature–duty diagram and the
// plate-count scans. One y axis, a crosshair that snaps to the data positions,
// a tooltip listing every series, keyboard access, and a table view.

const NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

function html(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** Round tick positions inside [min, max]. */
export function niceTicks(min, max, target = 5) {
  if (!(max > min)) max = min + 1;
  const raw = (max - min) / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const ticks = [];
  for (let t = Math.ceil(min / step - 1e-9) * step; t <= max + step * 1e-9; t += step) ticks.push(Math.abs(t) < step * 1e-9 ? 0 : t);
  return ticks;
}

/** The ticks of an axis that counts things: the whole numbers among them. */
export function wholeTicks(ticks) {
  const out = [];
  for (const t of ticks) {
    const n = Math.round(t);
    if (Math.abs(t - n) < 1e-6 && !out.includes(n)) out.push(n);
  }
  return out;
}

// rough text width for layout decisions (Hangul is about as wide as the font size)
function textWidth(s, size = 11) {
  let w = 0;
  for (const ch of String(s)) w += ch.charCodeAt(0) > 0x2e7f ? size : size * 0.58;
  return w;
}

/**
 * Ends of the value axis: the values with 8 % of their spread added at both ends. With a `floor`
 * the lower padding stops there (no empty band below zero for values that cannot be negative), but
 * a value below the floor is never cut off. Values that are not finite numbers are left out.
 */
export function valueRange(values, floor) {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) return [floor ?? 0, (floor ?? 0) + 1];
  let lo = Math.min(...finite);
  let hi = Math.max(...finite);
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const pad = (hi - lo) * 0.08;
  return [floor != null && lo >= floor ? Math.max(floor, lo - pad) : lo - pad, hi + pad];
}

/**
 * The value axis of a chart with reference lines.
 * A reference line is part of the range while it lies within three spreads of the plotted values.
 * One further away would press the curves flat against the axis, so it stays outside the range and
 * is only named at the edge of the plot it lies beyond: place 'above' or 'below' instead of 'line'.
 * Returns { lo, hi, refs: [{ ...ref, place }] }; references that are not finite numbers are dropped.
 * @param {number[]} values
 * @param {{ include?: number[], floor?: number, refs?: Array<{ y: number, label?: string }> }} [opts]
 */
export function valueAxis(values, { include = [], floor, refs = [] } = {}) {
  const plotted = [...values, ...include].filter(Number.isFinite);
  const min = plotted.length ? Math.min(...plotted) : 0;
  const max = plotted.length ? Math.max(...plotted) : 0;
  const spread = max - min || Math.max(Math.abs(max), 1);
  const place = (y) => (y > max + 3 * spread ? 'above' : y < min - 3 * spread ? 'below' : 'line');
  const placed = refs.filter((r) => Number.isFinite(r.y)).map((r) => ({ ...r, place: place(r.y) }));
  const [lo, hi] = valueRange([...plotted, ...placed.filter((r) => r.place === 'line').map((r) => r.y)], floor);
  return { lo, hi, refs: placed };
}

/**
 * @param {HTMLElement} host
 * @param {object} spec
 *   label     accessible name of the chart
 *   height    plot height in px including the axis band
 *   xs        x positions the crosshair snaps to
 *   x, y      { label, labelShort?, format(v), include?: number[], floor?, ticks? (x only), whole? (y only: ticks at whole numbers) }
 *   series    [{ name, color, points: Array<[x, y] | null>, dotAt?: index }]
 *   legend    [{ name, detail, color, dashed? }]
 *   legendHost  element that receives the legend instead of the chart's own top row
 *   hRefs     [{ y, label }]                    dashed reference lines (see valueAxis for one far from the values)
 *   refSide   'left' | 'right' (default)        the end at which the reference lines are named: the one away from the marks
 *   bands     [{ x0, x1, label }]               named ranges along x
 *   pinch     { x, y0, y1, label }              marked gap between two series
 *   marks     [{ x, y, label, color }]          highlighted points
 *   tooltip   (i) => { title, rows: [{ value, name, color? }] }
 *   table     { head: string[], rows: string[][] }
 *   empty     text shown instead of a chart when there is nothing to plot
 */
export function lineChart(host, spec) {
  // The width is read before anything is taken away. Reading it makes the browser lay the page
  // out, and with the host emptied the page is shorter at that moment by the height of the chart:
  // a reader near the end of the page would be moved up by that much in a browser that keeps the
  // scroll position inside the page it has just laid out (WebKit), and stay there.
  const width = host.clientWidth;
  host._chart?.destroy();
  host.classList.remove('pending');
  host.style.minHeight = '';
  host.replaceChildren();
  spec.legendHost?.replaceChildren();

  const hasData = spec.series.some((s) => s.points.some((p) => p));
  if (!hasData) {
    host.append(html('p', 'empty', spec.empty ?? '표시할 값이 없습니다.'));
    host._chart = { destroy() {} };
    return;
  }

  // the legend sits above the plot, or in an element the caller names (a caption beside the title)
  if (spec.legend?.length) {
    const legend = spec.legendHost ?? html('div', 'legend');
    for (const item of spec.legend) {
      const row = html('span', 'legend-item');
      const key = html('i', 'legend-key' + (item.dashed ? ' dashed' : ''));
      if (item.color) key.style.borderTopColor = item.color;
      row.append(key, html('b', null, item.name));
      if (item.detail) row.append(html('span', null, item.detail));
      legend.append(row);
    }
    if (!spec.legendHost) host.append(legend);
  }

  const root = svg('svg', { role: 'img', tabindex: '0', 'aria-label': spec.label });
  const tip = html('div', 'tooltip');
  tip.hidden = true;
  host.append(root, tip);

  if (spec.table) {
    const det = html('details', 'table-view');
    det.append(html('summary', null, '표로 보기'));
    const wrap = html('div', 'scroll');
    const table = html('table', 'data');
    const thead = html('thead');
    const hr = html('tr');
    for (const t of spec.table.head) hr.append(html('th', null, t));
    thead.append(hr);
    const tbody = html('tbody');
    for (const r of spec.table.rows) {
      const tr = html('tr');
      r.forEach((c, j) => tr.append(html(j === 0 ? 'th' : 'td', null, c)));
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    det.append(wrap);
    host.append(det);
  }

  // data extent
  const all = spec.series.flatMap((s) => s.points.filter(Boolean));
  let x0 = Math.min(...spec.xs);
  let x1 = Math.max(...spec.xs);
  if (x1 === x0) x1 = x0 + 1;
  const axis = valueAxis(
    all.map((p) => p[1]),
    { include: spec.y.include, floor: spec.y.floor, refs: spec.hRefs },
  );
  const yLo = axis.lo;
  const yHi = axis.hi;
  const yTicks = spec.y.whole ? wholeTicks(niceTicks(yLo, yHi, 5)) : niceTicks(yLo, yHi, 5);
  const xTicks = spec.x.ticks ?? niceTicks(x0, x1, 6);

  let active = null; // index into spec.xs
  let geo = null;

  function draw(measured = host.clientWidth) {
    const W = Math.max(260, Math.round(measured || 600));
    const H = spec.height ?? 300;
    const mL = Math.max(34, Math.ceil(Math.max(...yTicks.map((t) => textWidth(spec.y.format(t)))) + 12));
    const strip = spec.bands?.length ? 20 : 0; // band names, in a strip above the plot
    const m = { l: mL, r: 14, t: 22 + strip, b: 40 };
    const pw = W - m.l - m.r;
    const ph = H - m.t - m.b;
    const X = (v) => m.l + ((v - x0) / (x1 - x0)) * pw;
    const Y = (v) => m.t + (1 - (v - yLo) / (yHi - yLo)) * ph;
    geo = { W, H, m, pw, ph, X, Y };

    root.replaceChildren();
    root.setAttribute('viewBox', `0 0 ${W} ${H}`);
    root.setAttribute('width', W);
    root.setAttribute('height', H);

    // grid and y ticks
    for (const t of yTicks) {
      root.append(svg('line', { class: 'c-grid', x1: m.l, x2: m.l + pw, y1: Y(t), y2: Y(t) }));
      root.append(svg('text', { class: 'c-text', x: m.l - 7, y: Y(t) + 3.5, 'text-anchor': 'end' }, spec.y.format(t)));
    }
    if (spec.y.label) root.append(svg('text', { class: 'c-text', x: 0, y: strip ? m.t - 6 : 11 }, spec.y.label));

    // named ranges along x, labelled in a strip above the plot
    if (strip) {
      spec.bands.forEach((b, i) => {
        const xa = X(b.x0);
        const xb = X(b.x1);
        if (i > 0) root.append(svg('line', { class: 'c-zone', x1: xa, x2: xa, y1: m.t - strip, y2: m.t + ph }));
        if (xb - xa >= textWidth(b.label) + 10) {
          root.append(svg('text', { class: 'c-text strong', x: (xa + xb) / 2, y: m.t - 6, 'text-anchor': 'middle' }, b.label));
        }
      });
      root.append(svg('line', { class: 'c-zone', x1: m.l, x2: m.l + pw, y1: m.t - strip, y2: m.t - strip }));
    }

    // x axis
    root.append(svg('line', { class: 'c-axis', x1: m.l, x2: m.l + pw, y1: m.t + ph, y2: m.t + ph }));
    let lastRight = -Infinity;
    for (const t of xTicks) {
      if (t < x0 - 1e-9 || t > x1 + 1e-9) continue;
      const label = spec.x.format(t);
      const cx = X(t);
      const half = textWidth(label) / 2;
      if (cx - half < lastRight + 6) continue;
      lastRight = cx + half;
      root.append(svg('line', { class: 'c-axis', x1: cx, x2: cx, y1: m.t + ph, y2: m.t + ph + 4 }));
      root.append(svg('text', { class: 'c-text', x: cx, y: m.t + ph + 16, 'text-anchor': 'middle' }, label));
    }
    if (spec.x.label) {
      const title = textWidth(spec.x.label) > pw && spec.x.labelShort ? spec.x.labelShort : spec.x.label;
      // centred under the plot, or under the whole chart when it is wider than the plot
      const cx = textWidth(title) > pw ? W / 2 : m.l + pw / 2;
      root.append(svg('text', { class: 'c-text', x: cx, y: H - 4, 'text-anchor': 'middle' }, title));
    }

    // reference lines: full width, name and number at the right end.
    // One that lies beyond the axis is named at that edge, with an arrow pointing to where it is.
    let nAbove = 0;
    let nBelow = 0;
    const named = spec.refSide === 'left' ? { x: m.l + 2, 'text-anchor': 'start' } : { x: m.l + pw - 2, 'text-anchor': 'end' };
    for (const r of axis.refs) {
      if (r.place === 'line') {
        const y = Y(r.y);
        root.append(svg('line', { class: 'c-ref', x1: m.l, x2: m.l + pw, y1: y, y2: y }));
        root.append(svg('text', { class: 'c-text c-halo', ...named, y: y - 5 }, r.label));
      } else if (r.place === 'above') {
        root.append(svg('text', { class: 'c-text c-halo', ...named, y: m.t + 11 + 14 * nAbove++ }, `${r.label} ↑`));
      } else {
        root.append(svg('text', { class: 'c-text c-halo', ...named, y: m.t + ph - 6 - 14 * nBelow++ }, `${r.label} ↓`));
      }
    }

    // series
    for (const s of spec.series) {
      let dPath = '';
      let pen = false;
      for (const p of s.points) {
        if (!p) {
          pen = false;
          continue;
        }
        dPath += `${pen ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`;
        pen = true;
      }
      const path = svg('path', { class: 'c-line', d: dPath });
      path.style.stroke = s.color;
      root.append(path);
      // isolated points (a single value between gaps) would not show as a path
      s.points.forEach((p, i) => {
        if (p && !s.points[i - 1] && !s.points[i + 1]) {
          const c = svg('circle', { class: 'c-dot', cx: X(p[0]), cy: Y(p[1]), r: 3 });
          c.style.fill = s.color;
          root.append(c);
        }
      });
    }

    // marked gap between two series
    if (spec.pinch) {
      const { x, y0, y1, label } = spec.pinch;
      const px = X(x);
      root.append(svg('line', { class: 'c-pinch', x1: px, x2: px, y1: Y(y0), y2: Y(y1) }));
      for (const yy of [y0, y1]) root.append(svg('line', { class: 'c-pinch', x1: px - 4, x2: px + 4, y1: Y(yy), y2: Y(yy) }));
      const right = px + 8 + textWidth(label) < m.l + pw;
      root.append(
        svg('text', { class: 'c-text strong c-halo', x: right ? px + 8 : px - 8, y: (Y(y0) + Y(y1)) / 2 + 4, 'text-anchor': right ? 'start' : 'end' }, label),
      );
    }

    // end dots and highlighted points
    for (const s of spec.series) {
      if (s.dotAt == null || !s.points[s.dotAt]) continue;
      const p = s.points[s.dotAt];
      const c = svg('circle', { class: 'c-dot', cx: X(p[0]), cy: Y(p[1]), r: 4.5 });
      c.style.fill = s.color;
      root.append(c);
    }
    for (const mk of spec.marks ?? []) {
      const cx = X(mk.x);
      const cy = Y(mk.y);
      const c = svg('circle', { class: 'c-dot', cx, cy, r: 5 });
      c.style.fill = mk.color;
      root.append(c);
      if (mk.label) {
        const w = textWidth(mk.label);
        const anchor = cx + w / 2 > m.l + pw ? 'end' : cx - w / 2 < m.l ? 'start' : 'middle';
        const above = cy - 12 > m.t + 4;
        root.append(svg('text', { class: 'c-text strong c-halo', x: cx, y: above ? cy - 10 : cy + 18, 'text-anchor': anchor }, mk.label));
      }
    }

    // hover layer
    const cross = svg('g', { class: 'c-hover', visibility: 'hidden' });
    cross.append(svg('line', { class: 'c-cross', y1: m.t, y2: m.t + ph }));
    spec.series.forEach((s) => {
      const c = svg('circle', { class: 'c-dot', r: 4.5 });
      c.style.fill = s.color;
      cross.append(c);
    });
    root.append(cross);
    geo.cross = cross;
    if (active != null) show(active);
  }

  function show(i) {
    if (!geo) return;
    active = i;
    const x = spec.xs[i];
    const px = geo.X(x);
    const line = geo.cross.firstChild;
    line.setAttribute('x1', px);
    line.setAttribute('x2', px);
    spec.series.forEach((s, k) => {
      const c = geo.cross.children[k + 1];
      const p = s.points[i];
      if (p) {
        c.setAttribute('cx', px);
        c.setAttribute('cy', geo.Y(p[1]));
        c.setAttribute('visibility', 'inherit');
      } else c.setAttribute('visibility', 'hidden');
    });
    geo.cross.setAttribute('visibility', 'visible');

    const t = spec.tooltip(i);
    tip.replaceChildren(html('div', 'tooltip-title', t.title));
    for (const r of t.rows) {
      const row = html('div', 'tooltip-row');
      const key = html('i');
      if (r.color) key.style.borderTopColor = r.color;
      row.append(key, html('b', null, r.value), html('span', null, r.name));
      tip.append(row);
    }
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const top = root.offsetTop + geo.m.t + 4;
    let left = root.offsetLeft + px + 12;
    if (left + tw > host.clientWidth) left = root.offsetLeft + px - 12 - tw;
    tip.style.transform = `translate(${Math.max(0, left)}px, ${top}px)`;
  }

  function hide() {
    active = null;
    tip.hidden = true;
    geo?.cross.setAttribute('visibility', 'hidden');
  }

  function nearest(clientX) {
    const rect = root.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * geo.W;
    let best = 0;
    let bd = Infinity;
    spec.xs.forEach((x, i) => {
      const d = Math.abs(geo.X(x) - px);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  }

  root.addEventListener('pointermove', (e) => show(nearest(e.clientX)));
  root.addEventListener('pointerdown', (e) => show(nearest(e.clientX)));
  root.addEventListener('pointerleave', () => {
    if (document.activeElement !== root) hide();
  });
  root.addEventListener('focus', () => show(active ?? spec.xs.length - 1));
  root.addEventListener('blur', hide);
  root.addEventListener('keydown', (e) => {
    const n = spec.xs.length;
    const cur = active ?? n - 1;
    if (e.key === 'ArrowLeft') show(Math.max(0, cur - 1));
    else if (e.key === 'ArrowRight') show(Math.min(n - 1, cur + 1));
    else if (e.key === 'Home') show(0);
    else if (e.key === 'End') show(n - 1);
    else if (e.key === 'Escape') hide();
    else return;
    e.preventDefault();
  });

  draw(width);
  let lastW = host.clientWidth;
  let raf = 0;
  const ro =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (host.clientWidth === lastW) return;
          lastW = host.clientWidth;
          cancelAnimationFrame(raf);
          raf = requestAnimationFrame(() => draw());
        })
      : null;
  ro?.observe(host);
  host._chart = {
    destroy() {
      ro?.disconnect();
      cancelAnimationFrame(raf);
    },
  };
}

/**
 * Message in place of a chart (when it does not apply, could not be calculated, or is being
 * calculated). With keepRoom the message takes the room the chart had, for a chart that is about
 * to be drawn again: what lies below it then stays where it is.
 */
export function chartMessage(host, text, keepRoom = false) {
  const height = keepRoom ? host.getBoundingClientRect().height : 0;
  host._chart?.destroy();
  host._chart = null;
  host.classList.remove('pending');
  host.style.minHeight = height > 0 ? `${height}px` : '';
  host.replaceChildren(html('p', 'empty', text));
}

/**
 * A chart that is being calculated anew. The drawing of the result before stays under the message,
 * greyed, so that the card keeps its height and what lies below it does not jump; where nothing
 * has been drawn yet the message stands alone.
 */
export function chartPending(host, text) {
  if (!host.querySelector('svg')) {
    // a message is there already: it keeps the room it has (which may be the room of a chart, see chartMessage)
    chartMessage(host, text, true);
    return;
  }
  host.classList.add('pending');
  let note = host.querySelector('p.busy');
  if (!note) {
    note = html('p', 'busy');
    host.append(note);
  }
  note.textContent = text;
}

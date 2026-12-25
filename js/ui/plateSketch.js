// To-scale sketch of the plate: outline, ports, chevron pattern at the real
// angle, flow directions of the two streams and the main dimensions.

const NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

function arrow(x, yFrom, yTo, cls) {
  const g = el('g', { class: cls });
  const dir = Math.sign(yTo - yFrom);
  const tip = yTo;
  g.append(el('line', { class: 'sk-flow', x1: x, x2: x, y1: yFrom, y2: tip - dir * 5 }));
  g.append(el('path', { d: `M${x},${tip} L${x - 3.6},${tip - dir * 7} L${x + 3.6},${tip - dir * 7} Z`, stroke: 'none' }));
  return g;
}

/**
 * @param {HTMLElement} host
 * @param {{W:number, Lp:number, Dport:number, pitch:number}} p   millimetres
 * @param {number} beta     chevron angle, degrees from the flow direction
 * @param {string} duty     evaporator | condenser | liquid
 * @param {string} flow     counter | parallel
 */
export function renderSketch(host, p, beta, duty, flow) {
  host.replaceChildren();
  const ok = [p.W, p.Lp, p.Dport, p.pitch, beta].every((v) => Number.isFinite(v) && v > 0) && p.Dport < p.W && beta >= 5 && beta <= 85;
  if (!ok) return;

  const edge = Math.max(4, 0.05 * p.W);
  const end = Math.max(6, 0.3 * p.Dport + 4);
  const Wo = p.W + 2 * edge;
  const Ho = p.Lp + p.Dport + 2 * end;
  const s = Math.min(96 / Wo, 226 / Ho);
  const pw = Wo * s;
  const ph = Ho * s;
  const VW = 136;
  const VH = ph + 34;
  const ox = (VW - 26 - pw) / 2 + 2;
  const oy = 8;
  const root = el('svg', { viewBox: `0 0 ${VW} ${VH.toFixed(1)}`, 'aria-hidden': 'true' });

  const r = (p.Dport / 2) * s;
  const xl = ox + (edge + p.Dport / 2 + 2) * s;
  const xr = ox + pw - (edge + p.Dport / 2 + 2) * s;
  const yt = oy + (end + p.Dport / 2) * s;
  const yb = yt + p.Lp * s;
  const xc = ox + pw / 2;

  root.append(el('rect', { class: 'sk-plate', x: ox, y: oy, width: pw, height: ph, rx: Math.min(7, pw * 0.08) }));

  // chevron (herringbone) lines between the port rows
  const clip = el('clipPath', { id: 'sk-clip' });
  const top = yt + r + 3;
  const bottom = yb - r - 3;
  clip.append(el('rect', { x: ox + edge * s, y: top, width: pw - 2 * edge * s, height: Math.max(0, bottom - top) }));
  root.append(clip);
  const b = (beta * Math.PI) / 180;
  const half = pw / 2 - edge * s;
  const rise = half / Math.tan(b);
  const spacing = (p.pitch / Math.sin(b)) * s;
  const step = spacing * Math.max(1, Math.ceil(5 / spacing));
  let d = '';
  for (let y = top - rise; y < bottom; y += step) {
    d += `M${(xc - half).toFixed(1)},${(y + rise).toFixed(1)} L${xc.toFixed(1)},${y.toFixed(1)} L${(xc + half).toFixed(1)},${(y + rise).toFixed(1)}`;
  }
  root.append(el('path', { class: 'sk-chev', d, 'clip-path': 'url(#sk-clip)' }));

  for (const [x, y] of [[xl, yt], [xr, yt], [xl, yb], [xr, yb]]) root.append(el('circle', { class: 'sk-port', cx: x, cy: y, r }));

  // flow directions: evaporating refrigerant flows upward, condensing refrigerant downward
  const hotDown = duty === 'evaporator' ? flow === 'counter' : true;
  const coldUp = duty === 'evaporator' ? true : flow === 'counter';
  const ya = yt + r + 7;
  const yz = yb - r - 7;
  if (yz - ya > 14) {
    root.append(arrow(xl, hotDown ? ya : yz, hotDown ? yz : ya, 'sk-hot'));
    root.append(arrow(xr, coldUp ? yz : ya, coldUp ? ya : yz, 'sk-cold'));
  }

  // dimensions
  const dx = ox + pw + 9;
  root.append(el('path', { class: 'sk-dim', d: `M${dx - 3},${yt} H${dx + 3} M${dx},${yt} V${yb} M${dx - 3},${yb} H${dx + 3}` }));
  const ly = (yt + yb) / 2;
  root.append(el('text', { class: 'sk-text', x: dx + 5, y: ly, transform: `rotate(90 ${dx + 5} ${ly})`, 'text-anchor': 'middle' }, `Lp ${p.Lp}`));
  const dy = oy + ph + 9;
  const wl = ox + edge * s;
  const wr = ox + pw - edge * s;
  root.append(el('path', { class: 'sk-dim', d: `M${wl},${dy - 3} V${dy + 3} M${wl},${dy} H${wr} M${wr},${dy - 3} V${dy + 3}` }));
  root.append(el('text', { class: 'sk-text', x: xc, y: dy + 11, 'text-anchor': 'middle' }, `W ${p.W} · β ${beta}°`));

  host.append(root);
}

// The page side of the step-by-step checks (tools/webkit_check.mjs): what the drivers run inside
// the page. Plain script text in two parts, kept in old-style JavaScript so that every engine the
// distributable supports can run it. The WebKitGTK driver (tools/webkit_run.py) and the Playwright
// driver read this file and cut it at the marker line.

// collected before any page script runs
window.__errors = [];
window.addEventListener('error', function (e) { window.__errors.push('error: ' + (e.message || e) + ' @' + (e.lineno || '')); });
window.addEventListener('unhandledrejection', function (e) { window.__errors.push('rejection: ' + (e.reason && e.reason.message || e.reason)); });

// ---- helpers ----
window.__errors = window.__errors || [];
window.__t = {
  key: 'bphe-designer-state-v1',
  q: function (s) { return document.querySelector(s); },
  settled: function () {
    var q = this.q;
    if (q('#hero-value').textContent.trim() === '–') return false;
    if (!q('#banner').hidden) return true;
    var busy = function (card) { return !card.hidden && /계산 중/.test(card.textContent); };
    return !busy(q('#scan-card')) && !busy(q('#angle-card')) && !busy(q('#compare-card'));
  },
  row: function (table, key) {
    var rows = document.querySelectorAll('#' + table + ' tbody tr');
    for (var i = 0; i < rows.length; i++) if (rows[i].dataset.key === key) return rows[i];
    throw new Error('no row ' + key + ' in ' + table);
  },
  pick: function (table, key) { this.row(table, key).click(); },
  press: function (table, key, k) {
    var row = this.row(table, key);
    row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  },
  click: function (id) { document.getElementById(id).click(); },
  select: function (id, value) {
    var el = document.getElementById(id);
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  },
  fill: function (id, value) {
    var el = document.getElementById(id);
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },
  snapshot: function () {
    var q = this.q;
    var copied = null;
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: function (t) { copied = t; return Promise.resolve(); } } });
    } catch (e) { window.__errors.push('clipboard hook: ' + e); }
    q('#btn-copy').click();
    var shown = q('#results').innerText.replace(/계산 방법과 한계[\s\S]*$/, '');
    var bad = shown.match(/.{0,30}(NaN|undefined|Infinity|\[object|null).{0,30}/);
    var stored = null;
    try { stored = localStorage.getItem(this.key); } catch (e) { window.__errors.push('storage: ' + e); }
    return JSON.stringify({
      state: stored,
      text: copied,
      banner: q('#banner').hidden ? null : q('#banner').textContent,
      hero: (q('#hero-value').textContent.trim() + ' ' + q('#hero-unit').textContent.trim()).trim(),
      status: q('#status-text').textContent,
      angle: this.angle ? this.angle() : null,
      focus: document.activeElement ? (document.activeElement.dataset.key || document.activeElement.id || document.activeElement.tagName) : null,
      bad: bad ? bad[0] : null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      errors: window.__errors.splice(0)
    });
  }
};
'ready';

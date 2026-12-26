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
  // Enter or Space on the button of a row: the engine turns the key into a click on the button.
  // A script cannot make the engine do that, so the click is sent to the button itself; real key
  // presses are checked where a driver can make them (browser_check.mjs, webkit_check.mjs).
  press: function (table, key) {
    var button = this.row(table, key).querySelector('th button');
    if (!button) throw new Error('row ' + key + ' of ' + table + ' has no button');
    button.focus();
    button.click();
  },
  // where the keyboard focus is: the key of a row if it is on the button of one
  focus: function () {
    var a = document.activeElement;
    if (!a) return null;
    var row = a.closest ? a.closest('tr[data-key]') : null;
    return row && a.tagName === 'BUTTON' ? row.dataset.key : (a.id || a.tagName);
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
      focus: this.focus(),
      bad: bad ? bad[0] : null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      // where the page is scrolled to, and how long it is
      y: Math.round(window.scrollY),
      height: document.documentElement.scrollHeight,
      errors: window.__errors.splice(0)
    });
  }
};
'ready';

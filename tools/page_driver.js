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
  // The last column of a comparison keeps room for the widest thing a row can say there: its
  // heading cell lists the words (data-room; data-best those that can be set in bold) and the
  // stylesheet lays them out unseen. Measured in this engine itself, in two ways.
  // Alone: in two tables that are as wide as their contents and are taken away again at once, the
  // heading by itself, and each word by itself as the mark of a row (those that can be bold also
  // in bold). Both must give the same column.
  // In the table itself: every row is made to say each word in turn, and what it said is put back
  // at once. The column and the table must stay as wide as they are with what the rows say now.
  // Also returned: what the rows say now, and what of that is not in the lists.
  room: function () {
    var out = [];
    var ids = ['angle-table', 'compare-table'];
    var list = function (th, name) {
      var v = th.getAttribute(name);
      return v ? v.split('\n') : [];
    };
    for (var i = 0; i < ids.length; i++) {
      var table = document.getElementById(ids[i]);
      if (!table || !table.tHead || !table.offsetParent) continue; // not on the page in this mode
      var cells = table.tHead.rows[0].cells;
      var th = cells[cells.length - 1];
      var words = list(th, 'data-room');
      var best = list(th, 'data-best');
      var j, k;
      // alone
      var box = document.createElement('div');
      box.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden';
      var make = function (part) {
        var t = document.createElement('table');
        t.className = 'data';
        t.style.width = 'auto';
        var section = document.createElement(part);
        t.appendChild(section);
        box.appendChild(t);
        return section;
      };
      var row = function (section, last) {
        var tr = document.createElement('tr');
        tr.appendChild(document.createElement('th')); // the first cell of a row has other padding
        tr.appendChild(last);
        section.appendChild(tr);
        return last;
      };
      var heading = row(make('thead'), th.cloneNode(true));
      var body = make('tbody');
      var mark = null;
      var add = function (word, cls) {
        mark = document.createElement('td');
        mark.className = 'text';
        var tag = document.createElement('span');
        tag.className = cls;
        tag.textContent = word;
        mark.appendChild(tag);
        row(body, mark).parentNode.className = 'clickable';
      };
      for (j = 0; j < words.length; j++) add(words[j], 'tag');
      for (j = 0; j < best.length; j++) add(best[j], 'tag best');
      document.body.appendChild(box);
      var alone = { heading: heading.getBoundingClientRect().width, marks: mark ? mark.getBoundingClientRect().width : 0 };
      document.body.removeChild(box);
      // in the table itself
      var spans = [];
      var rows = table.tBodies[0] ? table.tBodies[0].rows : [];
      for (k = 0; k < rows.length; k++) {
        var span = rows[k].lastElementChild.firstElementChild;
        if (span) spans.push({ node: span, text: span.textContent, cls: span.className });
      }
      var width = function () { return [th.getBoundingClientRect().width, table.getBoundingClientRect().width]; };
      var now = width();
      var moved = 0;
      var by = '';
      var say = function (word, cls) {
        for (var n = 0; n < spans.length; n++) {
          spans[n].node.textContent = word;
          spans[n].node.className = cls;
        }
        var w = width();
        var d = Math.max(Math.abs(w[0] - now[0]), Math.abs(w[1] - now[1]));
        if (d > moved) {
          moved = d;
          by = word + (cls === 'tag' ? '' : ' (bold)');
        }
      };
      for (j = 0; j < words.length; j++) say(words[j], 'tag');
      for (j = 0; j < best.length; j++) say(best[j], 'tag best');
      var said = [];
      var unlisted = [];
      for (k = 0; k < spans.length; k++) {
        spans[k].node.textContent = spans[k].text;
        spans[k].node.className = spans[k].cls;
        var bold = /(^| )best( |$)/.test(spans[k].cls);
        if (said.indexOf(spans[k].text) < 0) said.push(spans[k].text);
        if (words.indexOf(spans[k].text) < 0 || (bold && best.indexOf(spans[k].text) < 0)) unlisted.push(spans[k].text + (bold ? ' (bold)' : ''));
      }
      var back = width();
      out.push({
        table: ids[i],
        words: words.length,
        best: best.length,
        heading: alone.heading,
        marks: alone.marks,
        column: now[0],
        rows: spans.length,
        moved: moved,
        by: by,
        restored: back[0] === now[0] && back[1] === now[1],
        said: said,
        unlisted: unlisted
      });
    }
    return out;
  },
  // A row that waits for its first numbers has empty cells, and must be as tall as it is with them
  // (numbers and names are set in different fonts, which do not sit on the line alike everywhere).
  // Measured in the tables themselves: the numbers of every row that has some are taken out, the
  // rows are measured, and the numbers are put back at once.
  rows: function () {
    var out = [];
    var ids = ['angle-table', 'compare-table'];
    for (var i = 0; i < ids.length; i++) {
      var table = document.getElementById(ids[i]);
      if (!table || !table.tBodies[0] || !table.offsetParent) continue; // not on the page in this mode
      var rows = table.tBodies[0].rows;
      var kept = [];
      var k, c;
      for (k = 0; k < rows.length; k++) {
        var texts = [];
        var any = false;
        for (c = 1; c < rows[k].cells.length - 1; c++) {
          texts.push(rows[k].cells[c].textContent);
          if (texts[texts.length - 1] !== '') any = true;
        }
        if (any) kept.push({ row: rows[k], texts: texts, height: rows[k].getBoundingClientRect().height });
      }
      var full = table.getBoundingClientRect().height;
      for (k = 0; k < kept.length; k++) for (c = 0; c < kept[k].texts.length; c++) kept[k].row.cells[c + 1].textContent = '';
      var worst = 0;
      for (k = 0; k < kept.length; k++) worst = Math.max(worst, Math.abs(kept[k].row.getBoundingClientRect().height - kept[k].height));
      var bare = table.getBoundingClientRect().height;
      for (k = 0; k < kept.length; k++) for (c = 0; c < kept[k].texts.length; c++) kept[k].row.cells[c + 1].textContent = kept[k].texts[c];
      out.push({ table: ids[i], rows: kept.length, full: full, bare: bare, worst: worst, restored: table.getBoundingClientRect().height === full });
    }
    return out;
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
      room: this.room(),
      rows: this.rows(),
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

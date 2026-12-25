// Property and plate data: fetched from ./data beside the page, or read from
// the JSON block that the single-file build embeds.

import { registerRefrigerant, hasRefrigerant, getRefrigerant } from '../core/fluids/refrigerant.js';
import { plateFromRecord } from '../core/geometry.js';

let bundle;
function bundled() {
  if (bundle === undefined) {
    const el = typeof document !== 'undefined' ? document.getElementById('bphe-data') : null;
    bundle = el ? JSON.parse(el.textContent) : null;
  }
  return bundle;
}

async function getJson(path) {
  const url = new URL(path, document.baseURI);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`데이터 파일을 불러오지 못했습니다: ${path} (HTTP ${res.status})`);
  return res.json();
}

/** Refrigerant list, secondary-fluid tables and the plate library. */
export async function loadBase() {
  const b = bundled();
  const [index, secondary, plates] = b
    ? [b.index, b.secondary, b.plates]
    : await Promise.all([getJson('data/refrigerants/index.json'), getJson('data/secondary.json'), getJson('data/plates.json')]);
  return {
    index,
    secondary,
    chevrons: plates.chevrons,
    plateNote: plates.note,
    plateRecords: plates.plates,
    plates: plates.plates.map(plateFromRecord),
  };
}

const pending = new Map();

/** Load a refrigerant table on first use. */
export async function ensureRefrigerant(base, id) {
  if (hasRefrigerant(id)) return getRefrigerant(id);
  if (!pending.has(id)) {
    const entry = base.index.find((r) => r.id === id);
    if (!entry) throw new Error(`알 수 없는 냉매: ${id}`);
    const b = bundled();
    const job = (b ? Promise.resolve(b.refrigerants[id]) : getJson(`data/refrigerants/${entry.file}`)).then((data) => registerRefrigerant(data));
    pending.set(id, job);
    job.catch(() => pending.delete(id));
  }
  return pending.get(id);
}

// Reads a Windows Installer package (.msi), the cabinet inside it and Windows shortcut files (.lnk)
// in plain Node, and makes the package's summary information reproducible.
//
// Written from the published formats (compound file [MS-CFB], property set [MS-OLEPS], cabinet
// [MS-CAB], shell link [MS-SHLLINK]) and from the layout of the installer database (string pool,
// column-wise tables). It shares no code with the tools that build the package (wixl, libmsi,
// gcab), so the tests can use it to check what those tools wrote.

import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const FREE = 0xffffffff;
const END = 0xfffffffe;

// ── compound file ────────────────────────────────────────────────────────────

/**
 * A compound file (the container of an .msi).
 * Returns { sectorSize, clsid, streams: Map(name -> { data, size, offsetOf(i) }), storages: [name] }.
 * offsetOf(i) is the position in the file of byte i of the stream.
 */
export function readCfb(buf) {
  const fail = (what) => {
    throw new Error(`compound file: ${what}`);
  };
  if (buf.length < 512 || buf.readUInt32LE(0) !== 0xe011cfd0 || buf.readUInt32LE(4) !== 0xe11ab1a1) fail('wrong signature');
  const major = buf.readUInt16LE(0x1a);
  const sectorSize = 1 << buf.readUInt16LE(0x1e);
  if (buf.readUInt16LE(0x1c) !== 0xfffe || ![512, 4096].includes(sectorSize) || buf.readUInt16LE(0x20) !== 6) fail('unexpected header');
  const MINI = 64;
  const cutoff = buf.readUInt32LE(0x38);
  const sectors = Math.ceil(buf.length / sectorSize) - 1;
  const sectorAt = (n) => {
    if (n >= sectors) fail(`sector ${n} is outside the file`);
    return (n + 1) * sectorSize;
  };

  // where the allocation table lives: 109 sectors named in the header, the rest in DIFAT sectors
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const s = buf.readUInt32LE(0x4c + 4 * i);
    if (s !== FREE) fatSectors.push(s);
  }
  for (let s = buf.readUInt32LE(0x44), guard = 0; s !== END && s !== FREE; guard++) {
    if (guard > sectors) fail('the DIFAT chain does not end');
    const at = sectorAt(s);
    for (let i = 0; i < sectorSize / 4 - 1; i++) {
      const f = buf.readUInt32LE(at + 4 * i);
      if (f !== FREE) fatSectors.push(f);
    }
    s = buf.readUInt32LE(at + sectorSize - 4);
  }
  if (fatSectors.length !== buf.readUInt32LE(0x2c)) fail('the number of FAT sectors does not match the header');
  const perSector = sectorSize / 4;
  const next = (n) => {
    const s = fatSectors[Math.floor(n / perSector)];
    if (s === undefined) fail(`sector ${n} has no FAT entry`);
    return buf.readUInt32LE(sectorAt(s) + 4 * (n % perSector));
  };
  const chain = (start, follow, limit) => {
    const out = [];
    for (let s = start; s !== END; s = follow(s)) {
      if (s >= 0xfffffffa || out.length > limit) fail('broken sector chain');
      out.push(s);
    }
    return out;
  };
  const bytes = (pieces, size) => Buffer.concat(pieces.map((p) => buf.subarray(p.at, p.at + p.len))).subarray(0, size);

  // directory
  const dirPieces = chain(buf.readUInt32LE(0x30), next, sectors).map((s) => ({ at: sectorAt(s), len: sectorSize }));
  const dir = bytes(dirPieces, Infinity);
  const entries = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nameBytes = dir.readUInt16LE(o + 0x40);
    entries.push({
      name: dir.toString('utf16le', o, o + Math.max(0, Math.min(64, nameBytes) - 2)),
      type: dir[o + 0x42],
      left: dir.readUInt32LE(o + 0x44),
      right: dir.readUInt32LE(o + 0x48),
      child: dir.readUInt32LE(o + 0x4c),
      clsid: dir.subarray(o + 0x50, o + 0x60),
      start: dir.readUInt32LE(o + 0x74),
      size: major >= 4 ? Number(dir.readBigUInt64LE(o + 0x78)) : dir.readUInt32LE(o + 0x78),
    });
  }
  const root = entries[0];
  if (!root || root.type !== 5) fail('no root entry');

  // small streams live in 64-byte pieces of the root entry's own stream
  const container = chain(root.start, next, sectors);
  const miniFat = bytes(chain(buf.readUInt32LE(0x3c), next, sectors).map((s) => ({ at: sectorAt(s), len: sectorSize })), Infinity);
  const nextMini = (n) => {
    if (4 * n + 4 > miniFat.length) fail(`mini sector ${n} has no entry`);
    return miniFat.readUInt32LE(4 * n);
  };
  const miniAt = (k) => {
    const s = container[Math.floor((k * MINI) / sectorSize)];
    if (s === undefined) fail(`mini sector ${k} is outside the mini stream`);
    return sectorAt(s) + ((k * MINI) % sectorSize);
  };

  const streams = new Map();
  const storages = [];
  const seen = new Set();
  const walk = (id, prefix) => {
    if (id === FREE) return;
    if (seen.has(id) || !entries[id]) fail('broken directory tree');
    seen.add(id);
    const e = entries[id];
    walk(e.left, prefix);
    if (e.type === 1) {
      storages.push(prefix + e.name);
      walk(e.child, `${prefix}${e.name}/`);
    } else if (e.type === 2) {
      const pieces =
        e.size >= cutoff
          ? chain(e.start, next, sectors).map((s) => ({ at: sectorAt(s), len: sectorSize }))
          : e.size === 0
            ? []
            : chain(e.start, nextMini, miniFat.length / 4).map((k) => ({ at: miniAt(k), len: MINI }));
      if (pieces.reduce((a, p) => a + p.len, 0) < e.size) fail(`stream ${e.name} is shorter than its size`);
      // two streams of one name: a reader would see one of them and Windows perhaps the other
      if (streams.has(prefix + e.name)) fail(`two streams are named ${JSON.stringify(prefix + e.name)}`);
      streams.set(prefix + e.name, {
        size: e.size,
        data: bytes(pieces, e.size),
        offsetOf(i) {
          if (!(i >= 0 && i < e.size)) fail(`byte ${i} is outside stream ${e.name}`);
          let rest = i;
          for (const p of pieces) {
            if (rest < p.len) return p.at + rest;
            rest -= p.len;
          }
          return fail('unreachable');
        },
      });
    } else fail(`entry ${e.name} has type ${e.type}`);
    walk(e.right, prefix);
  };
  walk(root.child, '');
  const used = entries.filter((e) => e.type === 1 || e.type === 2).length;
  if (seen.size !== used) fail(`${used - seen.size} directory entries are not reachable from the root`);
  return { sectorSize, clsid: guid(root.clsid), streams, storages };
}

/** 16 bytes as a GUID in registry form. */
export function guid(b) {
  const h = (from, to, reverse) => {
    const part = [...b.subarray(from, to)].map((x) => x.toString(16).padStart(2, '0'));
    return (reverse ? part.reverse() : part).join('');
  };
  return `{${h(0, 4, true)}-${h(4, 6, true)}-${h(6, 8, true)}-${h(8, 10)}-${h(10, 16)}}`.toUpperCase();
}

// ── summary information (property set) ───────────────────────────────────────

const SUMMARY = '\u0005SummaryInformation';
const SUMMARY_NAMES = { 1: 'codepage', 2: 'title', 3: 'subject', 4: 'author', 5: 'keywords', 6: 'comments', 7: 'template', 8: 'lastAuthor', 9: 'revision', 11: 'printed', 12: 'created', 13: 'saved', 14: 'pages', 15: 'words', 16: 'characters', 18: 'application', 19: 'security' };
const FILETIME_EPOCH_MS = 11644473600000n;
const fromFiletime = (v) => new Date(Number(v / 10000n - FILETIME_EPOCH_MS));
const toFiletime = (date) => (BigInt(date.getTime()) + FILETIME_EPOCH_MS) * 10000n;

/** The properties of a summary information stream: Map(id -> { name, type, value, at, length }), `at` inside the stream. */
export function readSummary(stream) {
  if (stream.readUInt16LE(0) !== 0xfffe || stream.readUInt32LE(24) < 1) throw new Error('summary information: unexpected header');
  const section = stream.readUInt32LE(44);
  const count = stream.readUInt32LE(section + 4);
  const props = new Map();
  for (let i = 0; i < count; i++) {
    const id = stream.readUInt32LE(section + 8 + 8 * i);
    const at = section + stream.readUInt32LE(section + 12 + 8 * i);
    const type = stream.readUInt32LE(at);
    let value;
    let length;
    if (type === 2) [value, length] = [stream.readInt16LE(at + 4), 2];
    else if (type === 3) [value, length] = [stream.readInt32LE(at + 4), 4];
    else if (type === 64) [value, length] = [fromFiletime(stream.readBigUInt64LE(at + 4)), 8];
    else if (type === 30) {
      const size = stream.readUInt32LE(at + 4); // with the terminating zero
      const text = stream.subarray(at + 8, at + 8 + size);
      const zero = text.indexOf(0);
      [value, length] = [text.subarray(0, zero < 0 ? size : zero).toString('latin1'), size];
      props.set(id, { name: SUMMARY_NAMES[id] ?? String(id), type, value, at: at + 8, length });
      continue;
    } else throw new Error(`summary information: property ${id} has type ${type}`);
    props.set(id, { name: SUMMARY_NAMES[id] ?? String(id), type, value, at: at + 4, length });
  }
  return props;
}

/**
 * A copy of the package with a given package code and a given time of creation and saving.
 * The builder writes a random code and the clock time; with these three values fixed, the same
 * input gives the same file. Nothing but those bytes is changed.
 */
export function withSummary(buf, { revision, time }) {
  if (!/^\{[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}\}$/.test(revision)) throw new Error(`not a package code: ${revision}`);
  const out = Buffer.from(buf);
  const stream = readCfb(buf).streams.get(SUMMARY);
  if (!stream) throw new Error('the package has no summary information');
  const props = readSummary(stream.data);
  const put = (prop, bytes) => bytes.forEach((b, i) => (out[stream.offsetOf(prop.at + i)] = b));
  const code = props.get(9);
  if (!code || code.type !== 30 || code.value.length !== revision.length) throw new Error(`unexpected package code in the package: ${code?.value}`);
  put(code, Buffer.from(revision, 'latin1'));
  const stamp = Buffer.alloc(8);
  stamp.writeBigUInt64LE(toFiletime(time));
  for (const id of [12, 13]) {
    const prop = props.get(id);
    if (!prop || prop.type !== 64) throw new Error(`the package has no time stamp ${id}`);
    put(prop, stamp);
  }
  return out;
}

// ── installer database ───────────────────────────────────────────────────────

const MIME = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._';
const TABLE_MARK = '\u4840';

/** Stream names of an installer database pack two characters into one; this undoes it. */
export function decodeStreamName(name) {
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c >= 0x3800 && c < 0x4800) out += MIME[(c - 0x3800) & 0x3f] + MIME[((c - 0x3800) >> 6) & 0x3f];
    else if (c >= 0x4800 && c < 0x4840) out += MIME[c - 0x4800];
    else out += name[i];
  }
  return out;
}

const T_VALID = 0x0100;
const T_STRING = 0x0800;
const T_NULLABLE = 0x1000;
const T_KEY = 0x2000;

/**
 * An installer database.
 * Returns { clsid, codepage, strings, summary: { name: value }, tables: { Name: { columns, rows } },
 * streams: Map(name -> Buffer), storages }. A row is an object { column: value }; an empty cell is null;
 * a cell of a stream column holds the name of its stream ("Table.Key") or null.
 */
export function readMsi(buf) {
  const cfb = readCfb(buf);
  const raw = new Map();
  const streams = new Map();
  for (const [name, s] of cfb.streams) {
    const decoded = decodeStreamName(name);
    const into = decoded.startsWith(TABLE_MARK) ? raw : streams;
    const key = decoded.startsWith(TABLE_MARK) ? decoded.slice(1) : decoded;
    if (into.has(key)) throw new Error(`installer database: two streams are named ${JSON.stringify(key)}`);
    into.set(key, s.data);
  }
  const need = (name) => {
    if (!raw.has(name)) throw new Error(`installer database: no ${name}`);
    return raw.get(name);
  };
  const pool = need('_StringPool');
  const data = need('_StringData');
  const codepage = pool.readUInt16LE(0) | ((pool.readUInt16LE(2) & 0x7fff) << 16);
  const ref = pool.readUInt16LE(2) & 0x8000 ? 3 : 2;
  const strings = [null];
  for (let i = 1, at = 0; i < pool.length / 4; ) {
    let length = pool.readUInt16LE(4 * i);
    const refs = pool.readUInt16LE(4 * i + 2);
    if (length === 0 && refs !== 0) {
      // a string over 64 KB: its length is in the next entry
      length = pool.readUInt16LE(4 * i + 4) + pool.readUInt16LE(4 * i + 6) * 65536;
      i += 2;
    } else i += 1;
    if (at + length > data.length) throw new Error('installer database: the string pool is longer than the string data');
    strings.push(data.toString(codepage === 65001 ? 'utf8' : 'latin1', at, at + length));
    at += length;
  }
  const readRef = (b, at) => (ref === 3 ? b.readUIntLE(at, 3) : b.readUInt16LE(at));
  const text = (b, at) => {
    const id = readRef(b, at);
    if (id >= strings.length) throw new Error(`installer database: string ${id} does not exist`);
    return strings[id];
  };

  const tableNames = [];
  for (let at = 0, t = need('_Tables'); at + ref <= t.length; at += ref) tableNames.push(text(t, at));
  if (new Set(tableNames).size !== tableNames.length) throw new Error('installer database: a table is listed twice');
  const cols = need('_Columns');
  const n = cols.length / (2 * ref + 4);
  if (!Number.isInteger(n)) throw new Error('installer database: _Columns has a broken length');
  const columnsOf = new Map(tableNames.map((t) => [t, []]));
  for (let r = 0; r < n; r++) {
    const table = text(cols, r * ref);
    const number = cols.readUInt16LE(n * ref + 2 * r) - 0x8000;
    const name = text(cols, n * ref + 2 * n + r * ref);
    const type = cols.readUInt16LE(n * (2 * ref + 2) + 2 * r) - 0x8000;
    if (!columnsOf.has(table)) throw new Error(`installer database: column of unknown table ${table}`);
    const binary = (type & ~T_NULLABLE) === (T_STRING | T_VALID);
    const kind = binary ? 'stream' : type & T_STRING ? 'string' : 'integer';
    const width = kind === 'stream' ? 2 : kind === 'string' ? ref : (type & 0xff) <= 2 ? 2 : 4;
    columnsOf.get(table)[number - 1] = { name, type, kind, width, key: !!(type & T_KEY), nullable: !!(type & T_NULLABLE), size: type & 0xff };
  }

  const tables = {};
  for (const name of tableNames) {
    const columns = columnsOf.get(name);
    if (!columns.length || columns.includes(undefined)) throw new Error(`installer database: table ${name} has missing columns`);
    const rowSize = columns.reduce((a, c) => a + c.width, 0);
    const body = raw.get(name) ?? Buffer.alloc(0);
    const count = body.length / rowSize;
    if (!Number.isInteger(count)) throw new Error(`installer database: table ${name} has a broken length`);
    const rows = Array.from({ length: count }, () => ({}));
    let before = 0;
    for (const c of columns) {
      for (let r = 0; r < count; r++) {
        const at = before * count + r * c.width;
        let value;
        if (c.kind === 'string') value = text(body, at);
        else if (c.width === 2) value = body.readUInt16LE(at) === 0 ? null : body.readUInt16LE(at) - 0x8000;
        else value = body.readUInt32LE(at) === 0 ? null : body.readUInt32LE(at) - 0x80000000;
        rows[r][c.name] = value;
      }
      before += c.width;
    }
    for (const c of columns.filter((x) => x.kind === 'stream')) {
      for (const row of rows) {
        const streamName = [name, ...columns.filter((x) => x.key).map((x) => row[x.name])].join('.');
        row[c.name] = row[c.name] === null ? null : streamName;
        if (row[c.name] && !streams.has(streamName)) throw new Error(`installer database: stream ${streamName} is missing`);
      }
    }
    tables[name] = { columns, rows };
  }
  for (const name of raw.keys()) {
    if (!name.startsWith('_') && !(name in tables)) throw new Error(`installer database: stream of an undeclared table ${name}`);
  }

  const summary = {};
  if (streams.has(SUMMARY)) for (const p of readSummary(streams.get(SUMMARY)).values()) summary[p.name] = p.value;
  return { clsid: cfb.clsid, codepage, strings, summary, tables, streams, storages: cfb.storages };
}

/** The four numbers the MsiFileHash table holds for a file. */
export function fileHashParts(data) {
  const md5 = createHash('md5').update(data).digest();
  return [0, 4, 8, 12].map((at) => md5.readInt32LE(at));
}

// ── cabinet ──────────────────────────────────────────────────────────────────

/** The checksum of a data block of a cabinet (of its bytes, then of the two lengths in front of them). */
export function cabChecksum(b, seed) {
  let sum = seed;
  const words = b.length >> 2;
  for (let i = 0; i < words; i++) sum ^= b.readUInt32LE(4 * i);
  let last = 0;
  const at = 4 * words;
  // the left-over bytes are taken in the order the reference implementation takes them
  if (b.length % 4 === 3) last = (b[at] << 16) | (b[at + 1] << 8) | b[at + 2];
  else if (b.length % 4 === 2) last = (b[at] << 8) | b[at + 1];
  else if (b.length % 4 === 1) last = b[at];
  return (sum ^ last) >>> 0;
}

/**
 * The files of a cabinet whose folders are stored or MSZIP-compressed.
 * Returns { files: [{ name, data, date, time, attributes }], compression: [..], checked } where checked
 * counts the data blocks whose checksum was present and right (a wrong one throws).
 */
export function readCab(buf) {
  const fail = (what) => {
    throw new Error(`cabinet: ${what}`);
  };
  if (buf.toString('latin1', 0, 4) !== 'MSCF') fail('wrong signature');
  const size = buf.readUInt32LE(8);
  if (size !== buf.length) fail(`the header says ${size} bytes, the stream has ${buf.length}`);
  const filesAt = buf.readUInt32LE(16);
  const folders = buf.readUInt16LE(26);
  const fileCount = buf.readUInt16LE(28);
  const flags = buf.readUInt16LE(30);
  let at = 36;
  let folderReserve = 0;
  let dataReserve = 0;
  if (flags & 4) {
    const headerReserve = buf.readUInt16LE(at);
    folderReserve = buf[at + 2];
    dataReserve = buf[at + 3];
    at += 4 + headerReserve;
  }
  if (flags & 3) fail('a cabinet that continues in another file');
  let checked = 0;
  let blockCount = 0;
  const compression = [];
  const contents = [];
  for (let f = 0; f < folders; f++) {
    const start = buf.readUInt32LE(at);
    const blocks = buf.readUInt16LE(at + 4);
    blockCount += blocks;
    const type = buf.readUInt16LE(at + 6) & 0x0f;
    at += 8 + folderReserve;
    if (type !== 0 && type !== 1) fail(`compression ${type} is not read here`);
    compression.push(type === 1 ? 'MSZIP' : 'none');
    const parts = [];
    let previous;
    for (let b = 0, p = start; b < blocks; b++) {
      const sum = buf.readUInt32LE(p);
      const packed = buf.readUInt16LE(p + 4);
      const plain = buf.readUInt16LE(p + 6);
      const body = buf.subarray(p + 8 + dataReserve, p + 8 + dataReserve + packed);
      if (body.length !== packed) fail('a data block runs past the end');
      if (sum !== 0) {
        if (cabChecksum(buf.subarray(p + 4, p + 8 + dataReserve), cabChecksum(body, 0)) !== sum) fail(`block ${b} of folder ${f} has a wrong checksum`);
        checked++;
      }
      let out = body;
      if (type === 1) {
        if (body[0] !== 0x43 || body[1] !== 0x4b) fail('an MSZIP block without its signature');
        // every block is a deflate stream of its own that may refer back into the block before it
        out = inflateRawSync(body.subarray(2), previous ? { dictionary: previous } : {});
      }
      if (out.length !== plain) fail(`block ${b} of folder ${f} unpacks to ${out.length} bytes, expected ${plain}`);
      parts.push(out);
      previous = out;
      p += 8 + dataReserve + packed;
    }
    contents.push(Buffer.concat(parts));
  }
  const files = [];
  for (let i = 0, p = filesAt; i < fileCount; i++) {
    const length = buf.readUInt32LE(p);
    const offset = buf.readUInt32LE(p + 4);
    const folder = buf.readUInt16LE(p + 8);
    const end = buf.indexOf(0, p + 16);
    const attributes = buf.readUInt16LE(p + 14);
    if (folder >= contents.length || offset + length > contents[folder].length) fail(`file ${i} lies outside its folder`);
    files.push({
      name: buf.toString(attributes & 0x80 ? 'utf8' : 'latin1', p + 16, end),
      data: contents[folder].subarray(offset, offset + length),
      date: buf.readUInt16LE(p + 10),
      time: buf.readUInt16LE(p + 12),
      attributes,
    });
    p = end + 1;
  }
  return { files, compression, checked, blocks: blockCount };
}

// ── shortcut file ────────────────────────────────────────────────────────────

/**
 * What a .lnk file points to: { target, targetName, name, relativePath, workingDir, arguments, icon, iconIndex }.
 * target is null where the file gives the path only in the code page of the machine that wrote it
 * and the path has letters outside ASCII (a user folder with a Korean name, say): this reader does
 * not guess code pages. targetName, the file name at the end of the path, is still given then if
 * it is ASCII, and the other texts of the file are Unicode.
 */
export function readLnk(buf) {
  if (buf.readUInt32LE(0) !== 0x4c || guid(buf.subarray(4, 20)) !== '{00021401-0000-0000-C000-000000000046}') throw new Error('not a shortcut file');
  const flags = buf.readUInt32LE(0x14);
  const out = { target: null, targetName: null, iconIndex: buf.readInt32LE(0x38) };
  let at = 0x4c;
  if (flags & 1) at += 2 + buf.readUInt16LE(at); // the target as a list of shell items
  if (flags & 2) {
    const size = buf.readUInt32LE(at);
    const headerSize = buf.readUInt32LE(at + 4);
    const zeroEnded = (from, wide) => {
      let end = from;
      if (wide) while (buf.readUInt16LE(end) !== 0) end += 2;
      else while (buf[end] !== 0) end++;
      return buf.subarray(from, end);
    };
    if (buf.readUInt32LE(at + 8) & 1) {
      if (headerSize >= 0x24) out.target = zeroEnded(at + buf.readUInt32LE(at + 28), true).toString('utf16le') + zeroEnded(at + buf.readUInt32LE(at + 32), true).toString('utf16le');
      else {
        const bytes = Buffer.concat([zeroEnded(at + buf.readUInt32LE(at + 16), false), zeroEnded(at + buf.readUInt32LE(at + 24), false)]);
        const tail = bytes.subarray(bytes.lastIndexOf(0x5c) + 1);
        if (bytes.every((b) => b < 0x80)) out.target = bytes.toString('latin1');
        else if (tail.every((b) => b < 0x80)) out.targetName = tail.toString('latin1');
      }
      if (out.target !== null) out.targetName = out.target.slice(out.target.lastIndexOf('\\') + 1);
    }
    at += size;
  }
  const wide = !!(flags & 0x80);
  for (const [bit, key] of [[4, 'name'], [8, 'relativePath'], [0x10, 'workingDir'], [0x20, 'arguments'], [0x40, 'icon']]) {
    out[key] = null;
    if (!(flags & bit)) continue;
    const chars = buf.readUInt16LE(at);
    // Windows does not count a closing zero here; other writers (Wine) store one
    out[key] = buf.toString(wide ? 'utf16le' : 'latin1', at + 2, at + 2 + chars * (wide ? 2 : 1)).replace(/\0+$/, '');
    at += 2 + chars * (wide ? 2 : 1);
  }
  return out;
}

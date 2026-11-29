import { closeSync, openSync, readSync, statSync } from 'fs';

/** Stop applying a WAL sidecar once it is this large. The main file is still read. */
const MAX_WAL_BYTES = 64 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_BTREE_DEPTH = 64;

export class SqliteReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqliteReadError';
  }
}

type Encoding = 'utf8' | 'utf16le' | 'utf16be';

type Value =
  | { type: 'null' }
  | { type: 'int'; int: number }
  | { type: 'text'; raw: Buffer; text: string }
  | { type: 'blob'; raw: Buffer };

interface DbFile {
  pageSize: number;
  reserved: number;
  usable: number;
  encoding: Encoding;
  page(pageNo: number): Buffer;
}

/**
 * Read string values for `keys` from an ItemTable database.
 *
 * Pages are read from the file (and, when present, a WAL sidecar). The
 * database is never copied and never written. Throws SqliteReadError when
 * the file is not a readable ItemTable database.
 */
export function readItemStrings(
  dbPath: string,
  keys: readonly string[]
): Map<string, string | undefined> {
  const fd = openSync(dbPath, 'r');
  try {
    const fileHeader = Buffer.alloc(100);
    if (readSync(fd, fileHeader, 0, 100, 0) !== 100) {
      throw new SqliteReadError('database header is short');
    }
    // Page size is fixed at creation. A WAL connection may have a newer
    // page 1 (encoding, schema) that is not checkpointed into the main file yet.
    const pageSize = readPageSize(fileHeader);
    const overlays = readWalOverlay(`${dbPath}-wal`, pageSize);
    const header = overlays.get(1)?.subarray(0, 100) ?? fileHeader;
    const reserved = header[20];
    if (pageSize - reserved < 480) {
      throw new SqliteReadError('page reserved space is too large');
    }
    const encoding = readEncoding(header);
    if (header[19] > 2 || header[18] > 2) {
      throw new SqliteReadError('unsupported SQLite file format');
    }
    const cache = new Map<number, Buffer>();
    const db: DbFile = {
      pageSize,
      reserved,
      usable: pageSize - reserved,
      encoding,
      page(pageNo: number): Buffer {
        const hit = cache.get(pageNo);
        if (hit) {
          return hit;
        }
        const over = overlays.get(pageNo);
        if (over) {
          cache.set(pageNo, over);
          return over;
        }
        if (!Number.isInteger(pageNo) || pageNo < 1) {
          throw new SqliteReadError('bad page number');
        }
        const buf = Buffer.alloc(pageSize);
        const n = readSync(fd, buf, 0, pageSize, (pageNo - 1) * pageSize);
        if (n !== pageSize) {
          throw new SqliteReadError('database page is short');
        }
        cache.set(pageNo, buf);
        return buf;
      },
    };
    const schema = loadSchema(db);
    const table = schema.find((row) => row.type === 'table' && row.name === 'ItemTable');
    if (!table) {
      throw new SqliteReadError('ItemTable is missing');
    }
    if (/without\s+rowid/i.test(table.sql)) {
      throw new SqliteReadError('WITHOUT ROWID ItemTable is not supported');
    }
    const index = schema.find((row) => row.type === 'index' && row.tblName === 'ItemTable');
    const out = new Map<string, string | undefined>();
    for (const key of keys) {
      const rowid = index
        ? lookupIndex(db, index.rootpage, encodeKey(key, encoding))
        : scanTableForKey(db, table.rootpage, encodeKey(key, encoding));
      if (rowid === undefined) {
        out.set(key, undefined);
        continue;
      }
      const record = lookupTableRow(db, table.rootpage, rowid);
      out.set(key, record ? valueText(record[1]) : undefined);
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

function readPageSize(header: Buffer): number {
  if (!header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) {
    throw new SqliteReadError('not a SQLite database');
  }
  const raw = header.readUInt16BE(16);
  const pageSize = raw === 1 ? 65536 : raw;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    throw new SqliteReadError('bad page size');
  }
  return pageSize;
}

function readEncoding(header: Buffer): Encoding {
  switch (header.readUInt32BE(56)) {
    case 1:
      return 'utf8';
    case 2:
      return 'utf16le';
    case 3:
      return 'utf16be';
    default:
      throw new SqliteReadError('unknown text encoding');
  }
}

interface SchemaRow {
  type: string;
  name: string;
  tblName: string;
  rootpage: number;
  sql: string;
}

function loadSchema(db: DbFile): SchemaRow[] {
  const rows: SchemaRow[] = [];
  walkTable(db, 1, (record) => {
    const type = valueText(record[0]);
    const name = valueText(record[1]);
    const tblName = valueText(record[2]);
    const rootpage = record[3]?.type === 'int' ? record[3].int : 0;
    const sql = valueText(record[4]) ?? '';
    if (type && name && tblName) {
      rows.push({ type, name, tblName, rootpage, sql });
    }
  });
  return rows;
}

function lookupIndex(db: DbFile, root: number, target: Buffer): number | undefined {
  let pageNo = root;
  for (let depth = 0; depth < MAX_BTREE_DEPTH; depth++) {
    const page = parsePage(db, pageNo);
    if (page.kind !== 'index-leaf' && page.kind !== 'index-interior') {
      throw new SqliteReadError('expected an index page');
    }
    let child: number | undefined;
    for (const cell of page.cells) {
      const record = parseRecord(cell.payload, db.encoding);
      const key = record[0]?.type === 'text' || record[0]?.type === 'blob' ? record[0].raw : undefined;
      if (!key) {
        continue;
      }
      const cmp = Buffer.compare(key, target);
      if (cmp === 0) {
        const rowid = record[1];
        if (rowid?.type !== 'int') {
          throw new SqliteReadError('index entry has no rowid');
        }
        return rowid.int;
      }
      if (cmp > 0) {
        child = cell.leftChild;
        break;
      }
    }
    if (page.kind === 'index-leaf') {
      return undefined;
    }
    const next = child ?? page.rightChild;
    if (!next) {
      return undefined;
    }
    pageNo = next;
  }
  throw new SqliteReadError('index is too deep');
}

function scanTableForKey(db: DbFile, root: number, target: Buffer): number | undefined {
  let found: number | undefined;
  walkTable(db, root, (record, rowid) => {
    if (found !== undefined) {
      return;
    }
    const key = record[0];
    if ((key?.type === 'text' || key?.type === 'blob') && key.raw.equals(target)) {
      found = rowid;
    }
  });
  return found;
}

function lookupTableRow(db: DbFile, root: number, rowid: number): Value[] | undefined {
  let pageNo = root;
  for (let depth = 0; depth < MAX_BTREE_DEPTH; depth++) {
    const page = parsePage(db, pageNo);
    if (page.kind !== 'table-leaf' && page.kind !== 'table-interior') {
      throw new SqliteReadError('expected a table page');
    }
    if (page.kind === 'table-leaf') {
      for (const cell of page.cells) {
        if (cell.rowid === rowid) {
          return parseRecord(cell.payload, db.encoding);
        }
      }
      return undefined;
    }
    let next = page.rightChild;
    for (const cell of page.cells) {
      if (cell.rowid !== undefined && rowid <= cell.rowid && cell.leftChild) {
        next = cell.leftChild;
        break;
      }
    }
    if (!next) {
      return undefined;
    }
    pageNo = next;
  }
  throw new SqliteReadError('table is too deep');
}

interface Cell {
  leftChild?: number;
  rowid?: number;
  payload: Buffer;
}

interface ParsedPage {
  kind: 'table-leaf' | 'table-interior' | 'index-leaf' | 'index-interior';
  rightChild?: number;
  cells: Cell[];
}

function parsePage(db: DbFile, pageNo: number): ParsedPage {
  const page = db.page(pageNo);
  const start = pageNo === 1 ? 100 : 0;
  const type = page[start];
  const kind =
    type === 0x0d
      ? 'table-leaf'
      : type === 0x05
        ? 'table-interior'
        : type === 0x0a
          ? 'index-leaf'
          : type === 0x02
            ? 'index-interior'
            : undefined;
  if (!kind) {
    throw new SqliteReadError('bad btree page type');
  }
  const interior = kind === 'table-interior' || kind === 'index-interior';
  const cellCount = page.readUInt16BE(start + 3);
  if (cellCount > 100_000) {
    throw new SqliteReadError('too many cells');
  }
  const headerBytes = interior ? 12 : 8;
  const rightChild = interior ? page.readUInt32BE(start + 8) : undefined;
  const index = kind === 'index-leaf' || kind === 'index-interior';
  const cells: Cell[] = [];
  for (let i = 0; i < cellCount; i++) {
    const pointer = page.readUInt16BE(start + headerBytes + i * 2);
    cells.push(parseCell(db, page, pointer, kind, index));
  }
  return { kind, rightChild, cells };
}

function parseCell(
  db: DbFile,
  page: Buffer,
  offset: number,
  kind: ParsedPage['kind'],
  index: boolean
): Cell {
  let pos = offset;
  if (pos < 0 || pos >= db.usable) {
    throw new SqliteReadError('cell pointer is out of range');
  }
  let leftChild: number | undefined;
  if (kind === 'table-interior' || kind === 'index-interior') {
    leftChild = page.readUInt32BE(pos);
    pos += 4;
  }
  if (kind === 'table-interior') {
    const rowid = readVarint(page, pos);
    return { leftChild, rowid: rowid.value, payload: Buffer.alloc(0) };
  }
  const payloadInfo = readVarint(page, pos);
  pos = payloadInfo.next;
  let rowid: number | undefined;
  if (kind === 'table-leaf') {
    const row = readVarint(page, pos);
    rowid = row.value;
    pos = row.next;
  }
  if (payloadInfo.value < 0 || payloadInfo.value > MAX_PAYLOAD_BYTES) {
    throw new SqliteReadError('payload is too large');
  }
  const local = localPayloadBytes(db.usable, payloadInfo.value, index);
  if (pos + local > db.usable) {
    throw new SqliteReadError('cell payload extends past the page');
  }
  const localBuf = Buffer.from(page.subarray(pos, pos + local));
  let overflow = 0;
  if (local < payloadInfo.value) {
    if (pos + local + 4 > db.usable) {
      throw new SqliteReadError('overflow pointer is missing');
    }
    overflow = page.readUInt32BE(pos + local);
  }
  return {
    leftChild,
    rowid,
    payload: readOverflow(db, localBuf, payloadInfo.value, overflow),
  };
}

function localPayloadBytes(usable: number, payload: number, index: boolean): number {
  const maxInline = index
    ? Math.floor(((usable - 12) * 64) / 255) - 23
    : usable - 35;
  if (payload <= maxInline) {
    return payload;
  }
  const minInline = Math.floor(((usable - 12) * 32) / 255) - 23;
  const split = minInline + ((payload - minInline) % (usable - 4));
  return split <= maxInline ? split : minInline;
}

function readOverflow(db: DbFile, local: Buffer, payloadSize: number, overflowPage: number): Buffer {
  if (local.length >= payloadSize) {
    return local.subarray(0, payloadSize);
  }
  const out = Buffer.alloc(payloadSize);
  local.copy(out);
  let filled = local.length;
  let pageNo = overflowPage;
  const chunk = db.usable - 4;
  const seen = new Set<number>();
  while (filled < payloadSize) {
    if (pageNo < 1 || seen.has(pageNo) || seen.size > 64) {
      throw new SqliteReadError('bad overflow chain');
    }
    seen.add(pageNo);
    const page = db.page(pageNo);
    const next = page.readUInt32BE(0);
    const take = Math.min(chunk, payloadSize - filled);
    page.copy(out, filled, 4, 4 + take);
    filled += take;
    pageNo = next;
  }
  return out;
}

function walkTable(
  db: DbFile,
  root: number,
  visit: (record: Value[], rowid: number) => void
): void {
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const pageNo = stack.pop();
    if (pageNo === undefined) {
      return;
    }
    if (seen.has(pageNo) || seen.size > 10_000) {
      throw new SqliteReadError('schema page cycle');
    }
    seen.add(pageNo);
    const page = parsePage(db, pageNo);
    if (page.kind === 'table-interior') {
      for (const cell of page.cells) {
        if (cell.leftChild) {
          stack.push(cell.leftChild);
        }
      }
      if (page.rightChild) {
        stack.push(page.rightChild);
      }
      continue;
    }
    if (page.kind !== 'table-leaf') {
      throw new SqliteReadError('expected a table page');
    }
    for (const cell of page.cells) {
      if (cell.rowid === undefined) {
        throw new SqliteReadError('table cell has no rowid');
      }
      visit(parseRecord(cell.payload, db.encoding), cell.rowid);
    }
  }
}

function parseRecord(payload: Buffer, encoding: Encoding): Value[] {
  const header = readVarint(payload, 0);
  if (header.value > payload.length || header.next > header.value) {
    throw new SqliteReadError('bad record header');
  }
  const serials: number[] = [];
  let pos = header.next;
  while (pos < header.value) {
    const serial = readVarint(payload, pos);
    serials.push(serial.value);
    pos = serial.next;
  }
  if (pos !== header.value) {
    throw new SqliteReadError('record header size does not match');
  }
  const values: Value[] = [];
  for (const serial of serials) {
    const read = readSerial(payload, pos, serial, encoding);
    values.push(read.value);
    pos = read.next;
  }
  return values;
}

function readSerial(
  payload: Buffer,
  offset: number,
  serial: number,
  encoding: Encoding
): { value: Value; next: number } {
  const size = serialSize(serial);
  if (offset + size > payload.length) {
    throw new SqliteReadError('record body is short');
  }
  const next = offset + size;
  if (serial === 0) {
    return { value: { type: 'null' }, next };
  }
  if (serial >= 1 && serial <= 6) {
    return { value: { type: 'int', int: readSigned(payload, offset, size) }, next };
  }
  if (serial === 7) {
    throw new SqliteReadError('floating point values are not read');
  }
  if (serial === 8) {
    return { value: { type: 'int', int: 0 }, next };
  }
  if (serial === 9) {
    return { value: { type: 'int', int: 1 }, next };
  }
  if (serial >= 12 && serial % 2 === 0) {
    return { value: { type: 'blob', raw: Buffer.from(payload.subarray(offset, next)) }, next };
  }
  if (serial >= 13 && serial % 2 === 1) {
    const raw = Buffer.from(payload.subarray(offset, next));
    return { value: { type: 'text', raw, text: decodeText(raw, encoding) }, next };
  }
  throw new SqliteReadError('unsupported serial type');
}

function serialSize(serial: number): number {
  switch (serial) {
    case 0:
    case 8:
    case 9:
      return 0;
    case 1:
      return 1;
    case 2:
      return 2;
    case 3:
      return 3;
    case 4:
      return 4;
    case 5:
      return 6;
    case 6:
    case 7:
      return 8;
    default:
      if (serial >= 12) {
        return serial % 2 === 0 ? (serial - 12) / 2 : (serial - 13) / 2;
      }
      throw new SqliteReadError('unsupported serial type');
  }
}

function readSigned(buf: Buffer, offset: number, size: number): number {
  let value = 0;
  for (let i = 0; i < size; i++) {
    value = value * 256 + buf[offset + i];
  }
  if ((buf[offset] & 0x80) !== 0) {
    return value - 2 ** (size * 8);
  }
  if (!Number.isSafeInteger(value)) {
    throw new SqliteReadError('integer does not fit');
  }
  return value;
}

function readVarint(buf: Buffer, offset: number): { value: number; next: number } {
  let value = 0;
  for (let i = 0; i < 8; i++) {
    if (offset + i >= buf.length) {
      throw new SqliteReadError('truncated varint');
    }
    const byte = buf[offset + i];
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      return { value, next: offset + i + 1 };
    }
  }
  if (offset + 8 >= buf.length) {
    throw new SqliteReadError('truncated varint');
  }
  value = value * 256 + buf[offset + 8];
  if (!Number.isSafeInteger(value)) {
    throw new SqliteReadError('varint does not fit');
  }
  return { value, next: offset + 9 };
}

function valueText(value: Value | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  if (value.type === 'text') {
    return value.text;
  }
  if (value.type === 'blob') {
    return new TextDecoder('utf-8').decode(value.raw);
  }
  return undefined;
}

function encodeKey(key: string, encoding: Encoding): Buffer {
  if (encoding === 'utf8') {
    return Buffer.from(key, 'utf8');
  }
  const le = Buffer.from(key, 'utf16le');
  return encoding === 'utf16le' ? le : Buffer.from(le).swap16();
}

function decodeText(raw: Buffer, encoding: Encoding): string {
  if (encoding === 'utf8') {
    return new TextDecoder('utf-8').decode(raw);
  }
  if (encoding === 'utf16le') {
    return new TextDecoder('utf-16le').decode(raw);
  }
  const swapped = Buffer.from(raw);
  swapped.swap16();
  return new TextDecoder('utf-16le').decode(swapped);
}

/**
 * Latest committed page images from a WAL sidecar. A missing, huge, or
 * truncated sidecar yields an empty map so the main file can still be read.
 */
function readWalOverlay(walPath: string, pageSize: number): Map<number, Buffer> {
  let size: number;
  try {
    size = statSync(walPath).size;
  } catch {
    return new Map();
  }
  if (size < 32 || size > MAX_WAL_BYTES) {
    return new Map();
  }
  const fd = openSync(walPath, 'r');
  try {
    const header = Buffer.alloc(32);
    if (readSync(fd, header, 0, 32, 0) !== 32) {
      return new Map();
    }
    const magic = header.readUInt32BE(0);
    const little = magic === 0x377f0682;
    if (!little && magic !== 0x377f0683) {
      return new Map();
    }
    if (header.readUInt32BE(8) !== pageSize) {
      return new Map();
    }
    let s0 = 0;
    let s1 = 0;
    [s0, s1] = checksum(header.subarray(0, 24), s0, s1, little);
    if (s0 !== header.readUInt32BE(24) || s1 !== header.readUInt32BE(28)) {
      return new Map();
    }
    const salt1 = header.readUInt32BE(16);
    const salt2 = header.readUInt32BE(20);
    const committed = new Map<number, Buffer>();
    const pending = new Map<number, Buffer>();
    const frameHeader = Buffer.alloc(24);
    const page = Buffer.alloc(pageSize);
    let offset = 32;
    while (offset + 24 + pageSize <= size) {
      if (readSync(fd, frameHeader, 0, 24, offset) !== 24) {
        break;
      }
      if (readSync(fd, page, 0, pageSize, offset + 24) !== pageSize) {
        break;
      }
      if (frameHeader.readUInt32BE(8) !== salt1 || frameHeader.readUInt32BE(12) !== salt2) {
        break;
      }
      [s0, s1] = checksum(frameHeader.subarray(0, 8), s0, s1, little);
      [s0, s1] = checksum(page, s0, s1, little);
      if (s0 !== frameHeader.readUInt32BE(16) || s1 !== frameHeader.readUInt32BE(20)) {
        break;
      }
      const pageNo = frameHeader.readUInt32BE(0);
      pending.set(pageNo, Buffer.from(page));
      if (frameHeader.readUInt32BE(4) !== 0) {
        for (const [key, image] of pending) {
          committed.set(key, image);
        }
        pending.clear();
      }
      offset += 24 + pageSize;
    }
    return committed;
  } catch {
    return new Map();
  } finally {
    closeSync(fd);
  }
}

function checksum(buf: Buffer, s0: number, s1: number, little: boolean): [number, number] {
  for (let i = 0; i + 8 <= buf.length; i += 8) {
    const x0 = little ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
    const x1 = little ? buf.readUInt32LE(i + 4) : buf.readUInt32BE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

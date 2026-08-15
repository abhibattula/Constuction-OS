/**
 * Minimal, dependency-free ZIP writer + reader (T071, group-N-brief.md
 * binding decision 5: "archiver or equivalent"). Hand-rolled rather than a
 * dependency — same posture as src/modules/pricebook/formula.ts's formula
 * evaluator ("a tiny hand-rolled ... parser/evaluator" instead of pulling in
 * a library for a small, closed, security-adjacent job) — and it keeps the
 * export bundle builder fully unit-testable in memory with zero external
 * tooling, matching binding decision 5's "the builder is fully unit-tested
 * against pglite + a mock R2 (bundle content assembled in memory)".
 *
 * STORED entries only (no compression): correctness over size for a beta
 * data-portability feature — no deflate implementation to get subtly wrong,
 * and export bundles (CSV/JSON text) are small relative to what a
 * contractor's other tools already handle. `readZip` (the inverse) exists
 * so this module's own tests can assert BYTE-FAITHFUL round-trips without
 * depending on an external `unzip` binary being present in CI (zero-env
 * green rule) — and doubles as this module's own format self-check.
 */

export interface ZipEntry {
  /** Path within the archive, forward-slash separated (e.g. "customers/customers.csv"). */
  name: string;
  data: Buffer;
}

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_VERSION = 20;

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

/** Standard CRC-32 (ISO 3309 / ITU-T V.42), the checksum every ZIP entry header carries. */
export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate = (((Math.max(date.getFullYear(), 1980) - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  return { time, date: dosDate };
}

/**
 * Builds a ZIP archive (STORED method) containing `entries`, in memory.
 * Deterministic given the same entries + `now` (defaults to the real clock;
 * injectable for byte-exact tests).
 */
export function buildZip(entries: ZipEntry[], now: Date = new Date()): Buffer {
  const { time, date } = dosDateTime(now);
  const fileChunks: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const data = entry.data;
    const crc = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(ZIP_VERSION, 4);
    localHeader.writeUInt16LE(0x0800, 6); // general-purpose flag: bit 11 = UTF-8 name/comment
    localHeader.writeUInt16LE(0, 8); // compression method: 0 = stored
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(date, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18); // compressed size == uncompressed (stored)
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    fileChunks.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
    centralHeader.writeUInt16LE(ZIP_VERSION, 4); // version made by
    centralHeader.writeUInt16LE(ZIP_VERSION, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(time, 12);
    centralHeader.writeUInt16LE(date, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(0, 38); // external file attributes
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralRecords.push(Buffer.concat([centralHeader, nameBuf]));

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const centralDirectoryOffset = offset;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // central directory records on this disk
  eocd.writeUInt16LE(entries.length, 10); // total central directory records
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(centralDirectoryOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...fileChunks, centralDirectory, eocd]);
}

export class ZipReadError extends Error {}

/**
 * Reads a ZIP archive built by `buildZip` (STORED entries only — throws on
 * a compressed entry rather than silently returning garbage) back into its
 * entries, via the central directory. Exists so this module's own tests can
 * assert byte-faithful round-trips without an external unzip tool.
 */
export function readZip(buf: Buffer): ZipEntry[] {
  const eocdSignatureOffset = buf.lastIndexOf(
    Buffer.from([END_OF_CENTRAL_DIRECTORY_SIGNATURE & 0xff, (END_OF_CENTRAL_DIRECTORY_SIGNATURE >>> 8) & 0xff, (END_OF_CENTRAL_DIRECTORY_SIGNATURE >>> 16) & 0xff, (END_OF_CENTRAL_DIRECTORY_SIGNATURE >>> 24) & 0xff]),
  );
  if (eocdSignatureOffset === -1) {
    throw new ZipReadError("readZip: no end-of-central-directory record found — not a ZIP archive.");
  }
  const totalEntries = buf.readUInt16LE(eocdSignatureOffset + 10);
  const centralDirectoryOffset = buf.readUInt32LE(eocdSignatureOffset + 16);

  const entries: ZipEntry[] = [];
  let cursor = centralDirectoryOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    const signature = buf.readUInt32LE(cursor);
    if (signature !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new ZipReadError(`readZip: expected a central directory record at offset ${cursor}.`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    if (method !== 0) {
      throw new ZipReadError("readZip: only STORED (uncompressed) entries are supported.");
    }
    const size = buf.readUInt32LE(cursor + 24);
    const nameLength = buf.readUInt16LE(cursor + 28);
    const extraLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.toString("utf-8", cursor + 46, cursor + 46 + nameLength);

    const localNameLength = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const data = buf.subarray(dataStart, dataStart + size);

    entries.push({ name, data: Buffer.from(data) });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

// Read-only ZIP access over a File/Blob, without loading the whole file.
// Only the central directory is read up front. Stored (uncompressed) entries
// are returned as zero-copy slices of the file; deflated ones are inflated
// with the browser's DecompressionStream. ZIP64 is supported, so multi-GB
// archives work.

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

export class ZipError extends Error {}

async function view(blob, start, end) {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

function u64(dv, offset) {
  return dv.getUint32(offset, true) + dv.getUint32(offset + 4, true) * 0x100000000;
}

export async function openZip(file) {
  const tailLength = Math.min(file.size, 22 + 0xffff);
  if (tailLength < 22) throw new ZipError('Файл слишком мал, это не zip-архив.');
  const tailStart = file.size - tailLength;
  const tail = await view(file, tailStart, file.size);

  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('Это не zip-архив (или файл скачался не полностью).');

  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || tail.getUint32(locator, true) !== SIG_ZIP64_LOCATOR) {
      throw new ZipError('Повреждённый ZIP64-архив.');
    }
    const z64Offset = u64(tail, locator + 8);
    const z64 = await view(file, z64Offset, z64Offset + 56);
    if (z64.getUint32(0, true) !== SIG_ZIP64_EOCD) throw new ZipError('Повреждённый ZIP64-архив.');
    count = u64(z64, 32);
    cdSize = u64(z64, 40);
    cdOffset = u64(z64, 48);
  }

  const cd = await view(file, cdOffset, cdOffset + cdSize);
  const utf8 = new TextDecoder('utf-8');
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== SIG_CENTRAL) {
      throw new ZipError('Оглавление архива повреждено.');
    }
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    let compressedSize = cd.getUint32(p + 20, true);
    let size = cd.getUint32(p + 24, true);
    const nameLength = cd.getUint16(p + 28, true);
    const extraLength = cd.getUint16(p + 30, true);
    const commentLength = cd.getUint16(p + 32, true);
    let offset = cd.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLength));

    let e = p + 46 + nameLength;
    const extraEnd = e + extraLength;
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true);
      const length = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(cd, q); q += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(cd, q); q += 8; }
        if (offset === 0xffffffff) { offset = u64(cd, q); q += 8; }
      }
      e += 4 + length;
    }

    if (!name.endsWith('/')) {
      entries.set(name, { name, method, compressedSize, size, offset, encrypted: (flags & 1) === 1, dataStart: null });
    }
    p += 46 + nameLength + extraLength + commentLength;
  }
  return new ZipSource(file, entries);
}

export class ZipSource {
  constructor(file, entries) {
    this.file = file;
    this.entries = entries;
    this.label = file.name || 'archive.zip';
  }

  has(path) {
    return this.entries.has(path);
  }

  async _dataStart(entry) {
    if (entry.dataStart === null) {
      const header = await view(this.file, entry.offset, entry.offset + 30);
      if (header.getUint32(0, true) !== SIG_LOCAL) throw new ZipError(`Повреждённая запись: ${entry.name}`);
      entry.dataStart = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    }
    return entry.dataStart;
  }

  async blob(path, type = '') {
    const entry = this.entries.get(path);
    if (!entry) return null;
    if (entry.encrypted) throw new ZipError('Зашифрованные архивы не поддерживаются.');
    const start = await this._dataStart(entry);
    const raw = this.file.slice(start, start + entry.compressedSize, type);
    if (entry.method === 0) return raw;
    if (entry.method === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new ZipError('Браузер слишком старый: обновите его, чтобы открыть архив.');
      }
      const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const inflated = await new Response(stream).blob();
      return type ? new Blob([inflated], { type }) : inflated;
    }
    throw new ZipError(`Неподдерживаемый способ сжатия (${entry.method}) у ${path}`);
  }

  async json(path) {
    const blob = await this.blob(path);
    if (!blob) return null;
    return JSON.parse(await blob.text());
  }
}

// The same interface over an unpacked folder picked with <input webkitdirectory>.
export class FolderSource {
  constructor(files) {
    this.files = new Map();
    let root = null;
    for (const f of files) {
      const rel = f.webkitRelativePath || f.name;
      if (rel.endsWith('/manifest.json') && (root === null || rel.length < root.length + 14)) {
        root = rel.slice(0, -'manifest.json'.length);
      }
    }
    if (root === null) throw new ZipError('В папке нет manifest.json. Выберите папку, в которую распакован архив.');
    for (const f of files) {
      const rel = f.webkitRelativePath || f.name;
      if (rel.startsWith(root)) this.files.set(rel.slice(root.length), f);
    }
    this.label = root.replace(/\/$/, '') || 'папка';
  }

  has(path) {
    return this.files.has(path);
  }

  async blob(path, type = '') {
    const f = this.files.get(path);
    if (!f) return null;
    return type ? f.slice(0, f.size, type) : f;
  }

  async json(path) {
    const f = this.files.get(path);
    return f ? JSON.parse(await f.text()) : null;
  }
}

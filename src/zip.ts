// A minimal ZIP writer (stored, no compression, UTF-8 names), for browsers that cannot write to a
// folder. Limited to classic ZIP sizes (below 4 GB, 65535 files).

import { walk, type FileStore } from './storage/types.ts';

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(files: { name: string; bytes: Uint8Array }[], when = new Date()): Uint8Array {
  if (files.length > 0xffff) throw new Error('too many files for a zip');
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const { name, bytes } of files) {
    const encoded = new TextEncoder().encode(name);
    const crc = crc32(bytes);
    const fields = (v: DataView, o: number) => {
      v.setUint16(o, 20, true); // version needed
      v.setUint16(o + 2, 0x0800, true); // UTF-8 names
      v.setUint16(o + 4, 0, true); // stored
      v.setUint16(o + 6, time, true);
      v.setUint16(o + 8, date, true);
      v.setUint32(o + 10, crc, true);
      v.setUint32(o + 14, bytes.length, true);
      v.setUint32(o + 18, bytes.length, true);
      v.setUint16(o + 22, encoded.length, true);
    };
    const local = new Uint8Array(30 + encoded.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    fields(lv, 4);
    local.set(encoded, 30);
    const entry = new Uint8Array(46 + encoded.length);
    const ev = new DataView(entry.buffer);
    ev.setUint32(0, 0x02014b50, true);
    ev.setUint16(4, 20, true);
    fields(ev, 6);
    ev.setUint32(42, offset, true);
    entry.set(encoded, 46);
    parts.push(local, bytes);
    central.push(entry);
    offset += local.length + bytes.length;
    if (offset > 0xffffffff) throw new Error('the pod is too large for a zip');
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, files.length, true);
  v.setUint16(10, files.length, true);
  v.setUint32(12, size, true);
  v.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const p of [...parts, ...central, end]) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export async function zipStore(store: FileStore): Promise<Uint8Array> {
  const files: { name: string; bytes: Uint8Array }[] = [];
  for await (const f of walk(store)) files.push({ name: [...f.dirs, f.name].join('/'), bytes: (await store.read(f.dirs, f.name))! });
  return zip(files);
}

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { crc32, zip } from '../src/zip.ts';

it('writes archives that unzip can read', () => {
  expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  const dir = mkdtempSync(join(tmpdir(), 'zip-'));
  const binary = Uint8Array.from({ length: 5000 }, (_, i) => i % 256);
  writeFileSync(join(dir, 'a.zip'), zip([{ name: 'notes/a$.ttl', bytes: new TextEncoder().encode('<#a> <#b> "ü" .') }, { name: '.acl', bytes: binary }, { name: 'empty', bytes: new Uint8Array() }]));
  execFileSync('unzip', ['-t', 'a.zip'], { cwd: dir });
  execFileSync('unzip', ['-q', 'a.zip', '-d', 'out'], { cwd: dir });
  expect(readFileSync(join(dir, 'out/notes/a$.ttl'), 'utf8')).toBe('<#a> <#b> "ü" .');
  expect(new Uint8Array(readFileSync(join(dir, 'out/.acl')))).toEqual(binary);
});

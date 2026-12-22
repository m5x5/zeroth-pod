#!/usr/bin/env node
// Build the sparq-lws-wasm Solid server and generate its JS bindings into ./wasm.
// SPARQ_DIR points at a sparq checkout (default ../sparq-browser-pod). Heavy: runs through `heavy`
// when available, at background priority.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const sparq = resolve(process.env.SPARQ_DIR ?? join(root, '../sparq-browser-pod'));
const heavy = join(homedir(), '.local/bin/heavy');
const run = (cmd, args, opts = {}) => {
  const [c, a] = existsSync(heavy) && opts.heavy ? [heavy, [cmd, ...args]] : [cmd, args];
  execFileSync(c, a, { stdio: 'inherit', ...opts });
};

if (!process.argv.includes('--bindgen-only')) {
  run('cargo', ['build', '--target', 'wasm32-unknown-unknown', '--profile', 'release-wasm', '-p', 'sparq-lws-wasm', '--features', 'sparql-endpoint', '-j', '4'], { cwd: sparq, heavy: true, env: { ...process.env, RUSTFLAGS: `${process.env.RUSTFLAGS ?? ''} --remap-path-prefix=${homedir()}=~`.trim() } });
}
// wasm-bindgen must match the crate's wasm-bindgen version (Cargo.lock).
const lock = execFileSync('grep', ['-A1', 'name = "wasm-bindgen"$', join(sparq, 'Cargo.lock')]).toString();
const version = lock.match(/version = "([^"]+)"/)[1];
const pinned = join(homedir(), `.local/share/wasm-bindgen-${version}/bin/wasm-bindgen`);
const bindgen = existsSync(pinned) ? pinned : 'wasm-bindgen';
run(bindgen, ['--target', 'web', '--out-dir', join(root, 'wasm'), '--out-name', 'sparq_lws_wasm', join(sparq, 'target/wasm32-unknown-unknown/release-wasm/sparq_lws_wasm.wasm')]);
const rev = execFileSync('git', ['-C', sparq, 'rev-parse', 'HEAD']).toString().trim();
execFileSync('sh', ['-c', `echo '{"sparq": "${rev}", "wasmBindgen": "${version}"}' > ${join(root, 'wasm/BUILD.json')}`]);
console.log(`wasm/ built from sparq ${rev.slice(0, 9)} with wasm-bindgen ${version}`);

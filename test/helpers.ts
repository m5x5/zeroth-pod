import { readFileSync } from 'node:fs';
import { loadWasm } from '../src/pod/wasm.ts';
import { ZerothPod } from '../src/pod/pod.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import type { FileStore } from '../src/storage/types.ts';

export const wasmBytes = () => readFileSync(new URL('../wasm/sparq_lws_wasm_bg.wasm', import.meta.url));
export const wasm = () => loadWasm(wasmBytes());

export async function openPod(store: FileStore = new MemoryFileStore(), baseUrl = 'https://zeroth.pod/me/', ownerWebId?: string) {
  return ZerothPod.open({ wasm: await wasm(), store, baseUrl, ownerWebId });
}

export const turtle = (body: string) => ({ method: 'PUT', headers: { 'content-type': 'text/turtle' }, body });

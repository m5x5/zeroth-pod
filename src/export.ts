// Export a pod (or one of its folders) to plain files, in the layout the zeroth pod loads.
// Incremental: a manifest of ETags lets a second run download only what changed.

import { ACCEPT, crawl, type Fetch } from './crawl.ts';
import { INTERNAL_PREFIX, baseType, fileForResource, isInternalName, pathFor, type FileLocation } from './layout.ts';
import { readText, walk, writeText, type FileStore } from './storage/types.ts';

export interface ExportOptions {
  fetch: Fetch;
  /** Container to export, ending in `/`. */
  source: string;
  target: FileStore;
  /** Include ACL documents (default true). */
  acls?: boolean;
  /** Remove files that no longer exist in the pod (default false). */
  prune?: boolean;
  exclude?: (url: string) => boolean;
  signal?: AbortSignal;
  onProgress?: (e: { done: number; url: string; action: ExportAction }) => void;
}

export type ExportAction = 'written' | 'unchanged' | 'failed' | 'container';

export interface ExportReport {
  written: number;
  unchanged: number;
  containers: number;
  bytes: number;
  failed: { url: string; error: string }[];
  pruned: string[];
}

interface Manifest {
  source: string;
  exportedAt?: string;
  entries: Record<string, { etag?: string; file: string; contentType: string }>;
}

const MANIFEST = 'export.json';

export async function exportPod(options: ExportOptions): Promise<ExportReport> {
  const { fetch, target, signal } = options;
  const source = options.source.endsWith('/') ? options.source : options.source + '/';
  const old = await readManifest(target, source);
  const manifest: Manifest = { source, entries: {} };
  const report: ExportReport = { written: 0, unchanged: 0, containers: 0, bytes: 0, failed: [], pruned: [] };
  const kept = new Set<string>();
  let done = 0;
  const progress = (url: string, action: ExportAction) => options.onProgress?.({ done: ++done, url, action });

  const download = async (url: string) => {
    const path = pathFor(source, url);
    if (path === undefined || path === '') return;
    const previous = old?.entries[path];
    const headers: Record<string, string> = { accept: ACCEPT };
    if (previous?.etag) headers['if-none-match'] = previous.etag;
    try {
      const response = await fetch(url, { headers, signal });
      if (response.status === 304 && previous) {
        manifest.entries[path] = previous;
        kept.add(previous.file);
        report.unchanged++;
        progress(url, 'unchanged');
        return;
      }
      if (response.status === 404 && url.endsWith('.acl')) return; // advertised but absent
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
      const etag = response.headers.get('etag') ?? undefined;
      if (previous && etag && etag === previous.etag && !etag.startsWith('W/') && (await fileExists(target, previous.file))) {
        // Some servers never answer 304 for certain types (CSS 7 compares the media type after
        // the first `-` of its ETags, so `application/octet-stream` never matches): same ETag,
        // same bytes, nothing to write.
        await response.body?.cancel();
        manifest.entries[path] = previous;
        kept.add(previous.file);
        report.unchanged++;
        progress(url, 'unchanged');
        return;
      }
      const contentType = baseType(response.headers.get('content-type'));
      const bytes = new Uint8Array(await response.arrayBuffer());
      const loc = fileForResource(path, contentType);
      await target.write(loc.dirs, loc.file!, bytes);
      const file = [...loc.dirs, loc.file].join('/');
      if (previous && previous.file !== file) await removePath(target, previous.file);
      manifest.entries[path] = { etag, file, contentType };
      kept.add(file);
      report.written++;
      report.bytes += bytes.length;
      progress(url, 'written');
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      report.failed.push({ url, error: (error as Error).message });
      if (previous) {
        manifest.entries[path] = previous;
        kept.add(previous.file);
      }
      progress(url, 'failed');
    }
  };

  for await (const item of crawl(source, {
    fetch,
    acls: options.acls !== false,
    exclude: options.exclude,
    signal,
    onError: (url, error) => report.failed.push({ url, error: error.message }),
  })) {
    if (item.container) {
      const path = pathFor(source, item.url)!;
      await target.mkdir(fileForResource(path).dirs);
      report.containers++;
      progress(item.url, 'container');
    } else {
      await download(item.url);
    }
    if (item.acl && pathFor(source, item.acl) !== undefined) await download(item.acl);
  }

  if (options.prune) {
    for await (const f of walk(target, [], isInternalName)) {
      const file = [...f.dirs, f.name].join('/');
      if (!kept.has(file) && !f.name.endsWith('.meta')) {
        await target.remove(f.dirs, f.name);
        report.pruned.push(file);
      }
    }
  }

  manifest.exportedAt = new Date().toISOString();
  await writeText(target, [INTERNAL_PREFIX], MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  return report;
}

async function readManifest(store: FileStore, source: string): Promise<Manifest | undefined> {
  const text = await readText(store, [INTERNAL_PREFIX], MANIFEST);
  if (!text) return undefined;
  try {
    const manifest = JSON.parse(text) as Manifest;
    return manifest.source === source ? manifest : undefined;
  } catch {
    return undefined;
  }
}

async function fileExists(store: FileStore, file: string): Promise<boolean> {
  const parts = file.split('/');
  const name = parts.pop()!;
  return (await store.list(parts)).some((e) => e.name === name && e.kind === 'file');
}

async function removePath(store: FileStore, file: string) {
  const parts = file.split('/');
  const name = parts.pop()!;
  await store.remove(parts, name);
}

export type { FileLocation };

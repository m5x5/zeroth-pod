// Walk a Solid container tree over any fetch: a remote pod (authenticated or not) or a ZerothPod.

import { baseType, hasDotSegments } from './layout.ts';
import { containedResources } from './rdf.ts';

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** One Accept header for HEAD and GET alike, so both report the validator of the same representation. */
export const ACCEPT = 'text/turtle;q=1.0, */*;q=0.8';

export interface CrawledResource {
  url: string;
  container: boolean;
  /** The ACL document of this resource, when the server advertises one. */
  acl?: string;
  etag?: string;
  lastModified?: string;
  contentType?: string;
}

export interface CrawlOptions {
  fetch: Fetch;
  /** Also report ACL documents (rel="acl" links that resolve). Default true. */
  acls?: boolean;
  /** Skip URLs (and the subtrees of containers) for which this returns true. */
  exclude?: (url: string) => boolean;
  signal?: AbortSignal;
  onError?: (url: string, error: Error) => void;
}

export function parseLinks(header: string | null): { href: string; rel: string[] }[] {
  if (!header) return [];
  const out: { href: string; rel: string[] }[] = [];
  for (const part of header.split(/,(?=\s*<)/)) {
    const m = part.match(/<([^>]*)>(.*)/);
    if (!m) continue;
    const rel = m[2].match(/rel\s*=\s*"([^"]*)"|rel\s*=\s*([^;\s]+)/);
    out.push({ href: m[1], rel: (rel?.[1] ?? rel?.[2] ?? '').split(/\s+/).filter(Boolean) });
  }
  return out;
}

export function linkTarget(response: Response, rel: string): string | undefined {
  const link = parseLinks(response.headers.get('link')).find((l) => l.rel.includes(rel));
  return link && new URL(link.href, response.url || undefined).href;
}

/** Run `task` over `items`, at most `limit` at a time. Stops starting new ones after an error. */
export async function pool<T>(items: Iterable<T>, limit: number, task: (item: T) => Promise<void>): Promise<void> {
  const iterator = items[Symbol.iterator]();
  let stopped = false;
  const results = await Promise.allSettled(
    Array.from({ length: limit }, async () => {
      while (!stopped) {
        const next = iterator.next();
        if (next.done) return;
        try {
          await task(next.value);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }),
  );
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

export const PARALLEL = 8;

/** Breadth-first walk below `root` (a container URL ending in `/`). Yields containers before their members. */
export async function* crawl(root: string, options: CrawlOptions): AsyncGenerator<CrawledResource> {
  const { fetch, acls = true, exclude, signal } = options;
  const queue: string[] = [root];
  const seen = new Set<string>();

  const visit = async (url: string): Promise<{ item: CrawledResource; members: string[] } | undefined> => {
    const container = url.endsWith('/');
    try {
      const response = await fetch(url, {
        method: container ? 'GET' : 'HEAD',
        headers: { accept: container ? 'text/turtle' : ACCEPT },
        signal,
      });
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
      const contentType = response.headers.get('content-type') ?? undefined;
      const item: CrawledResource = {
        url,
        container,
        etag: response.headers.get('etag') ?? undefined,
        lastModified: response.headers.get('last-modified') ?? undefined,
        contentType,
      };
      if (acls) {
        const target = linkTarget(withUrl(response, url), 'acl');
        if (target && target !== url) item.acl = target;
      }
      const members = container
        ? containedResources(await response.text(), url, baseType(contentType ?? 'text/turtle'))
            .filter((m) => m.startsWith(url) && m !== url)
            .sort()
        : [];
      return { item, members };
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      options.onError?.(url, error as Error);
      if (url === root) throw error;
      return undefined;
    }
  };

  while (queue.length) {
    signal?.throwIfAborted();
    const batch: string[] = [];
    while (queue.length && batch.length < PARALLEL) {
      const url = queue.shift()!;
      if (seen.has(url) || exclude?.(url)) continue;
      seen.add(url);
      if (hasDotSegments(url.slice(root.length))) {
        options.onError?.(url, new Error('its address points outside its folder'));
        continue;
      }
      batch.push(url);
    }
    for (const result of await Promise.all(batch.map(visit))) {
      if (!result) continue;
      queue.push(...result.members);
      yield result.item;
    }
  }
}

/**
 * Whether a folder holds nothing but its own access rules and description. Asked before a folder is
 * deleted, because not every server refuses to delete one with files in it.
 */
export async function isEmptyFolder(fetch: Fetch, url: string, signal?: AbortSignal): Promise<boolean> {
  const response = await fetch(url, { headers: { accept: 'text/turtle' }, signal });
  if (!response.ok) throw new Error(`cannot list ${url}: ${response.status}`);
  const members = containedResources(await response.text(), url, baseType(response.headers.get('content-type') ?? 'text/turtle'));
  return members.every((m) => m === url || m === url + '.acl' || m === url + '.meta');
}

function withUrl(response: Response, url: string): Response {
  if (response.url) return response;
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

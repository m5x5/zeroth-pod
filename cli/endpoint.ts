// Turn a command-line location into something the library can talk to: a remote pod URL (with an
// authenticated fetch when client credentials are given) or a local folder opened as a zeroth pod.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Fetch } from '../src/crawl.ts';
import { ZerothPod } from '../src/pod/pod.ts';
import { loadWasm, type LwsWasm } from '../src/pod/wasm.ts';
import { NodeFileStore } from '../src/storage/node.ts';

export interface Credentials {
  clientId: string;
  clientSecret: string;
  oidcIssuer?: string;
}

export interface Endpoint {
  /** What the user typed. */
  spec: string;
  /** A stable identity for this location: the URL, or the absolute folder path. */
  key: string;
  /** Folder URL ending in `/`. */
  root: string;
  fetch: Fetch;
  /** The zeroth pod, when the location is a local folder. */
  pod?: ZerothPod;
  /** The WebID the requests act as, when known. */
  webId?: string;
  close(): Promise<void>;
}

export class UsageError extends Error {}

export function isUrl(spec: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(spec);
}

export function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') ? homedir() + path.slice(1) : path;
}

let wasm: Promise<LwsWasm> | undefined;
export function nodeWasm(): Promise<LwsWasm> {
  wasm ??= loadWasm(readFileSync(new URL('../wasm/sparq_lws_wasm_bg.wasm', import.meta.url)));
  return wasm;
}

/** Open a folder as a zeroth pod. */
export async function openFolder(path: string, baseUrl?: string): Promise<ZerothPod> {
  const dir = resolve(expandHome(path));
  return ZerothPod.open({ wasm: await nodeWasm(), store: new NodeFileStore(dir), baseUrl });
}

/** Credentials from flags, with `--<prefix>-…` flags overriding the shared ones, then env. */
export function credentialsFrom(flags: Record<string, unknown>, prefixes: string[] = []): Credentials | undefined {
  const pick = (name: string, env: string): string | undefined => {
    for (const prefix of prefixes) {
      const value = flags[`${prefix}-${name}`];
      if (typeof value === 'string' && value) return value;
    }
    const shared = flags[name];
    if (typeof shared === 'string' && shared) return shared;
    return process.env[env] || undefined;
  };
  const clientId = pick('client-id', 'ZPOD_CLIENT_ID');
  const clientSecret = pick('client-secret', 'ZPOD_CLIENT_SECRET');
  const oidcIssuer = pick('oidc-issuer', 'ZPOD_OIDC_ISSUER');
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) throw new UsageError('client credentials need both a client id and a client secret');
  return { clientId, clientSecret, oidcIssuer };
}

/** A shared login per set of credentials, so a sync between two folders of one pod logs in once. */
const sessions = new Map<string, Promise<AuthenticatedFetch>>();

interface AuthenticatedFetch {
  fetch: Fetch;
  webId?: string;
  logout(): Promise<void>;
}

async function login(credentials: Credentials, issuer: string): Promise<AuthenticatedFetch> {
  const { Session } = await import('@inrupt/solid-client-authn-node');
  let session = new Session();
  const signIn = async () => {
    await session.login({ clientId: credentials.clientId, clientSecret: credentials.clientSecret, oidcIssuer: issuer, tokenType: 'DPoP' });
    if (!session.info.isLoggedIn) throw new Error(`login at ${issuer} failed`);
  };
  try {
    await signIn();
  } catch (error) {
    throw new Error(`login at ${issuer} failed: ${(error as Error).message}`);
  }
  // Client-credential tokens are short-lived and come without a refresh token: log in again
  // shortly before the token expires (matters for `sync --watch`).
  let renewing: Promise<void> | undefined;
  const fresh = async () => {
    const expires = session.info.expirationDate;
    if (!expires || expires - Date.now() > 30_000) return;
    renewing ??= (async () => {
      const old = session;
      session = new Session();
      await signIn();
      await old.logout({ logoutType: 'app' }).catch(() => {});
    })().finally(() => (renewing = undefined));
    await renewing;
  };
  return {
    fetch: async (input, init) => {
      await fresh();
      return session.fetch(input as RequestInfo, init);
    },
    webId: session.info.webId,
    logout: () => session.logout({ logoutType: 'app' }).catch(() => {}),
  };
}

export interface ResolveOptions {
  credentials?: Credentials;
  /** Base URL for a local folder (`serve`), otherwise its saved config. */
  baseUrl?: string;
}

/** Resolve a URL or a folder path. */
export async function resolveEndpoint(spec: string, options: ResolveOptions = {}): Promise<Endpoint> {
  if (!isUrl(spec)) {
    const dir = resolve(expandHome(spec));
    const pod = await openFolder(dir, options.baseUrl);
    return {
      spec,
      key: dir,
      root: pod.baseUrl,
      fetch: pod.fetch,
      pod,
      webId: pod.config.ownerWebId,
      close: async () => {
        // Wait for queued writes to reach the files.
        await pod.fetch(pod.baseUrl, { method: 'HEAD' }).catch(() => {});
        pod.close();
      },
    };
  }
  const url = new URL(spec);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UsageError(`unsupported URL scheme: ${spec}`);
  url.hash = '';
  const root = url.href.endsWith('/') ? url.href : url.href + '/';
  const credentials = options.credentials;
  if (!credentials) {
    return { spec, key: root, root, fetch: (input, init) => fetch(input, init), close: async () => {} };
  }
  const issuer = credentials.oidcIssuer ?? url.origin + '/';
  const id = `${issuer}\n${credentials.clientId}`;
  let session = sessions.get(id);
  if (!session) {
    session = login(credentials, issuer);
    sessions.set(id, session);
    session.catch(() => sessions.delete(id));
  }
  const auth = await session;
  return { spec, key: root, root, fetch: auth.fetch, webId: auth.webId, close: async () => {} };
}

/** Log out of every session this process opened. */
export async function closeSessions() {
  const all = [...sessions.values()];
  sessions.clear();
  await Promise.all(all.map((s) => s.then((a) => a.logout(), () => {})));
}

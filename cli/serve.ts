// Serve a zeroth pod over HTTP for local development: bound to 127.0.0.1, every request acts as
// the pod owner, permissive CORS so local apps on other ports can use it.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ZerothPod } from '../src/pod/pod.ts';

const EXPOSED = [
  'Accept-Patch',
  'Accept-Post',
  'Accept-Put',
  'Allow',
  'Content-Length',
  'Content-Range',
  'Content-Type',
  'ETag',
  'Last-Modified',
  'Link',
  'Location',
  'Updates-Via',
  'WAC-Allow',
  'WWW-Authenticate',
].join(', ');
const METHODS = 'GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE';

export interface ServeOptions {
  pod: ZerothPod;
  port: number;
  host?: string;
  /** Called once per request after the response was sent. */
  onRequest?: (method: string, url: string, status: number, ms: number) => void;
}

export interface RunningServer {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

function cors(req: IncomingMessage, res: ServerResponse) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin ?? '*');
  if (origin) {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Expose-Headers', EXPOSED);
}

async function readBody(req: IncomingMessage): Promise<Uint8Array | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

export function serve(options: ServeOptions): Promise<RunningServer> {
  const { pod } = options;
  const base = new URL(pod.baseUrl);
  const host = options.host ?? '127.0.0.1';

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    cors(req, res);
    // CORS preflight.
    if (method === 'OPTIONS' && req.headers['access-control-request-method']) {
      res.setHeader('Access-Control-Allow-Methods', METHODS);
      const asked = req.headers['access-control-request-headers'];
      res.setHeader('Access-Control-Allow-Headers', asked ?? 'Accept, Authorization, Content-Type, DPoP, If-Match, If-None-Match, Link, Slug');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204).end();
      return 204;
    }
    // Requests are resolved against the pod's own origin, whatever host name the client used.
    const target = new URL(req.url ?? '/', base.origin);
    if ((target.pathname === '/' || target.pathname + '/' === base.pathname) && (method === 'GET' || method === 'HEAD')) {
      res.writeHead(302, { location: base.pathname }).end();
      return 302;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || name === 'host' || name === 'connection' || name === 'content-length' || name === 'transfer-encoding') continue;
      for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
    }
    const body = await readBody(req);
    const response = await pod.fetch(target.href, { method, headers, body: body as BodyInit | undefined });
    const out: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (name !== 'content-length' && name !== 'transfer-encoding' && name !== 'connection') out[name] = value;
    });
    if (method === 'OPTIONS') out['allow'] ??= METHODS;
    const status = method === 'OPTIONS' && response.status >= 400 ? 204 : response.status;
    const bytes = status === 204 || status === 304 || method === 'HEAD' ? undefined : new Uint8Array(await response.arrayBuffer());
    if (bytes) out['content-length'] = String(bytes.length);
    res.writeHead(status, out);
    res.end(bytes);
    options.onRequest?.(method, target.href, status, Date.now() - started);
    return status;
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String((error as Error)?.message ?? error));
    });
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.off('error', reject);
      const port = (server.address() as AddressInfo).port;
      resolvePromise({
        server,
        port,
        url: pod.baseUrl,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

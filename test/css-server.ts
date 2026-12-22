// Start a Community Solid Server (file backend, seeded account + pod) as a child process in a
// temp folder, and get client credentials for its account through the CSS 7 account API.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../node_modules/@solid/community-server/bin/server.js', import.meta.url));
export const cssInstalled = existsSync(BIN);

export interface CssServer {
  base: string;
  port: number;
  pod: string;
  webId: string;
  email: string;
  password: string;
  dir: string;
  log: () => string;
  /** New client credentials for the seeded account (CSS 7 account API). */
  clientCredentials(name?: string): Promise<{ id: string; secret: string }>;
  stop(): Promise<void>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export async function startCss(options: { podName?: string; timeoutMs?: number } = {}): Promise<CssServer> {
  const podName = options.podName ?? 'alice';
  const email = `${podName}@example.org`;
  const password = `${podName}-password`;
  const dir = await mkdtemp(join(tmpdir(), 'zeroth-css-'));
  const seed = join(dir, 'seed.json');
  await writeFile(seed, JSON.stringify([{ email, password, pods: [{ name: podName }] }]));
  const port = await freePort();
  const base = `http://localhost:${port}/`;
  let output = '';
  const child: ChildProcess = spawn(
    process.execPath,
    [BIN, '-c', '@css:config/file.json', '-f', join(dir, 'data'), '-p', String(port), '-b', base, '--seedConfig', seed, '-l', 'warn'],
    // vitest sets NODE_ENV=test, which makes CSS expect jest.
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'development' } },
  );
  child.stdout!.on('data', (d) => (output += d));
  child.stderr!.on('data', (d) => (output += d));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    }
    await rm(dir, { recursive: true, force: true });
  };

  // Ready when the seeded pod answers (the log level is warn, so poll instead of reading logs).
  const pod = `${base}${podName}/`;
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  for (;;) {
    if (child.exitCode !== null) {
      await stop();
      throw new Error(`CSS exited (${child.exitCode}):\n${output}`);
    }
    try {
      const r = await fetch(pod, { method: 'HEAD' });
      if (r.status === 200) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`CSS did not start within ${options.timeoutMs ?? 60_000} ms:\n${output}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const webId = `${pod}profile/card#me`;
  const clientCredentials = async (name = 'zeroth-test') => {
    const login = await fetch(`${base}.account/login/password/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!login.ok) throw new Error(`account login ${login.status}: ${await login.text()}`);
    const { authorization } = (await login.json()) as { authorization: string };
    const auth = { authorization: `CSS-Account-Token ${authorization}` };
    const index = (await (await fetch(`${base}.account/`, { headers: auth })).json()) as { controls: { account: { clientCredentials: string } } };
    const created = await fetch(index.controls.account.clientCredentials, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name, webId }),
    });
    if (!created.ok) throw new Error(`client credentials ${created.status}: ${await created.text()}`);
    return (await created.json()) as { id: string; secret: string };
  };

  return { base, port, pod, webId, email, password, dir, log: () => output, clientCredentials, stop };
}

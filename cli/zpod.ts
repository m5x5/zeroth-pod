#!/usr/bin/env node
// zpod: export, serve, migrate and sync Solid pods and zeroth-pod folders from the command line.
// Run with `node cli/zpod.ts <command> …` (Node runs the TypeScript sources directly).

import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { exportPod, type ExportReport } from '../src/export.ts';
import { migrate, type ConflictPolicy, type MigrationJournal, type MigrationReport } from '../src/migrate.ts';
import { syncFolders, type SyncReport } from '../src/sync/engine.ts';
import { md5 } from '../src/sync/md5.ts';
import { FileSyncStateStore } from '../src/sync/state.ts';
import { NodeFileStore } from '../src/storage/node.ts';
import { readText, writeText } from '../src/storage/types.ts';
import { UsageError, closeSessions, credentialsFrom, expandHome, isUrl, openFolder, resolveEndpoint, type Endpoint } from './endpoint.ts';
import { serve } from './serve.ts';

const HELP = `zpod — zeroth pod command line

Usage: node cli/zpod.ts <command> [options]

Commands
  export <container-url> <dir>      Download a pod (or one folder of it) into plain files
      --prune                       Remove files that no longer exist in the pod
      --no-acls                     Leave out ACL documents
  serve <dir>                       Serve a folder as a Solid pod on 127.0.0.1 (local dev only:
                                    every request acts as the owner)
      --port <n>                    Port (default 3900)
      --base <url>                  Pod root URL (default http://localhost:<port>/me/). Opening a
                                    folder under another base rewrites its IRIs to that base.
  migrate <from> <to>               Copy a folder to another pod, rewriting links, verified
      --webid <old>=<new>           Map a WebID (repeatable)
      --owner <webid>               WebID that must keep acl:Control over everything copied
      --conflicts skip|overwrite|fail   When a target resource exists (default skip)
      --delete-source               Delete the source after a complete, verified copy
      --dry-run                     Only list what would be copied
      --no-acls                     Do not copy ACL documents
      --journal <file>              Resume file for interrupted migrations
  sync <a> <b>                      Two-way sync of two folders (CRDT merge for RDF)
      --state <dir>                 Sync state folder (default ~/.config/zeroth-pod/sync/<md5>/)
      --watch <seconds>             Keep syncing every <seconds> until Ctrl-C
      --acls                        Also sync ACL documents
      --delete-conflicts keep|delete   Deleted on one side, changed on the other (default keep)

Locations
  A location is a URL (http:// or https://, a container ending in /) or a local folder path
  (./dir, ../dir, /abs/dir, ~/dir), which is opened as a zeroth pod over that folder.

Authentication (remote pods)
  --client-id <id> --client-secret <secret> [--oidc-issuer <url>]
  or ZPOD_CLIENT_ID, ZPOD_CLIENT_SECRET, ZPOD_OIDC_ISSUER in the environment.
  The issuer defaults to the pod's origin. For migrate, --from-… and --to-… (for sync also
  --a-… and --b-…) set credentials for one side only, e.g. --to-client-id.
  Without credentials requests are anonymous.

Common options
  --quiet, -q                       Only print the summary
  --json                            Print the report as JSON
  --help, -h                        This help

Exit status: 0 on success, 1 when something failed, 2 on a usage error.`;

const AUTH_OPTIONS = ['client-id', 'client-secret', 'oidc-issuer'];
function authOptions(prefixes: string[]): ParseArgsConfig['options'] {
  const out: NonNullable<ParseArgsConfig['options']> = {};
  for (const prefix of ['', ...prefixes.map((p) => p + '-')]) for (const name of AUTH_OPTIONS) out[prefix + name] = { type: 'string' };
  return out;
}
const COMMON: NonNullable<ParseArgsConfig['options']> = {
  help: { type: 'boolean', short: 'h' },
  quiet: { type: 'boolean', short: 'q' },
  json: { type: 'boolean' },
};

type Flags = Record<string, string | boolean | string[] | undefined>;

function parse(args: string[], options: ParseArgsConfig['options'], positionals: string[]): { flags: Flags; pos: string[] } {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { ...COMMON, ...options }, allowPositionals: true, allowNegative: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const flags = parsed.values as Flags;
  if (flags.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (parsed.positionals.length !== positionals.length) {
    throw new UsageError(`expected ${positionals.map((p) => `<${p}>`).join(' ')}`);
  }
  return { flags, pos: parsed.positionals };
}

/** Prints progress lines to stderr, at most one per `every` items or per second. */
function progress(quiet: boolean, every = 50) {
  let last = 0;
  let lastAt = 0;
  return (done: number, text: () => string) => {
    if (quiet) return;
    const now = Date.now();
    if (done - last >= every || (done > last && now - lastAt > 1000)) {
      last = done;
      lastAt = now;
      process.stderr.write(text() + '\n');
    }
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

// ---- export -------------------------------------------------------------------------------------

async function cmdExport(args: string[]): Promise<number> {
  const { flags, pos } = parse(args, { prune: { type: 'boolean' }, acls: { type: 'boolean', default: true }, ...authOptions([]) }, ['container-url', 'dir']);
  const [source, dir] = pos;
  if (!isUrl(source)) throw new UsageError('export needs a container URL as its source');
  const endpoint = await resolveEndpoint(source, { credentials: credentialsFrom(flags) });
  const target = new NodeFileStore(resolve(expandHome(dir)));
  const tick = progress(!!flags.quiet);
  const report: ExportReport = await exportPod({
    fetch: endpoint.fetch,
    source: endpoint.root,
    target,
    acls: flags.acls !== false,
    prune: !!flags.prune,
    onProgress: (e) => tick(e.done, () => `  ${e.done} … ${e.url}`),
  });
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(
      `Exported ${endpoint.root} to ${target.root}: ${plural(report.written, 'file')} written (${kb(report.bytes)}), ` +
        `${report.unchanged} unchanged, ${plural(report.containers, 'folder')}` +
        (flags.prune ? `, ${report.pruned.length} pruned` : '') +
        (report.failed.length ? `, ${report.failed.length} failed` : ''),
    );
    for (const f of report.failed) console.log(`  failed: ${f.url}: ${f.error}`);
  }
  return report.failed.length ? 1 : 0;
}

// ---- serve --------------------------------------------------------------------------------------

async function cmdServe(args: string[]): Promise<number> {
  const { flags, pos } = parse(args, { port: { type: 'string', default: '3900' }, base: { type: 'string' } }, ['dir']);
  const port = Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`invalid port: ${flags.port}`);
  const dir = resolve(expandHome(pos[0]));
  const base = (flags.base as string | undefined) ?? `http://localhost:${port || 3900}/me/`;
  const pod = await openFolder(dir, base);
  const load = pod.lastLoad!;
  if (!flags.quiet) {
    console.error(`Loaded ${dir}: ${plural(load.files, 'file')}, ${plural(load.containers, 'folder')} in ${load.ms} ms`);
    for (const s of load.skipped) console.error(`  skipped ${s.file} (${s.status}) ${s.reason}`);
  }
  const running = await serve({
    pod,
    port: port || (new URL(base).port ? Number(new URL(base).port) : 0),
    onRequest: flags.quiet ? undefined : (method, url, status, ms) => console.error(`${method} ${url} ${status} ${ms}ms`),
  });
  const shown = new URL(pod.baseUrl);
  const listening = `http://127.0.0.1:${running.port}${shown.pathname}`;
  console.log(`Serving ${dir} at ${pod.baseUrl}${shown.port !== String(running.port) ? ` (listening on ${listening})` : ''}`);
  console.log(`Owner: ${pod.config.ownerWebId} — every request acts as the owner. Ctrl-C stops.`);
  await new Promise<void>((done) => {
    const stop = () => done();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await running.close();
  await pod.fetch(pod.baseUrl, { method: 'HEAD' }).catch(() => {});
  pod.close();
  if (!flags.quiet) console.error('Stopped.');
  return 0;
}

// ---- migrate ------------------------------------------------------------------------------------

function fileJournal(path: string): MigrationJournal {
  const file = resolve(expandHome(path));
  const store = new NodeFileStore(dirname(file));
  return {
    load: async () => {
      const text = await readText(store, [], basename(file));
      return text ? JSON.parse(text) : undefined;
    },
    save: (done) => writeText(store, [], basename(file), JSON.stringify(done, null, 1) + '\n'),
  };
}

async function cmdMigrate(args: string[]): Promise<number> {
  const { flags, pos } = parse(
    args,
    {
      webid: { type: 'string', multiple: true },
      owner: { type: 'string' },
      conflicts: { type: 'string', default: 'skip' },
      'delete-source': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      acls: { type: 'boolean', default: true },
      journal: { type: 'string' },
      ...authOptions(['from', 'to']),
    },
    ['from', 'to'],
  );
  const conflicts = flags.conflicts as string;
  if (!['skip', 'overwrite', 'fail'].includes(conflicts)) throw new UsageError(`--conflicts must be skip, overwrite or fail`);
  const webIds: Record<string, string> = {};
  for (const pair of (flags.webid as string[] | undefined) ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || eq === pair.length - 1) throw new UsageError(`--webid expects old=new, got ${pair}`);
    webIds[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const from = await resolveEndpoint(pos[0], { credentials: credentialsFrom(flags, ['from']) });
  const to = await resolveEndpoint(pos[1], { credentials: credentialsFrom(flags, ['to']) });
  try {
    // A local zeroth pod's owner becomes the target's owner unless mapped explicitly.
    const owner = (flags.owner as string | undefined) ?? to.webId;
    if (from.pod && to.webId && !(from.pod.config.ownerWebId in webIds)) webIds[from.pod.config.ownerWebId] = to.webId;
    const quiet = !!flags.quiet;
    const tick = progress(quiet);
    let planned = 0;
    const report: MigrationReport = await migrate({
      from: { fetch: from.fetch, root: from.root },
      to: { fetch: to.fetch, root: to.root },
      webIds,
      targetOwner: owner,
      conflicts: conflicts as ConflictPolicy,
      acls: flags.acls !== false,
      deleteSource: !!flags['delete-source'],
      dryRun: !!flags['dry-run'],
      journal: flags.journal ? fileJournal(flags.journal as string) : undefined,
      onProgress: (e) => {
        if (e.phase === 'plan') {
          planned = e.done;
          tick(planned, () => `  planning … ${planned} found`);
        } else if (e.phase !== 'done') tick(e.done, () => `  ${e.phase} ${e.done}/${e.total} ${e.path ?? ''}`);
      },
    });
    const failed = report.items.filter((i) => i.status === 'failed');
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else if (flags['dry-run']) {
      for (const item of report.items) console.log(`  ${item.status === 'planned' ? 'would copy' : item.status} ${item.path}${item.error ? `: ${item.error}` : ''}`);
      console.log(`Dry run: ${plural(report.items.filter((i) => i.status === 'planned').length, 'resource')} would be copied from ${from.root} to ${to.root}.`);
    } else {
      console.log(
        `Migrated ${from.root} → ${to.root}: ${report.copied} copied (${report.rewritten} with rewritten links), ` +
          `${report.verified} verified, ${report.skipped} skipped, ${failed.length} failed` +
          (flags['delete-source'] ? `, ${report.deletedFromSource} deleted from the source` : '') +
          ` in ${(report.ms / 1000).toFixed(1)} s`,
      );
      for (const item of report.items) if (item.status === 'skipped-exists') console.log(`  kept existing ${item.path}${item.error ? ` (${item.error})` : ''}`);
      for (const path of report.keptInSource) console.log(`  not deleted: ${path} (it changed, or its copy is not certain)`);
      for (const item of failed) console.log(`  failed: ${item.path}: ${item.error}`);
      if (flags['delete-source'] && failed.length) console.log('  The source was not deleted because something failed.');
    }
    return failed.length ? 1 : 0;
  } finally {
    await from.close();
    await to.close();
  }
}

// ---- sync ---------------------------------------------------------------------------------------

function summary(report: SyncReport): string {
  const counts: Record<string, number> = {};
  for (const item of report.items) if (item.action !== 'unchanged') counts[item.action] = (counts[item.action] ?? 0) + 1;
  const parts = Object.entries(counts).map(([action, n]) => `${n} ${action}`);
  return `${report.changed ? plural(report.changed, 'change') : 'no changes'}${parts.length ? ` (${parts.join(', ')})` : ''}, ${report.failed} failed, ${report.items.length} checked in ${(report.ms / 1000).toFixed(1)} s`;
}

async function cmdSync(args: string[]): Promise<number> {
  const { flags, pos } = parse(
    args,
    {
      state: { type: 'string' },
      watch: { type: 'string' },
      acls: { type: 'boolean' },
      'delete-conflicts': { type: 'string', default: 'keep' },
      ...authOptions(['from', 'to', 'a', 'b']),
    },
    ['a', 'b'],
  );
  const deleteConflicts = flags['delete-conflicts'] as string;
  if (deleteConflicts !== 'keep' && deleteConflicts !== 'delete') throw new UsageError('--delete-conflicts must be keep or delete');
  const watch = flags.watch === undefined ? undefined : Number(flags.watch);
  if (watch !== undefined && !(watch > 0)) throw new UsageError(`--watch needs a number of seconds, got ${flags.watch}`);
  const credA = credentialsFrom(flags, ['a', 'from']);
  const credB = credentialsFrom(flags, ['b', 'to']);
  const quiet = !!flags.quiet;

  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    if (!quiet) console.error('Stopping after the current step… (Ctrl-C again to quit now)');
    stop.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let a: Endpoint | undefined, b: Endpoint | undefined;
  let exit = 0;
  try {
    for (let round = 0; ; round++) {
      // Local folders are opened afresh each round, so edits made to their files are seen.
      a = await resolveEndpoint(pos[0], { credentials: credA });
      b = await resolveEndpoint(pos[1], { credentials: credB });
      let stateDir = flags.state as string | undefined;
      stateDir = resolve(expandHome(stateDir ?? join(homedir(), '.config', 'zeroth-pod', 'sync', md5(a.key + '\n' + b.key))));
      if (round === 0) {
        await mkdir(dirname(stateDir), { recursive: true });
        if (!quiet) console.error(`Syncing ${a.root}${a.pod ? ` (${a.key})` : ''} ⇄ ${b.root}${b.pod ? ` (${b.key})` : ''}\nState: ${stateDir}`);
      }
      const state = new FileSyncStateStore(new NodeFileStore(dirname(stateDir)), [basename(stateDir)]);
      const tick = progress(quiet);
      let report: SyncReport;
      try {
        report = await syncFolders({
          a: { fetch: a.fetch, root: a.root },
          b: { fetch: b.fetch, root: b.root },
          state,
          acls: !!flags.acls,
          deleteConflicts: deleteConflicts as 'keep' | 'delete',
          signal: stop.signal,
          onProgress: (e) => tick(e.done, () => `  ${e.done}/${e.total} ${e.path}${e.action && e.action !== 'unchanged' ? ` ${e.action}` : ''}`),
        });
      } catch (error) {
        if (stop.signal.aborted) break;
        if (watch === undefined) throw error;
        console.error(`${new Date().toLocaleTimeString()} sync failed: ${(error as Error).message}`);
        exit = 1;
        report = undefined as unknown as SyncReport;
      }
      if (report) {
        if (flags.json) console.log(JSON.stringify(report, null, watch ? 0 : 2));
        else {
          console.log(`${watch ? new Date().toLocaleTimeString() + ' ' : ''}Synced: ${summary(report)}`);
          for (const item of report.items) {
            if (item.action === 'failed' || ((!quiet || watch) && item.action !== 'unchanged' && item.action !== 'identical')) {
              console.log(`  ${item.action} ${item.path}${item.detail ? ` (${item.detail})` : ''}`);
            }
          }
        }
        if (report.failed) exit = 1;
      }
      await a.close();
      await b.close();
      a = b = undefined;
      if (watch === undefined || stop.signal.aborted) break;
      await new Promise<void>((done) => {
        const timer = setTimeout(done, watch * 1000);
        stop.signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
      });
      if (stop.signal.aborted) break;
    }
  } finally {
    await a?.close();
    await b?.close();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  return exit;
}

// ---- main ---------------------------------------------------------------------------------------

const COMMANDS: Record<string, (args: string[]) => Promise<number>> = {
  export: cmdExport,
  serve: cmdServe,
  migrate: cmdMigrate,
  sync: cmdSync,
};

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP);
    return command ? 0 : 2;
  }
  const run = COMMANDS[command];
  if (!run) throw new UsageError(`unknown command: ${command}`);
  return run(rest);
}

main(process.argv.slice(2))
  .then(
    (code) => code,
    (error) => {
      if (error instanceof UsageError) {
        console.error(`zpod: ${error.message}\nRun "node cli/zpod.ts --help" for usage.`);
        return 2;
      }
      console.error(`zpod: ${(error as Error)?.message ?? error}`);
      if (process.env.ZPOD_DEBUG) console.error(error);
      return 1;
    },
  )
  .then(async (code) => {
    await closeSessions();
    process.exit(code);
  });

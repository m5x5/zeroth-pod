# Zeroth Pod

<a href="https://0rwx.com/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/AI-X-dark.svg">
    <img src="docs/AI-X-light.svg" alt="AI:X, made by AI (0rwx label)" width="72" height="72">
  </picture>
</a>

A complete Solid pod inside a browser tab, for people who don't have a pod yet. Its data is ordinary
files, it can be moved to any other Solid server, and folders can stay in sync with other pods.

The server is [sparq](https://github.com/sparq-org/sparq)'s `sparq-lws-wasm`, running in a Web Worker.

## Try it

```sh
pnpm install
pnpm dev          # http://localhost:5199
```

- **Files**: browse, edit, upload, delete.
- **Move**: log in to another pod and copy everything there, or bring data from there into this pod.
- **Sync**: keep a folder the same in both pods.
- **Storage**: keep the pod in browser storage or in a folder on disk; export and import files.

The command line does the same without a browser (`node cli/zpod.ts --help`):

```sh
node cli/zpod.ts export  https://alice.example/ ./backup
node cli/zpod.ts serve   ./backup
node cli/zpod.ts migrate ./backup https://bob.example/imported/ --dry-run
node cli/zpod.ts sync    ./backup https://bob.example/ --watch 60
```

`serve` has no login: every request acts as the owner. It listens on 127.0.0.1 only.

## Use it in an app

```ts
import { ZerothPodClient, installFetchShim, migrate, syncFolders } from './src/index.ts';

const pod = await ZerothPodClient.start({ storage: { kind: 'opfs' }, baseUrl: `${location.origin}/pod/` });
installFetchShim(pod);                       // fetch() to pod URLs now goes to the pod
await fetch(`${pod.baseUrl}notes/a.ttl`, { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body });

const other = { fetch: session.fetch, root: 'https://alice.example/' };   // a logged-in Solid session
await migrate({ from: { fetch: pod.fetch, root: pod.baseUrl }, to: other, webIds: { [pod.config.ownerWebId]: aliceWebId } });
await syncFolders({
  a: { fetch: pod.fetch, root: `${pod.baseUrl}notes/` },
  b: { fetch: session.fetch, root: 'https://alice.example/notes/' },
  state,                                     // a FileSyncStateStore; keep it between runs
});
```

`storage` is `{ kind: 'opfs' }`, `{ kind: 'folder', handle }` (from `showDirectoryPicker`) or `{ kind: 'memory' }`.

## Storage

Files use the Community Solid Server layout (`profile/card$.ttl`, `.acl`), so a CSS data folder opens as a
pod and an export can be put behind CSS. Names starting with `.zeroth` are internal.

All files are read into memory when the pod opens; every successful write goes to the files before the
response returns. If a folder was written for another address, its links are rewritten **in the files** when
it is opened.

One tab at a time can open a pod. A second tab gets an error, because two in-memory copies would overwrite
each other's files.

## Moving

- Links into the pod, and the WebID, are rewritten to the new address, also in access rules.
- Every copy is read back and compared. Originals are deleted only if asked, and only where that comparison
  matched and the original has not changed since.
- The other pod's root access rules are never replaced, and its owner keeps control of everything copied.
- Access rules are written before what they protect. A file whose rules cannot be written is not copied.
- Files and folders that were already there keep their own access rules, unless you choose to replace.
- Access rules can name people and groups in other files. If the target already has a different file in that place, the
  rules and what they protect are not copied, because that file's people would get in.
- When replacing files or deleting originals, whatever somebody changes in the meantime is kept: the edited file, or a
  folder with a new file in it, together with its access rules. The report lists it. On servers without strong ETags a
  very short gap remains between looking and writing.
- An interrupted move continues where it stopped.

## Sync

RDF documents are merged with Noel De Martin's [Solid CRDTs](https://noeldemartin.github.io/solid-crdts/).
Operations are stored in the documents, so other apps that use them (for example Umai) can take part.
When both sides change the same property, the later change wins; other changes are all kept.

Documents only get operations once both sides have changed. Edits by apps that know nothing about CRDTs are
detected by comparing with the last synced version, and dated by the file's `Last-Modified`.

Files that are not RDF can't be merged. If both sides changed one, both versions are kept, one under a new name.
A file deleted on one side and edited on the other is restored, unless `deleteConflicts` is `'delete'`.

Where this differs from the proposal:

- Operations are written in `https://vocab.noeldemartin.com/crdt/`, which existing apps use. The proposal's
  `http://www.w3.org/ns/solid/crdt#` is also read, and kept in documents that already use it.
- `rdf:type`, blank nodes and statements about things outside the document are merged by comparing three
  versions (both sides and the last synced one), as the proposal does not cover them.
- Links and operation identifiers are recomputed for each pod's address.

## Limits

- **Overwritten values stay in the document's history.** After a merge, a value you replaced can still be read
  by anyone who can read the document. Don't sync something to a shared folder and expect an edit to erase it.
- The whole pod is in memory. It suits thousands of documents, not a large photo library.
- Browsers may clear OPFS. The app asks for persistent storage, but exports are the only real backup.
- Choosing a folder on disk needs `showDirectoryPicker`, so Chrome or Edge. Elsewhere export is a zip.
- Private Safari windows have no OPFS; the app offers a temporary pod there.
- Sync runs only while the app is open, and notices remote edits by polling.
- JSON-LD files are synced as plain files.

## Pod Archive

`offer` and `receive` in `src/handoff.ts` connect a page to Pod Archive, the desktop app, on `127.0.0.1:47800`.
With a `prover`, the app must prove that it is Pod Archive before it learns an address, before it gets files, and for
the content it gives back. A web page cannot read the shared key, so this website asks before it sends files.

- The proof protects against other user accounts and sandboxed apps, not against a program that runs as you without a
  sandbox: it can read the key.
- If Pod Archive quits during an upload and another program takes its port at once, that program gets the rest.
- Without a proof, a program on that port learns the address and name of whatever you drag.
- A folder without access rules of its own takes on those of the folder it is brought back to.

## Development

```sh
pnpm typecheck
pnpm test         # includes a real Community Solid Server on a free port
pnpm e2e          # Chromium and WebKit; e2e/wkwebview.swift checks a native macOS web view
pnpm wasm         # rebuild wasm/ from a sparq checkout, see scripts/build-wasm.mjs
```

| Path | |
|---|---|
| `src/pod/` | the pod, its worker and the client for the page |
| `src/storage/` | OPFS and folder handles, Node files, memory |
| `src/export.ts`, `src/migrate.ts` | export and moving |
| `src/sync/` | CRDT operations, merge, sync engine, schedule |
| `app/` | the web app |
| `cli/` | the command line |

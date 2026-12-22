// Library entry for browsers. Node code can use `ZerothPod` (src/pod/pod.ts) with `NodeFileStore` directly.
export { ZerothPodClient, installFetchShim, networkFetch } from './pod/client.ts';
export { ZerothPod, type PodChange, type PodConfig } from './pod/pod.ts';
export type { StorageChoice } from './pod/protocol.ts';
export { HandleStore, opfsStore, supportsFolderPicker, supportsOpfs } from './storage/handle.ts';
export { MemoryFileStore } from './storage/memory.ts';
export type { FileStore } from './storage/types.ts';
export { exportPod, type ExportOptions, type ExportReport } from './export.ts';
export { migrate, type MigrateOptions, type MigrationReport } from './migrate.ts';
export { DamagedShare, droppedShare, offer, receive, type HandoffStatus, type Prover, type ReceiveReport } from './handoff.ts';
export { syncFolders } from './sync/engine.ts';
export { FileSyncStateStore, MemorySyncStateStore } from './sync/state.ts';
export { SyncRunner } from './sync/runner.ts';

// Messages between the page (ZerothPodClient) and the worker that hosts the pod.

import type { ExportReport } from '../export.ts';
import type { MigrationReport } from '../migrate.ts';
import type { LoadProgress, LoadReport, PodChange, PodConfig } from './pod.ts';

export type StorageChoice =
  | { kind: 'opfs'; folder?: string }
  | { kind: 'folder'; handle: FileSystemDirectoryHandle }
  | { kind: 'memory' };

/** A folder handle, or files from `<input webkitdirectory>` with paths relative to the folder. */
export type ImportSource = FileSystemDirectoryHandle | { files: { path: string; file: Blob }[] };

export interface OpenRequest {
  storage: StorageChoice;
  baseUrl?: string;
  ownerWebId?: string;
}

export interface WireRequest {
  method: string;
  url: string;
  headers: string[];
  body: ArrayBuffer;
  as?: string | null;
}

export interface WireResponse {
  status: number;
  headers: string[];
  body: ArrayBuffer;
}

/** Calls the page can make; each returns a value or throws. */
export interface WorkerApi {
  open(request: OpenRequest): { config: PodConfig; load: LoadReport; storage: string };
  request(request: WireRequest): WireResponse;
  /** Write the pod as plain files into a folder (incremental). */
  exportTo(target: FileSystemDirectoryHandle, options?: { prune?: boolean }): ExportReport;
  /** Copy a folder of pod files (an export, a CSS data folder, Data Kitchen's myPod) into this pod. */
  importFrom(source: ImportSource, options?: { conflicts?: 'skip' | 'overwrite'; into?: string }): MigrationReport;
  /** The pod as a zip of plain files, for browsers without a folder picker. */
  exportZip(): Uint8Array;
  paths(): string[];
  memory(): { live?: number; ceiling?: number };
  close(): void;
}

export type WorkerCall = { [K in keyof WorkerApi]: { id: number; call: K; args: Parameters<WorkerApi[K]> } }[keyof WorkerApi];

export type WorkerMessage =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string }
  | { event: 'progress'; progress: LoadProgress | { phase: string; done: number; total: number; path?: string } }
  | { event: 'change'; change: PodChange };

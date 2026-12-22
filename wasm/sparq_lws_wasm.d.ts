/* tslint:disable */
/* eslint-disable */

/**
 * A response returned across the wasm boundary.
 *
 * Headers are a flat `[name, value, name, value, ...]` array. Repeated header names remain
 * repeated, which lets a Node host reconstruct the original HTTP response without joining them.
 */
export class LwsResponse {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Complete response bytes.
     */
    readonly body: Uint8Array;
    /**
     * Flat name/value response-header pairs.
     */
    readonly headers: string[];
    /**
     * Numeric HTTP status code.
     */
    readonly status: number;
}

/**
 * A single-threaded, in-memory Solid/LDP request handler.
 *
 * The owner WebID passed to the constructor receives Read, Write, and Control on the storage
 * root and descendants. That is initial provisioning, not OIDC verification. The JavaScript
 * host verifies every real credential and passes the resulting WebID to `handleRequest`.
 */
export class SolidServer {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Drive one request through the real axum router and its LDP, WAC, CORS, and body-limit
     * layers.
     *
     * `headers` is a flat `[name, value, ...]` array and must contain an even number of strings.
     * `authenticated_webid` is trusted only because the JavaScript host is responsible for OIDC;
     * omit it for an anonymous request. The returned Promise needs no Tokio reactor.
     *
     * A request whose projected peak footprint would cross the linear-memory ceiling is
     * refused with HTTP 507 before the router runs, so sustained memory pressure produces an
     * HTTP answer instead of an `unreachable` trap. See [`crate::memory`].
     */
    handleRequest(method: string, path: string, headers: string[], body: Uint8Array, authenticated_webid?: string | null): Promise<LwsResponse>;
    /**
     * Create an isolated in-memory pod and provision its owner ACL.
     */
    constructor(base_url: string, owner_webid: string);
    /**
     * The pod's contents as bytes to persist, or `undefined` for a non-persistent pod.
     *
     * Feed the result back to `withSnapshot` on the next boot. The encoding folds superseded
     * writes and deleted resources away, so it tracks what the pod currently holds rather than
     * everything that ever happened to it.
     */
    snapshot(): Uint8Array | undefined;
    /**
     * How many mutations this pod has recorded; `0` for a non-persistent pod.
     *
     * Monotonic, so a host can skip rewriting its snapshot file while the value is unchanged.
     */
    snapshotRevision(): number;
    /**
     * Create a pod that can be snapshotted, restoring `snapshot` if it carries one.
     *
     * This is the opt-in persistent constructor: the pod is the same in-memory store behind a
     * journaling decorator, so a host that keeps the bytes from `snapshot()` in `node:fs` or
     * IndexedDB can rebuild the pod's contents after a listener restart. Pass an empty array
     * for a fresh persistent pod.
     *
     * The owner ACL is provisioned only when the restored pod does not already carry one, so a
     * restart never overwrites an ACL the owner edited. Rejects a snapshot it cannot decode or
     * replay rather than silently booting a pod with part of its data.
     */
    static withSnapshot(base_url: string, owner_webid: string, snapshot: Uint8Array): SolidServer;
}

/**
 * The linear-memory ceiling above which a request is refused with 507; `0` means unbounded.
 */
export function lwsMemoryCeilingBytes(): number;

/**
 * Bytes currently held by live allocations inside the module's linear memory.
 */
export function lwsMemoryLiveBytes(): number;

/**
 * The largest live-byte total observed since the module was loaded.
 */
export function lwsMemoryPeakBytes(): number;

/**
 * Replace the linear-memory ceiling. Pass `0` to disable the bound.
 *
 * A host that runs several pods in one module should lower this so one pod cannot consume the
 * whole linear memory. Rejects a negative or non-finite argument rather than silently
 * unbounding.
 */
export function lwsSetMemoryCeilingBytes(bytes: number): void;

/**
 * Called once by the wasm-bindgen runtime when the module is first loaded.
 *
 * Installs a panic hook that writes the panic message to `console.error` before the
 * `unreachable` trap propagates to the host as a `WebAssembly.RuntimeError`. The hook
 * is idempotent — safe to call from any context, and a no-op if already installed.
 */
export function lws_init(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_lwsresponse_free: (a: number, b: number) => void;
    readonly __wbg_solidserver_free: (a: number, b: number) => void;
    readonly lwsMemoryCeilingBytes: () => number;
    readonly lwsMemoryLiveBytes: () => number;
    readonly lwsMemoryPeakBytes: () => number;
    readonly lwsSetMemoryCeilingBytes: (a: number, b: number) => void;
    readonly lws_init: () => void;
    readonly lwsresponse_body: (a: number, b: number) => void;
    readonly lwsresponse_headers: (a: number, b: number) => void;
    readonly lwsresponse_status: (a: number) => number;
    readonly solidserver_handleRequest: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => number;
    readonly solidserver_new: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly solidserver_snapshot: (a: number, b: number) => void;
    readonly solidserver_snapshotRevision: (a: number) => number;
    readonly solidserver_withSnapshot: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly __wasm_bindgen_func_elem_2414: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_2428: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export5: (a: number, b: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

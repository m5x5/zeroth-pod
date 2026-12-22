// Mapping between pod resource paths and plain files on disk.
//
// The layout follows the Community Solid Server file backend, so a folder exported here can be
// served by CSS and a CSS data folder can be opened as a zeroth pod:
//
// - a container `/a/b/` is the directory `a/b/`;
// - a resource whose extension already implies its content type keeps its name (`/a/notes.ttl`
//   with `text/turtle` is the file `a/notes.ttl`);
// - otherwise the file name gets a `$.<ext>` suffix naming the type (`/profile/card` with
//   `text/turtle` is `profile/card$.ttl`, `/x.txt` stored as Turtle is `x.txt$.ttl`);
// - `.acl` and `.meta` files are Turtle without a suffix;
// - path segments are percent-decoded on disk and encoded again in the pod path.
//
// Files and folders whose names start with `.zeroth` hold this library's own state and are never
// part of the pod.

export const INTERNAL_PREFIX = '.zeroth';

const TYPES: Record<string, string> = {
  ttl: 'text/turtle',
  n3: 'text/n3',
  nt: 'application/n-triples',
  nq: 'application/n-quads',
  trig: 'application/trig',
  jsonld: 'application/ld+json',
  rdf: 'application/rdf+xml',
  owl: 'application/rdf+xml',
  json: 'application/json',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/vnd.microsoft.icon',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ics: 'text/calendar',
  vcf: 'text/vcard',
  bin: 'application/octet-stream',
  wasm: 'application/wasm',
  woff2: 'font/woff2',
};

/** The preferred extension for each content type (the first one listed in `TYPES`). */
const EXTENSIONS: Record<string, string> = {};
for (const [ext, type] of Object.entries(TYPES)) EXTENSIONS[type] ??= ext;

export const DEFAULT_TYPE = 'application/octet-stream';

/** The media type without parameters, lower-cased: `text/turtle; charset=utf-8` → `text/turtle`. */
export function baseType(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase() || DEFAULT_TYPE;
}

export function typeForExtension(ext: string): string | undefined {
  return TYPES[ext.toLowerCase()];
}

export function extensionForType(contentType: string): string | undefined {
  return EXTENSIONS[baseType(contentType)];
}

export const RDF_TYPES = new Set([
  'text/turtle',
  'text/n3',
  'application/n-triples',
  'application/n-quads',
  'application/trig',
  'application/ld+json',
]);

export function isRdfType(contentType: string | null | undefined): boolean {
  return RDF_TYPES.has(baseType(contentType));
}

function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : undefined;
}

/** Whether a name is one of the auxiliary Turtle documents that carry no extension of their own. */
function isAuxiliaryName(name: string): boolean {
  return name === '.acl' || name === '.meta' || name.endsWith('.acl') || name.endsWith('.meta');
}

/** The content type a plain file name implies, or `undefined` when it implies none. */
export function impliedType(name: string): string | undefined {
  if (isAuxiliaryName(name)) return 'text/turtle';
  const ext = extensionOf(name);
  return ext ? typeForExtension(ext) : undefined;
}

export function decodeSegment(segment: string): string {
  try {
    // `%2F` would create a path separator on disk; keep it encoded.
    return decodeURIComponent(segment.replace(/%2F/gi, '%252F'));
  } catch {
    return segment;
  }
}

export function encodeSegment(name: string): string {
  return encodeURIComponent(name)
    .replace(/%25(2F)/gi, '%$1')
    // Characters that are safe in a path segment stay readable.
    .replace(/%24/g, '$')
    .replace(/%2C/g, ',')
    .replace(/%3A/g, ':')
    .replace(/%40/g, '@')
    .replace(/%2B/g, '+')
    .replace(/%3D/g, '=')
    .replace(/%26/g, '&')
    .replace(/%3B/g, ';');
}

export interface FileLocation {
  /** Directory segments, decoded. */
  dirs: string[];
  /** The file name, or `undefined` for a container. */
  file?: string;
}

/**
 * Where a resource lives on disk. `path` is the pod path relative to the pod root without a
 * leading slash (`profile/card`, `notes/`); containers end in `/`.
 */
export function fileForResource(path: string, contentType?: string): FileLocation {
  const segments = path.split('/');
  const isContainer = path === '' || path.endsWith('/');
  if (isContainer) segments.pop();
  const decoded = segments.filter((s) => s !== '').map(decodeSegment);
  if (isContainer) return { dirs: decoded };
  const name = decoded.pop()!;
  const type = baseType(contentType);
  const implied = impliedType(name);
  if (implied === type || (implied === undefined && type === DEFAULT_TYPE)) {
    return { dirs: decoded, file: name };
  }
  const ext = extensionForType(type) ?? 'bin';
  return { dirs: decoded, file: `${name}$.${ext}` };
}

export interface ResourceForFile {
  /** Pod path relative to the root, percent-encoded. */
  path: string;
  contentType: string;
}

/** The pod resource a file on disk stands for. `dirs` and `name` are decoded disk names. */
export function resourceForFile(dirs: string[], name: string): ResourceForFile {
  let resourceName = name;
  let contentType: string;
  const dollar = name.lastIndexOf('$.');
  if (dollar >= 0 && dollar === name.length - 2 - (extensionOf(name)?.length ?? 0)) {
    resourceName = name.slice(0, dollar);
    contentType = typeForExtension(name.slice(dollar + 2)) ?? DEFAULT_TYPE;
  } else {
    contentType = impliedType(name) ?? DEFAULT_TYPE;
  }
  const path = [...dirs, resourceName].map(encodeSegment).join('/');
  return { path, contentType };
}

export function containerPath(dirs: string[]): string {
  return dirs.length === 0 ? '' : dirs.map(encodeSegment).join('/') + '/';
}

export function isInternalName(name: string): boolean {
  return name.startsWith(INTERNAL_PREFIX);
}

/** Resolve a pod path against a base URL that ends in `/`. */
export function urlFor(base: string, path: string): string {
  return base + path.replace(/^\/+/, '');
}

/** The pod path of `url` below `base`, or `undefined` when it is outside. */
/** Whether a path has `.` or `..` segments, written in any way that some server might resolve. */
export function hasDotSegments(path: string): boolean {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding: judged as written.
  }
  return `${path}/${decoded}`.split(/[/\\]/).some((s) => /^(\.|%2e){1,2}$/i.test(s));
}

export function pathFor(base: string, url: string): string | undefined {
  const clean = url.split('#')[0];
  return clean.startsWith(base) ? clean.slice(base.length) : undefined;
}

export function parentPath(path: string): string | undefined {
  if (path === '') return undefined;
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf('/');
  return slash < 0 ? '' : trimmed.slice(0, slash + 1);
}

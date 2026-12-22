// Solid CRDTs (Noel De Martin, https://noeldemartin.github.io/solid-crdts/): operations, metadata
// and tombstones stored inside the document they describe, and the normative state resolution.
//
// Both vocabularies are read; new nodes are written in the namespace the document already uses,
// or in https://vocab.noeldemartin.com/crdt/ (the one soukai, Umai and Focus use today).

import { DataFactory, type Quad, type Term } from 'n3';
import { canonicalNQuads } from '../canonical.ts';
import { NS, termKey } from '../rdf.ts';
import { md5 } from './md5.ts';

const { namedNode, literal, quad } = DataFactory;

export const CRDT_NS = {
  soukai: 'https://vocab.noeldemartin.com/crdt/',
  w3c: 'http://www.w3.org/ns/solid/crdt#',
};
export const DEFAULT_CRDT_NS = CRDT_NS.soukai;

const RDF_TYPE = NS.rdf + 'type';
const XSD_DATETIME = NS.xsd + 'dateTime';

export type OpKind = 'Set' | 'Unset' | 'Add' | 'Remove' | 'Delete' | 'Restore';
const OP_CLASS: Record<OpKind, string> = {
  Set: 'SetPropertyOperation',
  Unset: 'UnsetPropertyOperation',
  Add: 'AddPropertyOperation',
  Remove: 'RemovePropertyOperation',
  Delete: 'DeleteOperation',
  Restore: 'RestoreOperation',
};
const CLASS_OP = Object.fromEntries(Object.entries(OP_CLASS).map(([k, v]) => [v, k as OpKind]));
const CRDT_CLASSES = new Set([...Object.values(OP_CLASS), 'Metadata', 'Tombstone', 'Operation', 'PropertyOperation', 'PropertyValueOperation']);

export interface Operation {
  iri: string;
  kind: OpKind;
  resource: string;
  /** ISO 8601 UTC with milliseconds. */
  date: string;
  property?: string;
  values: Term[];
}

export interface Metadata {
  iri: string;
  resource: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface Tombstone {
  iri: string;
  resource: string;
  deletedAt: string;
}

export interface CrdtDocument {
  ns: string;
  /** Every quad that is not part of a CRDT node. */
  data: Quad[];
  ops: Map<string, Operation>;
  metadata: Map<string, Metadata>;
  tombstones: Map<string, Tombstone>;
}

export function isoDate(value: string | number | Date): string {
  return new Date(value).toISOString();
}

function localName(iri: string): [string, string] | undefined {
  for (const ns of Object.values(CRDT_NS)) if (iri.startsWith(ns)) return [ns, iri.slice(ns.length)];
  return undefined;
}

/** Split a document into its data and its CRDT nodes. */
export function readCrdt(quads: Quad[]): CrdtDocument {
  const nodes = new Map<string, Quad[]>();
  let ns: string | undefined;
  const crdtSubjects = new Set<string>();
  for (const q of quads) {
    if (q.predicate.value === RDF_TYPE) {
      const ln = localName(q.object.value);
      if (ln && CRDT_CLASSES.has(ln[1])) {
        crdtSubjects.add(q.subject.value);
        ns ??= ln[0];
      }
    }
  }
  const data: Quad[] = [];
  for (const q of quads) {
    if (q.subject.termType === 'NamedNode' && crdtSubjects.has(q.subject.value)) {
      const list = nodes.get(q.subject.value) ?? [];
      list.push(q);
      nodes.set(q.subject.value, list);
    } else data.push(q);
  }
  const doc: CrdtDocument = { ns: ns ?? DEFAULT_CRDT_NS, data, ops: new Map(), metadata: new Map(), tombstones: new Map() };
  for (const [iri, qs] of nodes) {
    const get = (ln: string) => qs.filter((q) => localName(q.predicate.value)?.[1] === ln).map((q) => q.object);
    const types = qs.filter((q) => q.predicate.value === RDF_TYPE).map((q) => localName(q.object.value)?.[1]).filter(Boolean) as string[];
    const resource = get('resource')[0]?.value;
    if (!resource) continue;
    if (types.includes('Metadata')) {
      const createdAt = get('createdAt')[0]?.value;
      const updatedAt = get('updatedAt')[0]?.value ?? createdAt;
      if (!createdAt) continue;
      const deletedAt = get('deletedAt')[0]?.value;
      doc.metadata.set(resource, { iri, resource, createdAt: isoDate(createdAt), updatedAt: isoDate(updatedAt!), ...(deletedAt ? { deletedAt: isoDate(deletedAt) } : {}) });
    } else if (types.includes('Tombstone')) {
      const deletedAt = get('deletedAt')[0]?.value;
      if (deletedAt) doc.tombstones.set(resource, { iri, resource, deletedAt: isoDate(deletedAt) });
    } else {
      const kind = types.map((t) => CLASS_OP[t]).find(Boolean);
      const date = get('date')[0]?.value;
      if (!kind || !date) continue;
      doc.ops.set(iri, { iri, kind, resource, date: isoDate(date), property: get('property')[0]?.value, values: get('value') });
    }
  }
  return doc;
}

/** Code-point order (not UTF-16 code-unit order), as the spec requires for tie-breaks. */
export function compareCodePoints(a: string, b: string): number {
  const ai = a[Symbol.iterator](), bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next(), y = bi.next();
    if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0)!, cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx - cy;
  }
}

export function sortOps(ops: Iterable<Operation>): Operation[] {
  return [...ops].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : compareCodePoints(a.iri, b.iri)));
}

export interface ResolvedResource {
  properties: Map<string, Map<string, Term>>;
  deletedAt?: string;
  updatedAt?: string;
}

/** The spec's state resolution for one resource: replay its operations in order. */
export function resolve(ops: Iterable<Operation>): ResolvedResource {
  const properties = new Map<string, Map<string, Term>>();
  let deletedAt: string | undefined;
  let updatedAt: string | undefined;
  for (const op of sortOps(ops)) {
    updatedAt = op.date;
    if (op.kind === 'Delete') deletedAt = op.date;
    else if (op.kind === 'Restore') deletedAt = undefined;
    else if (op.property) {
      const values = new Map(op.values.map((v) => [termKey(v), v] as const));
      const current = properties.get(op.property) ?? new Map<string, Term>();
      if (op.kind === 'Set') properties.set(op.property, values);
      else if (op.kind === 'Unset') properties.set(op.property, new Map());
      else if (op.kind === 'Add') {
        for (const [k, v] of values) current.set(k, v);
        properties.set(op.property, current);
      } else if (op.kind === 'Remove') {
        for (const k of values.keys()) current.delete(k);
        properties.set(op.property, current);
      }
    }
  }
  return { properties, deletedAt, updatedAt };
}

/** The IRI prefix operations of `resource` get: `<R>-operation` or `<doc>#operation`. */
function opPrefix(resource: string, docUrl: string) {
  return resource.includes('#') ? `${resource}-operation` : `${docUrl}#operation`;
}

export function metadataIri(resource: string, docUrl: string) {
  return resource.includes('#') ? `${resource}-metadata` : `${docUrl}#metadata`;
}

export function tombstoneIri(resource: string, docUrl: string) {
  return resource.includes('#') ? `${resource}-tombstone` : `${docUrl}#tombstone`;
}

function opStatements(subject: string, op: Omit<Operation, 'iri'>, ns: string): Quad[] {
  const s = namedNode(subject);
  const out = [
    quad(s, namedNode(RDF_TYPE), namedNode(ns + OP_CLASS[op.kind])),
    quad(s, namedNode(ns + 'resource'), namedNode(op.resource)),
    quad(s, namedNode(ns + 'date'), literal(op.date, namedNode(XSD_DATETIME))),
  ];
  if (op.property) out.push(quad(s, namedNode(ns + 'property'), namedNode(op.property)));
  for (const v of op.values) out.push(quad(s, namedNode(ns + 'value'), v as Quad['object']));
  return out;
}

/**
 * The content-addressed IRI of an operation: MD5 of the RDFC-1.0 canonical N-Quads of its
 * defining statements, with the digest-less IRI as subject. Identical operations created on
 * different devices therefore get identical IRIs.
 */
export async function operationIri(op: Omit<Operation, 'iri'>, docUrl: string, ns: string): Promise<string> {
  const prefix = opPrefix(op.resource, docUrl);
  const canonical = await canonicalNQuads(opStatements(prefix, op, ns));
  return `${prefix}-${md5(canonical)}`;
}

export async function makeOperation(op: Omit<Operation, 'iri'>, docUrl: string, ns: string): Promise<Operation> {
  return { ...op, date: isoDate(op.date), iri: await operationIri({ ...op, date: isoDate(op.date) }, docUrl, ns) };
}

/** Serialize CRDT nodes back to quads. */
export function crdtQuads(doc: Pick<CrdtDocument, 'ns' | 'ops' | 'metadata' | 'tombstones'>): Quad[] {
  const { ns } = doc;
  const out: Quad[] = [];
  const dt = (v: string) => literal(v, namedNode(XSD_DATETIME));
  for (const m of doc.metadata.values()) {
    const s = namedNode(m.iri);
    out.push(
      quad(s, namedNode(RDF_TYPE), namedNode(ns + 'Metadata')),
      quad(s, namedNode(ns + 'resource'), namedNode(m.resource)),
      quad(s, namedNode(ns + 'createdAt'), dt(m.createdAt)),
      quad(s, namedNode(ns + 'updatedAt'), dt(m.updatedAt)),
    );
    if (m.deletedAt) out.push(quad(s, namedNode(ns + 'deletedAt'), dt(m.deletedAt)));
  }
  for (const op of doc.ops.values()) out.push(...opStatements(op.iri, op, ns));
  for (const t of doc.tombstones.values()) {
    const s = namedNode(t.iri);
    out.push(
      quad(s, namedNode(RDF_TYPE), namedNode(ns + 'Tombstone')),
      quad(s, namedNode(ns + 'resource'), namedNode(t.resource)),
      quad(s, namedNode(ns + 'deletedAt'), dt(t.deletedAt)),
    );
  }
  return out;
}

export function isCrdtTerm(iri: string): boolean {
  return localName(iri) !== undefined;
}

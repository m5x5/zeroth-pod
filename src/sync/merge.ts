// Merge two diverged copies of one RDF document with Solid CRDT operations.
//
// Tracked resources are the named subjects inside the document (`<doc>` and `<doc#…>`). Edits made
// by apps that know nothing about CRDTs are "backfilled" per the spec: the difference between the
// operations' resolved state and the actual triples becomes a SetPropertyOperation (or Unset)
// dated at the copy's Last-Modified time. Then the operations of both copies are unioned and
// replayed, which is last-writer-wins per (resource, property) with deterministic tie-breaks.
//
// Extension beyond the spec (documented in the README): when the last synced version (the "base")
// is known, inception operations are dated at the base sync time and carry the base values, so a
// property changed on only one side since the last sync always keeps that change. Triples the spec
// does not track (rdf:type, subjects outside the document, blank-node structures) are merged
// three-way against the base: additions and removals from either side are kept.

import { DataFactory, type Quad, type Term } from 'n3';
import { canonicalNQuads } from '../canonical.ts';
import { NS, quadKey, termKey } from '../rdf.ts';
import {
  crdtQuads,
  isoDate,
  makeOperation,
  metadataIri,
  readCrdt,
  resolve,
  sortOps,
  type CrdtDocument,
  type Metadata,
  type Operation,
} from './crdt.ts';

const { quad } = DataFactory;
const RDF_TYPE = NS.rdf + 'type';

export interface Copy {
  quads: Quad[];
  /** When this copy last changed (HTTP Last-Modified), ISO. */
  modified: string;
}

export interface MergeInput {
  /** The document URL, in the frame all quads are expressed in. */
  docUrl: string;
  a: Copy;
  b: Copy;
  /** The document as it was after the last successful sync, when known. */
  base?: { quads: Quad[]; syncedAt: string };
}

export interface MergeResult {
  quads: Quad[];
  /** Operations created by backfill, per side (for reporting). */
  backfilled: { a: number; b: number };
}

function isTrackedSubject(term: Term, docUrl: string) {
  return term.termType === 'NamedNode' && (term.value === docUrl || term.value.startsWith(docUrl + '#'));
}

function involvesBlank(q: Quad) {
  return q.subject.termType === 'BlankNode' || q.object.termType === 'BlankNode';
}

function isTrackedQuad(q: Quad, docUrl: string) {
  return isTrackedSubject(q.subject, docUrl) && q.predicate.value !== RDF_TYPE && q.object.termType !== 'BlankNode';
}

/** Values per (resource, property) of tracked quads. */
function trackedValues(quads: Quad[], docUrl: string) {
  const out = new Map<string, Map<string, Map<string, Term>>>();
  for (const q of quads) {
    if (!isTrackedQuad(q, docUrl)) continue;
    const r = out.get(q.subject.value) ?? new Map<string, Map<string, Term>>();
    const p = r.get(q.predicate.value) ?? new Map<string, Term>();
    p.set(termKey(q.object), q.object);
    r.set(q.predicate.value, p);
    out.set(q.subject.value, r);
  }
  return out;
}

function sameValues(a: Map<string, Term> | undefined, b: Map<string, Term> | undefined) {
  const x = a ?? new Map(), y = b ?? new Map();
  if (x.size !== y.size) return false;
  for (const k of x.keys()) if (!y.has(k)) return false;
  return true;
}

function later(date: string, after: string | undefined) {
  if (!after) return date;
  if (date > after) return date;
  return isoDate(new Date(after).getTime() + 1);
}

/**
 * Bring one copy's operations in line with its actual triples (the spec's backfill), returning
 * the operations it had to create.
 */
async function backfill(
  doc: CrdtDocument,
  copy: Copy,
  docUrl: string,
  ns: string,
  base: MergeInput['base'],
  baseValues: ReturnType<typeof trackedValues>,
  resources: Set<string>,
): Promise<number> {
  const actual = trackedValues(doc.data, docUrl);
  let created = 0;
  const add = async (op: Omit<Operation, 'iri'>) => {
    const full = await makeOperation(op, docUrl, ns);
    if (!doc.ops.has(full.iri)) {
      doc.ops.set(full.iri, full);
      created++;
    }
  };
  for (const resource of resources) {
    if (doc.tombstones.has(resource)) continue;
    const ownOps = [...doc.ops.values()].filter((o) => o.resource === resource);
    const values = actual.get(resource) ?? new Map();
    const fromBase = baseValues.get(resource) ?? new Map();
    if (!values.size && !ownOps.length && !fromBase.size) continue;
    let meta = doc.metadata.get(resource);
    if (!meta) {
      const createdAt = base?.syncedAt ?? copy.modified;
      meta = { iri: metadataIri(resource, docUrl), resource, createdAt, updatedAt: createdAt };
      doc.metadata.set(resource, meta);
    }
    const properties = new Set([...values.keys(), ...fromBase.keys(), ...ownOps.map((o) => o.property).filter(Boolean)] as string[]);
    for (const property of properties) {
      const propertyOps = ownOps.filter((o) => o.property === property);
      if (!propertyOps.length) {
        // Inception: the base values at the base time when known, else the actual values at createdAt.
        const inception = base ? fromBase.get(property) : values.get(property);
        if (inception?.size) {
          await add({ kind: 'Set', resource, date: base ? base.syncedAt : meta.createdAt, property, values: [...inception.values()] });
        }
      }
      const resolved = resolve([...doc.ops.values()].filter((o) => o.resource === resource && o.property === property)).properties.get(property);
      const now = values.get(property);
      if (!sameValues(resolved, now)) {
        const latest = sortOps([...doc.ops.values()].filter((o) => o.resource === resource)).at(-1)?.date;
        const date = later(copy.modified, latest);
        if (now?.size) await add({ kind: 'Set', resource, date, property, values: [...now.values()] });
        else await add({ kind: 'Unset', resource, date, property, values: [] });
      }
    }
  }
  return created;
}

/** Three-way merge of quad sets; without a base, the union. */
function threeWay(a: Quad[], b: Quad[], base?: Quad[]): Quad[] {
  const keys = (qs: Quad[]) => new Map(qs.map((q) => [quadKey(q), q] as const));
  const A = keys(a), B = keys(b), O = base ? keys(base) : undefined;
  const out = new Map<string, Quad>();
  for (const [k, q] of A) if (B.has(k) || !O || !O.has(k)) out.set(k, q);
  for (const [k, q] of B) if (A.has(k) || !O || !O.has(k)) out.set(k, q);
  return [...out.values()];
}

export async function mergeDocument(input: MergeInput): Promise<MergeResult> {
  const { docUrl, base } = input;
  const A = readCrdt(input.a.quads);
  const B = readCrdt(input.b.quads);
  const ns = A.metadata.size || A.ops.size ? A.ns : B.ns;
  const baseData = base ? readCrdt(base.quads).data : undefined;
  const baseValues = baseData ? trackedValues(baseData, docUrl) : new Map();

  const resources = new Set<string>();
  for (const doc of [A, B]) {
    for (const q of doc.data) if (isTrackedSubject(q.subject, docUrl)) resources.add(q.subject.value);
    for (const op of doc.ops.values()) resources.add(op.resource);
    for (const m of doc.metadata.keys()) resources.add(m);
  }
  for (const r of baseValues.keys()) resources.add(r);

  const backfilled = {
    a: await backfill(A, input.a, docUrl, ns, base, baseValues, resources),
    b: await backfill(B, input.b, docUrl, ns, base, baseValues, resources),
  };

  // Union of operations, metadata and tombstones.
  const ops = new Map<string, Operation>([...A.ops, ...B.ops]);
  const tombstones = new Map(A.tombstones);
  for (const [r, t] of B.tombstones) {
    const existing = tombstones.get(r);
    if (!existing || t.deletedAt > existing.deletedAt) tombstones.set(r, t);
  }
  const metadata = new Map<string, Metadata>();
  for (const r of resources) {
    const ma = A.metadata.get(r), mb = B.metadata.get(r);
    const m = ma ?? mb;
    if (!m || tombstones.has(r)) continue;
    const createdAt = [ma?.createdAt, mb?.createdAt].filter(Boolean).sort()[0]!;
    const resolved = resolve([...ops.values()].filter((o) => o.resource === r));
    const updatedAt = resolved.updatedAt && resolved.updatedAt > createdAt ? resolved.updatedAt : createdAt;
    metadata.set(r, { iri: m.iri, resource: r, createdAt, updatedAt, ...(resolved.deletedAt ? { deletedAt: resolved.deletedAt } : {}) });
  }
  for (const [iri, op] of ops) if (tombstones.has(op.resource)) ops.delete(iri);

  // Tracked triples from the resolved state.
  const tracked: Quad[] = [];
  const managed = new Set<string>(); // "resource property" pairs decided by operations
  for (const r of resources) {
    if (tombstones.has(r)) continue;
    const resolved = resolve([...ops.values()].filter((o) => o.resource === r));
    for (const [p, values] of resolved.properties) {
      managed.add(`${r} ${p}`);
      for (const v of values.values()) {
        tracked.push(quad(DataFactory.namedNode(r), DataFactory.namedNode(p), v as Quad['object']));
      }
    }
  }

  // Everything else: three-way against the base, blank-node structures as a unit.
  const untracked = (doc: CrdtDocument) =>
    doc.data.filter((q) => !involvesBlank(q) && !(isTrackedQuad(q, docUrl) && managed.has(`${q.subject.value} ${q.predicate.value}`)) && !(isTrackedSubject(q.subject, docUrl) && tombstones.has(q.subject.value)));
  const plain = threeWay(untracked(A), untracked(B), baseData && baseData.filter((q) => !involvesBlank(q)));

  const blankA = A.data.filter(involvesBlank), blankB = B.data.filter(involvesBlank);
  let blank = blankA;
  const [ca, cb] = await Promise.all([canonicalNQuads(blankA), canonicalNQuads(blankB)]);
  if (ca !== cb) {
    const cbase = baseData ? await canonicalNQuads(baseData.filter(involvesBlank)) : undefined;
    if (cbase !== undefined && ca === cbase) blank = blankB;
    else if (cbase !== undefined && cb === cbase) blank = blankA;
    else blank = input.b.modified > input.a.modified ? blankB : blankA;
  }

  const quads = [...plain, ...tracked, ...blank, ...crdtQuads({ ns, ops, metadata, tombstones })];
  return { quads: dedupe(quads), backfilled };
}

function dedupe(quads: Quad[]): Quad[] {
  const seen = new Map<string, Quad>();
  for (const q of quads) seen.set(quadKey(q) + (q.subject.termType === 'BlankNode' ? '' : ''), q);
  // Blank-node quads keep their own labels; keep them all (labels are per-document).
  return [...seen.values()];
}

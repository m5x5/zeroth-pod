// Statements that say where a person logs in and where their pod is. They describe one pod, so a
// sync never carries them to the other: otherwise a login could end up at the wrong server.

import type { Quad } from 'n3';
import { NS } from '../rdf.ts';
import { readCrdt } from './crdt.ts';

const PER_POD = new Set([NS.solid + 'oidcIssuer', NS.pim + 'storage']);

export const ownIdentity = (quads: Quad[]) => quads.filter((q) => PER_POD.has(q.predicate.value));

/** The document without those statements, and without operations about them in its history. */
export function withoutIdentity(quads: Quad[]): Quad[] {
  const ops = new Set([...readCrdt(quads).ops.values()].filter((o) => o.property && PER_POD.has(o.property)).map((o) => o.iri));
  return quads.filter((q) => !PER_POD.has(q.predicate.value) && !ops.has(q.subject.value));
}

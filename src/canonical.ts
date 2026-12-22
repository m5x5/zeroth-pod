// Canonical forms for comparing documents: RDFC-1.0 N-Quads for RDF, SHA-256 for bytes.

import { Writer, type Quad } from 'n3';
import * as canonizeLib from 'rdf-canonize';

const canonize = ((canonizeLib as unknown as { default?: typeof canonizeLib }).default ?? canonizeLib).canonize;

export function toNQuads(quads: Quad[]): string {
  const writer = new Writer({ format: 'application/n-quads' });
  writer.addQuads(quads);
  let out = '';
  writer.end((error, result) => {
    if (error) throw error;
    out = result ?? "";
  });
  return out;
}

/** RDF Dataset Canonicalization (RDFC-1.0) of `quads`, as sorted N-Quads. */
export async function canonicalNQuads(quads: Quad[]): Promise<string> {
  if (quads.length === 0) return '';
  return canonize(toNQuads(quads), { algorithm: 'RDFC-1.0', inputFormat: 'application/n-quads' } as never);
}

export async function sha256(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

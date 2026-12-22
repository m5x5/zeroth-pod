import { describe, expect, it } from 'vitest';
import { DataFactory } from 'n3';
import { md5 } from '../src/sync/md5.ts';
import { CRDT_NS, compareCodePoints, operationIri, readCrdt, resolve, makeOperation } from '../src/sync/crdt.ts';
import { parse } from '../src/rdf.ts';

const { literal, namedNode } = DataFactory;

describe('md5', () => {
  it('matches RFC 1321 test vectors', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('message digest')).toBe('f96b697d7cb7938d525a2f31aaf161d0');
    expect(md5('12345678901234567890123456789012345678901234567890123456789012345678901234567890')).toBe('57edf4a22be3c955ac49da2e2107b67a');
  });
});

describe('Solid CRDT operations', () => {
  it('derives the operation IRI of the spec example', async () => {
    const iri = await operationIri(
      {
        kind: 'Set',
        resource: 'https://example.org/recipes/ramen#it',
        date: '2026-11-27T12:00:00.000Z',
        property: 'https://schema.org/recipeIngredient',
        values: [literal('Hot Water'), literal('Instant Ramen Cup')],
      },
      'https://example.org/recipes/ramen',
      CRDT_NS.w3c,
    );
    expect(iri).toBe('https://example.org/recipes/ramen#it-operation-ef09d2579d26149f275b04f2de98ee35');
  });

  it('orders ties by code point', () => {
    expect(compareCodePoints('\u{1F600}', '\uFFFF')).toBeGreaterThan(0); // UTF-16 order would say < 0
    expect(compareCodePoints('a', 'b')).toBeLessThan(0);
    expect(compareCodePoints('ab', 'a')).toBeGreaterThan(0);
  });

  it('replays Set/Unset/Add/Remove/Delete/Restore in date order', async () => {
    const r = 'https://ex/doc#it', p = 'https://schema.org/keywords', d = 'https://ex/doc';
    const ops = await Promise.all([
      makeOperation({ kind: 'Add', resource: r, date: '2026-01-03T00:00:00.000Z', property: p, values: [literal('c')] }, d, CRDT_NS.soukai),
      makeOperation({ kind: 'Set', resource: r, date: '2026-01-01T00:00:00.000Z', property: p, values: [literal('a'), literal('b')] }, d, CRDT_NS.soukai),
      makeOperation({ kind: 'Remove', resource: r, date: '2026-01-04T00:00:00.000Z', property: p, values: [literal('a')] }, d, CRDT_NS.soukai),
      makeOperation({ kind: 'Delete', resource: r, date: '2026-01-05T00:00:00.000Z', values: [] }, d, CRDT_NS.soukai),
    ]);
    let state = resolve(ops);
    expect([...state.properties.get(p)!.values()].map((v) => v.value).sort()).toEqual(['b', 'c']);
    expect(state.deletedAt).toBe('2026-01-05T00:00:00.000Z');
    ops.push(await makeOperation({ kind: 'Restore', resource: r, date: '2026-01-06T00:00:00.000Z', values: [] }, d, CRDT_NS.soukai));
    ops.push(await makeOperation({ kind: 'Unset', resource: r, date: '2026-01-02T00:00:00.000Z', property: p, values: [] }, d, CRDT_NS.soukai));
    state = resolve(ops);
    expect(state.deletedAt).toBeUndefined();
    // Unset on day 2 clears a,b; then +c, -a → {c}
    expect([...state.properties.get(p)!.values()].map((v) => v.value)).toEqual(['c']);
  });

  it('reads documents in either vocabulary', () => {
    for (const ns of Object.values(CRDT_NS)) {
      const doc = readCrdt(parse(`@prefix crdt: <${ns}>. @prefix xsd: <http://www.w3.org/2001/XMLSchema#>.
<#it> <http://ex/name> "Ramen".
<#it-metadata> a crdt:Metadata; crdt:resource <#it>; crdt:createdAt "2026-11-27T10:00:00Z"^^xsd:dateTime; crdt:updatedAt "2026-11-27T12:00:00.000Z"^^xsd:dateTime.
<#it-operation-1> a crdt:SetPropertyOperation; crdt:resource <#it>; crdt:date "2026-11-27T12:00:00.000Z"^^xsd:dateTime; crdt:property <http://ex/name>; crdt:value "Ramen".
<#it-tombstone> a crdt:Tombstone; crdt:resource <#gone>; crdt:deletedAt "2026-11-27T13:00:00.000Z"^^xsd:dateTime.`, 'https://ex/doc'));
      expect(doc.ns).toBe(ns);
      expect(doc.data.length).toBe(1);
      expect(doc.metadata.get('https://ex/doc#it')!.createdAt).toBe('2026-11-27T10:00:00.000Z');
      expect([...doc.ops.values()][0].values[0].value).toBe('Ramen');
      expect(doc.tombstones.has('https://ex/doc#gone')).toBe(true);
    }
    void namedNode;
  });
});

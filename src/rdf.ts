// Small RDF helpers over N3.js.

import { DataFactory, Parser, Writer, type Quad, type Term } from 'n3';
import { baseType } from './layout.ts';

export const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  ldp: 'http://www.w3.org/ns/ldp#',
  acl: 'http://www.w3.org/ns/auth/acl#',
  foaf: 'http://xmlns.com/foaf/0.1/',
  solid: 'http://www.w3.org/ns/solid/terms#',
  pim: 'http://www.w3.org/ns/pim/space#',
  dct: 'http://purl.org/dc/terms/',
  posix: 'http://www.w3.org/ns/posix/stat#',
  schema: 'https://schema.org/',
};

const PARSABLE: Record<string, string> = {
  'text/turtle': 'text/turtle',
  'text/n3': 'text/n3',
  'application/n-triples': 'application/n-triples',
  'application/n-quads': 'application/n-quads',
  'application/trig': 'application/trig',
};

export function canParse(contentType: string): boolean {
  return baseType(contentType) in PARSABLE;
}

export function parse(text: string, baseIRI: string, contentType = 'text/turtle'): Quad[] {
  const format = PARSABLE[baseType(contentType)];
  if (!format) throw new Error(`cannot parse ${contentType}`);
  return new Parser({ baseIRI, format }).parse(text);
}

export function serialize(quads: Quad[], prefixes: Record<string, string> = {}, baseIRI?: string): string {
  const used: Record<string, string> = {};
  const iris = quads.flatMap((q) => [q.subject, q.predicate, q.object, q.graph]).filter((t) => t.termType === 'NamedNode');
  for (const [p, ns] of Object.entries({ ...NS, ...prefixes })) {
    if (iris.some((t) => t.value.startsWith(ns))) used[p] = ns;
  }
  const writer = new Writer({ prefixes: used, baseIRI });
  writer.addQuads(quads);
  let out = '';
  writer.end((error, result) => {
    if (error) throw error;
    out = result ?? "";
  });
  return out;
}

export const { namedNode, literal, quad, blankNode, defaultGraph } = DataFactory;

export function termKey(term: Term): string {
  switch (term.termType) {
    case 'NamedNode':
      return `<${term.value}>`;
    case 'BlankNode':
      return `_:${term.value}`;
    case 'Literal': {
      const lit = term as Term & { language: string; datatype: { value: string } };
      return JSON.stringify(term.value) + (lit.language ? `@${lit.language}` : `^^<${lit.datatype.value}>`);
    }
    default:
      return term.value;
  }
}

export function quadKey(q: Quad): string {
  return `${termKey(q.subject)} ${termKey(q.predicate)} ${termKey(q.object)}`;
}

/** Container members from a container's Turtle representation. */
export function containedResources(text: string, containerUrl: string, contentType = 'text/turtle'): string[] {
  const quads = parse(text, containerUrl, contentType);
  return quads
    .filter((q) => q.predicate.value === NS.ldp + 'contains' && q.subject.value === containerUrl)
    .map((q) => q.object.value);
}

/** Agents that have acl:Control over `resource` (and its children) in an ACL document. */
export function controllers(aclText: string, aclUrl: string, resource: string): string[] {
  const quads = parse(aclText, aclUrl);
  const byAuth = new Map<string, Quad[]>();
  for (const q of quads) {
    const list = byAuth.get(q.subject.value) ?? [];
    list.push(q);
    byAuth.set(q.subject.value, list);
  }
  const out = new Set<string>();
  for (const qs of byAuth.values()) {
    const has = (p: string, o: string) => qs.some((q) => q.predicate.value === NS.acl + p && q.object.value === o);
    const covers = has('accessTo', resource) || has('default', resource);
    if (covers && has('mode', NS.acl + 'Control')) {
      for (const q of qs) if (q.predicate.value === NS.acl + 'agent') out.add(q.object.value);
    }
  }
  return [...out];
}

/** Rewrite every IRI that starts with a key of `map` to start with its value instead. */
export function rebaseTerm<T extends Term>(term: T, map: [string, string][]): T {
  if (term.termType !== 'NamedNode') {
    if (term.termType === 'Literal') {
      // Keep literals as they are, except for typed literals whose datatype is rebased.
      return term;
    }
    return term;
  }
  for (const [from, to] of map) {
    if (term.value === from || term.value.startsWith(from)) {
      return DataFactory.namedNode(to + term.value.slice(from.length)) as unknown as T;
    }
  }
  return term;
}

export function rebaseQuads(quads: Quad[], map: [string, string][]): Quad[] {
  // Longest prefixes first, so a nested mapping wins over its parent.
  const sorted = [...map].sort((a, b) => b[0].length - a[0].length);
  return quads.map((q) =>
    DataFactory.quad(
      rebaseTerm(q.subject, sorted),
      rebaseTerm(q.predicate, sorted),
      rebaseTerm(q.object, sorted),
      rebaseTerm(q.graph, sorted),
    ),
  );
}

export function mentionsAny(quads: Quad[], prefixes: string[]): boolean {
  return quads.some((q) =>
    [q.subject, q.predicate, q.object, q.graph].some(
      (t) => t.termType === 'NamedNode' && prefixes.some((p) => t.value.startsWith(p)),
    ),
  );
}

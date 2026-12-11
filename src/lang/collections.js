// L014-collections: Array, object and set terms: `[…]`, `{k: v}`, `{a, b}`, `set()`, any value as a key, their
// elements evaluated in term order (DESIGN.md "Leaves" and "Where OPA v1.23.0 decides").
//
// A set or an object term evaluates its elements in compare() order of the terms (scalars before refs, refs by
// path), so of equal elements the one that sorts first stands, and an object keeps the first key's spelling with
// the last value (`{1.0: "a", 1: "b"}` is `{1.0: "b"}`). A set may hold any value, composites included: the core's
// evaluation refuses a set holding an array, an object or a set, so this leaf takes the evaluation of set and
// object terms over (core/eval.js intercept) and leaves the array term to the core, whose source order is already
// right for an ordered collection. The parsers below replace the seed's stubs, so the parser core's collection
// fallback never runs; a `|` after a first element still hands over to the comprehension table.

import { evaluate, intercept } from '../core/eval.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { arrayOf, compare, compareStrings, objectOf, setOf } from '../core/value.js';

/** The rank of a term kind in term order: scalars first, then refs, then the rest. */
function termRank(term) {
  switch (term.kind) {
    case 'Scalar': return 0;
    case 'Ref': return 1;
    case 'Var': return 2;
    case 'Call': return 3;
    case 'ArrayTerm': return 4;
    case 'ObjectTerm': return 5;
    case 'SetTerm': return 6;
    default: return 7;
  }
}

/** compare() order of two terms: by kind rank, then scalars by value, refs by path, vars by name. */
function compareTerms(a, b) {
  const ra = termRank(a);
  const rb = termRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (a.kind === 'Scalar') return compare(a.value, b.value);
  if (a.kind === 'Var') return compareStrings(a.name, b.name);
  if (a.kind === 'Ref') {
    const head = compareTerms(a.head, b.head);
    if (head !== 0) return head;
    const pa = a.path;
    const pb = b.path;
    const len = Math.min(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
      const seg = compareTerms(pa[i], pb[i]);
      if (seg !== 0) return seg;
    }
    return pa.length - pb.length;
  }
  return 0;
}

/** `items` in term order, stable: the key of an item is the term it sorts by. */
function sortedBy(items, key) {
  return items
    .map((item, i) => [item, i])
    .sort((a, b) => compareTerms(key(a[0]), key(b[0])) || a[1] - b[1])
    .map(([item]) => item);
}

/** The [values, env] pairs of the terms in order, every combination, head first. */
function* evalSeq(terms, env) {
  if (terms.length === 0) {
    yield [[], env];
    return;
  }
  const [head, ...tail] = terms;
  for (const [value, e1] of evaluate(head, env)) {
    for (const [rest, e2] of evalSeq(tail, e1)) yield [[value, ...rest], e2];
  }
}

/** The [pairs, env] pairs of the entries in order, key then value of each, head first. */
function* evalPairs(entries, env) {
  if (entries.length === 0) {
    yield [[], env];
    return;
  }
  const [[keyTerm, valTerm], ...tail] = entries;
  for (const [key, e1] of evaluate(keyTerm, env)) {
    for (const [value, e2] of evaluate(valTerm, e1)) {
      for (const [rest, e3] of evalPairs(tail, e2)) yield [[[key, value], ...rest], e3];
    }
  }
}

/** An array term: its elements in source order, every combination. */
function* evalArrayTerm(term, env) {
  for (const [values, e] of evalSeq(term.items, env)) yield [arrayOf(values), e];
}

/** A set term: its elements in term order, any value an element, first of equals standing. */
function* evalSetTerm(term, env) {
  const ordered = sortedBy(term.items, (item) => item);
  for (const [values, e] of evalSeq(ordered, env)) yield [setOf(values), e];
}

/** An object term: its entries in term order of their keys, first spelling with last value. */
function* evalObjectTerm(term, env) {
  const ordered = sortedBy(term.entries, ([key]) => key);
  for (const [pairs, e] of evalPairs(ordered, env)) yield [objectOf(pairs), e];
}

// The node evaluators the design gives this leaf. The core answers collection terms itself, so these are taken
// over below by intercept; they are registered here so the table holds the leaf's own entries.
defineNode('ArrayTerm', evalArrayTerm);
defineNode('ObjectTerm', evalObjectTerm);
defineNode('SetTerm', evalSetTerm);

// Take the evaluation of set and object terms over: the core's refuses a set with a composite element.
intercept('node', 'SetTerm', (term, env, _next) => evalSetTerm(term, env));
intercept('node', 'ObjectTerm', (term, env, _next) => evalObjectTerm(term, env));

/** The comprehension under `kind`, or a parse error when its leaf has not landed. */
function comprehension(p, kind, first, tok) {
  const fn = syntaxOf('comprehension', kind);
  if (fn === undefined) p.fail('comprehensions are not supported here');
  return fn(p, first, tok);
}

/**
 * The elements after a first one, each introduced by a comma, up to `close`: a comma before `close` ends
 * the list. `readOne` parses one element. Written with explicit lookahead instead of the parser core's
 * accept-loop, so the shape is this leaf's own.
 */
function readTail(p, close, readOne) {
  const out = [];
  while (p.at(',')) {
    p.next();
    if (p.at(close)) {
      p.next();
      return out;
    }
    out.push(readOne());
  }
  p.expect(close);
  return out;
}

/** An array term: `[` already consumed, `p` at the first element or `]`. */
function parseArray(p, tok) {
  if (p.accept(']')) return { kind: 'ArrayTerm', text: p.text(tok), items: [] };
  const first = p.parseTerm(0);
  if (p.accept('|')) return comprehension(p, 'array', first, tok);
  const items = [first, ...readTail(p, ']', () => p.parseTerm(0))];
  return { kind: 'ArrayTerm', text: p.text(tok), items };
}

/** An object or set term: `{` already consumed, `p` at the first element or `}`. */
function parseBrace(p, tok) {
  if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries: [] };
  const first = p.parseTerm(0);
  if (p.accept(':')) {
    const firstValue = p.parseTerm(0);
    if (p.accept('|')) return comprehension(p, 'object', [first, firstValue], tok);
    const readEntry = () => {
      const key = p.parseTerm(0);
      p.expect(':');
      return [key, p.parseTerm(0)];
    };
    const entries = [[first, firstValue], ...readTail(p, '}', readEntry)];
    return { kind: 'ObjectTerm', text: p.text(tok), entries };
  }
  if (p.accept('|')) return comprehension(p, 'set', first, tok);
  const items = [first, ...readTail(p, '}', () => p.parseTerm(0))];
  return { kind: 'SetTerm', text: p.text(tok), items };
}

/** The empty set: `set` already consumed, `p` at `(`. */
function parseEmptySet(p, tok) {
  p.expect('(');
  p.expect(')');
  return { kind: 'SetTerm', text: p.text(tok), items: [] };
}

defineSyntax('term', '[', parseArray);
defineSyntax('term', '{', parseBrace);
defineSyntax('term', 'set()', parseEmptySet);

// L014-collections: array, object and set terms (DESIGN.md "Leaves" and "Where OPA v1.23.0 decides").
// Expected outcomes are OPA v1.23.0's. A set may hold any value, composites included; a set or an object term
// evaluates its elements in term order, so of equal elements the one that sorts first stands and an object
// keeps the first key's spelling with the last value.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const run = (query, extra = {}) => rego({ query, data: '{}', ...extra });
const mod = (body) => [`package test\n\n${body}\n`];

test('an array term holds its elements in source order', () => {
  assert.equal(run('x := [1, 2, 3]'), '[{"bindings":{"x":[1,2,3]},"expressions":[{"text":"x := [1, 2, 3]","value":true}]}]');
  assert.equal(run('x := []'), '[{"bindings":{"x":[]},"expressions":[{"text":"x := []","value":true}]}]');
  assert.equal(run('x := [1, [2, 3], {"a": 4}]'), '[{"bindings":{"x":[1,[2,3],{"a":4}]},"expressions":[{"text":"x := [1, [2, 3], {\\"a\\": 4}]","value":true}]}]');
  assert.equal(run('x := [1, 2,]'), '[{"bindings":{"x":[1,2]},"expressions":[{"text":"x := [1, 2,]","value":true}]}]');
});

test('an object term holds its entries, any value a key', () => {
  assert.equal(run('x := {"a": 1, "b": 2}'), '[{"bindings":{"x":{"a":1,"b":2}},"expressions":[{"text":"x := {\\"a\\": 1, \\"b\\": 2}","value":true}]}]');
  assert.equal(run('x := {}'), '[{"bindings":{"x":{}},"expressions":[{"text":"x := {}","value":true}]}]');
  assert.equal(run('x := {[1, 2]: "pair", true: "yes"}'), '[{"bindings":{"x":{"[1,2]":"pair","true":"yes"}},"expressions":[{"text":"x := {[1, 2]: \\"pair\\", true: \\"yes\\"}","value":true}]}]');
});

test('an object keeps the first key spelling with the last value', () => {
  assert.equal(
    run('x := {1.0: "a", 1: "b"}'),
    '[{"bindings":{"x":{"1.0":"b"}},"expressions":[{"text":"x := {1.0: \\"a\\", 1: \\"b\\"}","value":true}]}]',
  );
});

test('a set term holds its elements, composites included', () => {
  assert.equal(run('x := {1, 2, 3}'), '[{"bindings":{"x":[1,2,3]},"expressions":[{"text":"x := {1, 2, 3}","value":true}]}]');
  assert.equal(run('x := set()'), '[{"bindings":{"x":[]},"expressions":[{"text":"x := set()","value":true}]}]');
  assert.equal(
    run('x := {{1, 2}, {2, 3}}'),
    '[{"bindings":{"x":[[1,2],[2,3]]},"expressions":[{"text":"x := {{1, 2}, {2, 3}}","value":true}]}]',
  );
  assert.equal(
    run('x := {[1, 2], {"a": 1}}'),
    '[{"bindings":{"x":[[1,2],{"a":1}]},"expressions":[{"text":"x := {[1, 2], {\\"a\\": 1}}","value":true}]}]',
  );
  assert.equal(
    run('x := {set()}'),
    '[{"bindings":{"x":[[]]},"expressions":[{"text":"x := {set()}","value":true}]}]',
  );
});

test('a set keeps the first of equal elements', () => {
  assert.equal(run('x := {1, 1.0, 2}'), '[{"bindings":{"x":[1,2]},"expressions":[{"text":"x := {1, 1.0, 2}","value":true}]}]');
  assert.equal(run('x := {1.0, 1}'), '[{"bindings":{"x":[1.0]},"expressions":[{"text":"x := {1.0, 1}","value":true}]}]');
});

test('a scalar sorts before a ref, so it stands of equal elements', () => {
  const modules = mod('one := 1.0\n');
  assert.equal(
    run('x := {input.v, 1}', { modules, input: '{"v": 1.0}' }),
    '[{"bindings":{"x":[1]},"expressions":[{"text":"x := {input.v, 1}","value":true}]}]',
  );
  assert.equal(
    run('data.test.one', { modules }),
    '[{"expressions":[{"text":"data.test.one","value":1.0}]}]',
  );
});

test('a complete rule may hold a collection value', () => {
  assert.equal(
    run('data.test.p = x', { modules: mod('p := [1, 2, 3, 4]\n') }),
    '[{"bindings":{"x":[1,2,3,4]},"expressions":[{"text":"data.test.p = x","value":true}]}]',
  );
  assert.equal(
    run('data.test.p = x', { modules: mod('p := {{"a": 1}, {"b": 2}}\n') }),
    '[{"bindings":{"x":[{"a":1},{"b":2}]},"expressions":[{"text":"data.test.p = x","value":true}]}]',
  );
});

test('a set with composite elements is a member of another set', () => {
  const modules = mod('s := {[1, 2], [1, 3], {"foo": "bar"}}\n');
  assert.equal(
    run('data.test.s[[1, 2]]', { modules }),
    '[{"expressions":[{"text":"data.test.s[[1, 2]]","value":[1,2]}]}]',
  );
  assert.equal(
    run('data.test.s[{"foo": "bar"}]', { modules }),
    '[{"expressions":[{"text":"data.test.s[{\\"foo\\": \\"bar\\"}]","value":{"foo":"bar"}}]}]',
  );
});

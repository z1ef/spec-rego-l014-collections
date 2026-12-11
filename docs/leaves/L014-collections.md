# L014-collections — array, object and set terms

`[…]` (array), `{k: v}` (object), `{a, b}` (set) and `set()` (the empty set), any value as a key.

## What it does

- Parses the three collection forms into `ArrayTerm`, `ObjectTerm` and `SetTerm` nodes. A `|` after the first element still hands over to the comprehension table, so array, set and object comprehensions keep working once their leaves land.
- Evaluates a set or an object term in term order — `compare()` order of the terms, scalars before refs, refs by path — so of equal elements the one that sorts first stands, and an object keeps the first key's spelling with the last value (`{1.0: "a", 1: "b"}` is `{1.0: "b"}`). An array term keeps source order.
- A set may hold any value, composites included (`{{1, 2}, {2, 3}}`, `{[1, 2], {"a": 1}}`, `{set()}`).

## How it is wired

The core already parses collections as a fallback and evaluates them itself, but its evaluation refuses a set holding an array, an object or a set. This leaf replaces the seed's stubs with real `term` parsers (`[`, `{`, `set()`), registers the three node evaluators, and takes the evaluation of set and object terms over through the core's `intercept` so the refusal never runs. The array term is left to the core, whose source order is already right for an ordered collection. No other file is touched.

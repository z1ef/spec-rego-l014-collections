# spec-rego: the design

spec-rego is Rego, the policy language of the Open Policy Agent, evaluated again in plain JavaScript: ES modules for
node 22, no dependencies, no I/O. Its behaviour is OPA v1.23.0's, exactly: every hidden case is checked against the
official `openpolicyagent/opa:1.23.0-static` image, pinned by digest. "Checked" is the word: a passing suite is
evidence, never a proof.

The work is cut into
<!-- counts:begin -->96 leaves and 6 claim groups (wave 1: 15, wave 2: 23, wave 3: 31, wave 4: 27)<!-- counts:end -->,
in design/dag.json. Each leaf is one piece of the language, one compile check or one family of builtins, with its own
files, a weight, a layer, and the leaves it builds on. The seed already holds every leaf's file as a stub that is
wired in and reachable from `src/index.js`, so a pull request for a leaf replaces that leaf's own files and touches no
other leaf's. This document is the contract those files are written to.

- [The public API](#the-public-api)
- [Values](#values)
- [Errors](#errors)
- [The pipeline](#the-pipeline)
- [Tokens](#tokens)
- [The parser](#the-parser)
- [The AST](#the-ast)
- [Compile stages](#compile-stages)
- [Rules and documents](#rules-and-documents)
- [Evaluation](#evaluation)
- [Builtins](#builtins)
- [The catalogue](#the-catalogue)
- [The registry](#the-registry)
- [Layers and imports](#layers-and-imports)
- [Leaves](#leaves)
- [What a case compares](#what-a-case-compares)
- [What a pull request must meet](#what-a-pull-request-must-meet)
- [Out of scope, and where this design parts from OPA](#out-of-scope-and-where-this-design-parts-from-opa)

## The public API

`src/index.js` exports `rego({modules, data, input, query, strict})` and `RegoError`. The call answers what this
command answers, with each module in its own file, the data in `data.json` and the input in `input.json`:

```
opa eval --format json [--strict-builtin-errors] -d module-0.rego -d module-1.rego ... -d data.json -i input.json '<query>'
```

| field | is | when absent |
|---|---|---|
| `modules` | an array of Rego v1 source texts, in the order given | no modules |
| `data` | the JSON text of the base document, an object | `{}` |
| `input` | the JSON text of the input document, any value | no input: `input` is undefined in every rule and the query |
| `query` | the Rego query text | (required) |
| `strict` | `true` evaluates as `--strict-builtin-errors` does (see [Errors](#errors)) | `false` |

- It returns a **string**: the canonical JSON text of the result set, defined in
  [What a case compares](#what-a-case-compares). An undefined query (OPA prints `{}`) is `[]`.
- OPA's compile and evaluation errors throw a `RegoError` (`err.name === 'RegoError'`) carrying OPA's code and OPA's
  message, letter for letter, and no location.
- Anything else thrown is a bug. The runner records it as an internal error, which never matches OPA.

`data` and `input` are texts, not JavaScript values, so a number keeps its exact text (`1.0`, an integer of 30
digits) as OPA reads it. `rego` keeps no state from one call to the next that changes an answer.

## Values

Rego values are these JavaScript values, and nothing else (`src/core/value.js`, `src/core/number.js`):

| Rego | JavaScript |
|---|---|
| null, true, false | `null`, `true`, `false` |
| number | a `RegoNumber`: `text` is its decimal text, exactly as written or computed. There is no double |
| string | a well-formed JS string. Length, indices and slices count **code points**, as Go counts runes, never UTF-16 units |
| array | a frozen JS array |
| object | a `RegoObject`: any value as a key |
| set | a `RegoSet` |

- **Equality is by value.** `1`, `1.0` and `1e0` are one number, one object key and one set element. `keyOf(v)` is
  the canonical key that equal values, and only they, share; `equal(a, b)` is `keyOf(a) === keyOf(b)`.
- **The order is OPA's** (`ast.Compare`): `compare(a, b)` orders by type first, null < boolean < number < string <
  array < object < set, then within the type: false before true, numbers by exact value, strings by code point (Go
  compares bytes of UTF-8), arrays element by element and then by length, objects pair by pair over their sorted keys
  (a key, then its value) and then by size, sets element by element over their sorted elements and then by size.
- **Objects and sets iterate in that order**, as OPA's do since its sets and objects sort their keys on iteration.
  So every enumeration in this program follows it: a ref's keys, a comprehension's outputs, a set printed or turned
  into an array.
- **Never change a value another part of the program can see.** Every value is frozen; build a new one with
  `arrayOf`, `objectOf(pairs)` (of two equal keys the later pair stands) and `setOf(values)`.
- `typeName(v)` is OPA's type name (`ast.ValueName`): `null`, `boolean`, `number`, `string`, `array`, `object`,
  `set`. `holds(v)` is whether an expression whose value is `v` holds: every defined value but `false`.
- `src/core/number.js` gives each number's exact value as `decimalOf(n)` (sign, significant digits, exponent),
  `compareNumbers`, `isInteger`, `toBigInt` (an integer of at most 100,000 digits) and `toFloat`. The arithmetic, and
  the text a computed number prints as, are L038-arith's (OPA's `topdown/arithmetic.go` over `math/big`).
- `src/core/text.js` `textOf(v)` is the Rego text of a value, OPA's `String()`: strings Go-quoted (`strconv.Quote`),
  numbers as their text, `[1, "a"]`, `{"a": 1}`, `{1, 2}`, the empty set `set()`. Template strings, sprintf's `%v`
  and messages that quote a value all use it.
- `src/core/json.js` `parseJSON(text)` reads JSON text into a value exactly: numbers keep their text (OPA reads JSON
  with `UseNumber`), of a repeated key the last stands, a lone surrogate escape reads as U+FFFD. A bad text throws a
  `JsonSyntaxError` with its offset; its message is never OPA's.

**Undefined is not a value.** A term that is undefined produces no value at all (see [Evaluation](#evaluation)).

## Errors

`src/core/errors.js`:

- `RegoError(errors)`: `errors` is `[{code, message}]` in OPA's order, never empty; `code` and `message` are the
  first's. `regoError(code, message)` builds the one-error case. `CODES` names every code:

  | code | raised by |
  |---|---|
  | `rego_parse_error` | the lexer and the parser |
  | `rego_compile_error` | the compile stages: imports, declarations, annotations and others |
  | `rego_type_error` | the type checker, undefined functions, rule conflicts at compile time |
  | `rego_unsafe_var_error` | the safety stage |
  | `rego_recursion_error` | the recursion stage |
  | `eval_conflict_error` | a complete rule, a function or an object rule with two values. OPA's message names each value and where it came from: `rule data.test.p produced conflicting values:\n  1 at module-0.rego:3\n  2 at module-0.rego:4`, `function data.test.f produced conflicting values for the same inputs:\n  …` (the first value found, then for each definition the first value it gives that differs from it). `object keys must be unique` has no location |
  | `eval_type_error` | a builtin given an operand of the wrong type |
  | `eval_builtin_error` | any other failure of a builtin (`div: divide by zero`) |
  | `eval_with_merge_error` | `with` data that cannot be merged (`real and replacement data could not be merged`) |
- `InternalError`: a wiring bug of this program, never one of OPA's answers.
- `notImplemented(leaf)`: a stub's body. It throws a `RegoError` with code `spec_rego_not_implemented` and message
  `spec-rego: not implemented: <leaf id>`. Neither is ever OPA's, so a stub never passes a case.

**Builtin errors, strict and not.** A builtin always throws its error (`src/core/operands.js` builds them in OPA's
words: `plus: operand 2 must be number but got string`, `count: operand 1 must be one of {array, object, set,
string} but got number`). What the error does is the evaluation core's (L005), as OPA's `evalBuiltin` does it:

- not strict (`opa eval`'s default): the call is undefined, and the error is set aside in `ctx.builtinErrors`;
- strict (`strict: true`, `--strict-builtin-errors`): the answer of the whole query is the **first** error set aside,
  whatever else happened after it.

A conflict error, a `with` merge error and every compile error stop the query at once, strict or not.

**Messages are compared exactly**, so they are written to the letter of OPA's source at tag `v1.23.0`
(`v1/ast/*.go`, `v1/topdown/*.go`). The one exception is `rego_parse_error`: its message reflects the internals of
OPA's recursive-descent parser, so a case compares only its code (see [What a case compares](#what-a-case-compares)).

## The pipeline

```
rego({modules, data, input, query, strict})          src/index.js                (L001-api)
  parseModule(text, index) for each module           src/parser/                 (L003-parser)
    tokenize(text) -> {tokens, comments}             src/lexer/                  (L002-lexer)
  parseQuery(query)                                  src/parser/
  compileProgram(modules, query)                     src/core/compile.js -> each registered stage in STAGES order
  parseJSON(data), parseJSON(input)                  src/core/json.js
  evalBody(program.query, Env.of(ctx))               src/core/eval.js  -> each node kind's evaluator, lazily
  resultSet(rows)                                    src/result.js               (L006-result)
```

`src/modules.js` imports every module once, so every leaf's registrations are in place before the first query runs.
A row is one env the query body yields: the value of each top-level query expression and the binding of each
variable the query names (never a `_` or a name the program made up).

## Tokens

`src/core/syntax.js` is the vocabulary: `KEYWORDS`, `LOGIC_KEYWORDS`, `PUNCTUATION` (longest first), `INFIX` (the
operators with their powers and builtins), `TERM_POWER`, `ASSIGN`, `UNIFY`, `ROOT_DOCUMENTS` and `tokenKey`.
`tokenize(text)` (L002-lexer) returns `{tokens, comments}`. A token is `{type, value, text, start, end, line, col,
nl}`, with `nl` true when a newline comes between it and the token before it:

| type | value |
|---|---|
| `punct` | the text: `:=` `==` `!=` `<=` `>=` `=` `<` `>` `+` `-` `*` `/` `%` `&` `\|` `{` `}` `[` `]` `(` `)` `.` `,` `;` `:` |
| `keyword` | `as contains default else every false if import in not null package some true with` |
| `ident` | a name, `[a-zA-Z_][a-zA-Z0-9_]*`. `and` and `or` are idents here: a module turns them into operators (see below) |
| `number` | a `RegoNumber` of the literal's text: `1`, `1.5`, `1e3`, `1.5E-2`, a leading `-` belongs to the `-` token |
| `string` | the decoded string, from `"..."` (the escapes `\" \\ \/ \b \f \n \r \t \uXXXX`) or a raw `` `...` `` (no escapes, newlines allowed) |
| `template` | a template string's parts, made by L036-interpolation's lexeme |
| `eof` | `null`, the last token |

- Whitespace is space, tab, CR and LF. A comment runs from `#` to the end of the line; `comments` keeps each as
  `{text, line, col}` for METADATA blocks (L095-annotations).
- A character no rule above takes is looked up in the registry's `lexeme` table (`$` is L036's template strings);
  with no entry it is a `rego_parse_error`.
- **Keywords as ref segments.** After a `.`, a keyword is a field name: `data.foo.if.bar` and `input.default` are
  refs. The parser core reads it so; the lexer still marks the token `keyword`.

## The parser

The parser core (L003-parser) reads a module or a query into the AST below. It owns the module skeleton, every rule
head form, bodies, scalars, variables, refs, calls, the operators of `INFIX`, `=`, `:=`, `with` and parenthesised
terms; every other construct's parse function comes from the registry, under the leaf that owns the construct.

**A module** is `package <ref>`, then any `import <ref> [as <name>]`, then rules. A rule is

```
[default] <ref>[(<args>)] [contains <term> | := <term> | = <term>] [if] [{ <body> } | <literal>] [else [= | := <term>] [if] { <body> }]...
```

and the parser decides its kind from the form (see [The AST](#the-ast)). In v1 a rule with a body needs `if`, and a
multi-value rule needs `contains`; anything else is a `rego_parse_error`.

**A body** is literals separated by `;` or by a newline (`nl`), between `{` and `}` (or a query's whole text). A
literal is

1. a keyword literal: when the token is a key of the `literal` table (`not`, `some`, `every`), its parse function
   reads the literal. `some` reads its variables and then, when `in` follows, hands over to the `some in` entry;
2. else an expression: a term, then optionally `=` or `:=` and a second term (the parser builds the `Call` of `eq`
   or `assign`);
3. then any `with <ref> as <term>` modifiers, kept on the literal;
4. then, in a module that enables them, `and`/`or` followed by more: the `logic` table's entry for the word reads the
   rest (L037-logic-ops). A module enables them by `import rego.v2`, `import future.keywords.and` or
   `import future.keywords.or`; the module records which in `logic`.

**A term** is read by precedence climbing over `INFIX`, loosest first: `in`, the relations `== != < <= > >=`, `|`,
`&`, `+ -`, `* / %`, all left-associative. The core builds each operator's `Call` of its builtin with `infix` set,
save an operator with an entry in the `infix` table, which the core calls at the operator's power instead. An operand
is:

- a scalar: a number, a string, `true`, `false`, `null`;
- a variable or a ref: a name, then any of `.name`, `[term]` and, for a call, `(args)`. `data` and `input` alone are
  refs of their root document;
- `-` before a name: the call `minus(0, <ref>)`, as OPA writes unary minus on a ref; `-` before a number belongs to
  the number;
- `(term)`;
- else the `term` table's entry for the token's key: `[`, `{` and `set()` (L014-collections, which hands a
  `|` after the first element to the `comprehension` table's `array`, `set` or `object` entry), `template`
  (L036-interpolation).

`x in xs` and `k, v in xs` are the `infix` table's `in` entry (L023-in). For the second, where a comma may follow a
term that is not inside a list (a literal's first term, a parenthesised term), the core hands the term and the comma
to the same entry, which reads `v in xs`, or, when no `in` follows, returns to `p.mark()`'s place by `p.reset(mark)`
and answers `null`.

**The parser object `p`** that the core hands every parse function:

| member | does |
|---|---|
| `p.peek(n = 0)` | the token `n` ahead, without consuming it |
| `p.next()` | consumes and returns the current token |
| `p.at(key)` | whether the current token's key is `key` |
| `p.accept(key)` | consumes and returns the token if `p.at(key)`, else `null` |
| `p.expect(key)` | consumes and returns the token, else throws a `rego_parse_error` |
| `p.fail(message)` | throws a `rego_parse_error` |
| `p.parseTerm(minPower = 0)` | a term whose operators bind tighter than `minPower` |
| `p.parseLiteral()` | one body literal, modifiers included |
| `p.parseBody(close)` | literals up to the token `close` (consumed) |
| `p.parseRef(head)` | the ref suffixes after the term `head` |
| `p.text(fromToken)` | the source text from `fromToken` to the last consumed token: every node's `text` |
| `p.mark()`, `p.reset(mark)` | the current place, and a return to it: a parse function that read too far backs out |

The empty set is three tokens, `set` `(` `)`: the core spots them and calls the `term` table's `set()` entry.

## The AST

A node is `{kind, text, ...fields}`, `text` its source text. A node is built by its owner's parse function (or the
parser core) and read by its evaluator, by the compile stages and by other leaves, so these shapes are fixed.

**Modules and rules** (built by the parser core):

| kind | fields |
|---|---|
| `Module` | `package` (a `Ref` of `data`), `imports`, `rules`, `logic` (the enabled words of `and`/`or`), `comments` |
| `Import` | `path` (a `Ref` of `data`, `input`, `future` or `rego`), `alias` (a name, or `null`) |
| `Rule` | `kind`, `default` (boolean), `ref` (the head as a `Ref` whose head is the rule's name), `args` (terms, or `null`), `key` (the `contains` element or an object rule's key, or `null`), `value` (a term, or `null` for `true`), `assign` (`:=` rather than `=`), `body` (literals; empty for a rule with none), `else` (a `Rule` of the chain, or `null`), `module` (its module's index) |

`Rule.kind` is the parser's reading of the head:

| kind | the head | owner |
|---|---|---|
| `function` | has `args` | L011-functions |
| `set` | `contains` | L009-partial-set |
| `object` | only its last ref segment is not ground: `p[k] := v`, `p.q[k] if …` | L010-partial-object |
| `ref` | a segment before the last is not ground: `p[x].q := v`, `p[x][y] contains z` | L018-ref-heads |
| `complete` | every segment ground: `p := v`, `p.q.r if …` | L007-complete |

`default` rules are `complete` or `function` rules with `default: true` (L008-default); an `else` chain hangs off a
`complete` or `function` rule (L017-else).

**Body literals.** Each has `negated` (a `not` before it) and `with` (`[{target, value}]`, a `Ref` and a term):

| kind | fields | owner |
|---|---|---|
| `Expr` | `term`: a `Call` (an `=` or `:=` is the `Call` of `eq` or `assign`) or any other term | L005-eval |
| `Some` | `vars` (`Var` terms) | L022-some |
| `SomeIn` | `key` (a term, or `null`), `value` (a term), `domain` (a term) | L024-some-in |
| `Every` | `key`, `value`, `domain` as `SomeIn`, `body` | L025-every |
| `And`, `Or` | `left`, `right` (bodies) | L037-logic-ops |

**Terms:**

| kind | fields | owner |
|---|---|---|
| `Scalar` | `value`: null, a boolean, a `RegoNumber` or a string | L005-eval |
| `Var` | `name`; each `_` is given its own name `_$<n>` | L005-eval |
| `Ref` | `head` (a `Var`, or any term: `[1, 2][0]`), `path` (terms: `.b` is the `Scalar` `"b"`) | L005-eval |
| `Call` | `fn` (a `Ref` of the function's name: `count`, `object.get`, `data.lib.f`), `args`, `target` (`null` until the compiler resolves it: `{kind: 'builtin', name}` or `{kind: 'function', path}`), `infix` (the operator's text, or `null`) | L005-eval |
| `ArrayTerm`, `SetTerm` | `items` | L014-collections |
| `ObjectTerm` | `entries`: `[key, value]` term pairs | L014-collections |
| `ArrayCompr`, `SetCompr` | `term`, `body` | L026-array-compr, L027-set-compr |
| `ObjectCompr` | `key`, `value`, `body` | L028-object-compr |
| `Template` | `parts` (strings and terms), `multiline` (the raw form) | L036-interpolation |

## Compile stages

`src/core/compile.js` `compileProgram(modules, query)` builds `{modules, query, tree: null}` and runs each stage of
`STAGES` in order. A stage is the registry's `stage` entry of that name, `stage(program)`: it may rewrite the program
in place, and it throws one `RegoError` holding every error it found. The stages after a failing one never run, as
OPA's compiler stops at the first stage that fails.

| stage | owner | does |
|---|---|---|
| `imports` | L016-imports | resolves each import alias to its ref; the import errors |
| `modules` | L004-modules | builds the rule tree; resolves each rule name used in its package to its ref, and each call's `target` (a builtin of the catalogue, or a function of the tree) |
| `locals` | L012-assign | renames each local declared by `:=` or `some` apart from every other name, keeping the source name for messages |
| `declarations` | L032-declarations | a local assigned twice, referenced before its `:=`, declared twice |
| `annotations` | L095-annotations | reads METADATA comment blocks and attaches them |
| `conflicts` | L034-rule-conflicts | rule kinds mixed on one path, several defaults, arities that differ (a rule defined twice by `:=` conflicts at evaluation, `eval_conflict_error`, as OPA v1.23.0's checkRuleConflicts raises nothing for it) |
| `functions` | L035-type-check | a call of an undefined function |
| `safety` | L031-safety | reorders each body so every variable is bound before use; the unsafe variables |
| `recursion` | L033-recursion | rules and functions that depend on themselves |
| `types` | L035-type-check | the type checker over the catalogue's declarations and the rules' inferred types |

**A stage is registered only by its landed leaf.** The seed registers `modules` (part of the first landing) and no
other stage: every other stage's stub only exports its function. So the seed, and every head before a stage's leaf
lands, compiles without that stage: a body runs in source order until L031-safety lands, and no type error is raised
until L035-type-check lands. A case of a leaf uses only the constructs of the leaf and its ancestors, so it never
depends on a stage outside them: a leaf whose programs need reordering has L031-safety among its ancestors.

## Rules and documents

**The rule tree** (built by the `modules` stage). `program.tree` is the node of `data`. A node is `{key, path,
children, rules}`: `key` the Rego value of its segment (`null` at the root), `path` the array of keys from the
root, `children` a `Map` from the key **as written** to child nodes (a number by its text, so `p[1] := "one"` is
found by `data.test.p[1]` and not by `data.test.p[1.0]`, which reads the base document instead; any other key by
`keyOf`), and `rules` the node's rule set or `null`. Modules are taken in **file-name order**, as OPA sorts them
(`module-10.rego` before `module-2.rego`): that order decides which definition comes first, so it decides a conflict
message's order and which spelling of equal values stands. A package with no rules is still a node: `data.test` over
`package test` alone is `{}`. A rule set is
`{path, kind, rules, default}`: the rules defined at that path, their kind and their `default` rule (or `null`).
A rule's place is its package's path followed by its head ref's ground prefix: `package a.b` with `p.q[x] := 1` puts
an `object` rule set at `a.b.p.q`.

**Rule evaluators** are the registry's `rule` entries:

| kind | entry | answers |
|---|---|---|
| `complete`, `set`, `object`, `ref` | `value(ruleSet, ctx)` | the rule set's whole value (a value, a `RegoSet`, a `RegoObject`), or `undefined`. A leaf caches it in `ctx.cache` |
| `object` | `lookup(ruleSet, key, ctx)` | the value at one ground key alone, which the evaluation core asks for `data.test.p.b`: a conflict on another key raises nothing there (as OPA), while `data.test.p` and `data.test.p[x]` raise it. A key the rule set leaves undefined is looked for among the node's children |
| `function` | `call(ruleSet, args, env)` | an iterable of the function's values on the argument values `args` |
| `default` | `value(ruleSet, ctx)` | the value of `ruleSet.default`, called by a complete rule or a function that is otherwise undefined |
| `else` | `values(rule, env, args)` | an iterable of the values of `rule`'s chain, called by a rule whose `else` is not `null` |

A rule's body is evaluated under a fresh `Env` of the context (for a function, with its arguments matched first).
A complete rule or a function with two different values is `eval_conflict_error`, raised by its own leaf.

**Documents.** A ref into `data` is walked by the evaluation core (L005) from the tree's root, segment by segment:

- a node holding rules: the rule set's value, through its `rule` entry; the rest of the ref then walks into that
  value as into any value;
- a node holding no rules, the next segment ground: the child of that key;
- a node holding no rules where the ref ends, or whose next segment is not ground (`data.pkg[x]`): the document is
  the node's **extent**, `hookOf('extent')(node, ctx)`, an object of every child's value (L019-virtual-docs), and the
  ref walks on in it;
- no node: the base document `ctx.data` at that path;
- base data and rules under one path: `hookOf('merge')(base, node, ctx)` (L020-base-virtual).

A ref into `input` walks `ctx.input`, undefined when there is no input. A ref whose head is a local variable, or any
other term, walks the value.

## Evaluation

`src/core/eval.js` is the calling convention, and the only place it lives:

- `evaluate(term, env)` returns an **iterable of `[value, env]` pairs**: each value the term takes, with the env that
  binds whatever unbound variables it bound to take it. It is produced **lazily**: an evaluator is normally a
  generator function.
  - A ref with an unbound variable, `data.users[i]`, yields once per key, `i` bound in each env.
  - Undefined is no pair at all. Backtracking is iteration.
  - A consumer may stop early, so never rely on running to the end. An error OPA reports is a thrown `RegoError`.
- `match(term, value, env)` returns the envs under which `term` equals the known `value`. A term kind with a `match`
  entry decides it: a `Var` binds (or compares, when bound), an `ArrayTerm` or `ObjectTerm` destructures
  (L013-unify). Any other term is evaluated and compared with `equal`.
- `evalLiteral(literal, env)` returns the envs under which a body literal holds. A literal with `with` modifiers goes
  to the `With` evaluator (L029-with-docs), a negated one to `Not` (L021-not); each strips its own part and
  evaluates the rest with `evalLiteral`. Otherwise the literal's kind's evaluator runs.
- `evalBody(body, env)` returns the envs under which every literal holds, left to right.
- `first(term, env)` is the first pair, or `undefined`.

**An `Expr` literal** (L005) holds for each value of its term that `holds` (every value but `false`). A `Call`
evaluates its arguments left to right (`evalArgs`), then:

- a `special` builtin (`eq`, `assign`, `internal.member_2`, `internal.member_3`) gets the call itself and yields envs;
- a builtin of the `builtin` table is called once per tuple of argument values. With one argument more than the
  catalogue's arity, the last argument is an **output**: the result is matched against it (`count(xs, n)`);
- a function goes to the `function` rule entry, its output argument matched alike.

**Contexts and environments** (`src/core/env.js`). A `Context` is one query's world: `program`, `data` (the base
document), `input` (or `undefined`), `strict`, `overrides` (what `with` replaced), `cache` and `builtinErrors`.
`ctx.derive(changes)` is a context with other documents or overrides and an empty cache, as `with` needs. An `Env`
is a context and the variable bindings at one point: persistent, `env.bind(name, value)` returns a new `Env`,
`env.lookup(name)` the value or `undefined`, `env.withContext(ctx)` the same bindings under another context.

**Scope.** A rule body starts from an empty `Env`. A comprehension's body, `every`'s body and a negated literal see
the variables bound around them. After the `locals` stage every declared local has a name of its own, so shadowing
is plain lookup.

## Builtins

A builtin is registered under its catalogue name, with exactly one of two forms:

| form | called as | for |
|---|---|---|
| `defineBuiltin(name, {fn})` | `fn(args, bctx)` with `args` the argument values (one tuple per call) returns a value, or `undefined` for undefined | almost every builtin |
| `defineBuiltin(name, {relation})` | `relation(args, bctx)` returns an iterable of values, each a result | a builtin with several results (`walk`) |
| `defineSpecial(name, evaluate)` | `evaluate(call, env)` returns envs | the four that bind variables: `eq`, `assign`, `internal.member_2`, `internal.member_3` |

`bctx` is `{name, ctx}`. A builtin checks its own operands with `src/core/operands.js` (`operandOf`,
`operandTypeError`, `operandElementError`, `operandEnumError`, `operandError`, `builtinError`) and throws; it never
decides whether its error is fatal ([Errors](#errors)). An expression whose call returns `false` does not hold, as
any `false` value.

The seed registers every builtin of every leaf as a `{fn}` stub (a special as a special). The leaf's pull request
picks the form.

## The catalogue

`src/core/catalogue.js` lists every builtin this design builds: OPA v1.23.0's capabilities file
(`capabilities/v1.23.0.json` at tag `v1.23.0`) with the builtins [Out of scope](#out-of-scope-and-where-this-design-parts-from-opa)
names left out. It is the one list of builtin names:

- `catalogueEntry(name)` is `{name, declText, decl, infix, arity}`: the declaration as text, as a type object
  (`src/core/types.js` reads it), the operator text of an infix builtin, and the number of arguments.
- Call resolution (the `modules` stage) resolves a call to a builtin only through it, and an output argument is
  told by its arity.
- `defineBuiltin` and `defineSpecial` refuse a name it does not hold, and each name is implemented by exactly one
  leaf.
- The type checker (L035) checks calls against `decl`.

The declaration notation (`src/core/types.js`): `any`, `null`, `boolean`, `number`, `string`; `any<T, U>` (one of);
`array[T]`; `[T, U]` (exactly a T then a U); `set[T]`; `object[K: V]`; `object{"k": T}` and `object{"k": T}[K: V]`;
`(T, U) => R` for a declaration.

## The registry

`src/core/registry.js` holds the tables that make the design table-driven. Each leaf's module fills its own entries
as it loads, and a key defined twice throws at load.

| define | read | key, entry |
|---|---|---|
| `defineLexeme(ch, lex)` | `lexemeOf` | a character; `lex(scanner)` returns a token (the lexer's scanner object is L002's) |
| `defineSyntax(table, key, parse)` | `syntaxOf` | `term`: `parse(p, token)`; `comprehension`: `parse(p, first, open)` with the first element read; `literal`: `parse(p, token)`; `infix`: `parse(p, left, token)`; `logic`: `parse(p, left, token)` with the literal before the word |
| `defineNode(kind, evaluate)` | `nodeOf` | `evaluate(node, env)`: pairs for a term, envs for a literal |
| `defineMatch(kind, match)` | `matchOf` | `match(term, value, env)` returns envs |
| `defineSpecial(name, evaluate)` | `specialOf` | see [Builtins](#builtins) |
| `defineBuiltin(name, impl)` | `builtinOf` | see [Builtins](#builtins) |
| `defineRule(kind, evaluator)` | `ruleOf` | see [Rules and documents](#rules-and-documents) |
| `defineHook(name, fn)` | `hookOf` | `extent(node, ctx)` and `merge(base, node, ctx)` return a value; `with-function(target, value, ctx)` returns the overrides for a function or builtin target |
| `defineStage(name, stage)` | `stageOf` | `stage(program)`, a name of `STAGES` |

`registryEntries()` lists every entry, for tools.

## Layers and imports

`design/dag.json` `layers` is the import direction: **core, lexer, parser, compiler, eval, lang, builtins, api**. A
module may import from its own layer or an earlier one, never a later one.

- A module's layer is its leaf's. A `src/core/**` module is in `core`.
- The registry is how an earlier layer reaches a later one: the parser core never imports a construct, the
  evaluator never imports a builtin, and no stage imports another.

| directory | layer | holds |
|---|---|---|
| `src/core/` | core | shared and complete in the seed: `errors`, `number`, `value`, `text`, `json`, `types`, `catalogue`, `operands`, `syntax`, `registry`, `env`, `eval`, `compile`. Any leaf may touch it, but each change is shared by every leaf, so keep it small. A core change that breaks a landed leaf is a regression |
| `src/lexer/` | lexer | L002-lexer |
| `src/parser/` | parser | L003-parser |
| `src/compiler/` | compiler | the compile stages |
| `src/eval/` | eval | the evaluation core and the documents |
| `src/lang/` | lang | the language: each construct's parse functions, evaluators and rule kinds in one file |
| `src/builtins/` | builtins | the library |
| `src/index.js`, `src/modules.js`, `src/api/`, `src/result.js` | api | L001-api and L006-result |

**Each leaf owns:**

- its main file;
- a private directory beside it, named after the file without `.js` (for example `src/lang/every/**`), for any helper
  files, imported from the main file (L002 and L003 own their whole directory, L001 `src/api/**`);
- `test/<leaf id>*.js` and `docs/leaves/<leaf id>.md`.

Nothing else. In particular, never `src/modules.js` unless you are L001: a new file of yours is imported from your
own main file.

**Shared exports.** A leaf exports these for the leaves below it, and they belong to the exporter. Keep the
signatures. Each leaf's row below names its exports; the ones other leaves build on are

- `tokenize` (L002), `parseModule` and `parseQuery` (L003), `treeNodeAt` (L004);
- `evalArgs` and `dataAt` (L005), `resultSet` and `jsonOf` (L006);
- `callFunction` (L011), `unifyTerms` (L013);
- `add`, `subtract`, `multiply`, `divide` (L038-arith);
- `marshal` (L065), `unmarshal` (L067), `base64UrlDecode` (L070), `compileRegex` (L073), `parseCIDR` and `parseIP`
  (L082), `digest` (L086), `hmac` (L087), `civilOf` (L090).

## Leaves

**Weight** is the leaf's value, by size and difficulty, and is what a landing earns. **Parents** must have landed
before the leaf's pull request: each leaf's cases need its parents. **Wave** is when the leaf's hidden cases are
posted: wave 1 first, later waves as new versions of the case store. A leaf whose wave is not posted yet cannot pass.
Every file named here is a stub in the seed. A group's parents are any of its leaves' parents outside it.

<!-- leaves:begin -->
### Wave 1: the pipeline and the core rule forms

| Leaf | Weight | Layer | Parents | Group | Main file | Registers |
|---|---|---|---|---|---|---|
| **L001-api** The public API: `rego({modules, data, input, query, strict})`, data and input read, parse then compile then evaluate, the strict switch | 1 | api | - | G01 | `src/index.js` | exports `rego({modules, data, input, query, strict})` |
| **L002-lexer** The lexer: every token of Rego v1, strings and raw strings with their escapes, numbers, comments kept aside, the newline flag | 1 | lexer | - | G01 | `src/lexer/lexer.js` | exports `tokenize(text)` |
| **L003-parser** The parser core: modules (package, imports, every rule head form, `default`, `else` chains), bodies and their separators, terms and the operator precedence, refs, calls, `=` and `:=`, `with`, keywords as ref segments, parse errors | 2 | parser | - | G01 | `src/parser/parser.js` | exports `parseModule(text, index)` `parseQuery(text)` |
| **L004-modules** Modules into a program: packages, the rule tree, rule names resolved to their refs, calls resolved to builtins and functions, the module-level compile errors | 1 | compiler | - | G01 | `src/compiler/modules.js` | stage modules; exports `treeNodeAt(tree, path)` |
| **L005-eval** The evaluation core: scalars, variables, refs into input, base data and rules, calls with their output argument, builtin errors strict and not, plain expressions | 2 | eval | - | G01 | `src/eval/eval.js` | nodes Scalar Var Ref Call Expr; match Var; exports `evalArgs(terms, env)` `dataAt(path, env)` |
| **L006-result** The result set: rows of expressions and bindings, values as JSON, the canonical text, rows sorted | 1 | api | - | G01 | `src/result.js` | exports `resultSet(rows)` `jsonOf(value)` |
| **L007-complete** Complete rules: `p := v`, `p = v`, `p if {…}`, `p := v if …`, ground multi-key heads, several definitions, the conflict error | 3 | lang | L004, L005 | - | `src/lang/complete.js` | rule kind complete |
| **L008-default** `default` rules and functions: the value when every definition is undefined | 2 | lang | L007 | - | `src/lang/default.js` | rule kind default |
| **L009-partial-set** Multi-value rules: `p contains x if …`, the set of every body's values | 3 | lang | L004, L005 | - | `src/lang/partial-set.js` | rule kind set |
| **L010-partial-object** Partial object rules: `p[k] := v if …`, `p[k] if …`, the key conflict | 3 | lang | L004, L005 | - | `src/lang/partial-object.js` | rule kind object |
| **L011-functions** Functions: `f(x) := y if …`, `f(x) if …`, several definitions, arguments matched as patterns, the output argument, the conflict error | 5 | lang | L007, L013 | - | `src/lang/functions.js` | rule kind function; exports `callFunction(ruleSet, args, env)` |
| **L012-assign** `:=` in bodies and queries: local declaration, shadowing in nested bodies (a composite left side is L013-unify's) | 2 | lang | L005 | - | `src/lang/assign.js` | special assign; exports `rewriteLocals(program)` |
| **L013-unify** Unification `=` and destructuring `:=`: unbound variables on either side, arrays and objects as patterns, refs and calls on either side | 5 | lang | L012, L014 | - | `src/lang/unify.js` | special eq; match ArrayTerm ObjectTerm; exports `unifyTerms(a, b, env)` |
| **L014-collections** Array, object and set terms: `[…]`, `{k: v}`, `{a, b}`, `set()`, any value as a key, their elements evaluated | 3 | lang | L005 | - | `src/lang/collections.js` | syntax term `[`, term `{`, term `set()`; nodes ArrayTerm ObjectTerm SetTerm |
| **L015-compare** `==`, `!=`, `<`, `<=`, `>`, `>=` over OPA's total order | 2 | builtins | L005 | - | `src/builtins/compare.js` | builtins equal neq lt lte gt gte |

### Wave 2: the rest of the language

| Leaf | Weight | Layer | Parents | Group | Main file | Registers |
|---|---|---|---|---|---|---|
| **L016-imports** Imports: `import data.…` and `import input.…`, with and without `as`, the no-op imports (`rego.v1`, `future.keywords.*`), their compile errors | 2 | compiler | L007 | - | `src/compiler/imports.js` | exports `resolveImports(program)` |
| **L017-else** `else` chains on complete rules and functions | 3 | lang | L007, L011 | - | `src/lang/else.js` | rule kind else |
| **L018-ref-heads** General ref heads: `p.q[x].r := v`, `a.b contains x`, variables anywhere in a head | 5 | lang | L007, L009, L010 | - | `src/lang/ref-heads.js` | rule kind ref |
| **L019-virtual-docs** Virtual documents: a ref that stops above rules (a package as an object), variables in refs over the rule tree, dynamic dispatch | 5 | eval | L007, L009, L010 | - | `src/eval/virtual-docs.js` | hook extent |
| **L020-base-virtual** Virtual over base documents: base data and rules under one path, merged | 3 | eval | L019 | - | `src/eval/base-virtual.js` | hook merge |
| **L021-not** Negation: `not expr`, undefined as true | 2 | lang | L012 | - | `src/lang/not.js` | syntax literal `not`; node Not |
| **L022-some** `some x, y`: declared locals and their scope | 2 | lang | L012 | - | `src/lang/some.js` | syntax literal `some`; node Some |
| **L023-in** Membership: `x in xs` and `k, v in xs` over arrays, objects, sets and other values | 2 | lang | L014 | G02 | `src/lang/in.js` | specials internal.member_2 internal.member_3; syntax infix `in` |
| **L024-some-in** `some x in xs` and `some k, v in xs`: iteration with patterns | 3 | lang | L022, L023, L013 | G02 | `src/lang/some-in.js` | syntax literal `some in`; node SomeIn |
| **L025-every** `every x in xs {…}`, `every k, v in xs {…}`: universal quantification and its scope | 3 | lang | L024, L021 | - | `src/lang/every.js` | syntax literal `every`; node Every |
| **L026-array-compr** Array comprehensions `[t \| body]` | 2 | lang | L014, L012 | - | `src/lang/array-compr.js` | syntax comprehension `array`; node ArrayCompr |
| **L027-set-compr** Set comprehensions `{t \| body}` | 2 | lang | L014, L012 | - | `src/lang/set-compr.js` | syntax comprehension `set`; node SetCompr |
| **L028-object-compr** Object comprehensions `{k: v \| body}` and their key conflict | 3 | lang | L014, L012 | - | `src/lang/object-compr.js` | syntax comprehension `object`; node ObjectCompr |
| **L029-with-docs** `with input as …` and `with data.… as …`: replaced documents, several modifiers, the merge error | 5 | lang | L007, L019 | - | `src/lang/with-docs.js` | node With |
| **L030-with-functions** `with` on functions and builtins: replaced by a value or by another function | 3 | lang | L029, L011 | - | `src/lang/with-functions.js` | hook with-function |
| **L031-safety** Safety: bodies reordered so every variable is bound before use, rego_unsafe_var_error | 5 | compiler | L013, L021, L024 | - | `src/compiler/safety.js` | exports `checkSafety(program)` |
| **L032-declarations** Declaration errors: a variable assigned twice, referenced before its `:=`, declared twice | 2 | compiler | L012, L022 | - | `src/compiler/declarations.js` | exports `checkDeclarations(program)` |
| **L033-recursion** Recursion: rules and functions that depend on themselves, rego_recursion_error | 3 | compiler | L007, L011 | - | `src/compiler/recursion.js` | exports `checkRecursion(program)` |
| **L034-rule-conflicts** Rule conflicts at compile time: rule kinds mixed on one path, several defaults, arities that differ | 3 | compiler | L008, L009, L010, L011 | - | `src/compiler/rule-conflicts.js` | exports `checkRuleConflicts(program)` |
| **L035-type-check** The type checker: arguments against builtin declarations, rule and function result types, undefined functions, rego_type_error | 8 | compiler | L011, L014, L015 | - | `src/compiler/type-check.js` | exports `checkFunctions(program)` `checkTypes(program)` |
| **L036-interpolation** Template strings `$"…{expr}…"` and `` $`…` ``: values as text, escapes, undefined parts | 5 | lang | L014 | - | `src/lang/interpolation.js` | builtin internal.template_string; lexeme `$`; syntax term `template`; node Template |
| **L037-logic-ops** `and` and `or` under `import rego.v2` or `future.keywords.and`/`.or`, grouping, `not (…)` | 5 | lang | L021, L016 | - | `src/lang/logic-ops.js` | syntax logic `and`, logic `or`; nodes And Or |
| **L038-arith** Arithmetic: `+ - * / %` and unary minus, exact over arbitrary-precision numbers, set difference, the text of a result | 5 | builtins | L015, L014 | - | `src/builtins/arith.js` | builtins plus minus mul div rem; exports `add(a, b)` `subtract(a, b)` `multiply(a, b)` `divide(a, b)` |

### Wave 3: the core library

| Leaf | Weight | Layer | Parents | Group | Main file | Registers |
|---|---|---|---|---|---|---|
| **L039-rounding** abs, ceil, floor, round | 2 | builtins | L038 | - | `src/builtins/rounding.js` | builtins abs ceil floor round |
| **L040-numbers-range** numbers.range, numbers.range_step | 2 | builtins | L038, L014 | - | `src/builtins/numbers-range.js` | builtins numbers.range numbers.range_step |
| **L041-to-number** to_number, format_int | 2 | builtins | L038 | - | `src/builtins/to-number.js` | builtins to_number format_int |
| **L042-bits** bits.and, bits.or, bits.xor, bits.negate, bits.lsh, bits.rsh over arbitrary-precision integers | 2 | builtins | L038 | - | `src/builtins/bits.js` | builtins bits.and bits.or bits.xor bits.negate bits.lsh bits.rsh |
| **L043-count** count over arrays, objects, sets and strings (code points) | 2 | builtins | L014 | - | `src/builtins/count.js` | builtin count |
| **L044-sum-product** sum, product | 2 | builtins | L038, L014 | - | `src/builtins/sum-product.js` | builtins sum product |
| **L045-min-max** max, min over arrays and sets | 2 | builtins | L015, L014 | - | `src/builtins/min-max.js` | builtins max min |
| **L046-sort** sort | 2 | builtins | L015, L014 | - | `src/builtins/sort.js` | builtin sort |
| **L047-array-concat-slice** array.concat, array.slice | 2 | builtins | L014 | - | `src/builtins/array-concat-slice.js` | builtins array.concat array.slice |
| **L048-array-reverse-flatten** array.reverse, array.flatten | 2 | builtins | L014 | - | `src/builtins/array-reverse-flatten.js` | builtins array.reverse array.flatten |
| **L049-sets** `&`, `\|`, intersection, union | 3 | builtins | L014 | - | `src/builtins/sets.js` | builtins and or intersection union |
| **L050-object-get-keys** object.get (a key or a path), object.keys | 2 | builtins | L014 | - | `src/builtins/object-get-keys.js` | builtins object.get object.keys |
| **L051-object-remove-filter** object.remove, object.filter | 3 | builtins | L014 | - | `src/builtins/object-remove-filter.js` | builtins object.remove object.filter |
| **L052-object-union** object.union, object.union_n (the recursive merge) | 3 | builtins | L014 | - | `src/builtins/object-union.js` | builtins object.union object.union_n |
| **L053-object-subset** object.subset | 2 | builtins | L014 | - | `src/builtins/object-subset.js` | builtin object.subset |
| **L054-types** is_array, is_boolean, is_null, is_number, is_object, is_set, is_string, type_name | 2 | builtins | L014 | - | `src/builtins/types.js` | builtins is_array is_boolean is_null is_number is_object is_set is_string type_name |
| **L055-concat-split** concat, split, strings.split_n | 2 | builtins | L014 | - | `src/builtins/concat-split.js` | builtins concat split strings.split_n |
| **L056-affixes** startswith, endswith, strings.any_prefix_match, strings.any_suffix_match | 2 | builtins | L014 | - | `src/builtins/affixes.js` | builtins startswith endswith strings.any_prefix_match strings.any_suffix_match |
| **L057-trim** trim, trim_left, trim_right, trim_prefix, trim_suffix, trim_space (Go's unicode.IsSpace) | 2 | builtins | L005 | - | `src/builtins/trim.js` | builtins trim trim_left trim_right trim_prefix trim_suffix trim_space |
| **L058-case-reverse** lower, upper (Go's per-rune case maps), strings.reverse | 2 | builtins | L005 | - | `src/builtins/case-reverse.js` | builtins lower upper strings.reverse |
| **L059-search** contains, indexof, indexof_n, strings.count (code point indices) | 2 | builtins | L014 | - | `src/builtins/search.js` | builtins contains indexof indexof_n strings.count |
| **L060-replace-substring** replace, strings.replace_n, substring | 3 | builtins | L014 | - | `src/builtins/replace-substring.js` | builtins replace strings.replace_n substring |
| **L061-sprintf** sprintf: Go's fmt verbs, flags, width and precision over Rego values | 8 | builtins | L014, L038 | - | `src/builtins/sprintf.js` | builtin sprintf |
| **L062-json-filter** json.filter | 3 | builtins | L014 | G03 | `src/builtins/json-filter.js` | builtin json.filter |
| **L063-json-remove** json.remove | 2 | builtins | L014 | G03 | `src/builtins/json-remove.js` | builtin json.remove |
| **L064-json-patch** json.patch (RFC 6902 over Rego values, sets included), json.pointer_escape | 5 | builtins | L014 | - | `src/builtins/json-patch.js` | builtins json.patch json.pointer_escape |
| **L065-json-marshal** json.marshal: Go's encoding of a value | 2 | builtins | L014 | - | `src/builtins/json-marshal.js` | builtin json.marshal; exports `marshal(value)` |
| **L066-json-marshal-options** json.marshal_with_options: prefix, indent, pretty | 2 | builtins | L065 | - | `src/builtins/json-marshal-options.js` | builtin json.marshal_with_options |
| **L067-json-unmarshal** json.unmarshal, json.is_valid, Go's messages for a bad text | 3 | builtins | L014 | - | `src/builtins/json-unmarshal.js` | builtins json.unmarshal json.is_valid; exports `unmarshal(name, text)` |
| **L068-walk** walk: every [path, value] of a document, as a relation | 3 | builtins | L014, L013 | - | `src/builtins/walk.js` | builtin walk |
| **L069-graph** graph.reachable, graph.reachable_paths | 3 | builtins | L014 | - | `src/builtins/graph.js` | builtins graph.reachable graph.reachable_paths |

### Wave 4: the wider library

| Leaf | Weight | Layer | Parents | Group | Main file | Registers |
|---|---|---|---|---|---|---|
| **L070-base64-hex** base64.encode, .decode, .is_valid, base64url.encode, .encode_no_pad, .decode, hex.encode, .decode (UTF-8 bytes in strings) | 3 | builtins | L005 | - | `src/builtins/base64-hex.js` | builtins base64.encode base64.decode base64.is_valid base64url.encode base64url.encode_no_pad base64url.decode hex.encode hex.decode; exports `base64UrlDecode(text)` |
| **L071-urlquery** urlquery.encode, .decode, .encode_object, .decode_object (Go's net/url) | 3 | builtins | L014 | - | `src/builtins/urlquery.js` | builtins urlquery.encode urlquery.decode urlquery.encode_object urlquery.decode_object |
| **L072-uri** uri.parse, uri.is_valid (Go's net/url) | 3 | builtins | L014 | - | `src/builtins/uri.js` | builtins uri.parse uri.is_valid |
| **L073-re2** The RE2 engine, Go's regexp syntax and leftmost-first matching, regex.match, regex.is_valid | 8 | builtins | L005 | - | `src/builtins/re2.js` | builtins regex.match regex.is_valid; exports `compileRegex(pattern)` |
| **L074-regex-find** regex.find_n, regex.find_all_string_submatch_n | 3 | builtins | L073, L014 | - | `src/builtins/regex-find.js` | builtins regex.find_n regex.find_all_string_submatch_n |
| **L075-regex-split** regex.split | 2 | builtins | L073, L014 | G05 | `src/builtins/regex-split.js` | builtin regex.split |
| **L076-regex-replace** regex.replace with Go's `$1` and `${name}` expansion | 3 | builtins | L073 | G05 | `src/builtins/regex-replace.js` | builtin regex.replace |
| **L077-regex-template** regex.template_match | 3 | builtins | L073 | - | `src/builtins/regex-template.js` | builtin regex.template_match |
| **L078-regex-globs** regex.globs_match: whether two regular expressions over a glob subset intersect | 5 | builtins | L073 | - | `src/builtins/regex-globs.js` | builtin regex.globs_match |
| **L079-glob** glob.match with delimiters (gobwas/glob semantics), glob.quote_meta | 5 | builtins | L014 | - | `src/builtins/glob.js` | builtins glob.match glob.quote_meta |
| **L080-units** units.parse, units.parse_bytes | 3 | builtins | L038 | - | `src/builtins/units.js` | builtins units.parse units.parse_bytes |
| **L081-semver** semver.is_valid, semver.compare | 2 | builtins | L005 | - | `src/builtins/semver.js` | builtins semver.is_valid semver.compare |
| **L082-cidr** net.cidr_is_valid, net.cidr_contains, net.cidr_intersects (Go's net.ParseCIDR and ParseIP) | 3 | builtins | L014 | - | `src/builtins/cidr.js` | builtins net.cidr_is_valid net.cidr_contains net.cidr_intersects; exports `parseCIDR(text)` `parseIP(text)` |
| **L083-cidr-matches** net.cidr_contains_matches | 3 | builtins | L082 | - | `src/builtins/cidr-matches.js` | builtin net.cidr_contains_matches |
| **L084-cidr-expand** net.cidr_expand | 2 | builtins | L082 | G06 | `src/builtins/cidr-expand.js` | builtin net.cidr_expand |
| **L085-cidr-merge** net.cidr_merge | 3 | builtins | L082 | G06 | `src/builtins/cidr-merge.js` | builtin net.cidr_merge |
| **L086-hashes** crypto.md5, crypto.sha1, crypto.sha256 in plain JavaScript | 3 | builtins | L005 | - | `src/builtins/hashes.js` | builtins crypto.md5 crypto.sha1 crypto.sha256; exports `digest(algorithm, bytes)` |
| **L087-hmac** crypto.hmac.md5, .sha1, .sha256, .sha512, crypto.hmac.equal | 3 | builtins | L086 | - | `src/builtins/hmac.js` | builtins crypto.hmac.md5 crypto.hmac.sha1 crypto.hmac.sha256 crypto.hmac.sha512 crypto.hmac.equal; exports `hmac(algorithm, key, message)` |
| **L088-jwt-decode** io.jwt.decode | 3 | builtins | L070, L067 | - | `src/builtins/jwt-decode.js` | builtin io.jwt.decode |
| **L089-jwt-hs** io.jwt.verify_hs256, .verify_hs384, .verify_hs512 | 3 | builtins | L088, L087 | - | `src/builtins/jwt-hs.js` | builtins io.jwt.verify_hs256 io.jwt.verify_hs384 io.jwt.verify_hs512 |
| **L090-time-rfc3339** time.parse_rfc3339_ns in UTC | 2 | builtins | L038 | - | `src/builtins/time-rfc3339.js` | builtin time.parse_rfc3339_ns; exports `civilOf(ns)` |
| **L091-time-layout** time.parse_ns and time.format with Go's reference layouts, in UTC | 5 | builtins | L090 | - | `src/builtins/time-layout.js` | builtins time.parse_ns time.format |
| **L092-time-parts** time.date, time.clock, time.weekday | 3 | builtins | L090, L014 | G04 | `src/builtins/time-parts.js` | builtins time.date time.clock time.weekday |
| **L093-time-arith** time.add_date (Go's normalisation), time.diff | 2 | builtins | L090 | G04 | `src/builtins/time-arith.js` | builtins time.add_date time.diff |
| **L094-duration** time.parse_duration_ns (Go's time.ParseDuration) | 2 | builtins | L038 | - | `src/builtins/duration.js` | builtin time.parse_duration_ns |
| **L095-annotations** METADATA comment blocks: their YAML, scopes and placement, the annotation errors | 5 | compiler | L007 | - | `src/compiler/annotations.js` | exports `parseAnnotations(program)` |
| **L096-metadata** rego.metadata.rule, rego.metadata.chain | 3 | builtins | L095 | - | `src/builtins/metadata.js` | builtins rego.metadata.rule rego.metadata.chain |
<!-- leaves:end -->

### Claim groups

A **claim group** binds leaves that only make sense together: the first landing, whose leaves only pass together,
and builtins that share one piece of machinery. A group lands whole, in one pull request, and is credited once as
`group:<id>` at the sum of its weights. A pull request that completes only part of a group is refused.

<!-- groups:begin -->
| Group | Leaves | Weight | Why one landing |
|---|---|---|---|
| **G01-pipeline** The pipeline: rego() over the lexer, the parser, the program, the evaluation core and the result set | L001, L002, L003, L004, L005, L006 | 8 | the first landing: its cases are queries over input and base data, which only the six together answer |
| **G02-membership** `in` and `some … in` (OPA writes `some x in xs` as a call of internal.member_2) | L023, L024 | 5 | `some x in xs` is `x in xs` with x declared, one membership rule |
| **G03-json-paths** json.filter and json.remove (one path syntax, one path tree) | L062, L063 | 5 | they read the same paths (`a/b/c` strings and arrays) into the same tree |
| **G04-calendar** time.date, time.clock, time.weekday, time.add_date and time.diff (one civil calendar) | L092, L093 | 5 | every one is a conversion between nanoseconds and the proleptic Gregorian calendar in UTC |
| **G05-regex-edit** regex.split and regex.replace (one walk over the matches) | L075, L076 | 5 | both walk the non-overlapping matches as Go's regexp does, empty matches included |
| **G06-cidr-sets** net.cidr_expand and net.cidr_merge (one address arithmetic) | L084, L085 | 5 | both are prefix arithmetic over IPv4 and IPv6 addresses as big integers |
<!-- groups:end -->

**Ownership.** Each piece of syntax, each node kind, each rule kind, each stage and each builtin belongs to exactly
one leaf: the leaf whose cases exercise it. If your leaf needs something a parent exports, import it. If a parent's
code is wrong, that is the parent's bug: it fails the parent's own cases, and the fix is a pull request on that leaf.

## What a case compares

A case is `{modules, data, input, query, strict}`, given to `rego()`, and its expected outcome is OPA's own:
`opa eval --format json` in the pinned image, the case's modules and documents as files, run three times. A case
whose runs differ is never posted.

- **A result** is compared as the canonical text `rego()` returns, against OPA's output put in the same form:
  - the result set is a JSON array of rows, `[]` for OPA's `{}`;
  - a row is `{"bindings": {...}, "expressions": [{"text": ..., "value": ...}]}`: OPA's row with each
    expression's `location` left out, and `bindings` left out when OPA leaves it out (no variable bound);
  - a value is OPA's JSON of it: a set is an array in [compare() order](#values), as OPA writes one; an object's
    non-string key is the JSON text of the key, as OPA's `ast.JSON` writes it;
  - the canonical text is `JSON.stringify`'s, with every object's keys in code point order and numbers as their
    exact text, and the rows sorted by their canonical texts in code point order (OPA's row order is the order of
    its evaluation, which this design does not promise).
- **An error** is compared as `{code, message}` of the first error OPA reports, locations stripped. For
  `rego_parse_error` only the code is compared. A case whose OPA output holds more than one error compares the
  first; the generator keeps such cases few. "Locations stripped" removes OPA's `location` fields; a message whose
  own text names a place (the conflict messages above, `… at module-0.rego:3`) is compared as OPA wrote it, so write
  it whole: modules are named `module-<i>.rego` by their index in `modules`, and the line is the rule's.

### Where OPA v1.23.0 decides

The house's reference answers every wave-1 case exactly as OPA does, and these are the places a reading of OPA's
documentation alone would get wrong. Each is OPA's own answer in the oracle's records.

- **Two lookups.** A value of the program (the input, a rule's value, a local) is indexed as OPA's `ast.Value` Get:
  an array index is a number of integer value written with no exponent (`1.0` and `-0` index, `1e0` does not), never
  a string; a set's member is the key it was asked by (`{1.0}[1]` is 1). The base document under `data` is read as
  OPA's store reads a path: an array index may be `"1"` or `"01"`, a number finds the object key of its text (`1`
  finds `"1"`, `1.0` does not), and a boolean or null key finds nothing.
- **Set and object terms evaluate in term order.** Their elements run in `compare()` order of the terms (scalars
  before refs, refs by path), so of equal elements the one that sorts first stands, and an object keeps the first
  key's spelling with the last value (`{1.0: "a", 1: "b"}` is `{1.0: "b"}`).
- **The query's values are OPA's capture rewrite.** A term, or a call given no output, shows its value, `false`
  included, when it is the query's one expression and nothing iterates (`false`, `1 == 2`); with more expressions or
  a variable in a ref, a captured `false` fails its row.
- **The grammar's edges.** A query's literals need no separator (`input input`, `x := 1 y := 2`) but may not end in
  `;`; an infix `-` continues on the next line while `[` and `(` there start a new literal; a rule may follow another
  on its line; `f(x)` alone, `default p` and `p if {}` are true; a keyword right before `.` is a name (`as.foo := 1`);
  `01` is no number.
- **`:=` targets.** A pattern holding a constant is `cannot assign to number` (the first such term; an object
  pattern's by its keys' order); a query may declare `input` and `data`, a module's rule may not (`variables must not
  shadow input (use a different variable name)`).
- **Unification binds a variable to a variable.** `[x, y] = [y, 1]` binds both: a pair of two unbound sides waits
  until another pair binds one.

## What a pull request must meet

A pull request for one leaf (or one claim group) is checked in two stages. First the head with your files laid over it
runs every hidden case through `rego()`. Then a second, separate stage judges the outcome from the recorded results
and the house's expected digests. No model or person judges a pull request; every rule below is mechanical, and every
check is recorded.

1. **It adds a whole leaf.** Every hidden case of your leaf passes, where before not all of them did.
   - If no leaf newly passes, it is refused: `not_reproduced` when nothing new passes at all, `test_failed` when a leaf
     only partly passes.
   - A leaf's cases test its construct end to end through `rego()`: every error message letter for letter, compile
     errors next to a near-twin program that compiles, documents of every type, not just the ones OPA's manual shows,
     and the places where a quick port goes wrong (RE2 against JavaScript's RegExp, Go's `fmt` verbs, exact numbers,
     set order, conflict errors).
2. **Exactly one.** Exactly one ungrouped leaf, or exactly one whole claim group, newly passes. Two at once is refused
   `not_isolated`: land them in separate pull requests.
3. **Worth the threshold.** Its weight is at least the value threshold (2). Every ungrouped leaf and every group in
   this design meets it.
4. **On landed parents.** Every parent of your leaf has landed. If one has not, it is refused `out_of_scope`.
5. **In your files.** Every file you send is in your leaf's (or group's) owned paths or in `src/core/**`. Any other
   file is refused `out_of_scope`. Allowed paths are `src/**/*.js`, `test/**/*.js` and `docs/leaves/*.md`, at most 24
   files.
6. **No regression.** Every hidden case that passes on the head still passes with your files, including the
   composition cases that mix landed leaves. Breaking one is refused `wrong_output`.
7. **The quality gate.** The gate runs over the merged tree as data, with the house's own configuration. Failing it is
   refused `policy_violation`.
   - **ESLint** applies `@eslint/js` recommended, plus these rules:
     - function `complexity` at most 20, and at most 300 lines a file;
     - `no-undef` with no globals declared (ES builtins only: no node or browser globals);
     - unused variables are errors, though arguments starting with `_` are allowed;
     - inline `eslint-` comments are ignored and reported, and an unused directive is an error;
     - no `@ts-` comment of any kind;
     - **warnings fail too**.
   - **In `src/`:**
     - only relative imports (`./`, `../`): no `node:` builtin, no package;
     - no dynamic `import()` and no `import.meta`;
     - no string, template or regular-expression literal over 1 KiB;
     - none of these globals: `process`, `globalThis`, `global`, `self`, `window`, `eval`, `Function`, `Worker`,
       `SharedWorker`, `WebAssembly`, `atob`, `btoa`, `Buffer`, `require`, `module`, `exports`, `__dirname`,
       `__filename`, `fetch`, `XMLHttpRequest`, `Reflect`, `crypto`, `Intl` and `Date`;
     - no reach for `constructor`, `__proto__` or `prototype`, as a member, a destructured key or a literal key
       (`x.constructor`, `const { constructor: F } = x`, `x['constructor']`): each leads to `Function`.
   - **dependency-cruiser**, over all of `src/`:
     - the layer order above;
     - no import cycle;
     - no orphan module;
     - every module reachable from `src/index.js`;
     - nothing imported from outside `src/`;
     - every import resolvable.
   - **jscpd**: once your files add 20 or more new lines, at most 3% of the new lines may sit in duplicated blocks.
   - Coverage and mutation scores are recorded for audit only. They never decide.

When all of this holds, the pull request is **accepted**. The credit is `leaf:<id>` (or `group:<id>`), at the leaf's
weight. The first valid pull request for a leaf takes it.

`crypto`, `Intl` and `Date` are banned because each would hand a leaf a ready-made answer that is not Go's: hashes
are computed in plain JavaScript, case maps and time arithmetic written to Go's rules.

**Do not special-case tests; every check is recorded.** A lookup table of inputs, a branch on a query's text, or code
that reads the case files is not an implementation. It fails the cases you did not see, and the record of it stays.

## Out of scope, and where this design parts from OPA

**Builtins with no leaf.** These are left out of the catalogue, as a JSON processor leaves out I/O; no case calls
them, and a call of one is an undefined function here:

<!-- scope:begin -->
- **I/O, the network and the host:** `http.send`, `net.lookup_ip_addr`, `opa.runtime`, `providers.aws.sign_req`.
- **the clock and randomness:** `time.now_ns`, `rand.intn`, `uuid.rfc4122`, `uuid.parse`.
- **printing and tracing:** `print`, `internal.print`, `trace`, `internal.test_case`.
- **GraphQL:** `graphql.is_valid`, `graphql.parse`, `graphql.parse_and_verify`, `graphql.parse_query`, `graphql.parse_schema`, `graphql.schema_is_valid`.
- **X.509 and private keys:** `crypto.x509.parse_and_verify_certificates`, `crypto.x509.parse_and_verify_certificates_with_options`, `crypto.x509.parse_certificate_request`, `crypto.x509.parse_certificates`, `crypto.x509.parse_keypair`, `crypto.x509.parse_rsa_private_key`, `crypto.parse_private_keys`.
- **JWT beyond decoding and HMAC verification (public-key signatures, signing, the clock-reading decode_verify):** `io.jwt.decode_verify`, `io.jwt.encode_sign`, `io.jwt.encode_sign_raw`, `io.jwt.verify_eddsa`, `io.jwt.verify_es256`, `io.jwt.verify_es384`, `io.jwt.verify_es512`, `io.jwt.verify_ps256`, `io.jwt.verify_ps384`, `io.jwt.verify_ps512`, `io.jwt.verify_rs256`, `io.jwt.verify_rs384`, `io.jwt.verify_rs512`.
- **another language's library: YAML, JSON Schema, Go's text/template, Rego's own AST:** `yaml.is_valid`, `yaml.marshal`, `yaml.unmarshal`, `json.match_schema`, `json.verify_schema`, `strings.render_template`, `rego.parse_module`.
- **deprecated:** `all`, `any`, `cast_array`, `cast_boolean`, `cast_null`, `cast_object`, `cast_set`, `cast_string`, `re_match`, `set_diff`, `net.cidr_overlap`.
<!-- scope:end -->

**Never in any wave's hidden cases:**

- `opa eval`'s other options: partial evaluation, `--strict` mode, bundles, schemas (`--schema`), capabilities files,
  `--v0-compatible` and Rego v0 syntax, unknowns, profiling, coverage, explanations;
- `opa test`, test rules run as tests, and `print` output;
- time zones other than UTC: `time.*` cases pass a time zone only as `"UTC"` or `""`;
- the clock: anything whose answer depends on when it runs.

**Where a JavaScript clone parts from OPA v1.23.0, and the cases never look:**

- **Recursion and nesting depth.** Cases stay within a few hundred levels; JavaScript's stack is not Go's.
- **Go's Unicode tables.** Case maps, `unicode.IsSpace`, `strconv.Quote`'s printable test and RE2's classes follow
  the tables of the Go release OPA v1.23.0 was built with; JavaScript's `\p{…}` may know a later Unicode. A case's
  text keeps to characters both agree on.
- **Map iteration in Go.** Where OPA ranges over a Go map (a few builtins' error choice among several bad keys), its
  order is random; the three oracle runs drop such cases.
- **Messages with locations or details.** A message is compared without its location, and a type error without its
  `details`.
- **Several errors at once.** Only the first is compared; OPA's order among errors of one stage follows its source
  locations, and the generator keeps such cases few.
- **Floating-point functions.** A case of a builtin that computes in Go's `float64` (`round` of a huge number,
  `units.parse` of a fraction) is posted only when the house's own reference reproduces it in JavaScript's doubles.

OPA's documentation (openpolicyagent.org/docs, its policy reference and builtin pages) and its source at tag `v1.23.0`
(github.com/open-policy-agent/opa) are the reference for everything else. OPA's own conformance suite
(`v1/test/cases/testdata/v1` at that tag), converted into `examples/`, shows the case shape; examples are public and
not scored. Porting from OPA (Go, Apache-2.0) or from regorus (Rust) is allowed only if you keep that project's
copyright and licence notice with the ported code (see NOTICE.md). regorus differs from OPA in documented places, and
the hidden cases visit those places.

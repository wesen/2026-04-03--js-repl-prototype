# JS REPL Inspector Prototype

This is a self-contained web prototype for the design you described: a long-running JavaScript REPL with a REST API, persistent session state, AST-backed introspection, declaration tracking, function/class inspection, runtime object inspection, and explicit provenance for how each view was produced.

The prototype is conceptually influenced by the uploaded `go-go-goja` and `jesus` repos:

- the **split between static analysis and runtime inspection** mirrors the `go-go-goja` inspector and `jsparse` style tooling
- the **persistent session + history UI** mirrors the interactive REPL/session ideas in `jesus`
- the **“show how this was obtained”** emphasis is implemented as explicit provenance sections in both the cell report and binding detail views

## What it does

- creates persistent REPL sessions over HTTP
- evaluates cells in a long-lived `vm` context
- parses each submitted cell with the TypeScript compiler API in JavaScript mode
- extracts top-level declarations (`var` / `let` / `const` / `function` / `class`)
- resolves identifier references using `checker.getSymbolAtLocation`
- collects scope locals from binder-populated `node.locals`
- rewrites top-level declarations to helper-backed session assignments so repeated `const x = ...` cells do not collide
- preserves bare-identifier access to previously declared session bindings using a `with(scopeProxy)` execution wrapper
- inspects runtime values with descriptor enumeration and prototype chain walking
- surfaces runtime-global leaks such as `foo = 1`
- shows AST, scopes, references, transform output, runtime diffs, and provenance in the browser

## Architecture

### Static analysis path

Each cell is parsed with the TypeScript compiler API in JS mode.

The analyzer exposes:

- top-level statement list
- declaration list
- function/class summaries
- checker-resolved references
- scope summaries from `node.locals`
- AST outline
- unsupported module syntax detection
- provenance entries

The analyzer also injects a synthetic prelude based on the current session bindings so the checker can resolve references to already-defined session names.

### Execution path

Each cell is transformed before execution.

Top-level declarations are rewritten to helper-backed assignments, for example:

- `const x = 1` becomes a helper-backed registration into persistent session scope
- `function foo() {}` becomes a helper-backed function value registration
- destructuring declarations are evaluated in an inner async IIFE and then persisted name-by-name

The transformed cell is then executed as:

- an **async IIFE** so top-level `await` works
- inside **`with (__replHelpers.scopeProxy)`** so previously persisted bindings can be referenced by bare identifier

This is intentionally a prototype, not a semantics-perfect JavaScript implementation. The point is to make the inspection surface and rewrite mechanics visible so the design can be refined.

### Runtime inspection path

Current bindings are inspected with:

- direct session-scope lookup or vm-global lookup
- `Object.getOwnPropertyDescriptors`
- `Object.getPrototypeOf` chain walking
- shallow preview rendering via `util.inspect`

## Endpoints

- `POST /api/sessions` — create a session
- `GET /api/sessions/:id` — session snapshot
- `POST /api/sessions/:id/eval` — evaluate a cell
- `POST /api/sessions/:id/reset` — reset a session
- `GET /api/sessions/:id/cells/:cellId` — full cell report
- `GET /api/sessions/:id/bindings/:name` — binding detail

## Browser UI

The browser app shows:

- current session summary
- binding table
- cell history
- latest execution result
- diagnostics
- declarations / functions / classes
- resolved reference groups
- scope list
- AST outline
- transformed executable source
- runtime diff
- binding runtime detail
- provenance

## Run

```bash
npm start
```

Then open:

```text
http://127.0.0.1:3080
```

## Test

```bash
npm test
```

## Known gaps

This prototype is deliberately transparent about its limitations.

- It is **script-mode**, not full ESM. `import` / `export` are detected and blocked.
- The top-level declaration rewrite is **pragmatic**, not spec-perfect.
- It does not attempt a full JS binder/runtime model for TDZ, module scopes, or exact hoisting behavior in every edge case.
- It is tuned to make the introspection surface visible, not to sandbox hostile code.
- `vm.runInContext` timeout behavior is not sufficient for a production untrusted-code service.

## Why Node + TypeScript instead of directly wiring the uploaded Go code

The uploaded Go repos clearly contain the right architectural ideas, but in this environment the required Go module dependencies are not vendored and cannot be fetched. I therefore built the prototype as a self-contained Node application that still follows the same split:

- static parse/binder-like analysis
- runtime session state
- explicit transform/rewrite step
- UI that shows both the data and the acquisition path

That keeps the prototype runnable here while remaining aligned with the concept you outlined.

# Working rules for AI agents

This repository is maintained with AI agents. The rules below are the ones a
previous agent got wrong often enough to be written down: most "the fix missed
the point" outcomes came from editing the wrong copy of a rule, from guessing at
behaviour instead of running the surface, or from handing back an unverified
change.

Read this file, `docs/STRUCTURE.md`, and `docs/DESIGN-SYSTEM.md` before touching any source file.

## The one rule

**Find the single place a rule lives before changing it.** This codebase keeps a
rule in one module and calls it from everywhere; when a second copy exists, a fix
applied to the copy that was easiest to find is the change that does not stick.
Concrete pairs that have already caused real bugs:

| The rule | Its home | The copy that must never be edited instead |
| --- | --- | --- |
| Document visibility / effective role | `domain/access.ts` (`getDocumentAccess`, `visibleDocumentsCte`) | any hand-written `document_acl` join in a route |
| Route authorization | `domain/guards.ts` (`requireNode` / `requireDoc`) | an inline `SELECT … FROM memberships` check |
| Attachment size limits | `lib/ai/limits.ts` | a local `MAX_FILE_BYTES` in a component |
| Motion durations and easings | `styles/tokens.css` | a literal `0.12s` in another stylesheet |
| Spacing, typography, radii & UI primitives | `docs/DESIGN-SYSTEM.md`, `styles/tokens.css`, `components/ui/` | ad-hoc button/badge/empty-state CSS or un-tokenized sizes |
| API paths | `lib/endpoints.ts` | a path spelled inline at a call site |

If you find yourself writing SQL that decides *who may do what*, stop: there is
almost certainly a domain function that already answers it.

## Layout invariants (enforced by tests, not by convention)

`apps/server/test/structure.test.ts` and `apps/web/test/structure.test.ts`
parse every import in the tree and fail the build when an edge points the wrong
way. Read them before adding a file; they are also the fastest description of
where a new module belongs.

Server: `index.ts` → `routes/` → `domain/` → `core/` → `lib/`.
- `lib/` imports nothing above it and never imports Fastify or the pool, so the
  database-free test suites stay runnable.
- `domain/` holds rules shared by several routes and may not import `routes/`.
- Route modules take `RouteDeps` as an argument and never import `index.ts`.

Web: `lib/` → `hooks/` → `components/` → `pages/`, composed by `App.tsx`.
- `lib/` never imports React or UI.
- A hook never renders; a component never imports a page.
- Only the shell imports pages.

## Verification

Never report a change as done without running the affected checks. On this
machine pnpm refuses to run non-interactively without `CI`, and Node 26 no
longer expands `test/*.test.ts` for `--test`, so use the package scripts:

```powershell
$env:CI = "true"
pnpm -r typecheck                      # both workspaces
pnpm --filter @marvelous-docs/server test
pnpm --filter @marvelous-docs/web test
```

These write to stderr even when they succeed; PowerShell renders that as red
text. **Trust the exit code, not the colour.**

Baseline before you start: `pnpm -r typecheck` exits 0, server 173 tests
(172 pass, 1 skip), web 401 tests. A run that ends with fewer tests than the
baseline means one silently disappeared — investigate, do not move on.

Browser-visible behaviour cannot be proven by a unit test. `pnpm verify:browser`
drives the real modules through Chrome over the DevTools protocol; use the one
`scripts/verify/verify-*.mjs` that matches the surface you touched.

## When a fix needs more than one file

That is a signal the rule is duplicated, not that the fix is large. Prefer:

1. Move the rule to the single module that owns it.
2. Point both call sites at it.
3. Delete the copy, so the duplication cannot come back.

A change that keeps two copies in step by hand is a change that will be undone
by the next edit.

## Changing behaviour

Some routes intentionally answer the same 404 for "does not exist" and "you may
not see it", and transactions deliberately authorize before taking a lock. Those
choices are commented where they live. Before "fixing" one, read the comment: if
it explains why, the comment is the specification and the code is right. If your
change alters an observable contract — a status code, an error code, an ordering
guarantee — say so explicitly in your report rather than leaving it to be
discovered.

## Reporting

State what you changed (`path:line`), what it fixes, which commands you ran and
what they returned, and anything you are not sure about. A change without a
verification command is a proposal, not a fix.

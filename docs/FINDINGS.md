# ProofLoop Findings (from v0.1.1 dogfood)

Tracked issues discovered during the v0.1.1 dogfood ([`docs/DOGFOODING.md`](DOGFOODING.md)).
These were **observed, not fixed** — each is a candidate for a separate change. Ordered by
priority. IDs match the finding IDs in the dogfooding report.

When a GitHub issue is filed for one of these, add its link in the "Issue" column.

| ID | Severity | Area | Summary | Issue |
|----|----------|------|---------|-------|
| F5 | High | context selection | Bounded-but-irrelevant context on large repos | _unfiled_ |
| F3 | Medium | model reliability | No retry/backoff on Gemini 503s | _unfiled_ |
| F1 | Medium | policy semantics | `modifyTests`/`editSource` hardcoded `allow` | _unfiled_ |
| F6 | Medium | policy / globs | Python test paths not auto-protected; no glob negation | _unfiled_ |
| F4 | Low | reporting | Blocked-action label names the wrong policy | _unfiled_ |
| F2 | Low | reporting | "No model key is set" note shown when a key is set | _unfiled_ |

---

## F5 — Context selection sends bounded-but-irrelevant files on large repos (HEADLINE)

- **Severity:** High. This is the top correctness gap for real-repo usefulness.
- **Where:** `src/lib/project-run.ts` (`listProjectFiles`) + `src/lib/context-select.ts`
  (`selectContext`).
- **Observed:** `listProjectFiles` walks the tree in directory/alphabetical order and caps
  at **40 files**. `selectContext` can only rank among those first 40. On
  `Safety-Proxy-MCP-Tools` the first 40 entries were consumed by `.env*`, `.github/`
  workflows, root `*.md`, `alembic.ini`, `config/`, and `dashboard/` — all before
  `models/`. The resulting context pack (12 files / 49,656 B) contained none of the target
  source, and the agent's own rationale said it could only see dotfiles. ProofLoop
  correctly refused to claim completion, but could never land the fix.
- **Why the toy passed anyway:** the toy repo has fewer than 40 files, so everything
  relevant was in the pack.
- **Repro:** `tsx dogfood-driver/dump-walk.mts <repo>` then
  `tsx dogfood-driver/dump-context.mts <repo>`; logs `15-real-context-pack.log`,
  `16-real-walk-order.log`.
- **Fix direction (not implemented):** prioritize files named in verifier failures and
  currently-changed files before applying the cap; make selection failure-driven rather
  than walk-order-driven; consider raising/removing the hard 40-file precap in favor of
  ranked selection under the token budget.

## F3 — No retry/backoff on Gemini 503s

- **Severity:** Medium (reliability/ergonomics).
- **Where:** `src/lib/gemini-agent.ts` / the agent call path in the harness.
- **Observed:** `gemini-3.8-flash` returns 503 "high demand" intermittently, more often on
  the larger real-repo prompt. A single transient 503 ends an attempt as
  `stopReason=crash`. The engine handles it safely (no false proof), but there is no
  in-loop retry, so live runs are flaky and a run can crash before reaching its attempt
  limit. (This is also why a clean `max-attempts` termination could not be captured on the
  real repo.)
- **Repro:** run `dogfood-driver/run.mts <realRepo> "…" discard` repeatedly.
- **Fix direction:** bounded retry with backoff on 5xx/transient model errors, distinct
  from a genuine crash.

## F1 — `compileForProject` hardcodes `modifyTests`/`editSource` to `allow`

- **Severity:** Medium (surprising policy semantics).
- **Where:** `src/lib/project-compile.ts`.
- **Observed:** The only per-path controls that come from `proofloop.yaml` are
  `write.globs` and `delete`. `policies.modifyTests` and `policies.editSource` are
  hardcoded `"allow"`. So "don't modify tests" is enforced *only* by excluding tests from
  `write.globs`, not by a modify-tests policy. Combined with F6 this makes protecting tests
  non-obvious.
- **Fix direction:** derive these policies from config (or document clearly that
  `write.globs` is the sole path control and remove the misleading hardcoded fields).

## F6 — Python test paths not auto-protected; glob engine has no negation

- **Severity:** Medium.
- **Where:** `isTestPath` (test-path detection) + `src/lib/globs.ts`.
- **Observed:** `isTestPath` matches only `*.test.ts` / `*.spec.js` / `__tests__/`. Python
  `test_*.py` is not recognized as a test, so a broad `write.globs: ["models/**"]` would let
  the agent edit `models/test_adapters.py`. The glob engine also has no negation, so you
  cannot write "all of `models/**` except tests." The dogfood had to enumerate non-test
  source paths in `write.globs` to protect the Python test file.
- **Fix direction:** extend test-path detection to Python (`test_*.py`, `*_test.py`,
  `tests/`), and/or add glob negation so a single rule can exclude tests.

## F4 — Blocked-action label names the wrong policy

- **Severity:** Low (reporting accuracy).
- **Where:** policy decision labeling in `src/lib/project-run.ts` / proof construction.
- **Observed:** In the negative-policy run, a denied test write was labeled
  `policy: "modifyTests"` in `proof.policyResult.blocked`, even though the denial actually
  came from `write.globs` scoping (`modifyTests` is hardcoded `allow`, per F1). The label
  names a mechanism that did not fire.
- **Fix direction:** label the blocked action with the control that actually denied it.

## F2 — Misleading "no model key" compile note

- **Severity:** Low (cosmetic/confusing).
- **Where:** project-compile notes.
- **Observed:** The compile notes include "No model key is set. The local parser set the
  goal" even when a key **is** set, because the project-compile path uses the local
  fallback compiler for the goal and does not pass a model contract.
- **Fix direction:** make the note reflect actual key presence / which compiler produced
  the goal.

---

## Non-findings (recorded so logs are not misread)

- **F7 (driver-side, not a product bug):** the dogfood driver's "clean during run"
  heuristic used raw `git status --porcelain`, which flagged the intentionally-untracked
  `proofloop.yaml` as "dirty." Raw status strings in the logs confirm source files were
  never modified; only `?? proofloop.yaml` ever appeared.

## Related, tracked elsewhere (not in the table above)

- **Sandbox gap** (dogfooding report §6): verifier commands run with full user privileges;
  the worktree isolates source-control state, not the machine. This is the planned **v0.2**
  work (sandbox beneath `src/lib/command-choke.ts`), not a bug to file — see `README.md`
  "Security boundaries (current)" and `docs/ROADMAP.md`.
- **Infra-coupling / verifier discovery** (dogfooding report §5): `proofloop init` writes
  `pytest` for Python repos, which on an infra-heavy repo drags in the full stack; there is
  no help for discovering an infra-free subset. Candidate for the config/`init`
  improvements noted on the roadmap.

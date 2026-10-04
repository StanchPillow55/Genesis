# ProofLoop roadmap

Direction, not dates. The through-line is unchanged: **the model proposes, the harness
owns termination, and nothing is "done" without a proof the configured verifier produced.**
Each milestone widens *what* ProofLoop can run and *where* it can run safely, without
loosening that rule.

## v0.1 — what it does today

Goal → controlled agent execution → externally verified completion on a **local** repo:

1. Compile a loop contract from `proofloop.yaml` + the goal (model sets the goal/uncertainty
   only; it does not decide when to stop).
2. Isolate a detached **git worktree** at the current revision; the real working tree is
   never touched.
3. Run the agent loop. Every file write/delete is gated by the contract's `write.globs` and
   `delete` policy; every out-of-contract shell command becomes a human-gated **amendment**
   (approving it adds it to the contract but does not execute it).
4. Re-run the verifier each attempt within the attempt budget.
5. Stop with a **proof object** only when every named verifier command exits 0
   (`proofAllowsDone`). Otherwise stop honestly without claiming done.
6. **Accept** → `proofloop/<short>-<slug>` branch, or **Discard** → remove the worktree.

Unit suite: 55/55. Dogfood: see [`DOGFOODING.md`](DOGFOODING.md).

## v0.1.1 — dogfood (done)

Run the existing product end-to-end against a toy repo and a real Python repo
(Safety-Proxy-MCP-Tools), record **observed** behavior, do not fix mid-run.

Confirmed-good: worktree isolation, write-policy denial, out-of-contract command gating,
proof-gated termination (including correct refusal on model/verifier failure), deterministic
`init` detection.

Priority-reordering findings (full list in `DOGFOODING.md`):

- **F5 (top):** context selection walks a repo alphabetically and caps at 40 files, so a
  large repo can hand the model bounded-but-irrelevant files. This is now the top pre-v0.2
  correctness fix.
- **F3:** model `gemini-3.8-flash` 503s intermittently and the loop has no retry/backoff.
- **F1 / F6:** per-path write policy mostly reduces to `write.globs`, and test-path
  detection is JS/TS-only (Python `test_*.py` is not auto-protected).
- **§ Sandbox:** verifier commands run with full user privileges (see v0.2).

## v0.2 — sandbox + persistent run DB

- Put a real **sandbox** beneath `src/lib/command-choke.ts` (the single place every verifier
  shell starts): constrain filesystem, network, and privileges. **Mandatory before running
  untrusted repos.**
- Persist runs and proofs so history and evidence survive restarts.
- Fold in F5/F3 fixes (relevance-first context selection; model retry/backoff).

## v0.3 — agent adapters + role handoffs

- More than one agent backend behind `AgentBackend`.
- Structured handoffs between roles (e.g. implementer → reviewer) under one contract.

## v0.4 — MCP + generic action / verifier interfaces

- Generalize today's concrete actions (write/delete/shell) and verifiers (shell exit 0)
  into pluggable **action** and **verifier** interfaces.
- Add **MCP** as the connector layer. Division of ownership: **ProofLoop owns the contract,
  policy, state, and proof; MCP owns connectivity.** MCP is not the trust boundary.
- This is the generalization of the current **Contract → action → verifier** model.

## v0.5 — daemon + triggers

Run headlessly as a daemon, triggered by events (commits, CI, schedules), not only a browser.

## v0.6 — workflow templates

Reusable contracts/policies for common goals.

## v0.7 — knowledge / state layer

Carry learned context and prior proofs across runs.

## v1.0 — unified runtime

The above composed into one coherent runtime: contract-governed, policy-gated,
proof-terminated agent execution across local and connected targets.

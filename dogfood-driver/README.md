# dogfood-driver (throwaway harnesses — NOT product code)

These scripts were written for the v0.1.1 dogfood ([`../docs/DOGFOODING.md`](../docs/DOGFOODING.md)).
They drive a real end-to-end ProofLoop run **headlessly** by calling the same library
functions the UI/API use (`loadProjectConfig` → `compileForProject` → `startLocalRun` →
poll `getLocalRun` → `acceptLocalRun`/`discardLocalRun` from `src/lib/run-registry.ts`),
and they only **observe** — they never change engine behavior.

They are committed so the dogfood is reproducible, not because they are part of the
product. There is no stable interface here; delete them freely once a real headless/daemon
run path (v0.5) exists.

| Script | Purpose |
|--------|---------|
| `probe-gemini.mts` | Confirm the Gemini key is live (expects `PONG`). |
| `load-config.mts` | Load + compile a repo's `proofloop.yaml`. |
| `check-policy.mts` | Print policy decisions for sample write/delete/exec actions. |
| `run.mts <repo> <goal> <accept\|discard\|none>` | Drive one real end-to-end run; log status/attempt transitions, proof, diff, and source cleanliness during the run. |
| `run-negative.mts <repo>` | Deterministic negative-policy observation: inject a step with a forbidden test write and an out-of-contract command; confirm denial + amendment-not-execution. |
| `dump-walk.mts <repo>` | Print `listProjectFiles` walk order (shows finding F5). |
| `dump-context.mts <repo>` | Print the context pack ProofLoop would send (shows finding F5). |

Run from the genesis package root, e.g.:

```bash
node_modules/.bin/tsx dogfood-driver/probe-gemini.mts
```

> Note: `run.mts` and `run-negative.mts` read `genesis/.env.local` to load the Gemini key
> the same way `next dev` would. They read the env file; they do not embed any secret.

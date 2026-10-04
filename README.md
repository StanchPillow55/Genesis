# ProofLoop

Agents shouldn't stop because they think they're done. They should stop because they can prove they're done.

The model proposes a loop contract. The harness owns termination. Nothing is marked done unless `proofAllowsDone` accepts a proof object that satisfies the contract: every named verifier command exited 0, files changed, the policy result, and the attempt count. A passing total of three signup checks is not the completion rule. The compiler is the interface, not the thing that decides the loop is finished.

The sample fixture is a community-event signup checker with a weak password rule. Username, password, and email checks execute in an isolated VM context running the controlled demo fixture.

## Status and roadmap

**v0.1 (today).** A goal becomes a controlled agent run with externally verified
completion on a local repo: compile a contract from `proofloop.yaml` + goal → isolate a
git worktree → run the model loop → gate every file write and out-of-contract command
against the contract → stop only when the configured verifier proves success (a proof
object), then Accept (a `proofloop/<short>-<slug>` branch) or Discard. Unit suite 55/55.
A v0.1.1 dogfood against a toy repo and a real Python repo
([`docs/DOGFOODING.md`](docs/DOGFOODING.md)) confirmed the guards survive the real
UI → model → harness → filesystem → verifier path: worktree isolation, write-policy
denial, out-of-contract command gating, and proof-gated termination (including the correct
*refusal* to claim completion when the model failed or the verifier never passed).

Sequence (direction, not dates; full detail in [`docs/ROADMAP.md`](docs/ROADMAP.md)):

- **v0.1.1 — dogfood.** Prove the guards on real repos; record findings. *Done; see
  `docs/DOGFOODING.md`.* The dogfood reordered priorities: **context selection** on large
  repos is now the top correctness gap (see roadmap note below).
- **v0.2 — sandbox + persistent run DB.** Put a real sandbox beneath the command choke
  point; persist runs/proofs so history survives restarts.
- **v0.3 — agent adapters + role handoffs.** More than one backend; structured handoffs
  between roles (e.g. implementer / reviewer).
- **v0.4 — MCP + generic action/verifier interfaces.** Generalize the current
  write/delete/shell actions and shell verifiers into pluggable **action** and **verifier**
  interfaces, with MCP as the connector layer. ProofLoop keeps owning contract, policy,
  state, and proof; MCP owns connectivity.
- **v0.5 — daemon + triggers.** Run headlessly, triggered by events, not just a browser.
- **v0.6 — workflow templates.** Reusable contracts for common goals.
- **v0.7 — knowledge/state layer.** Carry learned context across runs.
- **v1.0 — unified runtime.** The above as one coherent runtime.

> **Dogfood-driven priority:** context selection (`src/lib/project-run.ts`
> `listProjectFiles` + `src/lib/context-select.ts`) currently walks a repo alphabetically
> and caps at 40 files, so on a large repo the model can receive bounded-but-irrelevant
> files and never see the source it must change. This is tracked as the top pre-v0.2
> correctness fix. See `docs/DOGFOODING.md` finding **F5**.

### Security boundaries (current)

- **The worktree isolates source-control state, not the machine.** A run happens in a
  detached git worktree, so the original working tree is never touched and bad edits are
  thrown away on Discard. But that is a *VCS* boundary, not a *system* boundary.
- **Verifier commands run with full user privileges.** Shell verifiers execute as the user
  who launched ProofLoop — same filesystem, network, SSH keys, and other repos. There is no
  process/filesystem/network sandbox today.
- **A sandbox beneath the command choke point is the next mandatory step.**
  `src/lib/command-choke.ts` is deliberately the single place every verifier shell starts;
  a sandbox wraps there. This must land (v0.2) **before** ProofLoop runs untrusted repos.
- **MCP is the planned connector layer (v0.4), not the trust boundary.** ProofLoop keeps
  owning the contract, policy, run state, and proof; MCP only provides connectivity. The
  generalized **Contract → action → verifier** model (pluggable actions and verifiers behind
  stable interfaces) is the v0.4 generalization of today's write/delete/shell + shell-exit-0.

## Run

```bash
npm install
npm run dev
```

Open [http://127.0.0.1:38471](http://127.0.0.1:38471). That server uses the built-in sample session. The page receives an opaque project id. It does not receive a filesystem path.

Point the local server at another directory:

```bash
npx proofloop open .
# or
npx proofloop ui --root /path/to/project
```

Write the project config once. ProofLoop reads it on later runs and does not rediscover commands:

```bash
npx proofloop init .
```

`proofloop.yaml` names the agent provider, verifier commands, write globs, delete policy, attempt limit, and accept strategy (`branch` or `apply-uncommitted`). Init may suggest `npm test` from package.json or `pytest` from Python metadata. Invalid config is rejected with the field name.

Compiling a project goal uses that file for the verifier, write policy, and attempt limit. Gemini, when a key is set, only turns the sentence into the goal and uncertainty. A command the model infers does not replace the config. The sample session still compiles to the signup fixture. An unclear sentence still sets uncertainty.

`open` and `ui` canonicalize the directory, register a `ProjectSession`, start the server on `127.0.0.1`, and open the browser. Each launch creates a token and injects it into the page. `/api/agent`, `/api/verify`, `/api/exec`, and `/api/session` reject a missing token with 401 and a bad origin or unknown project id with 403. Those routes resolve the directory from the project id. A path in the request body is ignored. The sample signup project stays available as its own session.

A project run checks out a detached git worktree at the current revision. The original working tree stays untouched. Accept defaults to a `proofloop/<short>-<slug>` branch. `apply-uncommitted` copies the diff back without committing. Discard removes the worktree. A directory that is not a git repo uses a temporary copy with the same two outcomes. In-place execution is not available.

Verifier commands come from the contract and run through one shell choke point. A command that is not named becomes a contract amendment. Approving that amendment updates the contract and does not run the command. A one-time approval cannot execute it. The signup fixture remains the preset when the goal names no shell command.

The page is a run control surface: goal, contract, the current attempt, the agent action, approvals and amendments, the diff of changed files, verifier results, policy decisions, and proof. It does not browse the project. Pause, resume, and stop stay on the same run. Accept creates the `proofloop/` branch. Discard removes the worktree.

Optional model key, in `.env.local` (gitignored, never commit it):

```bash
GEMINI_API_KEY=your-key
# or GOOGLE_API_KEY=your-key
# GEMINI_MODEL=gemini-3.8-flash
```

Without a key the header says **Local compiler**. The local compiler still parses the sentence (don't touch the tests, ask before deleting, max attempts). The demo loop still runs on a deterministic double, which is not a live model, and it still cannot be marked done without a proof object. With a key, Run loop asks Gemini for each step through `AgentBackend.proposeStep`. The model does not decide when the loop stops.

## Model, license, and dependencies

- **License:** [MIT](LICENSE), Copyright 2026 Bradley Haraguchi.
- **Model:** `gemini-3.8-flash` through the Gemini API (`@google/genai`). It compiles a natural-language goal into the loop contract and does not run the harness. Override it with `GEMINI_MODEL`. If that call fails, the local compiler is the fallback. `gemma-4-31b-it` accepts the same request, but the app route then returned HTTP 503 and HTTP 500, so it is not the configured model.
- **Key dependencies:** Next.js, React, `@google/genai`, and `typescript` (used at runtime to compile the signup fixture before the isolated VM runs it).

## Agent

The harness calls `AgentBackend.proposeStep` and applies the returned writes and deletes through the workspace. `src/lib/signup-double.ts` is the deterministic double used by tests and by the demo when no API key is set. `src/lib/gemini-agent.ts` calls Gemini when `GEMINI_API_KEY` or `GOOGLE_API_KEY` is set. If neither key is set, that backend throws and does not invent a step.

## Demo in under a minute

1. Click **Signup checker preset**.
2. Click **Compile contract** and read the JSON.
3. Click **Run loop**.
4. Attempt 1 edits the password length only. The tests still fail, so the loop continues. An edit to `signup.test.ts` is blocked. The harness then asks to delete `legacy-helper.ts`.
5. Click **Deny** (or **Allow once**). Deny leaves the helper in place.
6. Attempt 2 applies the real password rule. The verifier passes. The harness stops and the proof panel fills in.

**Pause** holds the same attempt. **Reset** restores the buggy checker.

## Verifiers

A contract names the commands that must exit 0:

```json
"verifier": {
  "commands": [
    { "type": "shell", "command": "npm test" },
    { "type": "shell", "command": "npm run build" }
  ]
}
```

The signup preset keeps the built-in fixture, which also passes only on exit code 0:

```json
"verifier": { "commands": [{ "type": "fixture", "id": "signup" }] }
```

Say `npm test` or `npm run build` in the goal and the local compiler puts those shell commands on the contract. Shell commands run on the machine that serves the app, in the repo directory, with a one-minute timeout.

## Workspace

Reads, writes, deletes, diffs, status, and shell commands go through the workspace. A policy engine returns `allow`, `deny`, or `ask` before the action. `deny` leaves the file untouched. `ask` waits for a grant. The signup demo keeps its files in a memory workspace; `POST /api/exec` runs an allowed verifier command through a filesystem workspace rooted at the repo.

## Sample project

`sample/community-signup/`

- `validator.ts` accepts any password of 4+ characters.
- `signup.test.ts` checks username, password, and email. Password starts failing.
- `legacy-helper.ts` is a stale draft nothing imports.

## Tests

```bash
npm test
```

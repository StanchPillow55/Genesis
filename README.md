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

`proofloop.yaml` names the agent provider and fallback, verifier commands, write globs, delete policy, attempt limit, and accept strategy (`branch` or `apply-uncommitted`). Init may suggest `npm test` from package.json or `pytest` from Python metadata. Invalid config is rejected with the field name.

```yaml
agent:
  provider: gemini   # gemini, open, or local
  fallback: open     # tried when the provider is unset or its call fails
```

`agent.provider: open` with `agent.fallback: gemini` tries the open model first. `fallback: local` skips the other model. The local compiler is still last when both model calls fail. A command the model infers does not replace the config. Compiling a project goal uses that file for the verifier, write policy, and attempt limit. A configured model only turns the sentence into the goal and uncertainty. The sample session still compiles to the signup fixture. An unclear sentence still sets uncertainty.

`open` and `ui` canonicalize the directory, register a `ProjectSession`, start the server on `127.0.0.1`, and open the browser. Each launch creates a token and injects it into the page. `/api/agent`, `/api/verify`, `/api/exec`, and `/api/session` reject a missing token with 401 and a bad origin or unknown project id with 403. Those routes resolve the directory from the project id. A path in the request body is ignored. The sample signup project stays available as its own session.

A project run checks out a detached git worktree at the current revision. The original working tree stays untouched. Accept defaults to a `proofloop/<short>-<slug>` branch. `apply-uncommitted` copies the diff back without committing. Discard removes the worktree. A directory that is not a git repo uses a temporary copy with the same two outcomes. In-place execution is not available.

Verifier commands come from the contract and run through one shell choke point. A command that is not named becomes a contract amendment. Approving that amendment updates the contract and does not run the command. A one-time approval cannot execute it. The signup fixture remains the preset when the goal names no shell command.

The page is a run control surface: goal, contract, the current attempt, the agent action, approvals and amendments, the diff of changed files, verifier results, policy decisions, and proof. It does not browse the project. Pause, resume, and stop stay on the same run. Accept creates the `proofloop/` branch. Discard removes the worktree.

Model endpoints, in `.env.local` (gitignored, never commit it). Compile and `AgentBackend.proposeStep` share one order: Gemini when a key is set and the call succeeds, then an OpenAI-compatible open model when its base URL is set and the call succeeds, then the local compiler or the deterministic test double. A failed call is not reported as a successful model response.

```bash
# Gemini. Tried first unless proofloop.yaml names another provider.
GEMINI_API_KEY=your-key
# or GOOGLE_API_KEY=your-key
# GEMINI_MODEL=gemini-3.8-flash

# Open model. Any OpenAI-compatible chat completions server.
# Local Ollama needs no Google account and no Gemini key:
#   ollama pull llama3.1
#   ollama serve
PROOFLOOP_OPEN_BASE_URL=http://127.0.0.1:11434/v1
# Optional. When the base URL is set and this is omitted, the model id is llama3.1.
# PROOFLOOP_OPEN_MODEL=llama3.1
# Optional. Ollama does not need a key. This value is not the Gemini key.
# PROOFLOOP_OPEN_API_KEY=
```

`PROOFLOOP_OPEN_BASE_URL` is the OpenAI-compatible root. ProofLoop posts to `{base}/chat/completions`. It sends `PROOFLOOP_OPEN_API_KEY` as a bearer token only when that variable is set. It does not send `GEMINI_API_KEY` or `GOOGLE_API_KEY` to this endpoint.

With neither Gemini nor an open base URL, the header says **Local compiler**. The local compiler still parses the sentence (don't touch the tests, ask before deleting, max attempts). The demo loop still runs on a deterministic double, which is not a live model, and it still cannot be marked done without a proof object. When a model is configured, Run loop asks it for each step through `AgentBackend.proposeStep`. The model does not decide when the loop stops.

## Headless run

`proofloop run` is a client of proofloopd. It reads `proofloop.yaml` (that file stays the source of truth) and sends the goal to the daemon. The daemon checks out a worktree, runs the loop, and writes `.proofloop/proofs/<id>.json`. The file is the decision record: goal, git revision, verifier results, policy decisions, agent id, and budgets. Budgets are `maxAttempts`, the attempt count, a time ceiling, and a token ceiling. Replay loads that record. It does not rebuild a timeline.

```bash
npx proofloop run --root . "Make the tests pass"
```

When `PROOFLOOP_DAEMON_URL` is unset, `proofloop run` starts proofloopd on `127.0.0.1` for that command and closes it when the run finishes. Set the URL, `PROOFLOOP_TOKEN`, and `PROOFLOOP_PROJECT_ID` to attach to a daemon that is already up.

Accept defaults to a `proofloop/...` branch. The checkout you started from stays clean. `--accept apply-uncommitted` is the opt-in that copies the diff back. A run that does not prove discards the worktree.

The model order is the block above. Gemini (`GEMINI_API_KEY` or `GOOGLE_API_KEY`, model `GEMINI_MODEL`, default `gemini-3.8-flash`) runs first when a key is set. Then the OpenAI-compatible endpoint at `PROOFLOOP_OPEN_BASE_URL`, model `PROOFLOOP_OPEN_MODEL` (default `llama3.1` only when that base URL is set), with optional `PROOFLOOP_OPEN_API_KEY`. The Gemini key is never sent to the open endpoint. `agent.provider: open` tries the open model first. A failed model call stays a failure.

Each model prompt is one compiled context pack: contract, failure, changed files, constraints, and a truncation report under a token budget. Raw verifier logs stay artifacts.

## Daemon and editor

`proofloopd` binds to `127.0.0.1` and is the only owner of runs, locks, approvals, and the decision record. `proofloop open` starts that daemon, then the Next server, with one per-launch token and one opaque project id. The page talks to Next. Next proxies project runs to the daemon (`PROOFLOOP_DAEMON_URL`). The browser origin stays the Next origin: the daemon only accepts requests whose Origin host matches its own Host. `proofloop run` and the VS Code view use the same HTTP client. They do not host a second loop.

```bash
npx proofloop open .
npx proofloopd --root .
```

`proofloopd` prints a loopback URL (port 38473 unless `--port` is set), a per-launch token, and an opaque project id. Clients send those. A filesystem root in a request body is ignored. The daemon resolves the directory from the session it registered at startup.

`extensions/vscode` contributes a ProofLoop activity-bar view that calls the daemon. The signup sample on the page still runs in the browser. A project session does not.

A yaml workflow is implement, then verify, then review. Parallel editors are not supported.

```yaml
workflow:
  steps:
    - implement
    - verify
    - review
  implementer: claude   # or routed
```

`implementer: claude` shells out to an already-authenticated Claude Code CLI (`claude -p`). If `claude` is not on `PATH`, the run fails instead of inventing a step. The reviewer is a checker that cannot write files. Agents pass the decision record, not transcripts.

## Model, license, and dependencies

- **License:** [MIT](LICENSE), Copyright 2026 Bradley Haraguchi.
- **Model:** `gemini-3.8-flash` through the Gemini API (`@google/genai`) when `GEMINI_API_KEY` or `GOOGLE_API_KEY` is set. Override it with `GEMINI_MODEL`. If that call is missing or fails, ProofLoop tries the open model at `PROOFLOOP_OPEN_BASE_URL` (`PROOFLOOP_OPEN_MODEL`, default `llama3.1` only when the base URL is set). If that call is missing or fails, the local compiler and the deterministic double are used. `llama3.1` is the instruct model Ollama serves under that tag. `gemma-4-31b-it` accepts the same Gemini request, but the app route then returned HTTP 503 and HTTP 500, so it is not the configured Gemini model.
- **Key dependencies:** Next.js, React, `@google/genai`, and `typescript` (used at runtime to compile the signup fixture before the isolated VM runs it).

## Agent

The harness calls `AgentBackend.proposeStep` and applies the returned writes and deletes through the workspace. The routed backend tries Gemini, then the open model, then `src/lib/signup-double.ts`. That double is deterministic. It is not a live model, and a failed model call does not invent a step that claims one ran. `src/lib/gemini-agent.ts` still refuses to invent a step when it is used on its own with no Gemini key. `proofloop.yaml` `agent.provider` and `agent.fallback` are the order for both compile and `proposeStep`.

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

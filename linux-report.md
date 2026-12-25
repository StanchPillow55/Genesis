# ProofLoop on Linux: test report

Task T20261225-031823-03b4. The results below are for commit `5f78f10`, before any fix.

**With default settings nothing fails on Linux: install, typecheck, lint, tests and build all exit 0.**
That result hides two problems and leaves one known gap:

1. The Claude backend can never start on Linux (bug, no test covers it).
2. Five sandbox tests report "pass" on Linux without checking anything.
3. There is no Linux sandbox, so strict mode refuses every verifier command. 15 tests fail in that mode.

**Update:** causes 1 and 2 are now fixed on this branch. With the fixes, typecheck, lint, tests and build
still exit 0 on Linux, and `npm test` gives 119 tests: 104 pass, 0 fail, 15 skipped. Cause 3 is still open.

## Environment

Ubuntu 26.04.1 LTS on WSL2, Node v26.15.1, npm 11.21.3, git 2.53.0. The repository was cloned to
`~/genesis-linux` on the Linux file system. `/bin/sh` is `dash`.

## Results

| Command | Exit | Result |
| --- | --- | --- |
| `npm ci` | 0 | 652 packages added |
| `npm run typecheck` | 0 | clean |
| `npm run lint` | 0 | clean |
| `npm test` | 0 | 118 tests: 108 pass, 0 fail, 10 skipped |
| `npm run test:unit` | 0 | 111 tests: 103 pass, 0 fail, 8 skipped |
| `npm run test:mcp` | 0 | 5 pass |
| `npm run test:e2e` | 0 | its only test was skipped |
| `npm run build` | 0 | succeeds with 6 warnings |
| `next start`, then `GET /` | n/a | HTTP 200 |
| `PROOFLOOP_SANDBOX=required npm test` | **1** | 118 tests: 93 pass, **15 fail**, 10 skipped |

## Cause 1 (fixed): `binaryOnPath` always returns false on Linux

**Where:** `src/lib/claude-agent.ts:36`

**Effect:** a project with `workflow.implementer: claude` always gets "Claude Code CLI (claude) is not
available", even when it is installed.

**Why:** the code spawns `command -v <bin>` directly. `command` is a shell builtin. macOS also ships it
as a file, `/usr/bin/command`; Ubuntu does not, so the spawn fails. On this machine the function
returned false for `node` and `git`, which are both installed.

**Why no test caught it:** `claude-agent.test.ts` injects its own `available` function.

**Fix applied:**

```ts
const result = process.platform === "win32"
  ? spawnSync("where", [bin], { stdio: "ignore" })
  : spawnSync("sh", ["-c", 'command -v "$1"', "sh", bin], { stdio: "ignore" });
```

A new test in `claude-agent.test.ts` checks an installed and a missing binary. It fails on the old code
and passes on the new code.

## Cause 2 (fixed): five sandbox tests pass without testing anything

**Where:** `src/lib/shell.test.ts`, lines 59, 69, 96, 122 and 150

**Effect:** network, write, credential-read and two symlink containment tests show as passed on Linux,
where there is no containment. Of the 108 passes, 103 are real.

**Why:** each test starts with `if (!isSandboxAvailable()) return;`, which counts as a pass.

**Fix applied:** that line is gone, and each test has a skip reason instead:

```ts
test("...", { skip: sandboxSkip }, async () => {
```

On Linux they now show as skipped. On macOS they should run as before; that was not checked.

## Cause 3 (open): no Linux sandbox (already in `docs/ROADMAP.md`)

**Where:** `src/lib/shell.ts:48` and `:197`

**Effect by default:** verifier commands run with the user's full privileges. The README says so.

**Effect with `PROOFLOOP_SANDBOX=required`:** every verifier command is refused with exit code 126. The
refusal is the intended behaviour, but it means ProofLoop cannot verify anything on Linux in strict mode.

These 15 tests fail in strict mode, all because their commands are refused:

- proofloop open flow: config plus goal, one agent, worktree proof, accept branch
- an out-of-contract command is an amendment, and approval alone does not run it
- the signup fixture stays a preset while contract commands run in the worktree
- exec and verify use the session root, never a root in the body
- proofloop run proves in a worktree, writes a proof file, and leaves the checkout clean
- apply-uncommitted is the opt-in that changes the current checkout
- a project run proves in a worktree and accept creates a proofloop branch
- shell verifiers succeed only when every command exits 0
- harness stops when the contract shell commands exit 0
- runShellCommand does not leak sensitive environment variables to verifier child process
- runShellCommand cleanly aborts and kills child process group upon signal
- runShellCommand handles CPU exhaustion (infinite loop) by terminating process group at timeout
- runShellCommand terminates entire child process group on timeout
- policy runs before a write, delete, or command on the signup fixture
- filesystem workspace writes, diffs, and execs inside its root

Seven of these show exit code 126 directly. For the other eight (for example `stopped` instead of
`proved`) the cause is inferred from the code: they run the same refused commands and pass by default.

**Smallest fix:** add a Bubblewrap (`bwrap`) branch beside the `sandbox-exec` one, and make
`isSandboxAvailable()` return true when `bwrap` works. This is a feature, not a one-line change. The five
tests in cause 2 would then check it, although their expected error text needs "Read-only file system"
added. `bwrap` 0.11.1 was already on this Ubuntu, and a trial run blocked a write to the home directory.
Network blocking and credential hiding were not tested.

**Until then:** do not run untrusted repositories on Linux.

## Build warnings (not failures)

The build prints 6 warnings, "Dynamic filesystem access causes tracing of the whole project", all from
`src/lib/worktree.ts` (lines 160, 192, 240, 241, 243 and 249). They come from how paths are built, so they
are probably not specific to Linux; this was not compared with macOS. The build output suggests adding
`/*turbopackIgnore: true*/` to those `path.join` calls. That was not tried.

## What was not run

- **10 skipped tests.** They need things that are not set up here:
  - 4 `safety-proxy-workspace` tests need a Safety-Proxy checkout (`PROOFLOOP_SAFETY_PROXY_DIR`).
  - 4 `dogfood-experiment` tests need the dogfood checkout (`PROOFLOOP_DOGFOOD_DIR`); one also needs Safety-Proxy.
  - 1 `ide-mcp-e2e` test needs both.
  - 1 `live-dogfood` test needs both, plus a Gemini key. It calls a paid service, so it was left off on purpose.
- **The Safety Proxy gateway on Linux** is therefore untested.
- **`proofloop open` with a real browser.** `xdg-open` is not installed here. From reading `src/lib/cli.ts:352`,
  the command prints the URL instead.
- **The Claude backend end to end.** Claude Code is not installed in Ubuntu.
- **Other Node versions and other distributions.** Only Node 26 on Ubuntu was used. The `test:unit` and
  `test:mcp` scripts use `{a,b}` patterns, which `dash` does not expand. They work here because the
  pattern is expanded later, by Node or `tsx`. An older Node version may not do that.
- **Native Linux.** WSL2 only.

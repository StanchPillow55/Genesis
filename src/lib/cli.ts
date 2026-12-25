import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { createLaunchToken } from "./api-guard";
import { startDaemon, type DaemonHandle } from "./daemon";
import { runHeadless } from "./headless-run";
import { initProject, type AcceptStrategy } from "./project-config";
import { canonicalizeRoot, createProjectId, SessionError } from "./session";

export type ParsedCli =
  | { command: "open"; root: string }
  | { command: "ui"; root: string }
  | { command: "init"; root: string }
  | { command: "run"; root: string; goal: string; accept: AcceptStrategy }
  | { command: "daemon"; root: string; port?: number }
  | { command: "help" };

export type ServerLaunch = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  url: string;
  projectId: string;
  root: string;
};

const HELP = `proofloop open <dir>
  Start proofloopd, then the Next server, and open the browser.
  The page calls the daemon. It does not host the loop.

proofloop ui --root <dir>
  Same local server, without assuming the shell's current directory.

proofloop init [dir]
  Write proofloop.yaml. Suggestions come from package.json or Python metadata.
  Runtime reads that file and does not detect commands on its own.

proofloop run [--root <dir>] [--accept branch|apply-uncommitted] <goal>
  Ask proofloopd to run the loop and write .proofloop/proofs/<id>.json.
  Starts a daemon when PROOFLOOP_DAEMON_URL is unset. Accept defaults to a
  proofloop/ branch. The current checkout stays clean unless --accept
  apply-uncommitted is set. Discard removes a failed worktree.

proofloop daemon --root <dir> [--port <n>]
  Own runs, locks, approvals, and the decision record on 127.0.0.1.
  The same process is what \`proofloopd\` starts.
`;

export function parseCliArgs(argv: string[]): ParsedCli {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    return { command: "help" };
  }
  if (command === "open") {
    const root = rest[0];
    if (!root || root.startsWith("-")) {
      throw new SessionError("proofloop open needs a directory. Example: proofloop open .");
    }
    return { command: "open", root };
  }
  if (command === "init") {
    const root = rest[0] && !rest[0].startsWith("-") ? rest[0] : ".";
    return { command: "init", root };
  }
  if (command === "run") {
    return parseRun(rest);
  }
  if (command === "daemon") {
    return parseDaemon(rest);
  }
  if (command === "ui") {
    const index = rest.indexOf("--root");
    const root = index === -1 ? undefined : rest[index + 1];
    if (!root || root.startsWith("-")) {
      throw new SessionError("proofloop ui needs --root <dir>.");
    }
    return { command: "ui", root };
  }
  throw new SessionError(`Unknown command "${command}". Try: proofloop open <dir>`);
}

export function buildServerLaunch(options: {
  root: string;
  packageRoot: string;
  projectId?: string;
  port?: number;
  host?: string;
  token?: string;
  env?: NodeJS.ProcessEnv;
}): ServerLaunch {
  const root = canonicalizeRoot(options.root);
  const projectId = options.projectId ?? createProjectId();
  const port = options.port ?? 38471;
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new SessionError("The local server only binds to loopback.");
  }
  const token = options.token ?? (options.env?.PROOFLOOP_TOKEN?.trim() || createLaunchToken());
  const nextBin = path.join(options.packageRoot, "node_modules", "next", "dist", "bin", "next");
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    PROOFLOOP_ROOT: root,
    PROOFLOOP_PROJECT_ID: projectId,
    PROOFLOOP_PORT: String(port),
    PROOFLOOP_HOST: host,
    PROOFLOOP_TOKEN: token,
  };
  return {
    command: process.execPath,
    args: [nextBin, "dev", "-H", host, "-p", String(port)],
    cwd: options.packageRoot,
    env,
    url: `http://${host}:${port}`,
    projectId,
    root,
  };
}

export type CliIo = {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  open: (url: string) => void;
  spawn: (launch: ServerLaunch) => ChildProcess;
  wait: (url: string, child: ChildProcess) => Promise<void>;
  packageRoot: string;
  env: NodeJS.ProcessEnv;
};

export function defaultCliIo(packageRoot: string): CliIo {
  return {
    packageRoot,
    env: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    open: openBrowser,
    spawn: (launch) =>
      spawn(launch.command, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        stdio: "inherit",
      }),
    wait: waitForHttp,
  };
}

export async function main(argv: string[], io?: Partial<CliIo>): Promise<number> {
  const packageRoot = io?.packageRoot ?? process.cwd();
  const runtime: CliIo = { ...defaultCliIo(packageRoot), ...io, packageRoot };
  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    runtime.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (parsed.command === "help") {
    runtime.stdout(HELP.trimEnd());
    return 0;
  }
  if (parsed.command === "run") {
    try {
      const daemonUrl = runtime.env.PROOFLOOP_DAEMON_URL?.trim();
      const outcome = await runHeadless({
        root: parsed.root,
        goal: parsed.goal,
        accept: parsed.accept,
        ...(daemonUrl
          ? {
              daemon: {
                baseUrl: daemonUrl,
                token: runtime.env.PROOFLOOP_TOKEN?.trim() ?? "",
                projectId: runtime.env.PROOFLOOP_PROJECT_ID?.trim() ?? "",
              },
            }
          : {}),
      });
      if (outcome.proofFile) runtime.stdout(outcome.proofFile);
      if (outcome.branch) runtime.stdout(outcome.branch);
      if (outcome.error) runtime.stderr(outcome.error);
      runtime.stdout(outcome.status);
      return outcome.code;
    } catch (error) {
      runtime.stderr(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (parsed.command === "daemon") {
    try {
      const daemon = await startDaemon({
        root: parsed.root,
        port: parsed.port ?? 38473,
        token: runtime.env.PROOFLOOP_TOKEN?.trim() || undefined,
      });
      runtime.stdout(`proofloopd ${daemon.url}`);
      runtime.stdout(`project ${daemon.projectId}`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          void daemon.close().finally(resolve);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      return 0;
    } catch (error) {
      runtime.stderr(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (parsed.command === "init") {
    try {
      const root = canonicalizeRoot(parsed.root);
      const wrote = initProject(root);
      runtime.stdout(`Wrote ${wrote.file}`);
      for (const reason of wrote.reasons) runtime.stdout(reason);
      return 0;
    } catch (error) {
      runtime.stderr(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  let launch: ServerLaunch;
  try {
    launch = buildServerLaunch({
      root: parsed.root,
      packageRoot: runtime.packageRoot,
      env: runtime.env,
      port: portFromEnv(runtime.env),
    });
  } catch (error) {
    runtime.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
  let daemon: DaemonHandle | null = null;
  try {
    if (!launch.env.PROOFLOOP_DAEMON_URL?.trim()) {
      daemon = await startDaemon({
        root: launch.root,
        token: launch.env.PROOFLOOP_TOKEN,
        projectId: launch.projectId,
        port: 0,
      });
      launch = {
        ...launch,
        env: { ...launch.env, PROOFLOOP_DAEMON_URL: daemon.url },
      };
    }
  } catch (error) {
    runtime.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
  runtime.stdout(`ProofLoop session ${launch.projectId}`);
  runtime.stdout(launch.url);
  const child = runtime.spawn(launch);
  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    if (daemon) await daemon.close();
  };
  const onSignal = () => {
    void shutdown();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await runtime.wait(launch.url, child);
  } catch (error) {
    runtime.stderr(error instanceof Error ? error.message : String(error));
    await shutdown();
    return 1;
  }
  runtime.open(launch.url);
  return await new Promise<number>((resolve) => {
    child.on("exit", (code) => {
      void shutdown().finally(() => resolve(code ?? 0));
    });
  });
}

function parseRun(rest: string[]): ParsedCli {
  let root = ".";
  let accept: AcceptStrategy = "branch";
  const goalParts: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--root") {
      root = rest[index + 1] ?? "";
      index += 1;
      if (!root || root.startsWith("-")) throw new SessionError("proofloop run needs --root <dir>.");
      continue;
    }
    if (arg === "--accept") {
      const value = rest[index + 1];
      index += 1;
      if (value !== "branch" && value !== "apply-uncommitted") {
        throw new SessionError("proofloop run --accept must be branch or apply-uncommitted.");
      }
      accept = value;
      continue;
    }
    if (arg.startsWith("-")) throw new SessionError(`Unknown flag "${arg}".`);
    goalParts.push(arg);
  }
  const goal = goalParts.join(" ").trim();
  if (!goal) {
    throw new SessionError('proofloop run needs a goal. Example: proofloop run --root . "Make the tests pass"');
  }
  return { command: "run", root, goal, accept };
}

function parseDaemon(rest: string[]): ParsedCli {
  let root = ".";
  let port: number | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--root") {
      root = rest[index + 1] ?? "";
      index += 1;
      if (!root || root.startsWith("-")) throw new SessionError("proofloop daemon needs --root <dir>.");
      continue;
    }
    if (arg === "--port") {
      const value = Number(rest[index + 1]);
      index += 1;
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        throw new SessionError("proofloop daemon --port must be a port number.");
      }
      port = value;
      continue;
    }
    if (arg.startsWith("-")) throw new SessionError(`Unknown flag "${arg}".`);
    root = arg;
  }
  return { command: "daemon", root, port };
}

function portFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.PROOFLOOP_PORT;
  if (!raw) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SessionError("PROOFLOOP_PORT must be a port number.");
  }
  return port;
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {
    process.stdout.write(`Open ${url}\n`);
  });
  child.unref();
}

async function waitForHttp(url: string, child: ChildProcess): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 60_000) {
    if (child.exitCode !== null) {
      throw new Error("The local server exited before it was ready.");
    }
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      // The server is still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The local server did not start.");
}

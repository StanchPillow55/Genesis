#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const child = spawn(
  process.execPath,
  ["--import", import.meta.resolve("tsx"), path.join(root, "src/cli.ts"), "daemon", ...process.argv.slice(2)],
  { stdio: "inherit", cwd: process.cwd(), env: process.env },
);
child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

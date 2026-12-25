import { anyGlobMatches } from "./globs";

const MAX_FILES = 40;
const MAX_BYTES = 50_000;

const PATH_PATTERN =
  /(?:^|[\s"'`(])((?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]+)(?::\d+)?/g;

export type ContextFile = {
  path: string;
  contents: string;
};

export type ContextHints = {
  goal: string;
  verifierOutput: string;
  changedPaths: string[];
  /** Paths the contract lets the agent change. */
  writeGlobs?: string[];
};

/**
 * Most relevant first: named by the verifier, already changed, named in the goal, next to
 * one of those and writable, next to one or writable, then the rest by path.
 */
export function rankPaths(paths: string[], hints: ContextHints): string[] {
  const mentioned = new Set(pathsIn(hints.verifierOutput));
  const changed = new Set(hints.changedPaths);
  const first = new Map<string, number>();
  for (const file of paths) {
    const score = directRank(file, mentioned, changed, hints.goal);
    if (score !== null) first.set(file, score);
  }
  const near = new Set([...first.keys()].map(folder).filter((dir) => dir !== ""));
  const globs = hints.writeGlobs ?? [];
  const rank = new Map(
    paths.map((file) => {
      const direct = first.get(file);
      if (direct !== undefined) return [file, direct];
      const hits = Number(near.has(folder(file))) + Number(globs.length > 0 && anyGlobMatches(globs, file));
      return [file, 5 - hits];
    }),
  );
  return [...paths].sort(
    (left, right) => (rank.get(left) ?? 5) - (rank.get(right) ?? 5) || left.localeCompare(right),
  );
}

export function selectContext(input: ContextHints & { files: ContextFile[] }): ContextFile[] {
  const byPath = new Map<string, ContextFile>();
  for (const file of input.files) {
    if (!file.path || file.contents.includes("\u0000") || file.contents.length > MAX_BYTES) continue;
    if (!byPath.has(file.path)) byPath.set(file.path, file);
  }

  const ranked = rankPaths([...byPath.keys()], input).flatMap((file) => byPath.get(file) ?? []);

  const selected: ContextFile[] = [];
  let bytes = 0;
  const manifestBody = [...byPath.keys()].sort().join("\n");
  const manifest: ContextFile = {
    path: "proofloop-manifest.txt",
    contents: manifestBody.length > 4_000 ? `${manifestBody.slice(0, 4_000)}\n…` : manifestBody,
  };
  const manifestBytes = manifest.contents.length;

  for (const file of ranked) {
    if (selected.length >= MAX_FILES - 1) break;
    if (bytes + file.contents.length + manifestBytes > MAX_BYTES) continue;
    selected.push(file);
    bytes += file.contents.length;
  }
  if (selected.length < MAX_FILES && bytes + manifestBytes <= MAX_BYTES && manifest.contents.length > 0) {
    selected.push(manifest);
  }
  return selected;
}

function directRank(
  file: string,
  mentioned: Set<string>,
  changed: Set<string>,
  goal: string,
): number | null {
  if (mentioned.has(file) || [...mentioned].some((entry) => entry.endsWith(`/${file}`) || file.endsWith(`/${entry}`))) {
    return 0;
  }
  if (changed.has(file)) return 1;
  if (goalNames(goal, file)) return 2;
  return null;
}

function folder(file: string): string {
  return file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
}

function goalNames(goal: string, file: string): boolean {
  const base = file.split("/").at(-1) ?? file;
  return goal.includes(file) || goal.includes(base);
}

function pathsIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PATH_PATTERN)) {
    const value = match[1];
    if (!value || found.includes(value)) continue;
    found.push(value);
  }
  return found;
}

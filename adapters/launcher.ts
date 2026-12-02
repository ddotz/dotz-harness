import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

declare global {
  /** stdin the launcher already consumed. */
  var harnessStdin: string | undefined;
}

export const DOTZ_MARKERS = ["DOTZ_RUNTIME", "DOTZ_LANE", "DOTZ_ORCHESTRATOR", "DOTZ_AGY_HOOK"];

const pluginData = () => process.env.PLUGIN_DATA || join(homedir(), ".gemini/antigravity/plugin_data/harness-foundation");

const HOSTS = {
  claude: {
    cache: () => join(homedir(), ".claude/cache/harness"),
    log: (hook: string, problem: string) => {
      mkdirSync(join(homedir(), ".claude/hooks/logs"), { recursive: true });
      appendFileSync(join(homedir(), ".claude/hooks/logs/autonomy.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), hook: basename(hook, ".ts"), problem })}\n`);
    },
  },
  agy: {
    cache: () => join(pluginData(), "cache/harness"),
    log: (hook: string, problem: string) => {
      mkdirSync(join(pluginData(), "harness/logs"), { recursive: true });
      appendFileSync(join(pluginData(), "harness/logs/agy-hooks-errors.log"), `[${new Date().toISOString()}] ${basename(hook)}: ${problem}\n`);
    },
  },
};
type Host = keyof typeof HOSTS;
const isHost = (name: string): name is Host => Object.hasOwn(HOSTS, name);

const ALLOW: Record<string, string> = {
  "claude/bash-guard.ts": "",
  "claude/bash-outcome.ts": "",
  "claude/done-gate.ts": "",
  "agy/hooks/pre-tool-use.ts": '{"decision":"allow"}',
  "agy/hooks/post-tool-use.ts": "{}",
  "agy/hooks/pre-invocation.ts": "{}",
  "agy/hooks/session-start.ts": "{}",
  "agy/hooks/stop.ts": "{}",
};

const AGY_LANE_PASSTHROUGH = new Set(["read_file", "view_file", "read", "grep_search", "find_by_name", "list_dir", "grep", "glob", "ask_question", "search_web", "search_marketplace", "list_plugin_accounts"]);
const LANE_PASSTHROUGH: Record<string, ReadonlySet<string>> = {
  "claude/done-gate.ts": new Set(["read", "grep", "glob", "todowrite", "taskcreate", "taskupdate", "tasklist", "taskget", "askuserquestion", "websearch", "webfetch", "skill", "toolsearch"]),
  "agy/hooks/pre-tool-use.ts": AGY_LANE_PASSTHROUGH,
  "agy/hooks/post-tool-use.ts": AGY_LANE_PASSTHROUGH,
};

const SHA = /^[0-9a-f]{40}$/;
const KEEP = 3;
const IN_USE_MS = 3_600_000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0];

export function repoPath(): string {
  if (process.env.HARNESS_REPO) return process.env.HARNESS_REPO;
  const config = join(import.meta.dir, "harness-repo");
  if (!existsSync(config)) throw new Error(`HARNESS_REPO is unset and ${config} does not exist`);
  return readFileSync(config, "utf8").trim();
}

/** HEAD of `repo`, read from .git first: spawning git (an xcrun shim on macOS) costs about 11 ms per hook call. */
function headSha(repo: string): string | undefined {
  const git = join(repo, ".git");
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");
  const head = read(join(git, "HEAD"));
  const ref = /^ref: (\S+)$/.exec(head)?.[1];
  const fast = ref === undefined ? head : read(join(git, ref)) || (read(join(git, "packed-refs")).split("\n").find(line => line.endsWith(` ${ref}`)) ?? "").slice(0, 40);
  if (SHA.test(fast)) return fast;
  const slow = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
  return SHA.test(slow) ? slow : undefined;
}

function snapshots(cache: string): { path: string; used: number }[] {
  if (!existsSync(cache)) return [];
  return readdirSync(cache)
    .filter(name => SHA.test(name))
    .map(name => ({ path: join(cache, name), used: statSync(join(cache, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.used - a.used);
}

function prune(cache: string, current: string): void {
  const idle = (path: string) => (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - IN_USE_MS;
  const leftovers = readdirSync(cache).filter(name => name.startsWith(".tmp-")).map(name => join(cache, name));
  for (const path of [...snapshots(cache).slice(KEEP).map(s => s.path), ...leftovers]) {
    if (path !== current && idle(path)) rmSync(path, { recursive: true, force: true });
  }
}

/** `<cache>/<sha>` holding agent/harness and adapters of that commit; its mtime marks when a hook last used it, so prune() leaves it alone for IN_USE_MS. */
function snapshot(repo: string, cache: string, sha: string): string | undefined {
  const dir = join(cache, sha);
  if (!existsSync(dir)) {
    mkdirSync(cache, { recursive: true });
    const tmp = join(cache, `.tmp-${sha}-${process.pid}-${Date.now()}`);
    mkdirSync(tmp);
    Bun.spawnSync(["sh", "-c", 'set -o pipefail; git -C "$1" archive "$2" agent/harness adapters | tar -x -C "$3"', "sh", repo, sha, tmp], { stdout: "ignore", stderr: "ignore" });
    if (existsSync(join(tmp, "agent/harness/gate")) && existsSync(join(tmp, "adapters/launcher.ts"))) {
      // why(vendor): git archive leaves out the untracked node_modules, and the core runs ast-grep from agent/harness/node_modules/.bin.
      if (existsSync(join(repo, "agent/harness/node_modules"))) symlinkSync(join(repo, "agent/harness/node_modules"), join(tmp, "agent/harness/node_modules"));
      try {
        renameSync(tmp, dir);
      } catch (error) {
        if (!existsSync(dir)) throw error;
      }
    }
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(dir)) return undefined;
    prune(cache, dir);
  }
  const now = new Date();
  utimesSync(dir, now, now);
  return dir;
}

// why(vendor): /usr/bin/git on macOS is an xcrun shim that adds about 19 ms to each git spawn, and a hook call spawns several.
function realGitFirst(cache: string): void {
  if (process.platform !== "darwin" || Bun.which("git") !== "/usr/bin/git") return;
  const dir = join(cache, "git-bin");
  if (!existsSync(join(dir, "git"))) {
    const found = Bun.spawnSync(["xcrun", "-f", "git"], { stdout: "pipe", stderr: "ignore" });
    const git = found.stdout.toString().trim();
    if (found.exitCode !== 0 || !git.startsWith("/") || !existsSync(git)) return;
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.git-${process.pid}`);
    rmSync(tmp, { force: true });
    symlinkSync(git, tmp);
    renameSync(tmp, join(dir, "git"));
  }
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
}

/** Where to load from, best first: the working tree when HARNESS_WORKING_TREE=1, the snapshot of HEAD, older snapshots. */
export function harnessRoots(repo: string = repoPath(), cache: string = HOSTS.claude.cache()): string[] {
  const sha = headSha(repo);
  const head = sha === undefined ? undefined : snapshot(repo, cache, sha);
  const older = snapshots(cache).map(s => s.path).filter(path => path !== head);
  return [...(process.env.HARNESS_WORKING_TREE === "1" ? [repo] : []), ...(head === undefined ? [] : [head]), ...older];
}

function toolName(text: string): string {
  try {
    const input: unknown = JSON.parse(text);
    if (typeof input !== "object" || input === null) return "";
    const call: unknown = Reflect.get(input, "toolCall");
    const name: unknown = Reflect.get(input, "tool_name") ?? (typeof call === "object" && call !== null ? Reflect.get(call, "name") : undefined);
    return typeof name === "string" ? name : "";
  } catch {
    return "";
  }
}

export const dotzNonLane = () => DOTZ_MARKERS.some(name => (process.env[name] ?? "") !== "") && !process.env.DOTZ_LANE;

/** Runs adapters/<host>/<path> from a HEAD snapshot and calls its main; if it can't load, logs and answers the hook's allow output (command scripts exit 1). */
export async function launch(script: string): Promise<void> {
  const host = script.split("/")[0];
  if (!isHost(host)) throw new Error(`launch: unknown host in ${script}; expected ${Object.keys(HOSTS).join(" or ")}`);
  const allow = ALLOW[script];
  const letThrough = (problem: string): never => {
    if (allow === undefined) {
      console.error(`harness-foundation: ${problem}`);
      process.exit(1);
    }
    HOSTS[host].log(script, `${problem}; let this call through`);
    if (allow) console.log(allow);
    process.exit(0);
  };
  const pass = () => {
    if (allow) console.log(allow);
    process.exit(0);
  };
  if (allow !== undefined && dotzNonLane()) pass();
  const readOnly = LANE_PASSTHROUGH[script];
  if (readOnly && process.env.DOTZ_LANE) {
    globalThis.harnessStdin = await Bun.stdin.text();
    if (readOnly.has(toolName(globalThis.harnessStdin).toLowerCase())) pass();
  }
  const skipped: string[] = [];
  let roots: string[];
  let repo = "";
  try {
    repo = repoPath();
    roots = harnessRoots(repo, HOSTS[host].cache());
  } catch (error) {
    skipped.push(`snapshot of ${repo || "the repo"}: ${message(error)}`);
    roots = snapshots(HOSTS[host].cache()).map(s => s.path);
  }
  if (repo) process.env.HARNESS_REPO = repo;
  try {
    realGitFirst(HOSTS[host].cache());
  } catch (error) {
    HOSTS[host].log(script, `kept the git on PATH: ${message(error)}`);
  }
  for (const root of roots) {
    let mod: { main?: () => unknown };
    try {
      mod = await import(join(root, "adapters", script));
    } catch (error) {
      skipped.push(`${root}: ${message(error)}`);
      continue;
    }
    if (skipped.length > 0) HOSTS[host].log(script, `loaded ${root} because ${skipped.join(" | ")}`);
    if (typeof mod.main === "function") await mod.main();
    return;
  }
  letThrough(`harness-foundation could not be loaded (${skipped.join(" | ") || `no commit at ${repo} and no snapshot in ${HOSTS[host].cache()}`})`);
}

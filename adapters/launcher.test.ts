import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOTZ_MARKERS, harnessRoots } from "./launcher.ts";

const REPO = join(import.meta.dir, "..");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "harness-launcher-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const quiet = { HARNESS_WORKING_TREE: "", HARNESS_REPO: "", HARNESS_AGENT_HOME: "", DONE_GATE_DISABLED: "", ...Object.fromEntries(DOTZ_MARKERS.map(name => [name, ""])) };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, ...gitEnv } }).toString().trim();

const PLUGIN = ".gemini/config/plugins/harness-foundation";

/** A committed copy of this tree's core and adapters, and a home whose host dirs that copy's install.ts filled. */
function fixture(): { repo: string; home: string; sha: string; env: Record<string, string> } {
  const repo = mkdtempSync(join(scratch, "repo-"));
  execFileSync("sh", ["-c", 'tar -c --exclude node_modules -C "$1" agent/harness adapters | tar -x -C "$2"', "sh", REPO, repo]);
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "harness");
  symlinkSync(join(REPO, "agent/harness/node_modules"), join(repo, "agent/harness/node_modules"));
  const home = mkdtempSync(join(scratch, "home-"));
  execFileSync("bun", [join(repo, "adapters/install.ts")], { env: { ...process.env, HOME: home } });
  return { repo, home, sha: git(repo, "rev-parse", "HEAD"), env: { HOME: home, PLUGIN_ROOT: join(home, PLUGIN), PLUGIN_DATA: join(home, "plugin-data") } };
}

function run(file: string, input: object, env: Record<string, string>, ...args: string[]) {
  const result = Bun.spawnSync(["bun", file, ...args], { stdin: Buffer.from(JSON.stringify(input)), env: { ...process.env, ...gitEnv, ...quiet, ...env } });
  return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString() };
}

const bash = (command: string, env: Record<string, string>, session = "s") => run(join(env.HOME, ".claude/hooks/bash-guard.ts"), { tool_name: "Bash", tool_input: { command }, cwd: "/tmp", session_id: session }, env);
const agyPre = (command: string, env: Record<string, string>) => run(join(env.HOME, PLUGIN, "hooks/pre-tool-use.ts"), { conversationId: "c", cwd: "/tmp", toolCall: { id: "t", name: "run_command", args: { CommandLine: command } } }, env);
const snapshotsIn = (cache: string) => readdirSync(cache).filter(name => /^[0-9a-f]{40}$/.test(name));
const logOf = (home: string) => (existsSync(join(home, ".claude/hooks/logs/autonomy.jsonl")) ? readFileSync(join(home, ".claude/hooks/logs/autonomy.jsonl"), "utf8") : "");
const agyLogOf = (env: Record<string, string>) => (existsSync(join(env.PLUGIN_DATA, "harness/logs/agy-hooks-errors.log")) ? readFileSync(join(env.PLUGIN_DATA, "harness/logs/agy-hooks-errors.log"), "utf8") : "");

function workRepo(home: string): string {
  const dir = mkdtempSync(join(home, "work-"));
  writeFileSync(join(dir, "add.ts"), "export function add(a: number, b: number): number {\n\treturn a + b;\n}\n");
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function commentTurn(env: Record<string, string>, dir: string, session: string) {
  const gate = join(env.HOME, ".claude/hooks/done-gate.ts");
  const call = { session_id: session, cwd: dir, tool_name: "Edit", tool_input: { file_path: join(dir, "add.ts") } };
  expect(run(gate, { session_id: session, cwd: dir, prompt: "add.ts 고쳐줘" }, env, "prompt").code).toBe(0);
  expect(run(gate, call, env, "pre").code).toBe(0);
  writeFileSync(join(dir, "add.ts"), "export function add(a: number, b: number): number {\n\t// add them\n\treturn a + b;\n}\n");
  expect(run(gate, call, env, "post").code).toBe(0);
  return run(gate, { session_id: session, cwd: dir, last_assistant_message: "고쳤습니다.", background_tasks: [] }, env, "stop");
}

test("a half-edited working tree does not reach the hooks of either host: they load the snapshot of HEAD, with ast-grep linked in", () => {
  const { repo, home, sha, env } = fixture();
  for (const file of ["agent/harness/hosts/stop.ts", "agent/harness/guard/deletion.ts", "adapters/claude/done-gate.ts"]) writeFileSync(join(repo, file), "export const = ;\n");
  expect(bash("ls", env).code).toBe(0);
  expect(bash("rm -rf ~/.ssh", env).code).toBe(2);
  const stop = commentTurn(env, workRepo(home), "s-half");
  expect(stop.code).toBe(0);
  expect(JSON.parse(stop.out).decision).toBe("block");
  expect(snapshotsIn(join(home, ".claude/cache/harness"))).toEqual([sha]);
  expect(existsSync(join(home, ".claude/cache/harness", sha, "agent/harness/node_modules/.bin/ast-grep"))).toBe(true);
  expect(logOf(home)).not.toContain("problem");
  expect(JSON.parse(agyPre("ls", env).out).decision).toBe("allow");
  expect(JSON.parse(agyPre("rm -rf ~/.ssh", env).out).decision).toBe("deny");
  expect(snapshotsIn(join(env.PLUGIN_DATA, "cache/harness"))).toEqual([sha]);
  expect(agyLogOf(env)).toBe("");
});

test("a commit that cannot be extracted keeps the last good snapshot in use", () => {
  const { repo, home, sha, env } = fixture();
  expect(bash("ls", env).code).toBe(0);
  git(repo, "rm", "-rqf", "agent/harness");
  git(repo, "commit", "-qm", "drop harness");
  expect(bash("ls", env).code).toBe(0);
  expect(bash("rm -rf ~/.ssh", env).code).toBe(2);
  expect(snapshotsIn(join(home, ".claude/cache/harness"))).toEqual([sha]);
});

test("hooks extracting the same commit at once all load it and leave one snapshot", async () => {
  const { home, sha, env } = fixture();
  const runs = Array.from({ length: 6 }, () =>
    Bun.spawn(["bun", join(home, ".claude/hooks/bash-guard.ts")], {
      stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf ~/.ssh" }, cwd: "/tmp", session_id: "s" })),
      env: { ...process.env, ...quiet, ...env },
      stderr: "pipe",
    }).exited,
  );
  expect(await Promise.all(runs)).toEqual([2, 2, 2, 2, 2, 2]);
  expect(snapshotsIn(join(home, ".claude/cache/harness"))).toEqual([sha]);
});

test("old snapshots are pruned past the three most recent, never one used within the hour", () => {
  const { repo, home, sha } = fixture();
  const cache = join(home, ".claude/cache/harness");
  const old = new Date(Date.now() - 2 * 3_600_000);
  const fake = (digit: string, at: Date) => {
    mkdirSync(join(cache, digit.repeat(40)), { recursive: true });
    utimesSync(join(cache, digit.repeat(40)), at, at);
  };
  for (const digit of ["1", "2", "3", "4"]) fake(digit, old);
  fake("5", new Date());
  harnessRoots(repo, cache);
  const left = snapshotsIn(cache);
  expect(left.length).toBe(3);
  expect(left).toContain(sha);
  expect(left).toContain("5".repeat(40));
});

test("a history line cut short is skipped with one log line, and the guard still refuses", () => {
  const { home, env } = fixture();
  mkdirSync(join(home, ".claude/hooks/state"), { recursive: true });
  writeFileSync(join(home, ".claude/hooks/state/bash-s-cut.jsonl"), '{"command":"ls","exitCode":0,"firstErrorLine":""}\n{"command":"bun te');
  expect(bash("rm -rf ~/.claude/settings.json", env, "s-cut").code).toBe(2);
  expect(logOf(home)).toContain("unparsable line");
});

test("a broken done-gate state file is replaced by fresh state with one log line, and the gate still judges", () => {
  const { home, env } = fixture();
  mkdirSync(join(home, ".claude/hooks/state"), { recursive: true });
  writeFileSync(join(home, ".claude/hooks/state/done-gate-s-broken.json"), '{"version":3,"gate":{"base');
  const stop = commentTurn(env, workRepo(home), "s-broken");
  expect(stop.code).toBe(0);
  expect(JSON.parse(stop.out).decision).toBe("block");
  expect(logOf(home).match(/fresh state/g)?.length).toBe(1);
});

test("with no snapshot to load, each hook logs one line and lets the call through", () => {
  const { home, env } = fixture();
  for (const dir of [".claude/hooks", `${PLUGIN}/hooks`]) writeFileSync(join(home, dir, "harness-repo"), join(scratch, "no-repo"));
  expect(bash("rm -rf ~/.ssh", env).code).toBe(0);
  expect(run(join(home, ".claude/hooks/done-gate.ts"), { session_id: "s", last_assistant_message: "끝" }, env, "stop").code).toBe(0);
  const lines = logOf(home).trim().split("\n");
  expect(lines.length).toBe(2);
  expect(lines.every(line => line.includes("let this call through"))).toBe(true);
  expect(agyPre("rm -rf ~/.ssh", env).out).toBe('{"decision":"allow"}');
  expect(agyLogOf(env).trim().split("\n")).toHaveLength(1);
});

test("a dotz session outside a lane gets the allow output at once, with no snapshot; a lane is guarded", () => {
  const { home, env } = fixture();
  for (const marker of ["DOTZ_ORCHESTRATOR", "DOTZ_AGY_HOOK", "DOTZ_RUNTIME"]) {
    expect(bash("rm -rf ~/.ssh", { ...env, [marker]: "1" }).code).toBe(0);
    expect(agyPre("rm -rf ~/.ssh", { ...env, [marker]: "1" }).out).toBe('{"decision":"allow"}');
  }
  expect(existsSync(join(home, ".claude/cache"))).toBe(false);
  expect(existsSync(join(env.PLUGIN_DATA, "cache"))).toBe(false);
  expect(bash("rm -rf ~/.ssh", { ...env, DOTZ_RUNTIME: "claude", DOTZ_LANE: "x" }).code).toBe(2);
  expect(JSON.parse(agyPre("rm -rf ~/.ssh", { ...env, DOTZ_AGY_HOOK: "1", DOTZ_LANE: "x" }).out).decision).toBe("deny");
});

test("the launcher's dotz markers are the ones the core's inDotz() reads", () => {
  const source = readFileSync(join(REPO, "agent/harness/gate/host.ts"), "utf8");
  const body = /export function inDotz\(\)[^{]*\{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
  expect([...body.matchAll(/"(DOTZ_\w+)"/g)].map(m => m[1]).sort()).toEqual([...DOTZ_MARKERS].sort());
});

test("in a dotz lane a read-only tool is let through before anything loads; a shell call and an unknown tool are guarded", () => {
  const { home, env } = fixture();
  const lane = { ...env, DOTZ_AGY_HOOK: "1", DOTZ_LANE: "x" };
  const call = (hook: string, name: string, args: object) => run(join(home, PLUGIN, "hooks", hook), { conversationId: "c", cwd: "/tmp", toolCall: { id: "t", name, args } }, lane);
  expect(call("pre-tool-use.ts", "view_file", { AbsolutePath: "/tmp/x" }).out).toBe('{"decision":"allow"}');
  expect(call("post-tool-use.ts", "grep_search", { Query: "x" }).out).toBe("{}");
  expect(run(join(home, ".claude/hooks/done-gate.ts"), { session_id: "s", tool_name: "Read", tool_input: { file_path: "/tmp/x" } }, lane, "post").code).toBe(0);
  expect(existsSync(join(env.PLUGIN_DATA, "cache"))).toBe(false);
  expect(existsSync(join(home, ".claude/cache"))).toBe(false);
  expect(JSON.parse(call("pre-tool-use.ts", "run_command", { CommandLine: "rm -rf ~/.ssh" }).out).decision).toBe("deny");
  call("post-tool-use.ts", "some_new_tool", {});
  expect(readdirSync(join(env.PLUGIN_DATA, "state"))).toContain("c.json");
});

test.if(process.platform === "darwin")("on macOS the hooks run the real git, not the xcrun shim, and relink it when its target is gone", () => {
  const { home, env: base } = fixture();
  // why: inside a git hook git puts its own exec path first, so the shim is not what PATH finds and the launcher has nothing to do.
  const env = { ...base, PATH: `/usr/bin:/bin:${process.execPath.slice(0, process.execPath.lastIndexOf("/"))}` };
  const link = join(home, ".claude/cache/harness/git-bin/git");
  expect(bash("ls", env).code).toBe(0);
  expect(realpathSync(link)).not.toBe("/usr/bin/git");
  rmSync(link);
  symlinkSync(join(scratch, "gone"), link);
  expect(bash("rm -rf ~/.ssh", env).code).toBe(2);
  expect(existsSync(link)).toBe(true);
});

test("install.ts --verify passes on what install.ts wrote and names a hook file that differs", () => {
  const { repo, home } = fixture();
  const verify = () => Bun.spawnSync(["bun", join(repo, "adapters/install.ts"), "--verify"], { env: { ...process.env, ...gitEnv, ...quiet, HOME: home } });
  expect(verify().stdout.toString()).toContain("adapters verified");
  writeFileSync(join(home, ".claude/hooks/done-gate.ts"), "// old hook\n");
  const broken = verify();
  expect(broken.exitCode).toBe(1);
  expect(broken.stdout.toString()).toContain(`different ${join(home, ".claude/hooks/done-gate.ts")}`);
});

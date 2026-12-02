import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const hooks = (JSON.parse(readFileSync(join(import.meta.dir, "hooks.json"), "utf8")) as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> }).hooks;
const commands = Object.values(hooks).flatMap(groups => groups.flatMap(group => group.hooks.map(hook => hook.command)));
const scriptOf = (command: string) => /\$\{CLAUDE_PLUGIN_ROOT\}\/(\S+?\.ts)"/.exec(command)?.[1];

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "claude-plugin-hooks-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const home = join(scratch, "home");
const agentHome = join(scratch, "agent-home");
const cwd = join(scratch, "work");
for (const dir of [home, agentHome, cwd]) mkdirSync(dir);
const env: Record<string, string | undefined> = { ...process.env, HOME: home, HARNESS_AGENT_HOME: agentHome, CLAUDE_PLUGIN_ROOT: ROOT, HARNESS_REPO: "", HARNESS_WORKING_TREE: "", DONE_GATE_DISABLED: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
for (const name of ["DOTZ_RUNTIME", "DOTZ_LANE", "DOTZ_ORCHESTRATOR", "DOTZ_AGY_HOOK"]) delete env[name];

/** Runs the command hooks.json gives for `script` (and `arg`) through sh, as Claude Code would. */
function hook(script: string, arg: string, input: object): { code: number; err: string } {
  const command = commands.find(c => scriptOf(c) === `adapters/claude/${script}.ts` && (arg === "" ? c.endsWith('.ts"') : c.endsWith(` ${arg}`)));
  if (!command) throw new Error(`hooks.json has no command for ${script} ${arg}`);
  const run = Bun.spawnSync(["sh", "-c", command], { cwd, env, stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, err: run.stderr.toString() };
}

test("hooks.json wires exactly bash-guard, bash-outcome and done-gate, and each script exists", () => {
  const scripts = [...new Set(commands.map(scriptOf))].sort();
  expect(scripts).toEqual(["adapters/claude/bash-guard.ts", "adapters/claude/bash-outcome.ts", "adapters/claude/done-gate.ts"]);
  for (const script of scripts) expect(existsSync(join(ROOT, script ?? ""))).toBe(true);
});

test("run directly under a host's HARNESS_AGENT_HOME, the three scripts keep their state there and nothing in HOME", () => {
  const bash = (command: string) => ({ session_id: "s", cwd, tool_name: "Bash", tool_use_id: crypto.randomUUID(), tool_input: { command } });
  expect(hook("done-gate", "prompt", { session_id: "s", cwd, prompt: "hi" }).code).toBe(0);
  expect(hook("bash-guard", "", bash("npm install")).code).toBe(0);
  expect(hook("done-gate", "pre", bash("bun test")).code).toBe(0);
  for (let i = 0; i < 3; i++) expect(hook("bash-outcome", "", { ...bash("bun test"), hook_event_name: "PostToolUseFailure", error: "Exit code 1\nerror: boom" }).code).toBe(0);
  expect(hook("done-gate", "post", { ...bash("bun test"), hook_event_name: "PostToolUseFailure" }).code).toBe(0);
  const refused = hook("bash-guard", "", bash("bun test"));
  expect(refused.code).toBe(2);
  expect(refused.err).toContain("근본 원인");
  expect(hook("done-gate", "stop", { session_id: "s", cwd, last_assistant_message: "done", background_tasks: [] }).code).toBe(0);
  expect(readFileSync(join(agentHome, "claude-hooks/state/bash-s.jsonl"), "utf8").split("\n").filter(Boolean)).toHaveLength(3);
  expect(existsSync(join(agentHome, "claude-hooks/state/done-gate-s.json"))).toBe(true);
  expect(readdirSync(home)).toEqual([]);
});

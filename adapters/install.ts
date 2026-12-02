import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const REPO = realpathSync(join(import.meta.dir, ".."));
const LAUNCHER = readFileSync(join(import.meta.dir, "launcher.ts"), "utf8");
const stub = (launcher: string, script: string) => `import { launch } from "./${launcher}";\nawait launch("${script}");\n`;

export function plan(home: string, bun: string): { files: Record<string, string>; stale: string[] } {
  const claude = join(home, ".claude/hooks");
  const plugin = join(home, ".gemini/config/plugins/harness-foundation");
  const files: Record<string, string> = {
    [join(claude, "harness.ts")]: LAUNCHER,
    [join(claude, "harness-repo")]: `${REPO}\n`,
    [join(claude, "bash-guard.ts")]: stub("harness.ts", "claude/bash-guard.ts"),
    [join(claude, "bash-outcome.ts")]: stub("harness.ts", "claude/bash-outcome.ts"),
    [join(claude, "done-gate.ts")]: stub("harness.ts", "claude/done-gate.ts"),
    [join(plugin, "hooks/launcher.ts")]: LAUNCHER,
    [join(plugin, "hooks/harness-repo")]: `${REPO}\n`,
    [join(plugin, "hooks.json")]: readFileSync(join(import.meta.dir, "agy/hooks.json"), "utf8").replaceAll('"bun ', `"${bun} `),
    [join(plugin, "plugin.json")]: readFileSync(join(import.meta.dir, "agy/plugin.json"), "utf8"),
  };
  for (const hook of ["pre-tool-use", "post-tool-use", "pre-invocation", "session-start", "stop", "gate-ctl", "sync"]) {
    files[join(plugin, `hooks/${hook}.ts`)] = stub("launcher.ts", `agy/hooks/${hook}.ts`);
  }
  const stale = [...["harness.test.ts", "bash-guard.test.ts", "done-gate.test.ts"].map(f => join(claude, f)), join(plugin, "hooks/lib"), join(plugin, "hooks/tests")];
  return { files, stale };
}

function install(home: string): void {
  const { files, stale } = plan(home, process.execPath);
  for (const [path, text] of Object.entries(files)) {
    if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.installing`, text);
    renameSync(`${path}.installing`, path);
    console.log(`installed ${path}`);
  }
  for (const path of stale.filter(p => existsSync(p))) {
    rmSync(path, { recursive: true });
    console.log(`removed ${path}`);
  }
}

function verify(home: string): string[] {
  const { files, stale } = plan(home, process.execPath);
  const problems = [
    ...Object.entries(files).flatMap(([path, text]) => (!existsSync(path) ? [`missing ${path}`] : readFileSync(path, "utf8") !== text ? [`different ${path}`] : [])),
    ...stale.filter(p => existsSync(p)).map(p => `stale ${p}`),
  ];
  if (problems.length > 0) return problems;
  const env = { ...process.env, HARNESS_AGENT_HOME: "", DOTZ_RUNTIME: "", DOTZ_LANE: "", DOTZ_ORCHESTRATOR: "", DOTZ_AGY_HOOK: "" };
  const hook = (file: string, input: object) => Bun.spawnSync([process.execPath, file], { stdin: Buffer.from(JSON.stringify(input)), env, stdout: "pipe", stderr: "pipe" });
  const bash = (command: string) => hook(join(home, ".claude/hooks/bash-guard.ts"), { tool_name: "Bash", tool_input: { command }, cwd: "/tmp", session_id: "setup-verify" }).exitCode;
  if (bash("ls") !== 0 || bash("rm -rf ~/.ssh") !== 2) problems.push("claude: bash-guard.ts does not pass ls with exit 0 and refuse rm -rf ~/.ssh with exit 2");
  const marker = `true # setup-verify ${Date.now()}`;
  const recorded = hook(join(home, ".claude/hooks/bash-outcome.ts"), { tool_name: "Bash", hook_event_name: "PostToolUse", tool_input: { command: marker }, session_id: "setup-verify" }).exitCode;
  const history = join(home, ".claude/hooks/state/bash-setup-verify.jsonl");
  if (recorded !== 0 || !(existsSync(history) && readFileSync(history, "utf8").includes(marker))) problems.push(`claude: bash-outcome.ts does not exit 0 and record the command in ${history}`);
  const agy = (command: string) => hook(join(home, ".gemini/config/plugins/harness-foundation/hooks/pre-tool-use.ts"), { conversationId: "setup-verify", cwd: "/tmp", toolCall: { id: "v", name: "run_command", args: { CommandLine: command } } }).stdout.toString();
  if (!agy("ls").includes('"allow"') || !agy("rm -rf ~/.ssh").includes('"deny"')) problems.push("agy: pre-tool-use.ts does not allow ls and deny rm -rf ~/.ssh");
  return problems;
}

if (import.meta.main) {
  if (process.argv.includes("--verify")) {
    const problems = verify(homedir());
    for (const line of problems) console.log(line);
    console.log(problems.length === 0 ? "adapters verified" : `${problems.length} problem(s)`);
    process.exit(problems.length === 0 ? 0 : 1);
  }
  install(homedir());
}

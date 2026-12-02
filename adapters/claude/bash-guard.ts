// The harness reads a whole command and, when it holds `(`, `|` or `&`, keeps checking the old cwd after a `cd`;
// this wrapper walks top-level statements in order so a definite `cd` moves the cwd, and an unresolvable one
// (`cd $(mktemp -d)`) judges later relative paths as unknown instead of as the old cwd.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { deletionProblem } from "../../agent/harness/guard/deletion.ts";
import { failureStreak } from "../../agent/harness/guard/loops.ts";
import { machineRuleProblem, machineRules } from "../../agent/harness/guard/machine-rules.ts";
import { commandHead, shellSegments } from "../../agent/harness/guard/shell.ts";
import { historyFile, log, STATE_DIR } from "./log.ts";

const BUN_ONLY = "bun 전용 규칙: npm/pnpm/yarn/npx 대신 bun(`bun install`, `bun add`, `bun add -g`, `bunx`)을 쓰세요.";
const NO_PLAYWRIGHT = "Playwright 브라우저 설치 금지: 웹 작업은 aside CLI를 쓰세요.";
const NODE_PMS = new Set(["npm", "pnpm", "pnpx", "yarn", "npx"]);
const UNKNOWN_CWD = "/nonexistent/unknown-cwd";
const NEUTRAL = "/tmp/claude-allowed";

/** Subpaths of ~/.claude that hold caches, logs and temporary session records; deleting them is routine cleanup. */
const ALLOWED_UNDER_CLAUDE: RegExp[] = [
  /^(?:cache|debug|telemetry|paste-cache|shell-snapshots|session-env|backups|harness-skills)(?:\/|$)/,
  /^plugins\/(?:cache|data|marketplaces)(?:\/|$)/,
  /^hooks\/(?:state|logs)(?:\/|$)/,
  /^projects\/-(?:private-tmp|private-var-folders|tmp|Users-[^/]+-tmp)[^/]*(?:\/|$)/,
];

/** Top-level statements of a command: split on `;`, `&&`, `||` and newlines outside quotes, `$( )`, `( )` and backticks. */
export function statements(command: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "\\") { i++; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; continue; }
    const doc = c === "<" && command[i + 1] === "<" && command[i + 2] !== "<" ? /^<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2/.exec(command.slice(i)) : null;
    if (doc) {
      // A heredoc body is data of its statement: skip to the line that closes it.
      const bodyStart = command.indexOf("\n", i);
      if (bodyStart < 0) break;
      const lines = command.slice(bodyStart + 1).split("\n");
      let offset = bodyStart + 1;
      for (const line of lines) {
        offset += line.length + 1;
        if ((doc[1] ? line.trim() : line) === doc[3]) break;
      }
      i = offset - 2;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === ";" || c === "\n" || ((c === "&" || c === "|") && command[i + 1] === c))) {
      out.push(command.slice(start, i));
      if (c !== ";" && c !== "\n") i++;
      start = i + 1;
    }
  }
  out.push(command.slice(start));
  return out.map(s => s.trim()).filter(Boolean);
}

const unquote = (w: string) => w.replace(/^(['"])(.*)\1$/s, "$2");
const isPipeline = (s: string) => /(?<![|&])\|(?!\|)|(?<![&>])&(?![&>])/.test(s.replace(/'[^']*'|"[^"]*"/g, ""));

/** Replaces each ~/.claude path in an allowed cache or temp subpath with a neutral path, so the protected-path rule skips it. */
export function neutralizeAllowed(text: string, home: string): string {
  const prefixes = ["~", "\\$HOME", "\\$\\{HOME\\}", home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")].join("|");
  return text.replace(new RegExp(`(["']?)(?:${prefixes})/\\.claude/([^\\s'";&|)]+)\\1`, "g"), (all, q: string, sub: string) =>
    ALLOWED_UNDER_CLAUDE.some(re => re.test(sub)) ? `${q}${NEUTRAL}/${sub}${q}` : all,
  );
}

/** Where a `cd` statement leaves the shell: a path, or undefined when the target cannot be known. */
function cdTarget(statement: string, cwd: string | undefined, vars: Map<string, string | undefined>, home: string): string | undefined | "not-cd" {
  const m = /^(?:builtin\s+)?(cd|pushd)(?:\s+(.*))?$/s.exec(statement);
  if (!m || isPipeline(statement)) return "not-cd";
  const arg = (m[2] ?? "").trim().split(/\s+/).filter(a => !a.startsWith("-") || a === "-")[0];
  if (arg === undefined) return home;
  if (arg === "-") return undefined;
  let text = unquote(arg).replace(/\$\{?HOME\}?/g, home).replace(/^~(?=\/|$)/, home);
  text = text.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name: string) => (vars.has(name) ? (vars.get(name) ?? "\0") : all));
  if (/[$`\0]/.test(text)) return undefined;
  if (text.startsWith("/")) return posix.normalize(text);
  return cwd === undefined ? undefined : posix.resolve(cwd, text);
}

export function problem(command: string, cwd: string, home: string, history: { command: string; exitCode: number; firstErrorLine: string }[] = []): string | undefined {
  const { bunOnly, noChrome } = machineRules();
  for (const { words } of bunOnly || noChrome ? shellSegments(command) : []) {
    const found = commandHead(words);
    if (!found) continue;
    const args: string[] = found.args.map(a => a.text);
    if (bunOnly && NODE_PMS.has(found.name)) return BUN_ONLY;
    if (!noChrome) continue;
    const runner = ["bunx", "bun"].includes(found.name) ? args.filter(a => !a.startsWith("-") && a !== "x") : [];
    const pw = found.name === "playwright" ? args : runner[0]?.startsWith("playwright") || runner[0] === "@playwright/test" ? runner.slice(1) : [];
    if (pw.filter(a => !a.startsWith("-"))[0] === "install") return NO_PLAYWRIGHT;
  }
  const machine = machineRuleProblem(command);
  if (machine) return machine;
  const streak = failureStreak(history, command).block;
  if (streak) return streak;
  return deletionIn(command, cwd, new Map(), home);
}

/** Walks the top-level statements: a definite `cd` moves the cwd, a `( ... )` subshell is walked on its own copy. */
function deletionIn(command: string, cwd: string | undefined, outer: Map<string, string | undefined>, home: string): string | undefined {
  let at = cwd;
  const vars = new Map(outer);
  for (const raw of statements(command)) {
    const statement = raw.replace(/^(?:(?:do|then|else|elif|if|while|until|\{|!)\s+)+/, "");
    if (/^(?:done|fi|esac|\}|then|do|else)$/.test(statement)) continue;
    const loop = /^(?:for|select)\s+([A-Za-z_]\w*)\s+in\b/.exec(statement);
    if (loop) {
      vars.set(loop[1], undefined);
      continue;
    }
    const sub = /^\(([\s\S]*)\)$/.exec(statement);
    if (sub && !isPipeline(statement)) {
      const found = deletionIn(sub[1], at, vars, home);
      if (found) return found;
      continue;
    }
    const assign = /^([A-Za-z_]\w*)=(\S*)$/.exec(statement);
    if (assign) {
      const value = unquote(assign[2]).replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, n: string) => (vars.has(n) ? (vars.get(n) ?? "\0") : all));
      vars.set(assign[1], /[$`\0(]/.test(value) ? undefined : value);
      continue;
    }
    const next = cdTarget(statement, at, vars, home);
    if (next !== "not-cd") {
      at = next;
      continue;
    }
    const expanded = statement.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, n: string) => vars.get(n) ?? all);
    const found = deletionProblem(neutralizeAllowed(expanded, home), at ?? UNKNOWN_CWD, home);
    if (found) return found;
  }
  return undefined;
}

export function readHistory(session: string): { command: string; exitCode: number; firstErrorLine: string }[] {
  const file = historyFile(session);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-20);
  const rows = lines.flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  if (rows.length < lines.length) log({ hook: "bash-guard", session, problem: `skipped ${lines.length - rows.length} unparsable line(s) of ${file}` });
  return rows;
}

export async function main(): Promise<void> {
  const input = JSON.parse(globalThis.harnessStdin ?? (await Bun.stdin.text()));
  if (input.tool_name !== "Bash") process.exit(0);
  const session = String(input.session_id ?? "");
  process.env.HARNESS_AGENT_HOME ||= join(STATE_DIR, "harness-home");
  const found = problem(String(input.tool_input?.command ?? ""), input.cwd || process.cwd(), homedir(), readHistory(session));
  if (found) {
    console.error(found);
    process.exit(2);
  }
}

if (import.meta.main) await main();

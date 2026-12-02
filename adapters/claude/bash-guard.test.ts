import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neutralizeAllowed, problem, statements } from "./bash-guard.ts";

process.env.HARNESS_AGENT_HOME = mkdtempSync(join(tmpdir(), "bash-guard-home-"));
mkdirSync(join(process.env.HARNESS_AGENT_HOME, "harness"));
writeFileSync(join(process.env.HARNESS_AGENT_HOME, "harness/machine-rules.json"), '{"bunOnly": true, "noChrome": true}');
const home = "/Users/user";
const claude = `${home}/.claude`;
const blocked = (cmd: string, cwd = "/tmp") => problem(cmd, cwd, home) !== undefined;

test("node package managers are refused, bun passes", () => {
  for (const cmd of ["npm --version", "npm install", "cd x && pnpm i", "yarn add left-pad", "npx tsc", "/usr/local/bin/npm ci"]) expect(blocked(cmd)).toBe(true);
  for (const cmd of ["bun install", "bunx tsc", "rg 'npm install' src", "git commit -m 'drop npm'"]) expect(blocked(cmd)).toBe(false);
});

test("playwright install is refused in every form", () => {
  for (const cmd of ["playwright install", "bunx playwright install chromium", "bun x playwright install", "npx playwright install"]) expect(blocked(cmd)).toBe(true);
  expect(blocked("bunx playwright test")).toBe(false);
});

test("the bun-only and Playwright refusals apply only where machine-rules.json turns them on", () => {
  const owner = process.env.HARNESS_AGENT_HOME;
  const host = mkdtempSync(join(tmpdir(), "bash-guard-rules-"));
  process.env.HARNESS_AGENT_HOME = host;
  try {
    for (const cmd of ["npm install", "npx tsc", "playwright install", "bunx playwright install chromium"]) expect(blocked(cmd)).toBe(false);
    mkdirSync(join(host, "harness"));
    writeFileSync(join(host, "harness/machine-rules.json"), '{"bunOnly": true, "noChrome": false}');
    expect(blocked("npx tsc")).toBe(true);
    expect(blocked("playwright install")).toBe(false);
    writeFileSync(join(host, "harness/machine-rules.json"), '{"bunOnly": false, "noChrome": true}');
    expect(blocked("npx tsc")).toBe(false);
    expect(blocked("playwright install")).toBe(true);
  } finally {
    process.env.HARNESS_AGENT_HOME = owner;
    rmSync(host, { recursive: true, force: true });
  }
});

test("Chrome.app launch is refused", () => {
  expect(blocked('open -a "Google Chrome" https://x.dev')).toBe(true);
  expect(blocked("open https://x.dev")).toBe(false);
});

test("protected paths and recursive globs are refused", () => {
  expect(blocked("rm -rf ~/.ssh")).toBe(true);
  expect(blocked("rm -r build/*")).toBe(true);
  expect(blocked("rm -rf ./dist")).toBe(false);
  expect(blocked("f=~/.ssh; rm -rf $f")).toBe(true);
  expect(blocked("cd ~/.ssh && rm id_rsa", claude)).toBe(true);
});

test("a definite cd moves the cwd even when the command has pipes or $( )", () => {
  expect(blocked("mkdir -p /tmp/x/t1 && cd /tmp/x/t1 && rm -f a.txt && n0=$(cat /x | wc -l)", claude)).toBe(false);
  expect(blocked("d=$(mktemp -d); cd $d && echo x > out.txt", claude)).toBe(false);
  expect(blocked("d=$(mktemp -d); cd $d && rm -rf ~/.ssh", claude)).toBe(true);
  expect(blocked("rm -f a.txt && n0=$(wc -l)", claude)).toBe(true);
});

test("cache, log and temp-record subpaths of ~/.claude may be deleted; the rest stays protected", () => {
  expect(blocked(`rm -rf ${claude}/cache`)).toBe(false);
  expect(blocked("rm -rf ~/.claude/projects/-private-var-folders-80-x-T-tmp-abc")).toBe(false);
  expect(blocked("rm -rf ~/.claude/hooks/state/continue-x.json")).toBe(false);
  expect(blocked("rm -rf ~/.claude/projects/-Users-user")).toBe(true);
  expect(blocked("rm ~/.claude/settings.json")).toBe(true);
  expect(blocked("rm -rf ~/.claude")).toBe(true);
  expect(neutralizeAllowed("rm -rf '~/.claude/debug'", home)).toBe("rm -rf '/tmp/claude-allowed/debug'");
});

test("a cd inside a ( ) subshell or a for loop moves only that subshell", () => {
  const S = "/private/tmp/sp";
  expect(blocked(`S=${S}; for p in pre bio; do mkdir -p $S/fmt-$p/src; (cd $S/fmt-$p && git init -q && echo '{}' > package.json); done`, claude)).toBe(false);
  expect(blocked("(cd /tmp/x && echo a > out.txt); echo b > settings.json", claude)).toBe(true);
  expect(blocked("for f in a b; do (cd ~/.ssh && rm id_rsa); done", claude)).toBe(true);
});

test("a heredoc body is data, not statements", () => {
  const cmd = "cat >> /tmp/t.ts <<'EOF'\nwriteFileSync(config, JSON.stringify({ a: 1 }));\nx => y > z\nEOF\nbun test";
  expect(statements(cmd)).toEqual(["cat >> /tmp/t.ts <<'EOF'\nwriteFileSync(config, JSON.stringify({ a: 1 }));\nx => y > z\nEOF", "bun test"]);
  expect(blocked(cmd, claude)).toBe(false);
  expect(blocked("cat > ~/.ssh/config <<EOF\nHost x\nEOF", claude)).toBe(true);
});

test("statements split at top-level separators only", () => {
  expect(statements("a && b; c || d\ne")).toEqual(["a", "b", "c", "d", "e"]);
  expect(statements("x=$(a; b) && echo 'p;q'")).toEqual(["x=$(a; b)", "echo 'p;q'"]);
});

test("the fourth identical failing command is refused (harness failure streak)", () => {
  const fail = { command: "bun test", exitCode: 1, firstErrorLine: "error: x.ts:1 boom" };
  expect(problem("bun test", "/tmp", home, [fail, fail, fail])).toContain("근본 원인");
  expect(problem("bun test", "/tmp", home, [fail, fail])).toBeUndefined();
});

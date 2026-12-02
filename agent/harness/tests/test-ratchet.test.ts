import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const SCRIPT = join("agent", "harness", "checks", "test-ratchet.ts");
const BASELINE = join("agent", "harness", "checks", "test-ratchet.json");
let sandbox = "";

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function repo() {
	sandbox = mkdtempSync(join(tmpdir(), "test-ratchet-"));
	const dir = join(sandbox, "repo");
	mkdirSync(join(dir, "hooks"), { recursive: true });
	mkdirSync(join(dir, "agent", "harness", "checks"), { recursive: true });
	mkdirSync(join(dir, "agent", "harness", "tests"), { recursive: true });
	cpSync(join(ROOT, "hooks", "commit-msg"), join(dir, "hooks", "commit-msg"));
	chmodSync(join(dir, "hooks", "commit-msg"), 0o755);
	cpSync(join(ROOT, SCRIPT), join(dir, SCRIPT));
	const env = { ...process.env, ...GIT_ENV, PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
	const write = (file: string, lines: number) => writeFileSync(join(dir, file), "x\n".repeat(lines));
	git("init", "-q", "-b", "main");
	write("agent/harness/tests/a.test.ts", 3);
	write("agent/harness/other.ts", 1);
	git("add", "-A");
	git("commit", "-qm", "init");
	const run = (...args: string[]) => {
		const result = spawnSync("bun", [SCRIPT, ...args], { cwd: dir, encoding: "utf8", env });
		return { status: result.status, output: `${result.stdout}${result.stderr}` };
	};
	run("--record", "--fast-seconds", "7");
	const commit = (...message: string[]) => {
		const result = spawnSync("git", ["-c", "core.hooksPath=hooks", "commit", "-q", ...message.flatMap(m => ["-m", m])], { cwd: dir, encoding: "utf8", env });
		return { status: result.status, output: `${result.stdout}${result.stderr}` };
	};
	return { dir, git, write, run, commit };
}

test("--record writes the staged test line count and the given fast seconds", () => {
	const r = repo();
	expect(JSON.parse(readFileSync(join(r.dir, BASELINE), "utf8"))).toEqual({ testLines: 3, fastSeconds: 7 });
	r.write("agent/harness/tests/b.test.ts", 4);
	r.git("add", "-A");
	r.write("agent/harness/tests/c.test.ts", 100);
	expect(r.run("--record", "--fast-seconds", "9").status).toBe(0);
	expect(JSON.parse(readFileSync(join(r.dir, BASELINE), "utf8"))).toEqual({ testLines: 7, fastSeconds: 9 });
});

test("a commit that adds test lines without a Catches: line is refused, with one it passes", () => {
	const r = repo();
	r.write("agent/harness/tests/b.test.ts", 2);
	r.git("add", "-A");
	const refused = r.commit("more tests", "why not");
	expect(refused.status).toBe(1);
	expect(refused.output).toContain("Catches:");
	expect(r.commit("Catches: nothing").status).toBe(1);
	expect(r.commit("more tests", "Catches: a restart losing the peer name").status).toBe(0);
});

test("a commit that removes test lines passes without a Catches: line", () => {
	const r = repo();
	r.write("agent/harness/tests/a.test.ts", 1);
	r.git("add", "-A");
	expect(r.commit("fewer tests").status).toBe(0);
});

test("a commit that stages no test file passes even when the tests already exceed the baseline", () => {
	const r = repo();
	r.write("agent/harness/tests/a.test.ts", 9);
	r.write("agent/harness/other.ts", 2);
	r.git("add", "agent/harness/other.ts");
	expect(r.commit("other change").status).toBe(0);
});

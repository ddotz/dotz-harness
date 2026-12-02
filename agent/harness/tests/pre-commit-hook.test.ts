import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePassed } from "../gate/log.ts";
import { fingerprint, takeSnapshot } from "../gate/snapshot.ts";

const HOOK = join(import.meta.dir, "..", "..", "..", "hooks", "pre-commit");
const HARNESS = join(import.meta.dir, "..");
const REAL_BUN = process.execPath;
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const STATIC = "cd agent/harness && bun run typecheck && bun run lint";
const TESTS = "cd agent/harness && bun run test:fast";
const GATE = { checks: [{ name: "static", command: STATIC, paths: ["src/**"] }, { name: "tests", command: TESTS, paths: ["src/**"] }] };
let sandbox = "";
let savedState: string | undefined;

beforeEach(() => {
	savedState = process.env.DONE_GATE_STATE_DIR;
	process.env.HARNESS_FREEZE_UNTIL = "19700101";
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
	if (savedState === undefined) delete process.env.DONE_GATE_STATE_DIR;
	else process.env.DONE_GATE_STATE_DIR = savedState;
	delete process.env.HARNESS_FREEZE_UNTIL;
	delete process.env.HARNESS_FREEZE_INCIDENT;
});

test("the pre-commit hook runs the fast suite, not the five-minute full suite that froze commits on 2026-11-17", () => {
	sandbox = mkdtempSync(join(tmpdir(), "pre-commit-"));
	const repo = join(sandbox, "repo");
	mkdirSync(join(repo, "hooks"), { recursive: true });
	mkdirSync(join(repo, "agent", "harness", "node_modules"), { recursive: true });
	cpSync(HOOK, join(repo, "hooks", "pre-commit"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	const bin = join(sandbox, "bin");
	const calls = join(sandbox, "calls");
	mkdirSync(bin);
	writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "$*" >> "${calls}"\n`);
	chmodSync(join(bin, "bun"), 0o755);
	const run = spawnSync("sh", [join(repo, "hooks", "pre-commit")], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
	expect(run.status).toBe(0);
	const scripts = readFileSync(calls, "utf8").trim().split("\n").map(line => line.replace(/^run /, ""));
	expect(scripts).toEqual(["typecheck", "lint", "test:fast"]);
});

test("the hook checks the staged tree, not the working tree, and removes its copy afterwards", () => {
	sandbox = mkdtempSync(join(tmpdir(), "pre-commit-"));
	const repo = join(sandbox, "repo");
	mkdirSync(join(repo, "hooks"), { recursive: true });
	mkdirSync(join(repo, "agent", "harness", "node_modules"), { recursive: true });
	cpSync(HOOK, join(repo, "hooks", "pre-commit"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	writeFileSync(join(repo, "agent", "harness", "a.ts"), "staged\n");
	execFileSync("git", ["add", "agent/harness/a.ts"], { cwd: repo });
	writeFileSync(join(repo, "agent", "harness", "a.ts"), "unstaged\n");
	const bin = join(sandbox, "bin");
	const calls = join(sandbox, "calls");
	mkdirSync(bin);
	writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "$1 $2|$(pwd -P)|$(cat a.ts)|$(test -d node_modules && echo deps)" >> "${calls}"\n`);
	chmodSync(join(bin, "bun"), 0o755);
	const scratch = join(sandbox, "tmp");
	mkdirSync(scratch);
	const run = spawnSync("sh", [join(repo, "hooks", "pre-commit")], { cwd: repo, env: { ...process.env, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
	expect(run.status).toBe(0);
	const rows = readFileSync(calls, "utf8").trim().split("\n").map(line => line.split("|"));
	expect(rows.map(row => row[0])).toEqual(["run typecheck", "run lint", "run test:fast"]);
	for (const [, cwd, content, deps] of rows) {
		expect(cwd.startsWith(realpathSync(repo))).toBe(false);
		expect(content).toBe("staged");
		expect(deps).toBe("deps");
	}
	expect(readdirSync(scratch)).toEqual([]);
});

interface Reuse {
	repo: string;
	calls: string;
	git(...args: string[]): string;
	write(file: string, content: string): void;
	recordPass(commands?: Record<string, string>, options?: { tree?: boolean; paths?: string[] }): Promise<void>;
	commit(extra?: Record<string, string>): { status: number | null; output: string };
	ran(): string[];
}

function reuseRepo(): Reuse {
	sandbox = mkdtempSync(join(tmpdir(), "pre-commit-reuse-"));
	const repo = join(sandbox, "repo");
	const bin = join(sandbox, "bin");
	const calls = join(sandbox, "calls");
	process.env.DONE_GATE_STATE_DIR = join(sandbox, "state");
	mkdirSync(join(repo, "hooks"), { recursive: true });
	mkdirSync(join(repo, "agent", "harness", "checks"), { recursive: true });
	mkdirSync(join(repo, "agent", "harness", "node_modules"));
	mkdirSync(join(repo, "src"));
	mkdirSync(join(repo, ".omp"));
	mkdirSync(bin);
	cpSync(HOOK, join(repo, "hooks", "pre-commit"));
	cpSync(join(HARNESS, "gate"), join(repo, "agent", "harness", "gate"), { recursive: true });
	cpSync(join(HARNESS, "agent-home.ts"), join(repo, "agent", "harness", "agent-home.ts"));
	cpSync(join(HARNESS, "checks", "index-passed.ts"), join(repo, "agent", "harness", "checks", "index-passed.ts"));
	writeFileSync(join(repo, ".omp", "gate.json"), JSON.stringify(GATE));
	writeFileSync(join(repo, "src", "a.ts"), "a1\n");
	writeFileSync(join(repo, "src", "b.ts"), "b1\n");
	writeFileSync(join(bin, "bun"), `#!/bin/sh\ncase "$1" in *index-passed.ts) exec "${REAL_BUN}" "$@";; esac\necho "$*" >> "${calls}"\n`);
	chmodSync(join(bin, "bun"), 0o755);
	const env = { ...process.env, ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, TMPDIR: sandbox };
	const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", env });
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "init");
	return {
		repo,
		calls,
		git,
		write: (file, content) => writeFileSync(join(repo, file), content),
		async recordPass(commands = { static: STATIC, tests: TESTS }, options = {}) {
			const snapshot = await takeSnapshot(realpathSync(repo), AbortSignal.timeout(10_000));
			const print = fingerprint(snapshot.tree, snapshot.dirty, options.paths ?? ["src/**"]);
			const index = join(sandbox, "whole-tree-index");
			const whole = { ...env, GIT_INDEX_FILE: index };
			rmSync(index, { force: true });
			execFileSync("git", ["add", "-A"], { cwd: repo, env: whole });
			const tree = execFileSync("git", ["write-tree"], { cwd: repo, env: whole, encoding: "utf8" }).trim();
			writePassed(realpathSync(repo), Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, { fingerprint: print, command, ...(options.tree === false ? {} : { tree }) }])));
		},
		commit(extra = {}) {
			const run = spawnSync("git", ["-c", "core.hooksPath=hooks", "commit", "-qm", "change"], { cwd: repo, encoding: "utf8", env: { ...env, ...extra } });
			return { status: run.status, output: `${run.stdout}${run.stderr}` };
		},
		ran: () => (readdirSync(sandbox).includes("calls") ? readFileSync(calls, "utf8").trim().split("\n").map(line => line.replace(/^run /, "")) : []),
	};
}

test("a check the gate recorded a pass for on the staged tree is skipped; nothing else changes", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.git("add", "src/a.ts");
	await r.recordPass();
	const commit = r.commit();
	expect(commit.status).toBe(0);
	expect(r.ran()).toEqual([]);
	expect(commit.output).toContain("static");
	expect(commit.output).toContain("tests");
	expect(commit.output).toContain("skipped");
});

test("only the checks with a recorded pass are skipped; the rest run", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.git("add", "src/a.ts");
	await r.recordPass({ static: STATIC });
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["test:fast"]);
});

test("a pass recorded for the working tree is not reused when the index differs from it (an unstaged change)", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.git("add", "src/a.ts");
	r.write("src/a.ts", "a3\n");
	await r.recordPass();
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("a partly staged change runs everything", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.write("src/b.ts", "b2\n");
	r.git("add", "src/a.ts");
	await r.recordPass();
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("an untracked file under the check's paths that the commit leaves out runs everything", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.write("src/new.ts", "new\n");
	r.git("add", "src/a.ts");
	await r.recordPass();
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("a pass recorded for an earlier tree, or for another command, runs everything", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	await r.recordPass();
	r.write("src/a.ts", "a3\n");
	r.git("add", "src/a.ts");
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
	r.write("src/a.ts", "a4\n");
	r.git("add", "src/a.ts");
	await r.recordPass({ static: "other command", tests: "other command" });
	rmSync(r.calls);
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("a staged deletion and a staged new file are fingerprinted like the gate does", async () => {
	const r = reuseRepo();
	r.git("rm", "-q", "src/b.ts");
	r.write("src/c.ts", "c1\n");
	r.git("add", "src/c.ts");
	await r.recordPass();
	const commit = r.commit();
	expect(commit.status).toBe(0);
	expect(r.ran()).toEqual([]);
});

test("a staged change outside the check's paths (package.json scripts) runs everything", async () => {
	const r = reuseRepo();
	r.write("package.json", '{"scripts":{"typecheck":"tsc"}}\n');
	r.git("add", "package.json");
	r.git("commit", "-qm", "scripts");
	r.write("src/a.ts", "a2\n");
	r.git("add", "src/a.ts");
	await r.recordPass();
	r.write("package.json", '{"scripts":{"typecheck":"tsc --bogus"}}\n');
	r.git("add", "package.json");
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("a staged gate.json that narrows a check's paths does not skip it", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.git("add", "src/a.ts");
	await r.recordPass(undefined, { paths: ["nothing/**"] });
	r.write("src/a.ts", "a3\n");
	r.write(".omp/gate.json", JSON.stringify({ checks: GATE.checks.map(check => ({ ...check, paths: ["nothing/**"] })) }));
	r.git("add", "src/a.ts", ".omp/gate.json");
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("a pass recorded without the whole tree it passed on is not reused", async () => {
	const r = reuseRepo();
	r.write("src/a.ts", "a2\n");
	r.git("add", "src/a.ts");
	await r.recordPass(undefined, { tree: false });
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("a commit of documents only runs no check; a document beside a code file runs everything", () => {
	const r = reuseRepo();
	r.write("README.md", "readme\n");
	r.write("SETUP.md", "setup\n");
	r.git("add", "README.md", "SETUP.md");
	const docs = r.commit();
	expect(docs.status).toBe(0);
	expect(r.ran()).toEqual([]);
	expect(docs.output).toContain("skipped");
	r.write("SETUP.md", "setup2\n");
	r.write("src/a.ts", "a2\n");
	r.git("add", "SETUP.md", "src/a.ts");
	expect(r.commit().status).toBe(0);
	expect(r.ran()).toEqual(["typecheck", "lint", "test:fast"]);
});

test("during the freeze a commit that adds lines net under agent/ is refused; a net deletion and a logged incident pass", () => {
	const r = reuseRepo();
	const frozen = { HARNESS_FREEZE_UNTIL: "99991231" };
	r.write("agent/new.ts", "a\nb\nc\n");
	r.git("add", "agent/new.ts");
	const grown = r.commit(frozen);
	expect(grown.status).toBe(1);
	expect(grown.output).toContain("adds 3 lines net under agent/");
	expect(r.ran()).toEqual([]);
	r.git("rm", "-q", "agent/harness/agent-home.ts");
	expect(r.commit(frozen).status).toBe(0);
	r.write("agent/other.ts", "x\n");
	r.git("add", "agent/other.ts");
	expect(r.commit({ ...frozen, HARNESS_FREEZE_INCIDENT: "logs/gate.jsonl#1" }).status).toBe(0);
});

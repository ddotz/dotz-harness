import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listMistakes, openMistake, resolveMistake, snapshotOpened, type BasePoint, type ResolveDeps, type RunResult } from "../gate/mistakes.ts";
import { runShell } from "../gate/runs.ts";
import { EMPTY_TREE } from "../gate/snapshot.ts";

let root = "";
let repo = "";
let previousState: string | undefined;
let previousLog: string | undefined;
let previousTmp: string | undefined;
let scratch = "";

function sh(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(args, { cwd });
	if (result.exitCode !== 0) throw new Error(`${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

function writeAt(dir: string, name: string, text: string): string {
	const path = join(dir, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

function write(name: string, text: string): string {
	return writeAt(repo, name, text);
}

function worktrees(): string[] {
	return sh(repo, "git", "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));
}

function leftovers(): string[] {
	return readdirSync(scratch).filter(name => name.startsWith("mistake-base-") && existsSync(join(scratch, name, "tree")));
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "mistake-proof-")));
	scratch = join(root, "tmp");
	mkdirSync(scratch);
	previousTmp = process.env.TMPDIR;
	process.env.TMPDIR = scratch;
	repo = join(root, "repo");
	mkdirSync(repo);
	previousState = process.env.DONE_GATE_STATE_DIR;
	previousLog = process.env.DONE_GATE_LOG_DIR;
	process.env.DONE_GATE_STATE_DIR = join(root, "state");
	process.env.DONE_GATE_LOG_DIR = join(root, "logs");
	sh(repo, "git", "init", "-q");
	write("lib.ts", "export const add = (a: number, b: number): number => a - b;\n");
	sh(repo, "git", "add", "-A");
	sh(repo, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");
});

afterEach(() => {
	if (previousTmp === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = previousTmp;
	if (previousState === undefined) delete process.env.DONE_GATE_STATE_DIR;
	else process.env.DONE_GATE_STATE_DIR = previousState;
	if (previousLog === undefined) delete process.env.DONE_GATE_LOG_DIR;
	else process.env.DONE_GATE_LOG_DIR = previousLog;
	rmSync(root, { recursive: true, force: true });
});

function proofDeps(changed: string[], bases?: () => Promise<BasePoint[]>): ResolveDeps {
	const base = sh(repo, "git", "rev-parse", "HEAD");
	return { cwd: repo, changedFiles: async () => changed, bases: bases ?? (async () => [{ repo, base }]), run: runShell };
}

function fixAdd(): void {
	write("lib.ts", "export const add = (a: number, b: number): number => a + b;\nexport const multiply = (a: number, b: number): number => a * b;\n");
}

async function resolveTest(path: string, deps: ResolveDeps) {
	openMistake("s", { source: "user", text: "add subtracts" });
	return await resolveMistake("s", "m1", { cause: "wrong operator", check: { kind: "test", path, command: "bun test lib.test.ts" } }, deps);
}

function resolveRows(): Record<string, unknown>[] {
	const file = join(root, "logs", "mistakes.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "resolve");
}

const MUL_BUGGY = "export const mul = (a: number, b: number): number => a + b;\n";
const MUL_FIXED = "export const mul = (a: number, b: number): number => a * b;\n";
const MUL_TEST = 'import { expect, test } from "bun:test";\nimport { mul } from "./calc.ts";\ntest("mul", () => expect(mul(2, 3)).toBe(6));\n';
const ALWAYS_PASSES = 'import { expect, test } from "bun:test";\ntest("x", () => expect(1).toBe(1));\n';

interface SecondRepo {
	dir: string;
	base: string;
}

function secondRepo(dir: string, source = MUL_BUGGY, file = "calc.ts"): SecondRepo {
	mkdirSync(dir, { recursive: true });
	sh(dir, "git", "init", "-q");
	writeAt(dir, file, source);
	sh(dir, "git", "add", "-A");
	sh(dir, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");
	return { dir, base: sh(dir, "git", "rev-parse", "HEAD") };
}

function withSecond(second: SecondRepo, changed: string[], overrides: Partial<ResolveDeps> = {}): ResolveDeps {
	const base = sh(repo, "git", "rev-parse", "HEAD");
	return { cwd: repo, changedFiles: async () => changed, bases: async () => [{ repo, base }, { repo: second.dir, base: second.base }], run: runShell, ...overrides };
}

async function resolveAt(path: string, command: string, deps: ResolveDeps) {
	openMistake("s", { source: "user", text: "mul adds" });
	return await resolveMistake("s", "m1", { cause: "wrong operator", check: { kind: "test", path, command } }, deps);
}

interface Seen {
	command: string;
	cwd: string;
	copy?: { calc: string; check: string };
}

function recordingRun(seen: Seen[]): ResolveDeps["run"] {
	return async (command, cwd) => {
		if (!cwd.includes("mistake-base-")) {
			seen.push({ command, cwd });
			return { exitCode: 0, output: "ok" };
		}
		const copy = join(dirname(cwd), "other");
		seen.push({ command, cwd, copy: { calc: readFileSync(join(copy, "calc.ts"), "utf8"), check: readFileSync(join(copy, "calc.test.ts"), "utf8") } });
		return { exitCode: 1, output: "AssertionError: base" };
	};
}

describe("a check must fail at the base point", () => {
	test("a check that passes at base is refused and no worktree is left", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\ntest("x", () => expect(1).toBe(1));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("passed at the base point");
		expect(listMistakes("s")[0].status).toBe("open");
		expect(resolveRows()).toEqual([]);
		expect(worktrees()).toHaveLength(1);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a cd that only resolves on the live filesystem fails at base without a verdict and is refused, not counted as a failure", async () => {
		fixAdd();
		mkdirSync(join(root, "elsewhere"));
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\ntest("x", () => expect(1).toBe(1));\n');
		openMistake("s", { source: "user", text: "add subtracts" });
		const result = await resolveMistake("s", "m1", { cause: "wrong operator", check: { kind: "test", path, command: "cd ../elsewhere && bun test ../repo/lib.test.ts" } }, proofDeps([path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("a cd in the command found no such directory in the base copy");
		expect(listMistakes("s")[0].status).toBe("open");
	}, 30_000);

	test("a check that fails at base only by a missing export is refused", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { multiply } from "./lib.ts";\ntest("m", () => expect(multiply(2, 3)).toBe(6));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("exercise behavior that existed at base");
		expect(worktrees()).toHaveLength(1);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a check that fails at base only by a missing module is refused", async () => {
		fixAdd();
		write("helper.ts", "export const one = 1;\n");
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { one } from "./helper.ts";\ntest("h", () => expect(one).toBe(1));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("load error proves nothing");
		expect(worktrees()).toHaveLength(1);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a check that fails at base by an assertion and passes now is accepted and logged with failedAtBase", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(true);
		expect(listMistakes("s")[0].status).toBe("resolved");
		const rows = resolveRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
		expect(worktrees()).toHaveLength(1);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a bug written in this session is proven on the tree at open, where the session base would only give a load error", async () => {
		write("mul.ts", "export const multiply = (a: number, b: number): number => a + b;\n");
		const deps = proofDeps([]);
		const { id } = openMistake("s", { source: "user", text: "multiply adds" });
		await snapshotOpened("s", id, deps.bases());
		expect(sh(repo, "git", "status", "--porcelain")).toBe("?? mul.ts");
		write("mul.ts", "export const multiply = (a: number, b: number): number => a * b;\n");
		const path = write("mul.test.ts", 'import { expect, test } from "bun:test";\nimport { multiply } from "./mul.ts";\ntest("mul", () => expect(multiply(2, 3)).toBe(6));\n');
		const result = await resolveMistake("s", id, { cause: "wrong operator", check: { kind: "test", path, command: "bun test mul.test.ts" } }, { ...deps, changedFiles: async () => [path] });
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ failedAtBase: true, baseExit: 1 });
		expect(worktrees()).toHaveLength(1);
	}, 30_000);

	test("dependencies under node_modules are visible at base and survive the worktree removal", async () => {
		fixAdd();
		write("node_modules/dep/index.js", "module.exports = { two: 2 };\n");
		write("node_modules/dep/package.json", '{"name":"dep","main":"index.js"}\n');
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { two } from "dep";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, two)).toBe(3));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(true);
		expect(existsSync(join(repo, "node_modules/dep/index.js"))).toBe(true);
		expect(worktrees()).toHaveLength(1);
	}, 30_000);

	test("with no base point known every kind but none is refused", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		const result = await resolveTest(path, proofDeps([path], async () => []));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("no session base point");
		expect(listMistakes("s")[0].status).toBe("open");
	}, 30_000);

	test("a worktree that cannot be built refuses the resolve and leaves nothing behind", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		const result = await resolveTest(path, proofDeps([path], async () => [{ repo, base: "0".repeat(40) }]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("could not be run at the base point");
		expect(worktrees()).toHaveLength(1);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a repo without commits proves against the empty tree", async () => {
		const bare = join(root, "bare");
		mkdirSync(bare);
		sh(bare, "git", "init", "-q");
		const path = join(bare, "lib.test.ts");
		writeFileSync(path, 'import { expect, test } from "bun:test";\ntest("x", () => expect(1).toBe(2));\n');
		openMistake("s", { source: "user", text: "x" });
		const empty = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
		const failing = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test lib.test.ts" } }, { cwd: bare, changedFiles: async () => [path], bases: async () => [{ repo: bare, base: empty }], run: runShell });
		expect(failing.ok).toBe(false);
		if (!failing.ok) expect(failing.reason).toContain("check command exited 1");
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("an assertion failure whose output names SyntaxError is not a load error", async () => {
		write("parse.ts", "export const parse = (s: string) => { try { return JSON.parse(s); } catch { return null; } };\n");
		const deps = proofDeps([]);
		const { id } = openMistake("s", { source: "user", text: "parse swallows errors" });
		await snapshotOpened("s", id, deps.bases());
		write("parse.ts", "export const parse = (s: string) => JSON.parse(s);\n");
		const path = write("parse.test.ts", 'import { expect, test } from "bun:test";\nimport { parse } from "./parse.ts";\ntest("throws", () => expect(() => parse("{")).toThrow(SyntaxError));\n');
		const result = await resolveMistake("s", id, { cause: "swallowed", check: { kind: "test", path, command: "bun test parse.test.ts" } }, { ...deps, changedFiles: async () => [path] });
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ failedAtBase: true, baseExit: 1 });
	}, 30_000);

	test("a fixture created this session is overlaid at base, so a check that only needed it passes there and is refused", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("fixture", () => {\n\treadFileSync("fixtures/cases.json", "utf8");\n\texpect(1).toBe(1);\n});\n');
		const fixture = write("fixtures/cases.json", "[]\n");
		const result = await resolveTest(path, proofDeps([path, fixture]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("passed at the base point");
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a test file deleted this session is gone at base", async () => {
		fixAdd();
		const stale = join(repo, "old.test.ts");
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("gone", () => expect(existsSync("old.test.ts")).toBe(false));\n');
		write("old.test.ts", "export {};\n");
		sh(repo, "git", "add", "-A");
		sh(repo, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "old");
		rmSync(stale);
		const base = sh(repo, "git", "rev-parse", "HEAD");
		const result = await resolveTest(path, proofDeps([path, stale], async () => [{ repo, base }]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("passed at the base point");
	}, 30_000);

	test("the base is built without running a hook of the user's repo or touching its metadata", async () => {
		fixAdd();
		const marker = join(root, "hook-ran");
		const hook = join(repo, ".git", "hooks", "post-checkout");
		writeFileSync(hook, `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(true);
		expect(existsSync(marker)).toBe(false);
		expect(existsSync(join(repo, ".git", "worktrees"))).toBe(false);
	}, 30_000);

	test(".git is a directory at base as it is in the repo", async () => {
		fixAdd();
		const path = write("lib.test.ts", "# nothing\n");
		openMistake("s", { source: "user", text: "add subtracts" });
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "cat lib.test.ts >/dev/null && test -d .git && bun test lib.test.ts" } }, proofDeps([path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).not.toContain("no session base point");
	}, 30_000);

	test("a check in a nested repo baselined after open is proven against that repo, not the outer snapshot", async () => {
		const outerBase = sh(repo, "git", "rev-parse", "HEAD");
		const inner = join(repo, "tools");
		mkdirSync(inner);
		sh(inner, "git", "init", "-q");
		writeFileSync(join(inner, "calc.ts"), "export const mul = (a: number, b: number): number => a + b;\n");
		sh(inner, "git", "add", "-A");
		sh(inner, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "inner");
		const innerBase = sh(inner, "git", "rev-parse", "HEAD");
		const { id } = openMistake("s", { source: "user", text: "mul adds" });
		await snapshotOpened("s", id, Promise.resolve([{ repo, base: outerBase }]));
		writeFileSync(join(inner, "calc.ts"), "export const mul = (a: number, b: number): number => a * b;\n");
		const path = join(inner, "calc.test.ts");
		writeFileSync(path, 'import { expect, test } from "bun:test";\nimport { mul } from "./calc.ts";\ntest("mul", () => expect(mul(2, 3)).toBe(6));\n');
		const deps: ResolveDeps = { cwd: inner, changedFiles: async () => [path], bases: async () => [{ repo, base: outerBase }, { repo: inner, base: innerBase }], run: runShell };
		const result = await resolveMistake("s", id, { cause: "wrong operator", check: { kind: "test", path, command: "bun test calc.test.ts" } }, deps);
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a test that fails at base by a runtime TypeError, not an assertion, is refused", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport * as lib from "./lib.ts";\ntest("m", () => expect((lib as { multiply(a: number, b: number): number }).multiply(2, 3)).toBe(6));\n');
		const result = await resolveTest(path, proofDeps([path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("runtime error");
		expect(resolveRows()).toEqual([]);
	}, 30_000);

	test("a command that chains the check with another command, or hides the check file in a comment, is refused", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\ntest("x", () => expect(1).toBe(1));\n');
		openMistake("s", { source: "user", text: "add subtracts" });
		const chained = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test lib.test.ts && grep -q 'a + b' lib.ts" } }, proofDeps([path]));
		expect(chained.ok).toBe(false);
		if (!chained.ok) expect(chained.reason).toContain("must run the check file alone");
		const commented = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "grep -q 'a + b' lib.ts # lib.test.ts" } }, proofDeps([path]));
		expect(commented.ok).toBe(false);
		if (!commented.ok) expect(commented.reason).toContain("does not run lib.test.ts");
	}, 30_000);

	test("a single command after cd <dir> && is accepted", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		openMistake("s", { source: "user", text: "add subtracts" });
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "cd . && bun test lib.test.ts" } }, proofDeps([path]));
		expect(result.ok).toBe(true);
	}, 30_000);

	test("a test directory that is a symlink at base is never written through, so the user's files stay as they are", async () => {
		fixAdd();
		write("shared/tests/helper.test.ts", "export const helper = 1;\n");
		symlinkSync("shared/tests", join(repo, "tests"));
		sh(repo, "git", "add", "-A");
		sh(repo, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "linked");
		const base = sh(repo, "git", "rev-parse", "HEAD");
		rmSync(join(repo, "tests"));
		const helper = join(repo, "tests", "helper.test.ts");
		const path = write("tests/lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "../lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		const before = sh(repo, "git", "status", "--porcelain");
		openMistake("s", { source: "user", text: "add subtracts" });
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test ./tests/lib.test.ts" } }, proofDeps([path, helper], async () => [{ repo, base }]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("is a symlink or a file at base");
		expect(sh(repo, "git", "status", "--porcelain")).toBe(before);
		expect(readFileSync(join(repo, "shared/tests/helper.test.ts"), "utf8")).toBe("export const helper = 1;\n");
		expect(existsSync(join(repo, "shared/tests/lib.test.ts"))).toBe(false);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("the snapshot at open runs no hook of the user's repo and leaves no shared index behind", async () => {
		const marker = join(root, "hook-ran");
		writeFileSync(join(repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
		sh(repo, "git", "config", "core.splitIndex", "true");
		sh(repo, "git", "update-index", "--split-index");
		const gitFiles = () => readdirSync(join(repo, ".git")).filter(name => name.startsWith("sharedindex.")).sort();
		const shared = gitFiles();
		rmSync(marker, { force: true });
		write("mul.ts", "export const multiply = (a: number, b: number): number => a + b;\n");
		const { id } = openMistake("s", { source: "user", text: "multiply adds" });
		await snapshotOpened("s", id, proofDeps([]).bases());
		expect(listMistakes("s")[0]).toMatchObject({ snapshots: [{ repo }] });
		expect(existsSync(marker)).toBe(false);
		expect(gitFiles()).toEqual(shared);
	}, 30_000);

	test("a check that runs past the proof budget at base is refused, stays open and leaves no base copy behind", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		const { promise: released, resolve: release } = Promise.withResolvers<RunResult>();
		const stuckAtBase: ResolveDeps["run"] = async (command, cwd) => (cwd.includes("mistake-base-") ? await released : await runShell(command, cwd));
		openMistake("s", { source: "user", text: "add subtracts" });
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test lib.test.ts" } }, { ...proofDeps([path]), run: stuckAtBase, proofBudgetMs: 3_000 });
		release({ exitCode: 1, output: "" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("longer than the 3s proof budget");
		expect(listMistakes("s")[0].status).toBe("open");
		expect(leftovers()).toEqual([]);
	}, 30_000);
});

describe("a check in a second repo the session edited outside its working directory", () => {
	test("a check that fails at that repo's base point by an assertion and passes now is accepted as a test", async () => {
		const second = secondRepo(join(root, "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const before = sh(second.dir, "git", "status", "--porcelain");
		const result = await resolveAt(path, `cd ${second.dir} && bun test calc.test.ts`, withSecond(second, [fix, path]));
		expect(result.ok).toBe(true);
		expect(listMistakes("s")[0]).toMatchObject({ status: "resolved", check: { kind: "test", path } });
		expect(resolveRows()[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
		expect(sh(second.dir, "git", "status", "--porcelain")).toBe(before);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a cd relative to the working directory reaches that repo's base copy", async () => {
		const second = secondRepo(join(root, "group", "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const result = await resolveAt(path, "cd ../group/other && bun test calc.test.ts", withSecond(second, [fix, path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a repo nested under the working directory is reached by a relative cd", async () => {
		const second = secondRepo(join(repo, "tools"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const result = await resolveAt(path, "cd tools && bun test calc.test.ts", withSecond(second, [fix, path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a dependency installed beside the check file in that repo is visible at its base copy", async () => {
		const second = secondRepo(join(root, "other"), MUL_BUGGY, "pkg/calc.ts");
		writeAt(second.dir, "pkg/node_modules/dep/index.js", "module.exports = { two: 2 };\n");
		writeAt(second.dir, "pkg/node_modules/dep/package.json", '{"name":"dep","main":"index.js"}\n');
		const fix = writeAt(second.dir, "pkg/calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "pkg/calc.test.ts", 'import { expect, test } from "bun:test";\nimport { two } from "dep";\nimport { mul } from "./calc.ts";\ntest("mul", () => expect(mul(two, 3)).toBe(6));\n');
		const result = await resolveAt(path, `cd ${second.dir}/pkg && bun test calc.test.ts`, withSecond(second, [fix, path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
		expect(existsSync(join(second.dir, "pkg/node_modules/dep/index.js"))).toBe(true);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a repo without commits outside the cwd proves against the empty tree", async () => {
		const bare = join(root, "bare");
		mkdirSync(bare);
		sh(bare, "git", "init", "-q");
		const fix = writeAt(bare, "calc.ts", MUL_FIXED);
		const path = writeAt(bare, "calc.test.ts", 'import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("calc exists", () => expect(existsSync("calc.ts")).toBe(true));\n');
		const result = await resolveAt(path, `cd ${bare} && bun test calc.test.ts`, withSecond({ dir: bare, base: EMPTY_TREE }, [fix, path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a repo path with regular expression characters is replaced literally in the command", async () => {
		const second = secondRepo(join(root, "o.t+h"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const result = await resolveAt(path, `cd ${second.dir} && bun test calc.test.ts`, withSecond(second, [fix, path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ kind: "test", failedAtBase: true, baseExit: 1 });
	}, 30_000);

	test("a check that passes at that repo's base point is refused: it does not fail without the fix", async () => {
		const second = secondRepo(join(root, "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", ALWAYS_PASSES);
		const result = await resolveAt(path, `cd ${second.dir} && bun test calc.test.ts`, withSecond(second, [fix, path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("it does not fail without the fix");
		expect(listMistakes("s")[0].status).toBe("open");
		expect(resolveRows()).toEqual([]);
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a repo path missing from the base copy (an untracked runner) stays on the live tree, so a check that passes there is still refused", async () => {
		const second = secondRepo(join(root, "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", ALWAYS_PASSES);
		const runner = writeAt(second.dir, "tools/run.sh", `#!/bin/sh\nexec "${process.execPath}" test "$@"\n`);
		chmodSync(runner, 0o755);
		const result = await resolveAt(path, `cd ${second.dir} && ${runner} calc.test.ts`, withSecond(second, [fix, path]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("it does not fail without the fix");
	}, 30_000);

	test("a file in a repo the session holds no base point for keeps the no-base-point refusal", async () => {
		const second = secondRepo(join(root, "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const base = sh(repo, "git", "rev-parse", "HEAD");
		const result = await resolveAt(path, `cd ${second.dir} && bun test calc.test.ts`, withSecond(second, [fix, path], { bases: async () => [{ repo, base }] }));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain(`no session base point is known for ${path}`);
		expect(listMistakes("s")[0].status).toBe("open");
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("the tree recorded at open for that repo is the base, so a bug written in this session is proven there", async () => {
		const second = secondRepo(join(root, "other"), "export const unrelated = 1;\n");
		writeAt(second.dir, "calc.ts", MUL_BUGGY);
		const deps = withSecond(second, []);
		const { id } = openMistake("s", { source: "user", text: "mul adds" });
		await snapshotOpened("s", id, deps.bases());
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const result = await resolveMistake("s", id, { cause: "wrong operator", check: { kind: "test", path, command: `cd ${second.dir} && bun test calc.test.ts` } }, { ...deps, changedFiles: async () => [fix, path] });
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("the command at base runs in the base copy: the repo's own path is replaced, a path that only shares its prefix or ends in a glob is not", async () => {
		const second = secondRepo(join(root, "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const seen: Seen[] = [];
		const command = `cd ${second.dir} && bun test calc.test.ts ${second.dir}-old/calc.test.ts ${second.dir}/*.skip`;
		const result = await resolveAt(path, command, withSecond(second, [fix, path], { run: recordingRun(seen) }));
		expect(result.ok).toBe(true);
		expect(seen).toHaveLength(2);
		const [now, atBase] = seen;
		expect(now).toEqual({ command, cwd: repo });
		const copy = join(dirname(atBase.cwd), "other");
		expect(atBase.command).toBe(`cd ${copy} && bun test calc.test.ts ${second.dir}-old/calc.test.ts ${second.dir}/*.skip`);
		expect(atBase.cwd).toBe(join(dirname(copy), "repo"));
		expect(atBase.copy).toEqual({ calc: MUL_BUGGY, check: MUL_TEST });
	}, 30_000);

	test("a path to the repo spelled through a symlink is mapped onto the base copy too", async () => {
		const second = secondRepo(join(root, "other"));
		const alias = join(root, "alias");
		symlinkSync(second.dir, alias);
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const result = await resolveAt(path, `cd ${alias} && bun test calc.test.ts`, withSecond(second, [fix, path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a base copy whose path the shell would split is never written into the command", async () => {
		const spaced = join(root, "tmp with space");
		mkdirSync(spaced);
		process.env.TMPDIR = spaced;
		const second = secondRepo(join(root, "other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const seen: Seen[] = [];
		const command = `cd ${second.dir} && bun test calc.test.ts`;
		const result = await resolveAt(path, command, withSecond(second, [fix, path], { run: recordingRun(seen) }));
		expect(result.ok).toBe(true);
		expect(seen[1].cwd).toContain("tmp with space");
		expect(seen[1].command).toBe(command);
	}, 30_000);

	test("the working directory's own repo has its absolute path in the command mapped onto the base copy too", async () => {
		fixAdd();
		const path = write("lib.test.ts", 'import { expect, test } from "bun:test";\nimport { add } from "./lib.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
		openMistake("s", { source: "user", text: "add subtracts" });
		const result = await resolveMistake("s", "m1", { cause: "wrong operator", check: { kind: "test", path, command: `cd ${repo} && bun test lib.test.ts` } }, proofDeps([path]));
		expect(result.ok).toBe(true);
		expect(resolveRows()[0]).toMatchObject({ failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a quoted path with a space is mapped onto the base copy and re-quoted the same way", async () => {
		const second = secondRepo(join(root, "my other"));
		const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
		const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
		const commands: string[] = [];
		const recording: ResolveDeps["run"] = async (command, cwd) => {
			commands.push(command);
			return cwd.includes("mistake-base-") ? { exitCode: 1, output: "AssertionError: base" } : { exitCode: 0, output: "ok" };
		};
		const recorded = await resolveAt(path, `cd "${second.dir}" && bun test calc.test.ts`, withSecond(second, [fix, path], { run: recording }));
		expect(recorded.ok).toBe(true);
		expect(commands[0]).toBe(`cd "${second.dir}" && bun test calc.test.ts`);
		expect(commands[1]).toMatch(/^cd "[^"]*mistake-base-[^"]*\/my other" && bun test calc\.test\.ts$/);
		openMistake("s", { source: "user", text: "mul adds" });
		const live = await resolveMistake("s", "m2", { cause: "wrong operator", check: { kind: "test", path, command: `cd '${second.dir}' && bun test calc.test.ts` } }, withSecond(second, [fix, path]));
		expect(live.ok).toBe(true);
		expect(resolveRows().at(-1)).toMatchObject({ failedAtBase: true, baseExit: 1 });
		expect(leftovers()).toEqual([]);
	}, 30_000);

	test("a ~/ or $HOME path into the repo is mapped onto the base copy, so the check fails at base by an assertion", async () => {
		const home = process.env.HOME;
		process.env.HOME = root;
		try {
			const second = secondRepo(join(root, "other"));
			const fix = writeAt(second.dir, "calc.ts", MUL_FIXED);
			const path = writeAt(second.dir, "calc.test.ts", MUL_TEST);
			for (const [index, dir] of ["~/other", '"$HOME/other"', "${HOME}/other"].entries()) {
				openMistake("s", { source: "user", text: "mul adds" });
				const result = await resolveMistake("s", `m${index + 1}`, { cause: "wrong operator", check: { kind: "test", path, command: `cd ${dir} && bun test calc.test.ts` } }, withSecond(second, [fix, path]));
				expect(result.ok).toBe(true);
			}
			expect(resolveRows().map(row => row.failedAtBase)).toEqual([true, true, true]);
			expect(leftovers()).toEqual([]);
		} finally {
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
		}
	}, 60_000);
});

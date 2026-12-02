import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessLines } from "../gate-stats.ts";
import type { Row } from "../gate-stats.ts";
import { measureRepo, parseArgs, userCorrections } from "../outcomes.ts";

let root = "";
let repo = "";

function git(...args: string[]): string {
	return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function commit(message: string, date: string): void {
	const stamp = `${date}:00Z`;
	execFileSync("git", ["-C", repo, "commit", "-q", "-a", "--allow-empty", "-m", message], {
		env: { ...process.env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
	});
}

function write(name: string, text: string): void {
	writeFileSync(join(repo, name), text);
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "outcomes-"));
	repo = join(root, "repo");
	mkdirSync(repo);
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("config", "commit.gpgsign", "false");

	write("a.txt", "old1\nold2\nold3\n");
	write("b.txt", "b1\n");
	git("add", ".");
	commit("init", "2026-10-01T09:00");

	write("b.txt", "b1\nnew1\nnew2\n");
	commit("feat: more b", "2026-11-10T09:00");

	write("c.txt", "c1\n");
	git("add", ".");
	commit("add c", "2026-11-14T09:00");
	execFileSync("git", ["-C", repo, "revert", "--no-edit", "HEAD"], { env: { ...process.env, GIT_AUTHOR_DATE: "2026-11-15T07:00:00Z", GIT_COMMITTER_DATE: "2026-11-15T07:00:00Z" } });

	git("checkout", "-q", "-b", "side");
	write("s.txt", "s1\n");
	git("add", ".");
	commit("side work", "2026-11-15T08:00");
	git("checkout", "-q", "main");
	write("b.txt", "b1\nnew1\nnew2\nlate\n");
	commit("feat: late line", "2026-11-15T18:00");
	execFileSync("git", ["-C", repo, "merge", "--no-ff", "-q", "-m", "Merge side", "side"], { env: { ...process.env, GIT_AUTHOR_DATE: "2026-11-15T20:00:00Z", GIT_COMMITTER_DATE: "2026-11-15T20:00:00Z" } });

	write("b.txt", "b1\nnew1\nnew2\nlate fixed\n");
	commit("fix: rewrite the late line", "2026-11-17T09:00");

	write("a.txt", "old1 typo fixed\nold2\nold3\n");
	commit("fix: typo in an old line", "2026-11-18T09:00");

	write("b.txt", "b1\nnew1 renamed\nnew2\nlate fixed\n");
	commit("refactor: rename", "2026-11-19T09:00");

	commit('Revert "refactor: rename"', "2026-11-19T10:00");
	commit("undo something\n\nThis reverts commit 0123456789abcdef.", "2026-11-19T11:00");
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("git history windows", () => {
	test("before the split: commits without the merge, one revert, no fix subject", () => {
		const { before } = measureRepo(repo, { splitDay: "2026-11-16" });
		expect(before).toEqual({ label: "before 2026-11-16", commits: 6, reverts: 1, fixSubjects: 0, followUpFixes: 0 });
	});

	test("after the split: a fix rewriting a 2-day-old line counts, a fix of a 48-day-old line does not, both revert forms count", () => {
		const { after } = measureRepo(repo, { splitDay: "2026-11-16" });
		expect(after).toEqual({ label: "from 2026-11-16", commits: 5, reverts: 2, fixSubjects: 2, followUpFixes: 1 });
	});

	test("a later split moves commits between the windows", () => {
		const { before, after } = measureRepo(repo, { splitDay: "2026-11-18" });
		expect([before.commits, before.followUpFixes, after.commits, after.followUpFixes]).toEqual([7, 1, 4, 0]);
	});

	test("a Korean fix subject (고침: …) that rewrites a recent line counts as a follow-up fix", () => {
		const korean = join(root, "korean");
		mkdirSync(korean);
		const at = (message: string, date: string) =>
			execFileSync("git", ["-C", korean, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-a", "-m", message], { env: { ...process.env, GIT_AUTHOR_DATE: `${date}:00Z`, GIT_COMMITTER_DATE: `${date}:00Z` } });
		execFileSync("git", ["-C", korean, "init", "-q", "-b", "main"]);
		writeFileSync(join(korean, "k.txt"), "one\n");
		execFileSync("git", ["-C", korean, "add", "."]);
		at("기능: 한 줄", "2026-11-17T09:00");
		writeFileSync(join(korean, "k.txt"), "one fixed\n");
		at("고침: 그 줄을 바로잡음", "2026-11-18T09:00");
		expect(measureRepo(korean, { splitDay: "2026-11-16" }).after.followUpFixes).toBe(1);
	});

	test("--since-days drops older commits from both windows", () => {
		const now = Date.parse("2026-11-20T00:00:00Z");
		const { before, after } = measureRepo(repo, { splitDay: "2026-11-16", sinceDays: 3, now });
		expect([before.commits, after.commits]).toEqual([0, 5]);
	});

	test("the command prints both windows with rates per 100 commits and the correction counts", () => {
		const logs = join(root, "logs");
		mkdirSync(logs);
		writeFileSync(join(logs, "mistakes.jsonl"), `${JSON.stringify({ at: "2026-11-17T01:00:00.000Z", event: "open", source: "user" })}\n`);
		const run = spawnSync("bun", [join(import.meta.dir, "..", "outcomes.ts"), repo], { encoding: "utf8", env: { ...process.env, DONE_GATE_LOG_DIR: logs } });
		expect(run.status).toBe(0);
		expect(run.stdout).toMatch(/before 2026-11-16\s+6\s+1\s+16\.67\s+0\s+0\s+0\.00/);
		expect(run.stdout).toMatch(/from 2026-11-16\s+5\s+2\s+40\.00\s+2\s+1\s+20\.00/);
		expect(run.stdout).toMatch(/before 2026-11-16: 0\n\s+from 2026-11-16:\s+1/);
	});
});

describe("user corrections", () => {
	test("counts only opens with source user, per window", () => {
		const file = join(root, "mistakes.jsonl");
		const entries = [
			{ at: "2026-11-14T10:00:00.000Z", event: "open", source: "user" },
			{ at: "2026-11-16T10:00:00.000Z", event: "open", source: "user" },
			{ at: "2026-11-17T10:00:00.000Z", event: "open", source: "user" },
			{ at: "2026-11-17T11:00:00.000Z", event: "open", source: "gate" },
			{ at: "2026-11-17T12:00:00.000Z", event: "resolve", source: "user" },
		];
		writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\nnot json\n`);
		expect(userCorrections(file, { splitDay: "2026-11-16" })).toEqual({ before: 1, after: 2, skipped: 1 });
		expect(userCorrections(join(root, "missing.jsonl"), { splitDay: "2026-11-16" })).toEqual({ before: 0, after: 0, skipped: 0 });
	});
});

describe("arguments", () => {
	test("split and since days are validated", () => {
		expect(parseArgs(["--split", "2026-11-01", "--since-days", "30", "a", "b"])).toEqual({ repos: ["a", "b"], windows: { splitDay: "2026-11-01", sinceDays: 30 } });
		expect(parseArgs(["--split", "tomorrow", "a"])).toBeUndefined();
		expect(parseArgs(["--since-days", "0", "a"])).toBeUndefined();
		expect(parseArgs([])).toBeUndefined();
	});
});

describe("gate-stats harness grouping", () => {
	const row = (at: string, outcome: string, harness?: string, session = at): Row => ({ at, session, cwd: "/Users/x/repo", repos: ["r"], changed: 1, skills: [], outcome: { r: outcome }, ...(harness === undefined ? {} : { harness }) });

	test("rows group by the first 12 characters of harness, rows without it as unknown", () => {
		const rows = [row("2026-11-17T01:00:00Z", "pass", "abcdef0123456789"), row("2026-11-17T02:00:00Z", "pass", "abcdef012345ffff"), row("2026-11-17T03:00:00Z", "blocked", "999999999999", "s"), row("2026-11-17T03:01:00Z", "fixed", "999999999999", "s"), row("2026-11-17T04:00:00Z", "pass")];
		const lines = harnessLines(rows);
		expect(lines[2]).toMatch(/^ {2}abcdef012345\s+2 stops\s+2 runs\s+first-try pass 2\/2 \(100%\)$/);
		expect(lines[1]).toMatch(/^ {2}999999999999\s+2 stops\s+1 runs\s+first-try pass 0\/1 \(0%\)$/);
		expect(lines[3]).toMatch(/^ {2}unknown\s+1 stops\s+1 runs\s+first-try pass 1\/1 \(100%\)$/);
	});

	test("rows without a harness field print no grouping", () => {
		expect(harnessLines([row("2026-11-17T01:00:00Z", "pass")])).toEqual([]);
	});
});

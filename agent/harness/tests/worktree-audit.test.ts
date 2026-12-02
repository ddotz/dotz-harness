import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../skills/worktree-cleanup/scripts/audit.sh");

setDefaultTimeout(30_000);

let root = "";
let repo = "";
let fakeBin = "";
let origin = "";

function git(cwd: string, ...args: string[]): string {
	return gitEnv(cwd, {}, ...args);
}

function gitEnv(cwd: string, extra: Record<string, string>, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
		env: { ...process.env, ...extra, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
	});
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString();
}

function audit(args: string[], pathDir: string) {
	const r = Bun.spawnSync(["bash", script, ...args], { env: { ...process.env, PATH: `${pathDir}:${process.env.PATH}` } });
	const lines = r.stdout.toString().trimEnd().split("\n");
	const rows = lines.slice(2).map(l => l.split("\t"));
	return { header: lines[0], columns: lines[1].split("\t"), rows, stderr: r.stderr.toString(), exitCode: r.exitCode };
}

function rowFor(rows: string[][], name: string): string[] {
	const row = rows.find(r => r[8].endsWith(`/${name}`));
	if (!row) throw new Error(`no row for ${name}`);
	return row;
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "wt-audit-")));
	origin = join(root, "origin.git");
	repo = join(root, "repo");
	fakeBin = join(root, "bin");
	mkdirSync(fakeBin);
	git(root, "init", "--bare", "-b", "main", origin);
	git(root, "clone", origin, repo);
	git(repo, "checkout", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "a\n");
	git(repo, "add", "a.txt");
	git(repo, "commit", "-m", "init");
	git(repo, "push", "-u", "origin", "main");
	git(repo, "branch", "merged-b");
	git(repo, "worktree", "add", join(root, "merged"), "merged-b");
	git(repo, "worktree", "add", "-b", "wip-b", join(root, "wip"));
	writeFileSync(join(root, "wip", "a.txt"), "edited\n");
	git(repo, "worktree", "add", "-b", "scratch-b", join(root, "scratch"));
	writeFileSync(join(root, "scratch", "junk.txt"), "x\n");
	git(repo, "worktree", "add", "-b", "pr-b", join(root, "prwt"));
	git(repo, "worktree", "add", "-b", "old-b", join(root, "old"));
	writeFileSync(join(root, "old", "b.txt"), "b\n");
	git(join(root, "old"), "add", "b.txt");
	const tenDaysAgo = `${Math.floor(Date.now() / 1000) - 10 * 86400} +0000`;
	gitEnv(join(root, "old"), { GIT_AUTHOR_DATE: tenDaysAgo, GIT_COMMITTER_DATE: tenDaysAgo }, "commit", "-m", "old work");
	const gh = join(fakeBin, "gh");
	writeFileSync(gh, '#!/usr/bin/env bash\n[ "$4" = "pr-b" ] && echo "#7/open"\nexit 0\n');
	chmodSync(gh, 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("worktree audit", () => {
	test("prints the new columns and buckets (gh present)", () => {
		const out = audit([repo], fakeBin);
		expect(out.exitCode).toBe(0);
		expect(out.columns).toEqual(["SIZE", "AGE_DAYS", "MERGED", "DIRTY", "REMOTE", "PR", "NOTE", "BUCKET", "WORKTREE"]);
		expect(out.header).toContain("fetch: fetched");
		const merged = rowFor(out.rows, "merged");
		expect(merged.slice(1, 8)).toEqual(["0", "yes", "clean", "no-remote", "-", "-", "safe"]);
		expect(rowFor(out.rows, "wip")[3]).toBe("wip:1");
		expect(rowFor(out.rows, "wip")[7]).toBe("hold-wip");
		expect(rowFor(out.rows, "scratch").slice(3, 8)).toEqual(["scratch:1", "no-remote", "-", "-", "review"]);
		const pr = rowFor(out.rows, "prwt");
		expect(pr[5]).toBe("#7/open");
		expect(pr[7]).toBe("hold-open-pr");
		const old = rowFor(out.rows, "old");
		expect(old[1]).toBe("10");
		expect(old.slice(2, 5)).toEqual(["no", "clean", "no-remote"]);
		expect(old[7]).toBe("review");
	});

	test("shows - for PR when gh is absent", () => {
		const bare = join(root, "nogh");
		mkdirSync(bare);
		for (const tool of ["bash", "git", "du", "awk", "sort", "wc", "tr", "grep", "head", "date", "dirname", "sed", "cat"]) {
			const found = Bun.which(tool);
			if (found) Bun.spawnSync(["ln", "-sf", found, join(bare, tool)]);
		}
		const r = Bun.spawnSync([join(bare, "bash"), script, repo], { env: { ...process.env, PATH: bare } });
		const lines = r.stdout.toString().trimEnd().split("\n");
		expect(lines[0]).toContain("gh: no");
		expect(lines.slice(2).every(l => l.split("\t")[5] === "-")).toBe(true);
	});

	test("an unreachable origin reports stale-base in the header, stderr and NOTE", () => {
		git(repo, "remote", "set-url", "origin", join(root, "missing.git"));
		const out = audit([repo], fakeBin);
		expect(out.exitCode).toBe(0);
		expect(out.header).toContain("fetch: stale-base");
		expect(out.stderr).toContain("fetch of origin/main failed");
		expect(rowFor(out.rows, "merged")[6]).toBe("stale-base");
		git(repo, "remote", "set-url", "origin", origin);
	});
});

describe("worktree audit remote and ignored files", () => {
	test("REMOTE distinguishes behind, ahead/behind and pushed", () => {
		const wt = join(root, "diverge");
		git(repo, "worktree", "add", "-b", "diverge-b", wt);
		writeFileSync(join(wt, "c.txt"), "c\n");
		git(wt, "add", "c.txt");
		git(wt, "commit", "-m", "c");
		git(wt, "push", "-u", "origin", "diverge-b");
		expect(rowFor(audit([repo], fakeBin).rows, "diverge")[4]).toBe("pushed");
		git(wt, "reset", "--hard", "HEAD~1");
		expect(rowFor(audit([repo], fakeBin).rows, "diverge")[4]).toBe("behind1");
		writeFileSync(join(wt, "d.txt"), "d\n");
		git(wt, "add", "d.txt");
		git(wt, "commit", "-m", "d");
		expect(rowFor(audit([repo], fakeBin).rows, "diverge")[4]).toBe("ahead1/behind1");
	});

	test("a worktree with only ignored files is review with ignored:N", () => {
		const excludePath = git(repo, "rev-parse", "--git-path", "info/exclude").trim();
		appendFileSync(join(repo, excludePath), ".env.local\n");
		const wt = join(root, "ign");
		git(repo, "worktree", "add", "-b", "ign-b", wt, "main");
		expect(rowFor(audit([repo], fakeBin).rows, "ign").slice(2, 8)).toEqual(["yes", "clean", "no-remote", "-", "-", "safe"]);
		writeFileSync(join(wt, ".env.local"), "SECRET=1\n");
		const row = rowFor(audit([repo], fakeBin).rows, "ign");
		expect(row[3]).toBe("ignored:1");
		expect(row[7]).toBe("review");
	});
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findOrphans, runWorktreeSweep, SWEEP_MAX_REMOVALS, sweepOrphans } from "../hygiene.ts";

const HOUR = 3600_000;
const ENV_KEYS = ["HARNESS_AGENT_HOME", "DOTZ_DIR", "DOTZ_SHARED_CLEANUP", "ORCH_GUARD_OMP_BIN", "PATH", "HARNESS_PEERS_DIR"] as const;

let base = "";
let root = "";
let outside = "";
let home = "";
let dotz = "";
let fakeOmp = "";
let listing = "";
let calls = "";
let ovnfsRows = "";
let ovnfsCalls = "";
const saved: Record<string, string | undefined> = {};

function ago(path: string, ms: number): void {
	const at = new Date(Date.now() - ms);
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		if (entry.isDirectory()) ago(join(path, entry.name), ms);
		else utimesSync(join(path, entry.name), at, at);
	}
	utimesSync(path, at, at);
}

function worktree(parent: string, name: string, idleMs: number, kb = 64): string {
	const dir = join(parent, name);
	mkdirSync(join(dir, "m", "src"), { recursive: true });
	writeFileSync(join(dir, "m", "src", "big.bin"), Buffer.alloc(kb * 1024, 1));
	chmodSync(join(dir, "m", "src", "big.bin"), 0o444);
	chmodSync(join(dir, "m", "src"), 0o555);
	ago(dir, idleMs);
	return dir;
}

function list(entries: { path: string; kind?: string; orphanReason?: string }[]) {
	writeFileSync(listing, JSON.stringify(entries));
}

const orphan = (path: string) => ({ path, kind: "task-isolation", orphanReason: "task-isolation leftover (no live task owns it)" });

function sweepLog(): string {
	const file = join(home, "harness", "logs", "hygiene.log");
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}

beforeEach(() => {
	for (const key of ENV_KEYS) saved[key] = process.env[key];
	base = realpathSync(mkdtempSync(join(tmpdir(), "hygiene-wt-")));
	root = join(base, "wt");
	outside = join(base, "elsewhere");
	home = join(base, "home");
	dotz = join(base, "dotz");
	for (const dir of [root, outside, home, dotz]) mkdirSync(dir);
	listing = join(base, "listing.json");
	calls = join(base, "calls");
	fakeOmp = join(base, "omp");
	writeFileSync(fakeOmp, `#!/bin/sh\necho "$@" >> '${calls}'\n[ -f '${join(base, "fail")}' ] && exit 1\ncat '${listing}'\n`);
	chmodSync(fakeOmp, 0o755);
	ovnfsRows = join(base, "ovnfs-rows.json");
	ovnfsCalls = join(base, "ovnfs-calls");
	const bin = join(base, "bin");
	mkdirSync(bin);
	writeFileSync(ovnfsRows, JSON.stringify({ checkouts: [], snapshots: [] }));
	writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\necho "$@" >> '${ovnfsCalls}'\n[ "$1" = ls ] && cat '${ovnfsRows}' && exit 0\necho "fake ovnfs: unsupported $*" >&2\nexit 2\n`);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
	process.env.HARNESS_PEERS_DIR = join(base, "peers");
	process.env.HARNESS_AGENT_HOME = home;
	process.env.DOTZ_DIR = dotz;
	delete process.env.DOTZ_SHARED_CLEANUP;
	process.env.ORCH_GUARD_OMP_BIN = fakeOmp;
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	Bun.spawnSync(["chmod", "-R", "u+rwx", base]);
	rmSync(base, { recursive: true, force: true });
});

describe("sweepOrphans", () => {
	test("an orphan idle 3 hours is removed with its read-only files and a fresh one is kept", async () => {
		const old = worktree(root, "told", 3 * HOUR);
		const fresh = worktree(root, "tfresh", 5 * 60_000);
		list([orphan(old), orphan(fresh)]);
		const report = await sweepOrphans({ root });
		expect(existsSync(old)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(report.removed).toBe(1);
		expect(report.kb).toBeGreaterThanOrEqual(64);
	});

	test("an orphan idle 100 minutes stays: omp lists the live worktrees of other sessions as orphans and a worker may run 2 hours", async () => {
		const running = worktree(root, "trunning", 100 * 60_000);
		list([orphan(running)]);
		const report = await sweepOrphans({ root });
		expect(existsSync(running)).toBe(true);
		expect(report.removed).toBe(0);
	});

	test("a worker that writes only in a subfolder keeps its worktree: the folder's own mtime is old but the tree is not idle", async () => {
		const running = worktree(root, "twriting", 3 * HOUR);
		writeFileSync(join(running, "m", "edited.ts"), "export {};\n");
		list([orphan(running)]);
		const report = await sweepOrphans({ root });
		expect(existsSync(running)).toBe(true);
		expect(report.removed).toBe(0);
		expect(report.orphans.map(o => o.removable)).toEqual([false]);
	});

	test("a sweep removes at most SWEEP_MAX_REMOVALS worktrees and reports the rest as deferred to the next sweep", async () => {
		const total = SWEEP_MAX_REMOVALS + 2;
		const paths = Array.from({ length: total }, (_, i) => worktree(root, `told${i}`, 3 * HOUR));
		list(paths.map(orphan));
		const report = await sweepOrphans({ root });
		expect(report.removed).toBe(SWEEP_MAX_REMOVALS);
		expect(report.deferred).toBe(2);
		expect(paths.filter(existsSync)).toHaveLength(2);
		expect((await sweepOrphans({ root })).removed).toBe(2);
	});

	test("an orphan find cannot read is kept and logged, and the other orphans are still swept", async () => {
		const locked = worktree(root, "tlocked", 3 * HOUR);
		const sealed = join(locked, "sealed");
		mkdirSync(sealed);
		writeFileSync(join(sealed, "x"), "x");
		ago(locked, 3 * HOUR);
		chmodSync(sealed, 0o000);
		const old = worktree(root, "told", 3 * HOUR);
		list([orphan(locked), orphan(old)]);
		const report = await sweepOrphans({ root });
		expect(existsSync(locked)).toBe(true);
		expect(existsSync(old)).toBe(false);
		expect(report.orphans.find(o => o.path === locked)?.removable).toBe(false);
		expect(sweepLog()).toContain(locked);
	});

	test("the removal does not block the event loop: a timer sees a worktree half removed", async () => {
		const big = join(root, "tbig");
		mkdirSync(join(big, "m", "src"), { recursive: true });
		for (let i = 0; i < 6000; i++) writeFileSync(join(big, "m", "src", `f${i}.txt`), "x");
		ago(big, 3 * HOUR);
		list([orphan(big)]);
		const counts = new Set<number>();
		let running = true;
		const watcher = (async () => {
			while (running) {
				try {
					counts.add(readdirSync(join(big, "m", "src")).length);
				} catch {
					counts.add(0);
				}
				await new Promise(resolve => setTimeout(resolve, 0));
			}
		})();
		await sweepOrphans({ root });
		running = false;
		await watcher;
		expect([...counts].some(count => count > 0 && count < 6000)).toBe(true);
	});

	test("a worktree omp lists without an orphanReason is a live job and stays", async () => {
		const live = worktree(root, "tlive", 5 * HOUR);
		list([{ path: live, kind: "task-isolation" }]);
		const report = await sweepOrphans({ root });
		expect(existsSync(live)).toBe(true);
		expect(report.removed).toBe(0);
	});

	test("an orphan outside the omp worktree root is never touched", async () => {
		const stray = worktree(outside, "tstray", 5 * HOUR);
		list([orphan(stray)]);
		const report = await sweepOrphans({ root });
		expect(existsSync(stray)).toBe(true);
		expect(report.orphans).toEqual([]);
	});

	test("a path that climbs out of the root with .. is never touched", async () => {
		const target = worktree(outside, "tvictim", 5 * HOUR);
		const climbing = `${root}/../elsewhere/tvictim`;
		list([orphan(climbing)]);
		const report = await sweepOrphans({ root });
		expect(existsSync(join(target, "m", "src", "big.bin"))).toBe(true);
		expect(report.orphans).toEqual([]);
	});

	test("a dry run reports what would go and removes nothing", async () => {
		const old = worktree(root, "told", 3 * HOUR);
		const fresh = worktree(root, "tfresh", 60_000);
		list([orphan(old), orphan(fresh)]);
		const report = await sweepOrphans({ root, dry: true });
		expect(existsSync(old)).toBe(true);
		expect(report.removed).toBe(0);
		expect(report.orphans.map(o => [o.path, o.removable])).toEqual([[old, true], [fresh, false]]);
		expect(report.orphans[0].kb).toBeGreaterThanOrEqual(64);
	});

	test("findOrphans fails loudly when omp cannot list worktrees", async () => {
		writeFileSync(join(base, "fail"), "");
		await expect(findOrphans({ root })).rejects.toThrow(/omp worktree list/);
	});
});

describe("runWorktreeSweep", () => {
	test("logs one line with the count and the space freed", async () => {
		list([orphan(worktree(root, "told", 3 * HOUR, 2048))]);
		const result = await runWorktreeSweep({ root });
		expect(result).toBe("done");
		const lines = sweepLog().trimEnd().split("\n");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/removed 1 orphaned worktree\(s\), \d+\.\d MB freed$/);
	});

	test("a parked slot of any folder gets one line in the log, and the sweep calls ovnfs only to list", async () => {
		const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
		const folder = join(base, "work", "proj");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "a.txt"), "a\n");
		git(folder, "init", "-q", "-b", "main");
		git(folder, "add", ".");
		git(folder, "commit", "-q", "-m", "first");
		const parked = join(base, "checkouts", "main-proj-1");
		const free = join(base, "checkouts", "main-proj-2");
		git(folder, "clone", "-q", folder, parked);
		git(folder, "clone", "-q", folder, free);
		writeFileSync(join(parked, "mine.txt"), "mine\n");
		const touched = new Date(Date.now() - 2 * HOUR).toISOString();
		const row = (name: string, path: string) => ({ name, path, source: folder, base: "b_1", git: true, dirty: false, created: touched, touched });
		writeFileSync(ovnfsRows, JSON.stringify({ checkouts: [row("main-proj-1", parked), row("main-proj-2", free)], snapshots: [] }));
		list([]);
		expect(await runWorktreeSweep({ root })).toBe("done");
		const lines = sweepLog().trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[1]).toMatch(/^\S+ parked checkout main-proj-1 of .*proj holds 1 uncommitted path \(mine\.txt\); last change 2 h ago;/);
		expect(lines[1]).toContain("`ovnfs apply main-proj-1`");
		expect(readFileSync(ovnfsCalls, "utf8").trim().split("\n")).toEqual(["ls --json"]);
		expect(existsSync(join(parked, "mine.txt"))).toBe(true);
		expect(existsSync(free)).toBe(true);
	});

	test("ovnfs failing is one log line and the sweep still reports done", async () => {
		writeFileSync(join(base, "bin", "ovnfs"), "#!/bin/sh\necho 'daemon is down' >&2\nexit 1\n");
		list([]);
		expect(await runWorktreeSweep({ root })).toBe("done");
		const lines = sweepLog().trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("checkout slots could not be listed: daemon is down");
	});

	test("a machine without ovnfs gets no line about slots", async () => {
		rmSync(join(base, "bin", "ovnfs"));
		process.env.PATH = `${join(base, "bin")}:/usr/bin:/bin`;
		list([]);
		expect(await runWorktreeSweep({ root })).toBe("done");
		expect(sweepLog().trimEnd().split("\n")).toHaveLength(1);
	});

	test("DOTZ_SHARED_CLEANUP=off leaves the shared worktrees alone and does not even ask omp", async () => {
		process.env.DOTZ_SHARED_CLEANUP = "off";
		const old = worktree(root, "told", 3 * HOUR);
		list([orphan(old)]);
		expect(await runWorktreeSweep({ root })).toBe("skipped: DOTZ_SHARED_CLEANUP=off");
		expect(existsSync(old)).toBe(true);
		expect(existsSync(calls)).toBe(false);
	});

	test("a second start within the hour skips; after the hour it sweeps again", async () => {
		const first = worktree(root, "tfirst", 3 * HOUR);
		list([orphan(first)]);
		expect(await runWorktreeSweep({ root })).toBe("done");
		const second = worktree(root, "tsecond", 3 * HOUR);
		list([orphan(second)]);
		expect(await runWorktreeSweep({ root })).toBe("skipped: swept within the hour");
		expect(existsSync(second)).toBe(true);
		expect(await runWorktreeSweep({ root, now: Date.now() + 61 * 60_000 })).toBe("done");
		expect(existsSync(second)).toBe(false);
	});

	test("a failed listing still counts as this hour's attempt and is logged", async () => {
		writeFileSync(join(base, "fail"), "");
		expect(await runWorktreeSweep({ root })).toBe("failed");
		expect(sweepLog()).toMatch(/failed: .*omp worktree list/);
		expect(await runWorktreeSweep({ root })).toBe("skipped: swept within the hour");
	});

	test("the dotz hub sweeping within the hour is respected; its line from two hours ago is not", async () => {
		const old = worktree(root, "told", 3 * HOUR);
		list([orphan(old)]);
		const stamp = (ms: number) => new Date(Date.now() - ms).toISOString();
		writeFileSync(join(dotz, "hub.log"), `${stamp(10 * 60_000)} worktree cleanup: removed 0 orphaned worktree(s), 0.0 MB freed\n${stamp(2_000)} unrelated line\n`);
		expect(await runWorktreeSweep({ root })).toBe("skipped: the dotz hub swept within the hour");
		expect(existsSync(old)).toBe(true);
		writeFileSync(join(dotz, "hub.log"), `${stamp(2 * HOUR)} worktree cleanup: removed 3 orphaned worktree(s), 9.0 MB freed\n${stamp(2_000)} unrelated line\n`);
		expect(await runWorktreeSweep({ root })).toBe("done");
		expect(existsSync(old)).toBe(false);
	});
});

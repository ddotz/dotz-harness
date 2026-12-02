import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hygieneSection, sharedTreeNotice } from "../../extensions/harness-tools.ts";
import type { PeerRecord } from "../peers/bus.ts";

const HOUR = 3600_000;
const ENV_KEYS = ["HARNESS_AGENT_HOME", "HARNESS_PEERS_DIR", "ORCH_GUARD_STATE_DIR", "ORCH_GUARD_OMP_BIN", "ORCH_GUARD_WORKTREE_ROOT", "PATH"] as const;
const REPO = "/work/app";

const peer = (id: string, name: string, cwd: string, repo: string | undefined, tree?: string): PeerRecord => ({ id, name, cwd, repo, ...(tree === undefined ? {} : { tree }), pid: process.pid, startedAt: "2026-11-19T00:00:00.000Z" });

describe("sharedTreeNotice", () => {
	const self = peer("self-1", "main", REPO, REPO, REPO);

	test("names another session in the same working tree, in whatever folder of it, and suggests starting it with omp", () => {
		const other = peer("lane-9", "lane-b", `${REPO}/packages/web`, REPO, REPO);
		const text = sharedTreeNotice([self, other], "self-1", REPO, n => n.en);
		expect(text).toContain("lane-b");
		expect(text).toContain("lane-9");
		expect(text).toContain(`${REPO}/packages/web`);
		expect(text).toContain("start the other session with `omp`");
		expect(text).not.toContain("git worktree");
		expect(text).not.toContain("dotz lane");
	});

	test("the session itself, a session in another repo and one outside any repo are not a shared tree", () => {
		const elsewhere = peer("e-1", "elsewhere", "/work/other", "/work/other", "/work/other");
		const loose = peer("l-1", "loose", "/tmp/scratch", undefined);
		expect(sharedTreeNotice([self, elsewhere, loose], "self-1", REPO, n => n.en)).toBeUndefined();
	});

	test("a session outside any repo shares nothing, even with a session whose repo is also unknown", () => {
		const loose = peer("l-1", "loose", "/tmp/scratch", undefined);
		expect(sharedTreeNotice([loose], "self-1", undefined, n => n.en)).toBeUndefined();
	});

	test("sessions in different checkout slots of one folder, and one in the folder itself, are not a shared tree", () => {
		const slotTwo = peer("s-2", "slot-two", "/co/main-app-2", REPO, "/co/main-app-2");
		const inFolder = peer("f-1", "in-folder", REPO, REPO, REPO);
		expect(sharedTreeNotice([slotTwo, inFolder], "self-1", "/co/main-app-1", n => n.en)).toBeUndefined();
		expect(sharedTreeNotice([slotTwo], "self-1", REPO, n => n.en)).toBeUndefined();
	});

	test("two sessions with the same tree are a shared tree even when it is a slot", () => {
		const same = peer("s-1b", "slot-again", "/co/main-app-1/web", REPO, "/co/main-app-1");
		const text = sharedTreeNotice([same], "self-1", "/co/main-app-1", n => n.en);
		expect(text).toContain("slot-again");
		expect(text).toContain("/co/main-app-1");
	});

	test("a record without a tree from an older harness counts by its repo", () => {
		const old = peer("old-1", "old-lane", REPO, REPO);
		expect(sharedTreeNotice([old], "self-1", REPO, n => n.en)).toContain("old-lane");
		expect(sharedTreeNotice([old], "self-1", "/co/main-app-1", n => n.en)).toBeUndefined();
	});

	test("the Korean text names the session too", () => {
		const other = peer("lane-9", "lane-b", REPO, REPO, REPO);
		const text = sharedTreeNotice([other], "self-1", REPO, n => n.ko);
		expect(text).toContain("lane-b");
		expect(text).toMatch(/[가-힣]/);
		expect(text).toContain("`omp`");
	});
});

describe("hygieneSection", () => {
	const saved: Record<string, string | undefined> = {};
	let base = "";
	let root = "";
	let repo = "";
	let oldOrphan = "";
	let freshOrphan = "";
	let deadStateFile = "";
	let ovnfsRows = "";

	const ago = (path: string, ms: number) => utimesSync(path, new Date(Date.now() - ms), new Date(Date.now() - ms));

	beforeEach(() => {
		for (const key of ENV_KEYS) saved[key] = process.env[key];
		base = realpathSync(mkdtempSync(join(tmpdir(), "hygiene-doctor-")));
		root = join(base, "wt");
		repo = join(base, "repo");
		mkdirSync(join(repo, "sub"), { recursive: true });
		Bun.spawnSync(["git", "init", "-q", repo]);
		oldOrphan = join(root, "told");
		freshOrphan = join(root, "tfresh");
		for (const dir of [oldOrphan, freshOrphan]) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "f.bin"), Buffer.alloc(32 * 1024, 1));
		}
		ago(join(oldOrphan, "f.bin"), 3 * HOUR);
		ago(oldOrphan, 3 * HOUR);
		const fakeOmp = join(base, "omp");
		const entries = [oldOrphan, freshOrphan].map(path => ({ path, kind: "task-isolation", orphanReason: "leftover" }));
		writeFileSync(fakeOmp, `#!/bin/sh\necho '${JSON.stringify(entries)}'\n`);
		chmodSync(fakeOmp, 0o755);
		const home = join(base, "home");
		mkdirSync(join(home, "orchestrator-state"), { recursive: true });
		deadStateFile = join(home, "orchestrator-state", "dead.json");
		writeFileSync(deadStateFile, `${JSON.stringify({ cwd: join(base, "vanished"), workers: {} })}\n`);
		const peers = join(base, "peers");
		mkdirSync(peers);
		writeFileSync(join(peers, "lane-9.json"), JSON.stringify(peer("lane-9", "lane-b", join(repo, "sub"), realpathSync(repo))));
		ovnfsRows = join(base, "ovnfs-rows.json");
		writeFileSync(ovnfsRows, JSON.stringify({ checkouts: [], snapshots: [] }));
		const bin = join(base, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\n[ -f '${join(base, "ovnfs-fail")}' ] && echo 'daemon is down' >&2 && exit 1\n[ "$1" = ls ] && cat '${ovnfsRows}' && exit 0\nexit 2\n`);
		chmodSync(join(bin, "ovnfs"), 0o755);
		process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
		process.env.HARNESS_AGENT_HOME = home;
		process.env.HARNESS_PEERS_DIR = peers;
		delete process.env.ORCH_GUARD_STATE_DIR;
		process.env.ORCH_GUARD_OMP_BIN = fakeOmp;
		process.env.ORCH_GUARD_WORKTREE_ROOT = root;
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		rmSync(base, { recursive: true, force: true });
	});

	test("reports orphan worktrees with size, stale state and the second session without deleting anything", async () => {
		const { problems, info } = await hygieneSection({ cwd: repo, sessionId: "self-1", fix: false, t: n => n.en });
		const text = [...problems, ...info].join("\n");
		expect(text).toMatch(/orphaned worktrees: 2 \(0\.1 MB\), 1 idle over 2\.5 h/);
		expect(text).toMatch(/worker state: 1 file\(s\), 1 for a folder that is gone/);
		expect(problems.join("\n")).toContain("lane-b");
		expect(existsSync(oldOrphan)).toBe(true);
		expect(existsSync(deadStateFile)).toBe(true);
	});

	test("fix removes the idle orphan and the dead-folder state, and keeps the fresh orphan", async () => {
		const { info } = await hygieneSection({ cwd: repo, sessionId: "self-1", fix: true, t: n => n.en });
		expect(existsSync(oldOrphan)).toBe(false);
		expect(existsSync(freshOrphan)).toBe(true);
		expect(existsSync(deadStateFile)).toBe(false);
		expect(info.join("\n")).toMatch(/removed 1 orphaned worktree\(s\)/);
	});

	test("an omp that cannot list worktrees is reported in the section instead of failing the doctor", async () => {
		const failing = join(base, "omp-fail");
		writeFileSync(failing, "#!/bin/sh\nexit 1\n");
		chmodSync(failing, 0o755);
		process.env.ORCH_GUARD_OMP_BIN = failing;
		const { info } = await hygieneSection({ cwd: repo, sessionId: "self-1", fix: false, t: n => n.en });
		expect(info.join("\n")).toMatch(/worktree audit failed: .*omp worktree list/);
	});

	function gitIn(cwd: string, ...args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
	}

	function folderWithSlots(): { folder: string; slot: string; spare: string } {
		const folder = join(base, "work", "proj");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "a.txt"), "a\n");
		gitIn(folder, "init", "-q", "-b", "main");
		gitIn(folder, "add", ".");
		gitIn(folder, "commit", "-q", "-m", "first");
		const slot = join(base, "checkouts", "main-proj-1");
		const spare = join(base, "checkouts", "main-proj-2");
		gitIn(folder, "clone", "-q", folder, slot);
		gitIn(folder, "clone", "-q", folder, spare);
		const touched = new Date(Date.now() - HOUR).toISOString();
		const row = (name: string, path: string) => ({ name, path, source: folder, base: "b_1", git: true, dirty: false, created: touched, touched });
		writeFileSync(ovnfsRows, JSON.stringify({ checkouts: [row("main-proj-1", slot), row("main-proj-2", spare)], snapshots: [] }));
		return { folder, slot, spare };
	}

	test("a session in a slot gets a line naming its slot and folder with what it holds right now, and the slots of that folder", async () => {
		const { folder, slot, spare } = folderWithSlots();
		writeFileSync(join(slot, "mine.txt"), "mine\n");
		writeFileSync(join(spare, "left.txt"), "left\n");
		writeFileSync(join(base, "peers", "self-1.json"), JSON.stringify(peer("self-1", "me", slot, folder, slot)));
		const { info } = await hygieneSection({ cwd: slot, sessionId: "self-1", fix: false, t: n => n.en });
		const own = info.filter(line => line.startsWith("this session runs in checkout"));
		expect(own).toEqual([`this session runs in checkout main-proj-1 of ${folder}: it holds 1 uncommitted path (mine.txt) right now`]);
		const parked = info.filter(line => line.startsWith("parked checkout"));
		expect(parked).toHaveLength(1);
		expect(parked[0]).toContain(`main-proj-2 of ${folder} holds 1 uncommitted path (left.txt)`);
	});

	test("a session in the folder itself gets the folder's slot lines and no own-slot line", async () => {
		const { folder, spare } = folderWithSlots();
		writeFileSync(join(spare, "left.txt"), "left\n");
		const { info } = await hygieneSection({ cwd: folder, sessionId: "self-1", fix: false, t: n => n.en });
		expect(info.filter(line => line.startsWith("this session runs in checkout"))).toEqual([]);
		expect(info.some(line => line.startsWith("parked checkout main-proj-2"))).toBe(true);
		expect(info.some(line => line.includes("main-proj-1") && !line.startsWith("parked"))).toBe(false);
		expect(info.some(line => line.includes("0 live, 1 free"))).toBe(true);
	});

	test("a folder without slots adds no slot line", async () => {
		const { info } = await hygieneSection({ cwd: repo, sessionId: "self-1", fix: false, t: n => n.en });
		expect(info.filter(line => /checkout/.test(line))).toEqual([]);
	});

	test("ovnfs failing adds one could-not-list line with the reason and the section still returns", async () => {
		writeFileSync(join(base, "ovnfs-fail"), "");
		const { info } = await hygieneSection({ cwd: repo, sessionId: "self-1", fix: false, t: n => n.en });
		expect(info.filter(line => line.includes("could not be listed"))).toEqual(["checkout slots could not be listed: daemon is down"]);
		expect(info.some(line => line.startsWith("worker state:"))).toBe(true);
	});
});

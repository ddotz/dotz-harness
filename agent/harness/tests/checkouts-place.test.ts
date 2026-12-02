import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { land, type LandOutcome, list, newCheckout, removeCheckout } from "../checkouts/ovnfs.ts";
import { type Placement, whereis, workOf } from "../checkouts/place.ts";

setDefaultTimeout(30_000);

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const FIXTURES = join(import.meta.dir, "fixtures", "ovnfs");
const FAKE_SCRIPT = [
	"#!/bin/sh",
	'printf "%s|%s\\n" "$(pwd -P)" "$*" >> "$FAKE_OVNFS_DIR/calls.log"',
	'if [ -f "$FAKE_OVNFS_DIR/sleep" ]; then exec sleep "$(cat "$FAKE_OVNFS_DIR/sleep")"; fi',
	'cat "$FAKE_OVNFS_DIR/stdout"',
	'cat "$FAKE_OVNFS_DIR/stderr" >&2',
	'exit "$(cat "$FAKE_OVNFS_DIR/exit")"',
	"",
].join("\n");

interface Recorded {
	readonly argv: readonly string[];
	readonly exit: number;
	readonly stdout: string;
	readonly stderr: string;
}

const fixture = (name: string): Recorded => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Recorded;

let root = "";
let fakeDir = "";
const originalPath = process.env.PATH;
const originalFake = process.env.FAKE_OVNFS_DIR;

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "checkouts-place-")));
	fakeDir = join(root, "fake");
	const bin = join(root, "bin");
	mkdirSync(fakeDir);
	mkdirSync(bin);
	writeFileSync(join(bin, "ovnfs"), FAKE_SCRIPT);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.PATH = `${bin}:${originalPath}`;
	process.env.FAKE_OVNFS_DIR = fakeDir;
});

afterAll(() => {
	process.env.PATH = originalPath;
	if (originalFake === undefined) delete process.env.FAKE_OVNFS_DIR;
	else process.env.FAKE_OVNFS_DIR = originalFake;
	rmSync(root, { recursive: true, force: true });
});

function reply(answer: { readonly stdout?: string; readonly stderr?: string; readonly exit?: number; readonly sleep?: number }): void {
	writeFileSync(join(fakeDir, "stdout"), answer.stdout ?? "");
	writeFileSync(join(fakeDir, "stderr"), answer.stderr ?? "");
	writeFileSync(join(fakeDir, "exit"), String(answer.exit ?? 0));
	rmSync(join(fakeDir, "sleep"), { force: true });
	if (answer.sleep !== undefined) writeFileSync(join(fakeDir, "sleep"), String(answer.sleep));
	rmSync(join(fakeDir, "calls.log"), { force: true });
}

function replyWith(name: string): void {
	const recorded = fixture(name);
	reply({ stdout: recorded.stdout, stderr: recorded.stderr, exit: recorded.exit });
}

function calls(): string[] {
	try {
		return readFileSync(join(fakeDir, "calls.log"), "utf8").trim().split("\n");
	} catch {
		return [];
	}
}

let clock = Date.now();

function advance(ms: number): void {
	clock += ms;
	setSystemTime(new Date(clock));
}

beforeEach(() => {
	reply({ stdout: "", exit: 1 });
	advance(60_000);
});

afterAll(() => setSystemTime());

describe("ovnfs adapter over recorded output", () => {
	test("ls --json becomes rows with epoch-millisecond timestamps and a real-pathed source", async () => {
		const target = join(root, "real-folder");
		mkdirSync(target);
		const alias = join(root, "alias-folder");
		symlinkSync(target, alias);
		const recorded = JSON.parse(fixture("ls-one").stdout) as { checkouts: { source: string }[] };
		const first = recorded.checkouts[0];
		if (first === undefined) throw new Error("fixture ls-one has no row");
		first.source = alias;
		reply({ stdout: JSON.stringify(recorded) });
		const listed = await list();
		expect(listed.ok).toBe(true);
		if (!listed.ok) return;
		expect(listed.value).toHaveLength(1);
		expect(listed.value[0]).toEqual({
			name: "hfx-u1-a",
			path: "/Users/you/checkouts/hfx-u1-a",
			source: target,
			base: "b_410b50831960",
			parent: undefined,
			git: true,
			created: Date.UTC(2026, 10, 23, 7, 4, 23, 428),
			touched: Date.UTC(2026, 10, 23, 7, 4, 23, 428),
		});
		expect(calls().map(line => line.split("|")[1])).toEqual(["ls --json"]);
	});

	test("a failing, empty or malformed listing is a value, not a throw", async () => {
		reply({ stderr: "daemon down", exit: 1 });
		const down = await list();
		expect(down).toEqual({ ok: false, why: expect.stringContaining("daemon down") });
		reply({ stdout: "not json" });
		expect((await list()).ok).toBe(false);
		reply({ stdout: '{"snapshots":[]}' });
		expect((await list()).ok).toBe(false);
		reply({ stdout: '{"checkouts":[]}' });
		expect(await list()).toEqual({ ok: true, value: [] });
	});

	test("a listing that does not answer in time is a value", async () => {
		reply({ sleep: 10 });
		const started = Date.now();
		const slow = await list(300);
		expect(slow).toEqual({ ok: false, why: expect.stringContaining("did not answer") });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("new passes the name and folder and returns the printed path", async () => {
		const folder = join(root, "new-folder");
		mkdirSync(folder);
		replyWith("new");
		expect(await newCheckout(folder, "main-src-1")).toEqual({ ok: true, value: "/Users/you/checkouts/hfx-u1-a" });
		expect(calls()).toEqual([`${folder}|new --name main-src-1 ${folder}`]);
		reply({ stderr: "already exists", exit: 1 });
		expect(await newCheckout(folder, "main-src-1")).toEqual({ ok: false, why: expect.stringContaining("already exists") });
		reply({ stdout: "\n" });
		expect((await newCheckout(folder, "main-src-1")).ok).toBe(false);
	});

	test("rm never carries --force, and ovnfs's refusal comes back as the reason", async () => {
		replyWith("rm");
		expect(await removeCheckout("main-src-1")).toEqual({ ok: true, value: undefined });
		expect(calls().map(line => line.split("|")[1])).toEqual(["rm main-src-1"]);
		replyWith("rm-refused");
		const refused = await removeCheckout("main-src-1");
		expect(refused).toEqual({ ok: false, why: expect.stringContaining("holds 1 commit") });
	});

	test("a name that could be read as a flag never reaches ovnfs", async () => {
		reply({});
		expect((await removeCheckout("--force")).ok).toBe(false);
		expect((await newCheckout(root, "-x")).ok).toBe(false);
		expect(await land("--dry-run", root, { dryRun: false })).toEqual({ kind: "unknown", text: expect.stringContaining("not a usable checkout name") });
		expect(calls()).toEqual([]);
	});

	const landed = JSON.parse(fixture("land-landed").stdout) as { old: string; commit: string };
	const cases: readonly { readonly fixture: string; readonly dryRun: boolean; readonly expected: LandOutcome }[] = [
		{ fixture: "land-landed", dryRun: false, expected: { kind: "landed", from: landed.old, to: landed.commit, branch: "main", left: 2 } },
		{ fixture: "land-landed-dry", dryRun: true, expected: { kind: "landed", from: landed.old, to: landed.commit, branch: "main", left: 2 } },
		{ fixture: "land-nothing", dryRun: false, expected: { kind: "nothing" } },
		{ fixture: "land-landed-again", dryRun: false, expected: { kind: "nothing" } },
		{ fixture: "land-moved", dryRun: false, expected: { kind: "moved", instruction: expect.stringMatching(/^conflict: main in .*`git fetch .* main && git rebase --autostash FETCH_HEAD`, then land again$/) } },
		{ fixture: "land-folder-moved", dryRun: false, expected: { kind: "moved", instruction: expect.stringContaining("git rebase --autostash FETCH_HEAD") } },
		{ fixture: "land-behind", dryRun: false, expected: { kind: "moved", instruction: expect.stringContaining("then land again") } },
		{ fixture: "land-dirty-folder", dryRun: false, expected: { kind: "dirty-folder", files: ["a.txt"] } },
	];
	test.each(cases)("land reads the recorded $fixture", async ({ fixture: name, dryRun, expected }) => {
		replyWith(name);
		const folder = join(root, "land-folder");
		mkdirSync(folder, { recursive: true });
		expect(await land("main-src-1", folder, { dryRun })).toEqual(expected);
		expect(calls()).toEqual([`${folder}|land ${dryRun ? "--dry-run " : ""}--json main-src-1`]);
	});

	test("land answers unknown with the text when ovnfs says something else or is not there", async () => {
		reply({ stderr: "nothing landed: checkout is gone", exit: 1 });
		expect(await land("main-src-1", root, { dryRun: false })).toEqual({ kind: "unknown", text: expect.stringContaining("checkout is gone") });
		reply({ stdout: '{"branch":"main"}' });
		expect((await land("main-src-1", root, { dryRun: false })).kind).toBe("unknown");
		process.env.PATH = join(root, "empty-path");
		try {
			expect(await land("main-src-1", root, { dryRun: false })).toEqual({ kind: "unknown", text: expect.stringContaining("could not run") });
		} finally {
			process.env.PATH = `${join(root, "bin")}:${originalPath}`;
		}
	});
});

describe("whereis", () => {
	function slotListing(slotPath: string, workerPath: string): string {
		const parsed = JSON.parse(fixture("ls-many").stdout) as { checkouts: { name: string; path: string }[] };
		const rows = parsed.checkouts.map(row => {
			if (row.name === "hfx-u1-p") return { ...row, name: "main-src-1", path: slotPath };
			if (row.name === "hfx-u1-a") return { ...row, path: workerPath };
			return row;
		});
		return JSON.stringify({ ...parsed, checkouts: rows });
	}

	function layout(name: string): { slot: string; worker: string } {
		const slot = join(root, name, "slot");
		const worker = join(root, name, "worker");
		mkdirSync(join(slot, "web", "js"), { recursive: true });
		mkdirSync(worker, { recursive: true });
		return { slot, worker };
	}

	test("finds the slot for a cwd below its root", () => {
		const { slot, worker } = layout("below");
		reply({ stdout: slotListing(slot, worker) });
		const at = whereis(join(slot, "web", "js"));
		expect(at).toEqual({ name: "main-src-1", path: slot, folder: "/private/tmp/hfx-u1-AeebRJ/src", n: 1, subdir: join("web", "js") });
		expect(whereis(slot)?.subdir).toBe("");
	});

	test("a path outside every slot, or inside a checkout that is not a slot, is no placement", () => {
		const { slot, worker } = layout("outside");
		reply({ stdout: slotListing(slot, worker) });
		expect(whereis(worker)).toBeUndefined();
		expect(whereis(root)).toBeUndefined();
		expect(whereis(join(root, "does-not-exist"))).toBeUndefined();
	});

	test("a slot that belongs to another folder's name is matched by its own source, not by number alone", () => {
		const { slot, worker } = layout("slug");
		const parsed = JSON.parse(slotListing(slot, worker)) as { checkouts: { name: string; source: string }[] };
		for (const row of parsed.checkouts) if (row.name === "main-src-1") row.name = "main-dotz-1";
		reply({ stdout: JSON.stringify(parsed) });
		expect(whereis(slot)).toBeUndefined();
	});

	test("a found placement is kept for the process, a listing without the slot is asked again", () => {
		const { slot, worker } = layout("memo");
		const cwd = join(slot, "web");
		const parsed = JSON.parse(slotListing(slot, worker)) as { checkouts: { name: string }[] };
		reply({ stdout: JSON.stringify({ ...parsed, checkouts: parsed.checkouts.filter(row => row.name !== "main-src-1") }) });
		expect(whereis(cwd)).toBeUndefined();
		expect(calls()).toHaveLength(1);
		reply({ stdout: slotListing(slot, worker) });
		const found = whereis(cwd);
		expect(found?.name).toBe("main-src-1");
		expect(calls()).toHaveLength(1);
		reply({ stdout: "", stderr: "daemon down", exit: 1 });
		expect(whereis(cwd)).toEqual(found);
		expect(calls()).toEqual([]);
	});

	test("ovnfs that does not answer within 2 s is a miss", () => {
		const { slot } = layout("slow");
		reply({ sleep: 10 });
		const started = performance.now();
		expect(whereis(slot)).toBeUndefined();
		const elapsed = performance.now() - started;
		expect(calls()).toEqual([expect.stringContaining("ls --json")]);
		expect(elapsed).toBeGreaterThanOrEqual(1_800);
		expect(elapsed).toBeLessThan(6_000);
	});

	test("garbage from ovnfs is a miss and never throws", () => {
		const { slot } = layout("garbage");
		reply({ stdout: "<html>" });
		expect(whereis(slot)).toBeUndefined();
		advance(31_000);
		process.env.PATH = join(root, "empty-path");
		try {
			expect(whereis(slot)).toBeUndefined();
		} finally {
			process.env.PATH = `${join(root, "bin")}:${originalPath}`;
		}
	});
});

let missed = 0;

describe("whereis misses", () => {
	function listing(): { slot: string; worker: string; stdout: string } {
		const base = join(root, `miss-${++missed}`);
		const slot = join(base, "slot");
		const worker = join(base, "worker");
		mkdirSync(slot, { recursive: true });
		mkdirSync(worker);
		const parsed = JSON.parse(fixture("ls-many").stdout) as { checkouts: { name: string; path: string }[] };
		const rows = parsed.checkouts.map(row => (row.name === "hfx-u1-p" ? { ...row, name: "main-src-1", path: slot } : row.name === "hfx-u1-a" ? { ...row, path: worker } : row));
		return { slot, worker, stdout: JSON.stringify({ ...parsed, checkouts: rows }) };
	}

	function outside(): string {
		const dir = join(root, `elsewhere-${++missed}`);
		mkdirSync(dir);
		return dir;
	}

	test("a cwd outside every checkout parent costs one listing however often it is asked", () => {
		const { stdout } = listing();
		const cwd = outside();
		reply({ stdout });
		for (let i = 0; i < 6; i++) expect(whereis(cwd)).toBeUndefined();
		expect(calls()).toHaveLength(1);
	});

	test("a cwd under a checkout parent that matches no slot is asked again each time", () => {
		const { worker, stdout } = listing();
		reply({ stdout });
		for (let i = 0; i < 3; i++) expect(whereis(worker)).toBeUndefined();
		expect(calls()).toHaveLength(3);
	});

	test("a slot that appears later under a parent is found by the next call", () => {
		const { slot, worker, stdout } = listing();
		const later = join(dirname(slot), "late");
		mkdirSync(later);
		reply({ stdout });
		expect(whereis(later)).toBeUndefined();
		const rows = JSON.parse(stdout) as { checkouts: { name: string; path: string }[] };
		rows.checkouts.push({ ...rows.checkouts[0]!, name: "main-src-2", path: later });
		reply({ stdout: JSON.stringify(rows) });
		expect(whereis(later)?.name).toBe("main-src-2");
		expect(worker).not.toBe(later);
	});

	test("a failed listing is remembered for 30 s without a spawn, then asked again, and is never remembered as a miss", () => {
		const { stdout } = listing();
		const cwd = outside();
		reply({ stderr: "daemon down", exit: 1 });
		expect(whereis(cwd)).toBeUndefined();
		expect(calls()).toHaveLength(1);
		reply({ stdout });
		advance(1_000);
		expect(whereis(cwd)).toBeUndefined();
		advance(28_000);
		expect(whereis(cwd)).toBeUndefined();
		expect(calls()).toEqual([]);
		advance(2_000);
		expect(whereis(cwd)).toBeUndefined();
		expect(calls()).toHaveLength(1);
		expect(whereis(cwd)).toBeUndefined();
		expect(calls()).toHaveLength(1);
	});

	test("a failed listing is remembered only for the cwd that asked: a slot cwd never asked is found at once when ovnfs answers again", () => {
		const { slot, stdout } = listing();
		reply({ stderr: "daemon down", exit: 1 });
		expect(whereis(outside())).toBeUndefined();
		expect(calls()).toHaveLength(1);
		reply({ stdout });
		advance(5_000);
		expect(whereis(slot)?.name).toBe("main-src-1");
		expect(calls()).toHaveLength(1);
	});

	test("a successful listing ends the memory: a miss under a checkout parent is asked every time again", () => {
		const { worker, stdout } = listing();
		reply({ stderr: "daemon down", exit: 1 });
		expect(whereis(worker)).toBeUndefined();
		advance(31_000);
		reply({ stdout });
		for (let i = 0; i < 3; i++) expect(whereis(worker)).toBeUndefined();
		expect(calls()).toHaveLength(3);
	});
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

let pairs = 0;

interface Pair {
	readonly folder: string;
	readonly slot: string;
	readonly placement: Placement;
}

function pair(): Pair {
	const dir = join(root, `pair-${++pairs}`);
	const folder = join(dir, "folder");
	const slot = join(dir, "slot");
	mkdirSync(folder, { recursive: true });
	git(folder, "init", "-q", "-b", "main");
	writeFileSync(join(folder, "a.txt"), "one\n");
	writeFileSync(join(folder, "b.txt"), "two\n");
	git(folder, "add", ".");
	git(folder, "commit", "-qm", "init");
	git(dir, "clone", "-q", folder, slot);
	writeFileSync(join(slot, ".git", "info", "exclude"), "ignored/\n");
	return { folder, slot, placement: { name: "main-folder-1", path: slot, folder, n: 1, subdir: "" } };
}

describe("workOf", () => {
	test("a clean clone of the folder's branch holds no work", async () => {
		const { placement } = pair();
		expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
	});

	test("a commit the folder's branch does not reach is work", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "a.txt"), "one\nmore\n");
		git(slot, "commit", "-qam", "c1");
		const work = await workOf(placement);
		expect(work.work).toBe(true);
		expect(work.unlanded).toBe(true);
		expect(work.gitError).toBeUndefined();
	});

	test("a commit the folder landed is not work even when the slot is behind", async () => {
		const { folder, slot, placement } = pair();
		writeFileSync(join(folder, "c.txt"), "c\n");
		git(folder, "add", "c.txt");
		git(folder, "commit", "-qm", "folder moves");
		expect((await workOf(placement)).work).toBe(false);
		git(slot, "fetch", "-q", folder, "main");
		git(slot, "merge", "-q", "--ff-only", "FETCH_HEAD");
		expect((await workOf(placement)).work).toBe(false);
	});

	test("a slot HEAD the folder knows but its branch no longer reaches is work", async () => {
		const { folder, placement } = pair();
		writeFileSync(join(folder, "c.txt"), "c\n");
		git(folder, "add", "c.txt");
		git(folder, "commit", "-qm", "second");
		git(placement.path, "pull", "-q", "--ff-only");
		git(folder, "reset", "-q", "--hard", "HEAD~1");
		const work = await workOf(placement);
		expect(work.work).toBe(true);
		expect(work.unlanded).toBe(true);
	});

	test("an uncommitted file the folder does not have is work", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "new.txt"), "x\n");
		const work = await workOf(placement);
		expect(work).toEqual({ work: true, unlanded: false, uncommitted: ["new.txt"], gitError: undefined });
	});

	test("a file dirty in both with identical content is not work", async () => {
		const { folder, slot, placement } = pair();
		for (const dir of [folder, slot]) {
			writeFileSync(join(dir, "a.txt"), "one\nedited\n");
			writeFileSync(join(dir, "loose.txt"), "same\n");
		}
		expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
	});

	test("the same path with different content is work", async () => {
		const { folder, slot, placement } = pair();
		writeFileSync(join(folder, "a.txt"), "one\nfolder edit\n");
		writeFileSync(join(slot, "a.txt"), "one\nslot edit\n");
		const work = await workOf(placement);
		expect(work.work).toBe(true);
		expect(work.uncommitted).toEqual(["a.txt"]);
		expect(work.unlanded).toBe(false);
	});

	test("an edit only the folder has is not the slot's work", async () => {
		const { folder, placement } = pair();
		writeFileSync(join(folder, "a.txt"), "one\nfolder edit\n");
		expect((await workOf(placement)).work).toBe(false);
	});

	test("a deletion counts unless the folder lacks the file too", async () => {
		const { folder, slot, placement } = pair();
		rmSync(join(slot, "b.txt"));
		expect(await workOf(placement)).toEqual({ work: true, unlanded: false, uncommitted: ["b.txt"], gitError: undefined });
		rmSync(join(folder, "b.txt"));
		expect((await workOf(placement)).work).toBe(false);
	});

	test("a rename in the slot lists both its paths", async () => {
		const { slot, placement } = pair();
		git(slot, "mv", "a.txt", "renamed.txt");
		const work = await workOf(placement);
		expect(work.uncommitted).toEqual(["a.txt", "renamed.txt"]);
	});

	test("ignored files and quoted names are read exactly", async () => {
		const { slot, placement } = pair();
		mkdirSync(join(slot, "ignored"));
		writeFileSync(join(slot, "ignored", "cache.bin"), "x");
		expect((await workOf(placement)).work).toBe(false);
		writeFileSync(join(slot, "한글 file.txt"), "x\n");
		expect((await workOf(placement)).uncommitted).toEqual(["한글 file.txt"]);
	});

	describe("a file git hides from status", () => {
		test.each([
			["skip-worktree", "--skip-worktree"],
			["assume-unchanged", "--assume-unchanged"],
		])("an edited %s file is work, and an unedited one is not", async (_name, flag) => {
			const { slot, placement } = pair();
			git(slot, "update-index", flag, "a.txt");
			expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
			writeFileSync(join(slot, "a.txt"), "one\nhidden edit\n");
			expect(git(slot, "status", "--porcelain")).toBe("");
			expect(await workOf(placement)).toEqual({ work: true, unlanded: false, uncommitted: ["a.txt"], gitError: undefined });
		});

		test("a hidden file edited the same way in the folder is not the slot's work", async () => {
			const { folder, slot, placement } = pair();
			git(slot, "update-index", "--skip-worktree", "a.txt");
			for (const dir of [folder, slot]) writeFileSync(join(dir, "a.txt"), "one\nboth\n");
			expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
		});

		test.each([
			["edits its own copy", (folder: string) => writeFileSync(join(folder, "a.txt"), "one\nfolder edit\n")],
		])("a hidden file the slot never edited is not work when the folder %s", async (_name, change) => {
			const { folder, slot, placement } = pair();
			git(slot, "update-index", "--skip-worktree", "a.txt");
			change(folder);
			expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
		});

		test("a hidden edit is listed next to the paths status reports, once each", async () => {
			const { slot, placement } = pair();
			git(slot, "update-index", "--assume-unchanged", "b.txt");
			writeFileSync(join(slot, "b.txt"), "hidden\n");
			writeFileSync(join(slot, "new.txt"), "x\n");
			expect((await workOf(placement)).uncommitted).toEqual(["b.txt", "new.txt"]);
		});
	});

	test("a broken git dir is work with the reason", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, ".git", "HEAD"), "garbage\n");
		const work = await workOf(placement);
		expect(work.work).toBe(true);
		expect(work.gitError).toContain("rev-parse");
	});

	test("a folder that is not a git repo cannot vouch for the slot", async () => {
		const { folder, placement } = pair();
		rmSync(join(folder, ".git"), { recursive: true, force: true });
		expect((await workOf(placement)).work).toBe(true);
	});

	function gitWith(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
		execFileSync("git", ["-C", cwd, ...args], { env: { ...GIT_ENV, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	}

	test("a stash is work although HEAD and the tree equal the folder's", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "a.txt"), "one\nstashed\n");
		git(slot, "stash");
		const work = await workOf(placement);
		expect(work.work).toBe(true);
		expect(work.unlanded).toBe(true);
		expect(work.uncommitted).toEqual([]);
	});

	test("a commit on another branch is work while HEAD is the folder's commit", async () => {
		const { slot, placement } = pair();
		git(slot, "switch", "-q", "-c", "side");
		writeFileSync(join(slot, "a.txt"), "one\nside\n");
		git(slot, "commit", "-qam", "side");
		git(slot, "switch", "-q", "main");
		expect((await workOf(placement)).unlanded).toBe(true);
	});

	test("a detached HEAD at the folder's commit beside a branch that moved on is work", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "a.txt"), "one\nmoved\n");
		git(slot, "commit", "-qam", "moved");
		git(slot, "checkout", "-q", "--detach", "HEAD~1");
		expect((await workOf(placement)).unlanded).toBe(true);
	});

	test("a rebase stopped part way keeps the slot's commits as work", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "a.txt"), "one\nkept\n");
		git(slot, "commit", "-qam", "kept");
		gitWith(slot, { GIT_SEQUENCE_EDITOR: "printf 'break\\n' >" }, "rebase", "-q", "-i", "HEAD~1");
		expect(git(slot, "rev-parse", "HEAD").trim()).toBe(git(placement.folder, "rev-parse", "HEAD").trim());
		expect((await workOf(placement)).unlanded).toBe(true);
	});

	test("a changed executable bit is work", async () => {
		const { slot, placement } = pair();
		chmodSync(join(slot, "a.txt"), 0o755);
		expect(await workOf(placement)).toEqual({ work: true, unlanded: false, uncommitted: ["a.txt"], gitError: undefined });
	});

	test("the same executable bit in the folder and the slot is not work", async () => {
		const { folder, slot, placement } = pair();
		chmodSync(join(folder, "a.txt"), 0o755);
		chmodSync(join(slot, "a.txt"), 0o755);
		expect((await workOf(placement)).work).toBe(false);
	});

	test("a change held only in the index is work (MM with the worktree back at HEAD)", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "a.txt"), "one\nstaged only\n");
		git(slot, "add", "a.txt");
		writeFileSync(join(slot, "a.txt"), "one\n");
		expect(git(slot, "status", "--porcelain")).toStartWith("MM");
		expect(await workOf(placement)).toEqual({ work: true, unlanded: false, uncommitted: ["a.txt"], gitError: undefined });
	});

	test("a file added to the index and then deleted from the worktree is work (AD)", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, "gone.txt"), "x\n");
		git(slot, "add", "gone.txt");
		rmSync(join(slot, "gone.txt"));
		expect(git(slot, "status", "--porcelain")).toStartWith("AD");
		expect(await workOf(placement)).toEqual({ work: true, unlanded: false, uncommitted: ["gone.txt"], gitError: undefined });
	});

	test("a path staged and edited the same way in the folder is not the slot's work (AM on both sides)", async () => {
		const { folder, slot, placement } = pair();
		for (const dir of [folder, slot]) {
			writeFileSync(join(dir, "new.txt"), "staged\n");
			git(dir, "add", "new.txt");
			writeFileSync(join(dir, "new.txt"), "staged\nedited\n");
		}
		expect(git(slot, "status", "--porcelain")).toStartWith("AM");
		expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
	});

	test("a path staged in both with different staged content is work although the worktree files agree", async () => {
		const { folder, slot, placement } = pair();
		writeFileSync(join(folder, "new.txt"), "staged\n");
		git(folder, "add", "new.txt");
		writeFileSync(join(slot, "new.txt"), "staged in the slot\n");
		git(slot, "add", "new.txt");
		for (const dir of [folder, slot]) writeFileSync(join(dir, "new.txt"), "staged\nedited\n");
		expect((await workOf(placement)).uncommitted).toEqual(["new.txt"]);
	});

	test("a ref whose object neither side has is nothing to lose", async () => {
		const { slot, placement } = pair();
		writeFileSync(join(slot, ".git", "refs", "heads", "pruned"), `${"1".repeat(40)}\n`);
		expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
	});

	test("a remote-tracking ref the slot fetched is not work, a tag on a commit only the slot has is", async () => {
		const { slot, placement } = pair();
		const tree = git(slot, "rev-parse", "HEAD^{tree}").trim();
		const only = git(slot, "commit-tree", tree, "-p", "HEAD", "-m", "only here").trim();
		git(slot, "update-ref", "refs/remotes/up/main", only);
		expect((await workOf(placement)).work).toBe(false);
		git(slot, "update-ref", "refs/tags/keep", only);
		expect((await workOf(placement)).unlanded).toBe(true);
	});

	test("a commit left only in the reflog by an amend is not work once the amended commit is landed", async () => {
		const { folder, slot, placement } = pair();
		writeFileSync(join(slot, "a.txt"), "one\nfirst try\n");
		git(slot, "commit", "-qam", "first try");
		writeFileSync(join(slot, "a.txt"), "one\nsecond try\n");
		git(slot, "commit", "-qa", "--amend", "-m", "second try");
		git(folder, "pull", "-q", slot, "main");
		expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
	});

	test("a path whose name is not UTF-8 is work", async () => {
		const { folder, slot, placement } = pair();
		const blob = git(folder, "hash-object", "-w", "--stdin", "--no-filters").trim();
		execFileSync("git", ["-C", folder, "update-index", "--index-info"], { env: GIT_ENV, input: Buffer.concat([Buffer.from(`100644 ${blob}\tbad`), Buffer.from([0xff, 0x0a])]) });
		git(folder, "commit", "-qm", "bad name");
		git(slot, "fetch", "-q", folder, "main");
		git(slot, "update-ref", "refs/heads/main", "FETCH_HEAD");
		git(slot, "read-tree", "HEAD");
		const work = await workOf(placement);
		expect(work.gitError).toBeUndefined();
		expect(work.work).toBe(true);
		expect(work.uncommitted).toHaveLength(1);
	});

	describe("an untracked nested repository", () => {
		function nested(): Pair {
			const made = pair();
			const inner = join(made.folder, "inner");
			mkdirSync(inner);
			git(inner, "init", "-q", "-b", "main");
			writeFileSync(join(inner, "f.txt"), "f\n");
			git(inner, "add", ".");
			git(inner, "commit", "-qm", "inner");
			cpSync(inner, join(made.slot, "inner"), { recursive: true });
			return made;
		}

		test("identical on both sides is not work", async () => {
			const { slot, placement } = nested();
			expect(git(slot, "status", "--porcelain", "--untracked-files=all")).toContain("?? inner/");
			expect(await workOf(placement)).toEqual({ work: false, unlanded: false, uncommitted: [], gitError: undefined });
		});

		test("with its own uncommitted file in the slot is work", async () => {
			const { slot, placement } = nested();
			writeFileSync(join(slot, "inner", "extra.txt"), "x\n");
			expect((await workOf(placement)).uncommitted).toEqual(["inner/"]);
		});

		test("at another commit in the slot is work", async () => {
			const { slot, placement } = nested();
			writeFileSync(join(slot, "inner", "f.txt"), "f\nmore\n");
			git(join(slot, "inner"), "commit", "-qam", "more");
			expect((await workOf(placement)).uncommitted).toEqual(["inner/"]);
		});

		test("with a stash or a branch commit in the slot's copy is work", async () => {
			const stashed = nested();
			writeFileSync(join(stashed.slot, "inner", "f.txt"), "f\nstashed\n");
			git(join(stashed.slot, "inner"), "stash");
			expect((await workOf(stashed.placement)).uncommitted).toEqual(["inner/"]);
			const branched = nested();
			const inner = join(branched.slot, "inner");
			git(inner, "switch", "-q", "-c", "side");
			writeFileSync(join(inner, "f.txt"), "f\nside\n");
			git(inner, "commit", "-qam", "side");
			git(inner, "switch", "-q", "main");
			expect((await workOf(branched.placement)).uncommitted).toEqual(["inner/"]);
		});

		test("that the folder lacks is work", async () => {
			const { folder, placement } = nested();
			rmSync(join(folder, "inner"), { recursive: true, force: true });
			expect((await workOf(placement)).uncommitted).toEqual(["inner/"]);
		});
	});
});

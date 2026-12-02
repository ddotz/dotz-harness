import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Entry, enter, type LaunchLimits } from "../checkouts/launch.ts";
import { withFolderLock } from "../checkouts/lock.ts";
import { claim, dropClaims, register } from "../peers/bus.ts";

setDefaultTimeout(30_000);

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const LAUNCHER = join(import.meta.dir, "..", "checkouts", "launch.ts");
const FAKE_SOURCE = `
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
const dir = process.env.FAKE_OVNFS_DIR;
const peers = process.env.HARNESS_PEERS_DIR;
const args = process.argv.slice(2);
const rowsFile = path.join(dir, "rows.json");
const rows = () => JSON.parse(fs.readFileSync(rowsFile, "utf8"));
const claims = () => {
	try {
		return fs.readdirSync(peers).filter(file => file.endsWith(".claim.json")).sort().join(",");
	} catch {
		return "";
	}
};
fs.appendFileSync(path.join(dir, "calls.log"), args.join(" ") + "|claims=" + claims() + "\\n");
if (fs.existsSync(path.join(dir, "sleep"))) await new Promise(resolve => setTimeout(resolve, Number(fs.readFileSync(path.join(dir, "sleep"), "utf8")) * 1000));
const now = new Date().toISOString();
const snapsFile = path.join(dir, "snaps.json");
const snaps = () => (fs.existsSync(snapsFile) ? JSON.parse(fs.readFileSync(snapsFile, "utf8")) : []);
if (args[0] === "ls") {
	process.stdout.write(JSON.stringify({ checkouts: rows(), snapshots: snaps() }));
} else if (args[0] === "new") {
	const name = args[2];
	const folder = fs.realpathSync(args[3]);
	const dest = path.join(process.env.HOME, "checkouts", name);
	execFileSync("git", ["clone", "-q", folder, dest]);
	fs.writeFileSync(rowsFile, JSON.stringify([...rows().filter(row => row.name !== name), { name, path: dest, source: folder, base: "b_1", git: true, dirty: false, created: now, touched: now }]));
	process.stdout.write(dest + "\\n");
} else if (args[0] === "snap") {
	const name = args[1];
	if (fs.existsSync(path.join(dir, "fail-snap-" + name))) {
		process.stderr.write("snapshot failed: " + name + "\\n");
		process.exit(1);
	}
	if (!rows().some(row => row.name === name)) {
		process.stderr.write("not_found: no checkout " + name + "\\n");
		process.exit(1);
	}
	const id = "s" + (Math.max(0, ...snaps().map(entry => Number(entry.id.slice(1)))) + 1);
	fs.writeFileSync(snapsFile, JSON.stringify([...snaps(), { id, checkout: name, label: args[3], created: now, tree: "t", orphan: false }]));
	process.stdout.write(JSON.stringify({ snapshot: { id, checkout: name, label: args[3], created: now } }) + "\\n");
} else if (args[0] === "drop") {
	if (fs.existsSync(path.join(dir, "fail-drop"))) {
		process.stderr.write("drop failed\\n");
		process.exit(1);
	}
	if (!snaps().some(entry => entry.id === args[1])) {
		process.stderr.write("not_found: no snapshot " + args[1] + "\\n");
		process.exit(1);
	}
	fs.writeFileSync(snapsFile, JSON.stringify(snaps().filter(entry => entry.id !== args[1])));
} else if (args[0] === "rm") {
	const sticky = args.includes("--sticky-snapshots");
	const name = args[args.length - 1];
	if (fs.existsSync(path.join(dir, "refuse-" + name))) {
		process.stderr.write("refused: " + name + " holds commits nothing else keeps; pass --force\\n");
		process.exit(1);
	}
	const row = rows().find(entry => entry.name === name);
	if (row) fs.rmSync(row.path, { recursive: true, force: true });
	fs.writeFileSync(rowsFile, JSON.stringify(rows().filter(entry => entry.name !== name)));
	fs.writeFileSync(snapsFile, JSON.stringify(sticky ? snaps().map(entry => (entry.checkout === name ? { ...entry, orphan: true } : entry)) : snaps().filter(entry => entry.checkout !== name)));
	process.stderr.write(sticky ? "removed " + name + "; snapshots retained\\n" : "removed " + name + "\\n");
} else {
	process.stderr.write("fake ovnfs: unsupported " + args.join(" ") + "\\n");
	process.exit(2);
}
`;

const SAVED = ["HOME", "PATH", "PI_CODING_AGENT_DIR", "HARNESS_AGENT_HOME", "HARNESS_PEERS_DIR", "HARNESS_SLOTS_DIR", "FAKE_OVNFS_DIR"] as const;
const saved = new Map<string, string | undefined>(SAVED.map(name => [name, process.env[name]]));

let root = "";
let fakeDir = "";
let peers = "";
let folder = "";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function ovnfsCalls(): string[] {
	try {
		return readFileSync(join(fakeDir, "calls.log"), "utf8").trim().split("\n").filter(line => line !== "" && !line.startsWith("ls "));
	} catch {
		return [];
	}
}

function resetCalls(): void {
	rmSync(join(fakeDir, "calls.log"), { force: true });
}

function makeFolder(): string {
	const path = join(root, "work", "proj");
	rmSync(path, { recursive: true, force: true });
	mkdirSync(join(path, "sub"), { recursive: true });
	writeFileSync(join(path, "a.txt"), "a\n");
	writeFileSync(join(path, "sub", "b.txt"), "b\n");
	git(path, "init", "-q", "-b", "main");
	git(path, "add", ".");
	git(path, "commit", "-q", "-m", "first");
	return path;
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "mc-launch-")));
	fakeDir = join(root, "fake");
	peers = join(root, "peers");
	const bin = join(root, "bin");
	mkdirSync(fakeDir);
	mkdirSync(bin);
	writeFileSync(join(fakeDir, "fake-ovnfs.mjs"), FAKE_SOURCE);
	writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\nexec "${process.execPath}" "${join(fakeDir, "fake-ovnfs.mjs")}" "$@"\n`);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.HOME = root;
	process.env.PATH = `${bin}:${saved.get("PATH") ?? ""}`;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	delete process.env.HARNESS_AGENT_HOME;
	process.env.HARNESS_PEERS_DIR = peers;
	process.env.HARNESS_SLOTS_DIR = join(root, "locks");
	process.env.FAKE_OVNFS_DIR = fakeDir;
});

afterAll(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	for (const path of [peers, join(root, "locks"), join(root, "checkouts"), join(root, "agent"), join(root, "plain")]) rmSync(path, { recursive: true, force: true });
	for (const file of readdirSync(fakeDir)) if (file !== "fake-ovnfs.mjs") rmSync(join(fakeDir, file), { force: true });
	writeFileSync(join(fakeDir, "rows.json"), "[]");
	mkdirSync(join(root, "checkouts"), { recursive: true });
	folder = makeFolder();
});

function launch(argv: readonly string[] = [], options: { readonly pwd?: string; readonly limits?: LaunchLimits } = {}): Promise<Entry> {
	return enter({ shellPid: process.pid, pwd: options.pwd ?? folder, argv, env: {} }, options.limits);
}

async function launched(argv: readonly string[] = [], pwd: string = folder): Promise<{ readonly dir: string; readonly how: string; readonly notes: readonly string[] }> {
	const entry = await launch(argv, { pwd });
	if (entry.kind !== "run") throw new Error(`expected a run entry, got here: ${entry.why}`);
	return entry;
}

const slotPath = (n: number): string => join(root, "checkouts", `main-proj-${n}`);
const claimFile = (n: number): string => join(peers, `main-proj-${n}.claim.json`);

function snapshotIds(): string[] {
	return (JSON.parse(readFileSync(join(fakeDir, "snaps.json"), "utf8")) as { id: string }[]).map(entry => entry.id);
}

function keepIgnored(n: number): void {
	writeFileSync(join(slotPath(n), ".git", "info", "exclude"), ".env\n");
	writeFileSync(join(slotPath(n), ".env"), "SECRET\n");
}

function release(...numbers: number[]): void {
	for (const n of numbers) dropClaims(peers, `main-proj-${n}`);
}

function plantSession(n: number, id: string, cwd: string, ageSec: number): void {
	const bucket = join(root, "agent", "sessions", `-checkouts-main-proj-${n}`);
	mkdirSync(bucket, { recursive: true });
	const file = join(bucket, `2026-11-23T01-00-00-000Z_${id}.jsonl`);
	writeFileSync(file, `${JSON.stringify({ type: "title", v: 1, title: "" })}\n${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`);
	const at = new Date(Date.now() - ageSec * 1000);
	utimesSync(file, at, at);
}

describe("plain launch", () => {
	test("the first launch makes slot 1 and a second launch while its claim is live makes slot 2", async () => {
		const first = await launched();
		expect(first.dir).toBe(slotPath(1));
		expect(first.how).toBe("new");
		expect(first.notes[0]).toContain(`main checkout main-proj-1 of ${folder} (folder branch main at ${git(folder, "rev-parse", "--short", "HEAD")}; new)`);
		expect(existsSync(claimFile(1))).toBe(true);
		const second = await launched();
		expect(second.dir).toBe(slotPath(2));
		expect(second.notes.filter(line => line.startsWith("parked:"))).toEqual([]);
		expect(ovnfsCalls().map(line => line.split("|")[0])).toEqual([`new --name main-proj-1 ${folder}`, `new --name main-proj-2 ${folder}`]);
	});

	test("a launch below the folder's top keeps its subdirectory inside the slot, and an untracked one falls back to the slot root with a note", async () => {
		mkdirSync(join(folder, "scratch"));
		const tracked = await launched([], join(folder, "sub"));
		expect(tracked.dir).toBe(join(slotPath(1), "sub"));
		const untracked = await launched([], join(folder, "scratch"));
		expect(untracked.dir).toBe(slotPath(2));
		expect(untracked.notes.some(line => line.startsWith("scratch is not in main-proj-2"))).toBe(true);
	});

	test("a slot with an uncommitted file the folder lacks and no holder is skipped with a parked line and never removed", async () => {
		await launched();
		release(1);
		writeFileSync(join(slotPath(1), "notes.txt"), "mine\n");
		resetCalls();
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(2));
		expect(entry.notes.filter(line => line.startsWith("parked:"))).toEqual(["parked: main-proj-1 (1 uncommitted path): `omp -c` continues it; `ovnfs apply main-proj-1` merges its uncommitted changes"]);
		expect(ovnfsCalls().filter(line => line.startsWith("rm "))).toEqual([]);
		expect(readFileSync(join(slotPath(1), "notes.txt"), "utf8")).toBe("mine\n");
	});

	test("a slot with a commit the folder lacks is parked as unlanded and never removed", async () => {
		await launched();
		release(1);
		git(slotPath(1), "commit", "-q", "--allow-empty", "-m", "unlanded");
		resetCalls();
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(2));
		expect(entry.notes).toContain("parked: main-proj-1 (unlanded commits): `omp -c` continues it; `ovnfs land main-proj-1` lands its commits");
		expect(ovnfsCalls().filter(line => line.startsWith("rm "))).toEqual([]);
	});

	test("a free slot is recreated: snapshot, rm that keeps snapshots, then new, at the same path, its claim there throughout, the header naming the snapshot", async () => {
		await launched();
		release(1);
		writeFileSync(join(folder, "later.txt"), "later\n");
		git(folder, "add", ".");
		git(folder, "commit", "-q", "-m", "later");
		resetCalls();
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(1));
		expect(entry.how).toBe("recreated");
		expect(ovnfsCalls()).toEqual([
			`snap main-proj-1 -m main-checkout recreate --json|claims=main-proj-1.claim.json`,
			`rm --sticky-snapshots main-proj-1|claims=main-proj-1.claim.json`,
			`new --name main-proj-1 ${folder}|claims=main-proj-1.claim.json`,
		]);
		expect(entry.notes[0]).toBe(`main checkout main-proj-1 of ${folder} (folder branch main at ${git(folder, "rev-parse", "--short", "HEAD")}; recreated; earlier state kept as snapshot s1)`);
		expect(existsSync(join(slotPath(1), "later.txt"))).toBe(true);
	});

	test("an rm that ovnfs refuses makes the slot parked, drops the snapshot taken for it, and the next number is taken", async () => {
		await launched();
		release(1);
		writeFileSync(join(fakeDir, "refuse-main-proj-1"), "");
		resetCalls();
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(2));
		expect(entry.notes).toContain("parked: main-proj-1 (ovnfs refused to remove it): `omp -c` continues it; `ovnfs land main-proj-1` lands its commits");
		expect(existsSync(claimFile(1))).toBe(false);
		expect(existsSync(slotPath(1))).toBe(true);
		expect(ovnfsCalls().map(line => line.split("|")[0])).toEqual([
			"snap main-proj-1 -m main-checkout recreate --json",
			"rm --sticky-snapshots main-proj-1",
			"drop s1",
			`new --name main-proj-2 ${folder}`,
		]);
		expect(snapshotIds()).toEqual([]);
	});

	test("a slot whose snapshot cannot be taken is not removed: it is parked, the launch takes the next slot, and the line says why", async () => {
		await launched();
		release(1);
		keepIgnored(1);
		writeFileSync(join(fakeDir, "fail-snap-main-proj-1"), "");
		resetCalls();
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(2));
		expect(ovnfsCalls().map(line => line.split("|")[0])).toEqual(["snap main-proj-1 -m main-checkout recreate --json", `new --name main-proj-2 ${folder}`]);
		expect(entry.notes).toContain("parked: main-proj-1 (ovnfs could not snapshot it): `omp -c` continues it");
		expect(readFileSync(join(slotPath(1), ".env"), "utf8")).toBe("SECRET\n");
		expect(existsSync(claimFile(1))).toBe(false);
	});

	test("an older orphan snapshot of this slot with the launcher's label is dropped, one of another slot or with another label is kept", async () => {
		await launched();
		release(1);
		const snap = (id: string, checkout: string, label: string | undefined) => ({ id, checkout, label, created: "2026-11-23T00:00:00Z", tree: "t", orphan: true });
		writeFileSync(
			join(fakeDir, "snaps.json"),
			JSON.stringify([snap("s1", "main-proj-1", "main-checkout recreate"), snap("s2", "main-proj-2", "main-checkout recreate"), snap("s3", "main-proj-1", "by hand"), snap("s5", "main-proj-1", undefined)]),
		);
		resetCalls();
		const entry = await launched();
		expect(entry.how).toBe("recreated");
		expect(entry.notes[0]).toContain("recreated; earlier state kept as snapshot s6)");
		expect(ovnfsCalls().map(line => line.split("|")[0])).toEqual(["snap main-proj-1 -m main-checkout recreate --json", "rm --sticky-snapshots main-proj-1", `new --name main-proj-1 ${folder}`, "drop s1"]);
		expect(snapshotIds()).toEqual(["s2", "s3", "s5", "s6"]);
	});

	test("a drop that fails is ignored", async () => {
		await launched();
		release(1);
		writeFileSync(join(fakeDir, "snaps.json"), JSON.stringify([{ id: "s1", checkout: "main-proj-1", label: "main-checkout recreate", created: "2026-11-23T00:00:00Z", tree: "t", orphan: true }]));
		writeFileSync(join(fakeDir, "fail-drop"), "");
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(1));
		expect(entry.how).toBe("recreated");
		expect(snapshotIds()).toEqual(["s1", "s2"]);
	});

	test("the parked line names the command that fits: apply for uncommitted paths, both for both, none but omp -c for a slot git cannot read", async () => {
		await launched();
		await launched();
		await launched();
		release(1, 2, 3);
		writeFileSync(join(slotPath(1), "notes.txt"), "mine\n");
		git(slotPath(2), "commit", "-q", "--allow-empty", "-m", "unlanded");
		writeFileSync(join(slotPath(2), "notes.txt"), "mine\n");
		writeFileSync(join(slotPath(3), ".git", "HEAD"), "garbage\n");
		const entry = await launched();
		const parked = entry.notes.filter(line => line.startsWith("parked:"));
		expect(parked).toContain("parked: main-proj-1 (1 uncommitted path): `omp -c` continues it; `ovnfs apply main-proj-1` merges its uncommitted changes");
		expect(parked).toContain("parked: main-proj-2 (unlanded commits, 1 uncommitted path): `omp -c` continues it; `ovnfs land main-proj-2` lands its commits; `ovnfs apply main-proj-2` merges its uncommitted changes");
		expect(parked).toContain("parked: main-proj-3 (git could not tell what it holds): `omp -c` continues it");
	});

	test("a slot of another folder under the same name is skipped, not adopted", async () => {
		const other = join(root, "work2", "proj");
		mkdirSync(other, { recursive: true });
		git(other, "init", "-q", "-b", "main");
		git(other, "commit", "-q", "--allow-empty", "-m", "x");
		await launched([], other);
		release(1);
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(2));
		expect(entry.how).toBe("new");
	});

	test("two concurrent launches get two different slots", async () => {
		const [one, two] = await Promise.all([launched(), launched()]);
		expect(new Set([one.dir, two.dir])).toEqual(new Set([slotPath(1), slotPath(2)]));
	});
});

describe("-c", () => {
	test("picks the slot with the newest session file and no holder, recreating it when free", async () => {
		await launched();
		await launched();
		release(1, 2);
		plantSession(1, "s1", slotPath(1), 600);
		plantSession(2, "s2", slotPath(2), 60);
		resetCalls();
		const entry = await launched(["-c"]);
		expect(entry.dir).toBe(slotPath(2));
		expect(entry.how).toBe("continued");
		expect(ovnfsCalls().map(line => line.split("|")[0])).toEqual(["snap main-proj-2 -m main-checkout recreate --json", "rm --sticky-snapshots main-proj-2", `new --name main-proj-2 ${folder}`]);
		expect(entry.notes).toContain("main-proj-2 was recreated: it holds the folder as it is now; earlier state kept as snapshot s1");
		expect(existsSync(claimFile(2))).toBe(true);
	});

	test("skips the slot a live claim holds, however new its session", async () => {
		await launched();
		await launched();
		release(1);
		plantSession(1, "s1", slotPath(1), 600);
		plantSession(2, "s2", slotPath(2), 60);
		expect((await launched(["--continue"])).dir).toBe(slotPath(1));
	});

	test("uses a parked slot as it is, without removing it", async () => {
		await launched();
		release(1);
		writeFileSync(join(slotPath(1), "notes.txt"), "mine\n");
		plantSession(1, "s1", slotPath(1), 60);
		resetCalls();
		const entry = await launched(["-c"]);
		expect(entry.dir).toBe(slotPath(1));
		expect(ovnfsCalls()).toEqual([]);
		expect(readFileSync(join(slotPath(1), "notes.txt"), "utf8")).toBe("mine\n");
		expect(existsSync(claimFile(1))).toBe(true);
	});

	test("a free slot whose snapshot cannot be taken is used as it is, without removing it and without the recreated note", async () => {
		await launched();
		release(1);
		keepIgnored(1);
		plantSession(1, "s1", slotPath(1), 60);
		writeFileSync(join(fakeDir, "fail-snap-main-proj-1"), "");
		resetCalls();
		const entry = await launched(["-c"]);
		expect(entry.dir).toBe(slotPath(1));
		expect(entry.how).toBe("continued");
		expect(ovnfsCalls().map(line => line.split("|")[0])).toEqual(["snap main-proj-1 -m main-checkout recreate --json"]);
		expect(readFileSync(join(slotPath(1), ".env"), "utf8")).toBe("SECRET\n");
		expect(entry.notes.some(line => line.includes("recreated"))).toBe(false);
		expect(existsSync(claimFile(1))).toBe(true);
	});

	test("with no slot that has a session, behaves as today: here", async () => {
		await launched();
		release(1);
		const entry = await launch(["-c"]);
		expect(entry.kind).toBe("here");
	});
});

describe("-r, --resume, --restore", () => {
	test("a session whose recorded cwd is a slot writes that slot's claim and prints here", async () => {
		await launched();
		release(1);
		plantSession(1, "abc123def", slotPath(1), 60);
		resetCalls();
		const entry = await launch(["-r", "abc"]);
		expect(entry.kind).toBe("here");
		expect(JSON.parse(readFileSync(claimFile(1), "utf8"))).toMatchObject({ slot: "main-proj-1", shellPid: process.pid });
		expect(ovnfsCalls()).toEqual([]);
		release(1);
		expect((await launch(["--restore", "abc123"])).kind).toBe("here");
		expect(existsSync(claimFile(1))).toBe(true);
	});

	describe("into a slot that is held", () => {
		const note = (who: string) => `omp: main-proj-1 is in use by ${who}; the resumed session will share its working tree`;

		function peer(id: string, name: string, cwd: string): void {
			register(peers, { id, name, cwd, pid: process.pid, startedAt: "2026-11-23T00:00:00.000Z" });
		}

		test("a live peer with its cwd in the slot is named in one note and the claim is not taken", async () => {
			await launched();
			release(1);
			plantSession(1, "abc123def", slotPath(1), 60);
			peer("p-1", "lane-a", join(slotPath(1), "sub"));
			const entry = await launch(["-r", "abc"]);
			expect(entry).toEqual({ kind: "here", why: "resuming a session of main-proj-1", notes: [note("lane-a")] });
			expect(existsSync(claimFile(1))).toBe(false);
		});

		test("two peers are named once each, in order, and a peer in another slot is not named", async () => {
			await launched();
			await launched();
			release(1, 2);
			plantSession(1, "abc123def", slotPath(1), 60);
			peer("p-1", "lane-b", slotPath(1));
			peer("p-2", "lane-a", join(slotPath(1), "sub"));
			peer("p-3", "lane-a", slotPath(1));
			peer("p-4", "lane-c", slotPath(2));
			const entry = await launch(["-r", "abc"]);
			expect(entry.notes).toEqual([note("lane-a, lane-b")]);
			expect(existsSync(claimFile(1))).toBe(false);
		});

		test("another shell's live claim without a peer is a starting session, and its claim stays", async () => {
			await launched();
			release(1);
			plantSession(1, "abc123def", slotPath(1), 60);
			claim(peers, "main-proj-1", process.ppid, Date.now());
			const entry = await launch(["-r", "abc"]);
			expect(entry.kind).toBe("here");
			expect(entry.notes).toEqual([note("a starting session")]);
			expect(JSON.parse(readFileSync(claimFile(1), "utf8"))).toMatchObject({ slot: "main-proj-1", shellPid: process.ppid });
		});

		test("peers win over a claim when both hold the slot", async () => {
			await launched();
			release(1);
			plantSession(1, "abc123def", slotPath(1), 60);
			claim(peers, "main-proj-1", process.ppid, Date.now());
			peer("p-1", "lane-a", slotPath(1));
			expect((await launch(["-r", "abc"])).notes).toEqual([note("lane-a")]);
		});

		test("a claim of this same shell is not another holder: the slot is claimed again without a note", async () => {
			await launched();
			plantSession(1, "abc123def", slotPath(1), 60);
			const entry = await launch(["-r", "abc"]);
			expect(entry.notes).toEqual([]);
			expect(JSON.parse(readFileSync(claimFile(1), "utf8"))).toMatchObject({ shellPid: process.pid });
		});
	});

	test("a session recorded outside any slot, or with an unknown id, prints here and writes no claim", async () => {
		await launched();
		release(1);
		plantSession(1, "outside1", folder, 60);
		expect((await launch(["--resume", "outside1"])).kind).toBe("here");
		expect((await launch(["--resume", "nosuch"])).kind).toBe("here");
		expect(existsSync(claimFile(1))).toBe(false);
	});
});

describe("in place", () => {
	test("print mode runs in place without touching ovnfs", async () => {
		expect((await launch(["-p", "hello"])).kind).toBe("here");
		expect(ovnfsCalls()).toEqual([]);
	});

	test("a pwd outside git runs in place", async () => {
		mkdirSync(join(root, "plain"));
		expect((await launch([], { pwd: join(root, "plain") })).kind).toBe("here");
		expect(ovnfsCalls()).toEqual([]);
	});

	test("a git folder with no commit yet runs in place: a checkout of it could never land", async () => {
		const unborn = join(root, "unborn");
		mkdirSync(join(unborn, "project"), { recursive: true });
		execFileSync("git", ["-C", unborn, "init", "-q", "-b", "main"]);
		writeFileSync(join(unborn, "project", "notes.md"), "untracked\n");
		expect((await launch([], { pwd: join(unborn, "project") })).kind).toBe("here");
		expect(ovnfsCalls()).toEqual([]);
	});

	test("a pwd inside a slot, a subdirectory of one, or a worker checkout runs in place", async () => {
		const slot = await launched();
		expect((await launch([], { pwd: slot.dir })).kind).toBe("here");
		expect((await launch([], { pwd: join(slot.dir, "sub") })).kind).toBe("here");
		const worker = join(root, "checkouts", "omp-worker-1");
		mkdirSync(worker);
		const rows = JSON.parse(readFileSync(join(fakeDir, "rows.json"), "utf8")) as unknown[];
		writeFileSync(join(fakeDir, "rows.json"), JSON.stringify([...rows, { name: "omp-worker-1", path: worker, source: folder, base: "b_2", git: true, dirty: false, created: new Date().toISOString(), touched: new Date().toISOString() }]));
		resetCalls();
		expect((await launch([], { pwd: worker })).kind).toBe("here");
		expect(ovnfsCalls()).toEqual([]);
	});

	test("a folder in the machine rules' exclude list runs in place", async () => {
		const rules = join(root, "agent", "harness");
		mkdirSync(rules, { recursive: true });
		writeFileSync(join(rules, "machine-rules.json"), JSON.stringify({ bunOnly: false, noChrome: false, mainCheckouts: { exclude: [folder] } }));
		expect((await launch()).kind).toBe("here");
		expect(ovnfsCalls()).toEqual([]);
	});

	test("an ovnfs that answers past its timeout runs in place with one warning", async () => {
		writeFileSync(join(fakeDir, "sleep"), "5");
		const started = Date.now();
		const entry = await launch([], { limits: { listMs: 300 } });
		expect(entry.kind).toBe("here");
		expect(entry.kind === "here" ? entry.notes : []).toEqual([expect.stringContaining(`omp: main checkout skipped (ovnfs ls did not answer in 300 ms); running in ${folder}`)]);
		expect(Date.now() - started).toBeLessThan(4_000);
	});

	test("a folder lock that stays taken runs in place with one warning", async () => {
		const held = Promise.withResolvers<void>();
		const taken = Promise.withResolvers<void>();
		const holder = withFolderLock(folder, () => {
			taken.resolve();
			return held.promise;
		});
		await taken.promise;
		const entry = await launch([], { limits: { lockWaitMs: 200 } });
		held.resolve();
		await holder;
		expect(entry.kind).toBe("here");
		expect(entry.kind === "here" ? entry.notes.length : 0).toBe(1);
		expect(existsSync(claimFile(1))).toBe(false);
	});

	test("a decision that outlasts the budget rejects", async () => {
		writeFileSync(join(fakeDir, "sleep"), "3");
		await expect(launch([], { limits: { budgetMs: 200, listMs: 500 } })).rejects.toThrow("no decision within 0.2 s");
	});
});

describe("launch.ts as a program", () => {
	async function run(args: readonly string[]): Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number }> {
		const proc = Bun.spawn([process.execPath, LAUNCHER, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", cwd: root });
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return { stdout, stderr, code: await proc.exited };
	}

	test("prints exactly one stdout line, run<TAB><dir>, with the human lines on stderr", async () => {
		const result = await run([String(process.pid), folder, "--"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toBe(`run\t${slotPath(1)}\n`);
		expect(result.stderr).toContain("main checkout main-proj-1 of");
	});

	test("prints here for print mode and passes the omp arguments after the dash-dash through", async () => {
		const result = await run([String(process.pid), folder, "--", "-p", "hi"]);
		expect(result).toEqual({ stdout: "here\n", stderr: "", code: 0 });
	});

	test("exits non-zero with nothing on stdout when it is called wrongly", async () => {
		for (const args of [[], [String(process.pid), folder], ["x", folder, "--"]]) {
			const result = await run(args);
			expect(result.stdout).toBe("");
			expect(result.code).not.toBe(0);
		}
	});
});

describe("claims written for other shells", () => {
	test("a claim of a dead shell does not hold its slot", async () => {
		await launched();
		release(1);
		claim(peers, "main-proj-1", 99999999, Date.now());
		const entry = await launched();
		expect(entry.dir).toBe(slotPath(1));
		expect(entry.how).toBe("recreated");
	});
});

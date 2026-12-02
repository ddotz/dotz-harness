import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breakStaleLock, lockPathOf, mainSlotsDir, withFolderLock } from "../checkouts/lock.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "mc-lock-")));
const savedDir = process.env.HARNESS_SLOTS_DIR;
const lockModule = join(import.meta.dir, "..", "checkouts", "lock.ts");
const DEAD_PID = "99999999";
let n = 0;
let slots = "";
let folder = "";

beforeEach(() => {
	n++;
	slots = join(root, `slots-${n}`);
	folder = join(root, `folder-${n}`);
	mkdirSync(folder);
	process.env.HARNESS_SLOTS_DIR = slots;
});

afterAll(() => {
	if (savedDir === undefined) delete process.env.HARNESS_SLOTS_DIR;
	else process.env.HARNESS_SLOTS_DIR = savedDir;
	rmSync(root, { recursive: true, force: true });
});

function plantLock(pid: string, ageMs = 0): string {
	const lock = lockPathOf(folder);
	mkdirSync(lock, { recursive: true });
	writeFileSync(join(lock, "pid"), pid);
	if (ageMs > 0) {
		const then = new Date(Date.now() - ageMs);
		utimesSync(lock, then, then);
	}
	return lock;
}

async function runChildren(code: string, extraEnv: Record<string, string>, count: number): Promise<string[]> {
	const env = { ...process.env, HARNESS_SLOTS_DIR: slots, FOLDER: folder, START: String(Date.now() + 600), ...extraEnv };
	const procs = Array.from({ length: count }, () => Bun.spawn([process.execPath, "-e", code], { env, stdout: "pipe", stderr: "pipe" }));
	return Promise.all(
		procs.map(async proc => {
			const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
			expect(await proc.exited, err).toBe(0);
			return out.trim();
		}),
	);
}

describe("withFolderLock: the lock directory", () => {
	test("lives under the state root, named by the real path of the folder, and holds only a pid file", async () => {
		const result = await withFolderLock(folder, () => {
			const lock = lockPathOf(folder);
			expect(lock.startsWith(`${slots}/`)).toBe(true);
			expect(lock).toMatch(/\/[0-9a-f]{16}\.lock$/);
			expect(readdirSync(lock)).toEqual(["pid"]);
			expect(readFileSync(join(lock, "pid"), "utf8")).toBe(String(process.pid));
			return 42;
		});
		expect(result).toEqual({ acquired: true, value: 42 });
	});

	test("the state root follows HARNESS_SLOTS_DIR", () => {
		expect(mainSlotsDir()).toBe(slots);
	});

	test("a symlinked spelling of a folder shares the lock, another folder does not", () => {
		const link = join(root, `link-${n}`);
		symlinkSync(folder, link);
		const other = join(root, `other-${n}`);
		mkdirSync(other);
		expect(lockPathOf(link)).toBe(lockPathOf(folder));
		expect(lockPathOf(other)).not.toBe(lockPathOf(folder));
	});

	test("is removed after the work, also when the work throws, and the error propagates", async () => {
		await withFolderLock(folder, () => 1);
		expect(existsSync(lockPathOf(folder))).toBe(false);
		await expect(
			withFolderLock(folder, () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(existsSync(lockPathOf(folder))).toBe(false);
		expect(await withFolderLock(folder, () => "again")).toEqual({ acquired: true, value: "again" });
	});

	test("a lock someone else took over while the work ran is left alone", async () => {
		await withFolderLock(folder, () => {
			writeFileSync(join(lockPathOf(folder), "pid"), "1");
		});
		expect(readFileSync(join(lockPathOf(folder), "pid"), "utf8")).toBe("1");
	});

	test("two calls in one process run one at a time", async () => {
		const order: string[] = [];
		const run = (name: string) =>
			withFolderLock(folder, async () => {
				order.push(`${name}:in`);
				await Bun.sleep(150);
				order.push(`${name}:out`);
			});
		const results = await Promise.all([run("a"), run("b")]);
		expect(results.every(r => r.acquired)).toBe(true);
		expect(order[0].split(":")[0]).toBe(order[1].split(":")[0]);
		expect(order[1].endsWith(":out")).toBe(true);
	});
});

describe("withFolderLock: two processes", () => {
	test("racing for the lock enter the critical section one at a time", async () => {
		const log = join(root, `race-${n}.log`);
		const code = `
			import { withFolderLock } from ${JSON.stringify(lockModule)};
			import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
			const { FOLDER, LOG, START } = process.env;
			const mark = LOG + ".mark";
			while (Date.now() < Number(START)) {}
			const r = await withFolderLock(FOLDER, async () => {
				if (existsSync(mark)) appendFileSync(LOG, "OVERLAP\\n");
				writeFileSync(mark, "x");
				appendFileSync(LOG, "in\\n");
				await Bun.sleep(300);
				appendFileSync(LOG, "out\\n");
				rmSync(mark);
			}, { waitMs: 8000 });
			console.log(r.acquired);
		`;
		const outs = await runChildren(code, { LOG: log }, 2);
		expect(outs).toEqual(["true", "true"]);
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["in", "out", "in", "out"]);
		expect(existsSync(lockPathOf(folder))).toBe(false);
	});

	test("of two breakers of one dead lock exactly one renames it", async () => {
		const code = `
			import { breakStaleLock, lockPathOf } from ${JSON.stringify(lockModule)};
			while (Date.now() < Number(process.env.START)) {}
			console.log(breakStaleLock(lockPathOf(process.env.FOLDER)));
		`;
		for (let round = 0; round < 5; round++) {
			plantLock(DEAD_PID);
			const outs = await runChildren(code, {}, 2);
			expect(outs.filter(o => o === "true")).toHaveLength(1);
			expect(outs.filter(o => o === "false")).toHaveLength(1);
			expect(readdirSync(slots)).toEqual([]);
		}
	}, 30_000);
});

describe("withFolderLock: stale locks", () => {
	test("a lock whose pid is dead is taken over at once", async () => {
		plantLock(DEAD_PID);
		const started = Date.now();
		const result = await withFolderLock(folder, () => "ran", { waitMs: 3000 });
		expect(result).toEqual({ acquired: true, value: "ran" });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test("a lock older than 60 s is taken over although its pid is alive", async () => {
		plantLock(String(process.pid), 61_000);
		const result = await withFolderLock(folder, () => "ran", { waitMs: 3000 });
		expect(result).toEqual({ acquired: true, value: "ran" });
	});

	test("a lock with no pid file is taken over only once it is older than 60 s", async () => {
		const lock = lockPathOf(folder);
		mkdirSync(lock, { recursive: true });
		expect((await withFolderLock(folder, () => "ran", { waitMs: 250 })).acquired).toBe(false);
		const then = new Date(Date.now() - 61_000);
		utimesSync(lock, then, then);
		expect((await withFolderLock(folder, () => "ran", { waitMs: 250 })).acquired).toBe(true);
	});

	test("a young lock held by a live pid is not broken", async () => {
		const lock = plantLock(String(process.pid), 30_000);
		expect(breakStaleLock(lock)).toBe(false);
		expect(readFileSync(join(lock, "pid"), "utf8")).toBe(String(process.pid));
	});

	test("a lock that is already gone is not broken twice", () => {
		const lock = plantLock(DEAD_PID);
		expect(breakStaleLock(lock)).toBe(true);
		expect(breakStaleLock(lock)).toBe(false);
		expect(readdirSync(slots)).toEqual([]);
	});
});

describe("withFolderLock: not getting the lock", () => {
	test("waitMs expiry returns not-acquired within the time, leaves the holder's lock and never runs the work", async () => {
		const lock = plantLock(String(process.pid));
		let ran = false;
		const started = Date.now();
		const result = await withFolderLock(folder, () => {
			ran = true;
		}, { waitMs: 400 });
		const took = Date.now() - started;
		expect(result.acquired).toBe(false);
		expect(ran).toBe(false);
		expect(took).toBeGreaterThanOrEqual(380);
		expect(took).toBeLessThan(900);
		expect(readFileSync(join(lock, "pid"), "utf8")).toBe(String(process.pid));
	});

	test("waitMs 0 returns at once", async () => {
		plantLock(String(process.pid));
		const started = Date.now();
		expect((await withFolderLock(folder, () => 1, { waitMs: 0 })).acquired).toBe(false);
		expect(Date.now() - started).toBeLessThan(200);
	});

	test("a lock released during the wait is taken", async () => {
		const lock = plantLock(String(process.pid));
		setTimeout(() => rmSync(lock, { recursive: true, force: true }), 250);
		expect(await withFolderLock(folder, () => "ran", { waitMs: 3000 })).toEqual({ acquired: true, value: "ran" });
	});

	test("a state root that cannot be created gives not-acquired instead of throwing", async () => {
		const blocker = join(root, `blocker-${n}`);
		writeFileSync(blocker, "a file");
		process.env.HARNESS_SLOTS_DIR = join(blocker, "inside");
		const result = await withFolderLock(folder, () => 1, { waitMs: 200 });
		expect(result.acquired).toBe(false);
	});

	test("the holder keeps its lock for the whole wait of another caller", async () => {
		const log = join(root, `held-${n}.log`);
		const first = withFolderLock(folder, async () => {
			appendFileSync(log, "first-in\n");
			await Bun.sleep(300);
			appendFileSync(log, "first-out\n");
		});
		await Bun.sleep(50);
		const second = await withFolderLock(folder, () => appendFileSync(log, "second\n"), { waitMs: 3000 });
		await first;
		expect(second.acquired).toBe(true);
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["first-in", "first-out", "second"]);
	});
});

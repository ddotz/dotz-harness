import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotWork } from "../checkouts/place.ts";
import { describeWork, ownSlotLine, parkedLine, type SlotReport, slotLines, slotsUnlistedLine, slotStates } from "../checkouts/report.ts";
import { claim, register } from "../peers/bus.ts";

setDefaultTimeout(30_000);

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const SAVED = ["PATH", "HARNESS_PEERS_DIR", "FAKE_OVNFS_DIR"] as const;
const saved = new Map<string, string | undefined>(SAVED.map(name => [name, process.env[name]]));
const HOUR = 3600_000;

let root = "";
let fakeDir = "";
let peers = "";
let folder = "";
let other = "";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function repo(name: string): string {
	const path = join(root, "work", name);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "a.txt"), "a\n");
	git(path, "init", "-q", "-b", "main");
	git(path, "add", ".");
	git(path, "commit", "-q", "-m", "first");
	return path;
}

function slotOf(source: string, name: string): string {
	const path = join(root, "checkouts", name);
	git(source, "clone", "-q", source, path);
	return path;
}

function row(name: string, path: string, source: string, touched: number): object {
	return { name, path, source, base: "b_1", git: true, dirty: false, created: new Date(touched).toISOString(), touched: new Date(touched).toISOString() };
}

function listing(rows: object[]): void {
	writeFileSync(join(fakeDir, "rows.json"), JSON.stringify({ checkouts: rows, snapshots: [] }));
}

function calls(): string[] {
	const file = join(fakeDir, "calls.log");
	return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(line => line !== "") : [];
}

function peer(id: string, name: string, cwd: string): void {
	register(peers, { id, name, cwd, pid: process.pid, startedAt: "2026-11-23T00:00:00.000Z" });
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "mc-report-")));
	fakeDir = join(root, "fake");
	peers = join(root, "peers");
	const bin = join(root, "bin");
	mkdirSync(fakeDir);
	mkdirSync(bin);
	writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\necho "$@" >> "$FAKE_OVNFS_DIR/calls.log"\nif [ -f "$FAKE_OVNFS_DIR/fail" ]; then echo "daemon is down" >&2; exit 1; fi\nif [ "$1" = ls ]; then cat "$FAKE_OVNFS_DIR/rows.json"; exit 0; fi\necho "fake ovnfs: unsupported $*" >&2\nexit 2\n`);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.PATH = `${bin}:${saved.get("PATH") ?? ""}`;
	process.env.HARNESS_PEERS_DIR = peers;
	process.env.FAKE_OVNFS_DIR = fakeDir;
});

afterAll(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

let one = "";
let two = "";
let three = "";
let foreign = "";

beforeEach(() => {
	for (const path of [peers, join(root, "checkouts"), join(root, "work")]) rmSync(path, { recursive: true, force: true });
	for (const file of ["calls.log", "fail"]) rmSync(join(fakeDir, file), { force: true });
	mkdirSync(join(root, "checkouts"), { recursive: true });
	folder = repo("proj");
	other = repo("elsewhere");
	one = slotOf(folder, "main-proj-1");
	two = slotOf(folder, "main-proj-2");
	three = slotOf(folder, "main-proj-3");
	foreign = slotOf(other, "main-elsewhere-1");
	writeFileSync(join(one, "scratch.txt"), "held by a live session\n");
	writeFileSync(join(two, "notes.txt"), "mine\n");
	writeFileSync(join(foreign, "wip.txt"), "wip\n");
	const touched = Date.now() - 3 * HOUR;
	listing([
		row("main-proj-1", one, folder, touched),
		row("main-proj-2", two, folder, touched),
		row("main-proj-3", three, folder, touched),
		row("main-elsewhere-1", foreign, other, touched),
		row("main-proj-4", join(root, "checkouts", "main-proj-4"), other, touched),
		row("scratch-run", join(root, "checkouts", "scratch-run"), folder, touched),
	]);
	peer("s-1", "lane-a", join(one, "sub"));
});

function stateOf(states: readonly SlotReport[], name: string): SlotReport["condition"] | undefined {
	return states.find(slot => slot.name === name)?.condition;
}

describe("slotStates", () => {
	test("a slot with a live peer is live, one with an uncommitted file the folder lacks is parked naming it, a clean one is free", async () => {
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		expect(result.value.map(slot => slot.name)).toEqual(["main-proj-1", "main-proj-2", "main-proj-3"]);
		expect(stateOf(result.value, "main-proj-1")).toEqual({ state: "live", sessions: ["lane-a"], starting: false });
		const parked = stateOf(result.value, "main-proj-2");
		expect(parked).toMatchObject({ state: "parked", work: { unlanded: false, uncommitted: ["notes.txt"], gitError: undefined } });
		expect(stateOf(result.value, "main-proj-3")).toEqual({ state: "free" });
		expect(result.value[1]?.folder).toBe(folder);
		expect(result.value[1]?.path).toBe(two);
		expect(Math.abs((result.value[1]?.touched ?? 0) - (Date.now() - 3 * HOUR))).toBeLessThan(60_000);
	});

	test("a launch claim makes a clean slot live and starting, with no session names", async () => {
		claim(peers, "main-proj-3", process.pid, Date.now());
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		expect(stateOf(result.value, "main-proj-3")).toEqual({ state: "live", sessions: [], starting: true });
	});

	test("a slot of another folder is left out when a folder is given and included without one; rows that are no slot of their own source never appear", async () => {
		const scoped = await slotStates(folder);
		const all = await slotStates();
		if (!scoped.ok || !all.ok) throw new Error("listing failed");
		expect(scoped.value.map(slot => slot.name)).not.toContain("main-elsewhere-1");
		expect(all.value.map(slot => slot.name)).toEqual(["main-elsewhere-1", "main-proj-1", "main-proj-2", "main-proj-3"]);
		expect(stateOf(all.value, "main-elsewhere-1")).toMatchObject({ state: "parked", work: { uncommitted: ["wip.txt"] } });
	});

	test("workOf runs only for a slot without a holder: a held slot with a dirty tree and a broken git dir stays live", async () => {
		rmSync(join(one, ".git"), { recursive: true, force: true });
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		expect(stateOf(result.value, "main-proj-1")).toMatchObject({ state: "live" });
	});

	test("a slot whose git cannot answer is parked with the git error, not dropped", async () => {
		rmSync(join(three, ".git"), { recursive: true, force: true });
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		const condition = stateOf(result.value, "main-proj-3");
		expect(condition?.state).toBe("parked");
		expect(condition?.state === "parked" ? condition.work.gitError : undefined).toBeString();
	});

	test("an unlanded commit parks a slot", async () => {
		git(three, "commit", "-q", "--allow-empty", "-m", "unlanded");
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		expect(stateOf(result.value, "main-proj-3")).toMatchObject({ state: "parked", work: { unlanded: true } });
	});

	test("ovnfs failing is a value with its reason and nothing throws", async () => {
		writeFileSync(join(fakeDir, "fail"), "");
		const result = await slotStates(folder);
		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.why).toContain("daemon is down");
	});

	test("one listing serves every slot", async () => {
		await slotStates();
		expect(calls()).toEqual(["ls --json"]);
	});
});

describe("slotLines", () => {
	const en = (text: { en: string; ko: string }) => text.en;
	const ko = (text: { en: string; ko: string }) => text.ko;

	test("the parked slot gets one line with its name, folder, content, age and both ways out; the free one is only counted", async () => {
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		const lines = slotLines(result.value, en);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("main-proj-2");
		expect(lines[0]).toContain(folder);
		expect(lines[0]).toContain("1 uncommitted path (notes.txt)");
		expect(lines[0]).toContain("3 h ago");
		expect(lines[0]).toContain(`\`omp -c\` in ${folder} continues it`);
		expect(lines[0]).toContain(`\`ovnfs apply main-proj-2\` run in ${folder} merges its uncommitted changes`);
		expect(lines[0]).not.toContain("ovnfs land");
		expect(lines[1]).toContain("1 live, 1 free");
		expect(lines.filter(line => line.includes("main-proj-3"))).toEqual([]);
		expect(lines.filter(line => line.includes("main-proj-1"))).toEqual([]);
	});

	test("a folder with no slots gives no line at all, and a folder with only parked slots gives no summary", () => {
		expect(slotLines([], en)).toEqual([]);
		const parkedOnly: SlotReport = { name: "main-proj-2", path: two, folder, n: 2, touched: 0, condition: { state: "parked", work: { work: true, unlanded: true, uncommitted: [], gitError: undefined } } };
		const lines = slotLines([parkedOnly], en);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("unlanded commits");
		expect(lines[0]).toContain("last change unknown");
	});

	test("the Korean text carries the same facts", async () => {
		const result = await slotStates(folder);
		if (!result.ok) throw new Error(result.why);
		const lines = slotLines(result.value, ko);
		expect(lines[0]).toMatch(/[가-힣]/);
		expect(lines[0]).toContain("main-proj-2");
		expect(lines[0]).toContain("notes.txt");
		expect(lines[0]).toContain("`omp -c`");
		expect(lines[0]).toContain("`ovnfs apply main-proj-2`");
		expect(lines[0]).not.toContain("ovnfs land");
		expect(lines[0]).toContain("3시간 전");
		expect(lines[1]).toMatch(/사용 중 1개, 비어 있음 1개/);
	});

	test("more than three uncommitted paths name the first three and the count", () => {
		const paths = ["d.txt", "c.txt", "b.txt", "a.txt", "e.txt"];
		const text = describeWork({ work: true, unlanded: false, uncommitted: paths, gitError: undefined }, en);
		expect(text).toBe("5 uncommitted paths (d.txt, c.txt, b.txt, ...)");
	});

	test("a git error is the reason a slot is parked", () => {
		const slot: SlotReport = { name: "main-proj-3", path: three, folder, n: 3, touched: 0, condition: { state: "parked", work: { work: true, unlanded: false, uncommitted: [], gitError: "not a git repository" } } };
		expect(parkedLine(slot, en, Date.now())).toContain("git could not tell what it holds (not a git repository)");
	});

	describe("the command that fits what the slot holds", () => {
		const parked = (work: Partial<Omit<SlotWork, "work">>): SlotReport => ({
			name: "main-proj-2",
			path: two,
			folder,
			n: 2,
			touched: 0,
			condition: { state: "parked", work: { work: true, unlanded: false, uncommitted: [], gitError: undefined, ...work } },
		});

		test("unlanded commits only: land, not apply", () => {
			const line = parkedLine(parked({ unlanded: true }), en, 0);
			expect(line).toContain(`\`ovnfs land main-proj-2\` run in ${folder} lands its commits`);
			expect(line).not.toContain("ovnfs apply");
			expect(line).toContain(`\`omp -c\` in ${folder} continues it`);
		});

		test("uncommitted paths only: apply, not land", () => {
			const line = parkedLine(parked({ uncommitted: ["a.txt"] }), en, 0);
			expect(line).toContain(`\`ovnfs apply main-proj-2\` run in ${folder} merges its uncommitted changes`);
			expect(line).not.toContain("ovnfs land");
			expect(line).toContain(`\`omp -c\` in ${folder} continues it`);
		});

		test("both: land and apply", () => {
			const line = parkedLine(parked({ unlanded: true, uncommitted: ["a.txt"] }), en, 0);
			expect(line).toContain("`ovnfs land main-proj-2`");
			expect(line).toContain("`ovnfs apply main-proj-2`");
			expect(line).toContain("`omp -c`");
		});

		test("a slot git could not read: only omp -c", () => {
			const line = parkedLine(parked({ gitError: "not a git repository" }), en, 0);
			expect(line).toContain(`\`omp -c\` in ${folder} continues it`);
			expect(line).not.toContain("ovnfs land");
			expect(line).not.toContain("ovnfs apply");
		});

		test("the Korean line names the same command", () => {
			const korean = (work: { unlanded: boolean; uncommitted: string[] }) => parkedLine(parked(work), text => text.ko, 0);
			expect(korean({ unlanded: true, uncommitted: [] })).toContain("`ovnfs land main-proj-2`");
			expect(korean({ unlanded: true, uncommitted: [] })).not.toContain("ovnfs apply");
			expect(korean({ unlanded: false, uncommitted: ["a.txt"] })).toContain("`ovnfs apply main-proj-2`");
			expect(korean({ unlanded: false, uncommitted: ["a.txt"] })).not.toContain("ovnfs land");
			const both = korean({ unlanded: true, uncommitted: ["a.txt"] });
			expect(both).toContain("`ovnfs land main-proj-2`");
			expect(both).toContain("`ovnfs apply main-proj-2`");
			expect(both).toContain("`omp -c`");
		});
	});

	test("the age steps from minutes to hours to days", () => {
		const slot = (ageMs: number): SlotReport => ({ name: "main-proj-2", path: two, folder, n: 2, touched: 1_000_000_000_000 - ageMs, condition: { state: "parked", work: { work: true, unlanded: true, uncommitted: [], gitError: undefined } } });
		const now = 1_000_000_000_000;
		expect(parkedLine(slot(5 * 60_000), en, now)).toContain("5 min ago");
		expect(parkedLine(slot(47 * HOUR), en, now)).toContain("47 h ago");
		expect(parkedLine(slot(72 * HOUR), en, now)).toContain("3 d ago");
	});
});

describe("session and failure lines", () => {
	const en = (text: { en: string; ko: string }) => text.en;

	test("the line of a session in a slot names the slot and folder and says what it holds", () => {
		const placement = { name: "main-proj-2", path: two, folder, n: 2, subdir: "" };
		const clean = ownSlotLine(placement, { work: false, unlanded: false, uncommitted: [], gitError: undefined }, en);
		expect(clean).toContain("main-proj-2");
		expect(clean).toContain(folder);
		expect(clean).toContain("no unlanded commits and no uncommitted paths");
		const busy = ownSlotLine(placement, { work: true, unlanded: true, uncommitted: ["x.ts"], gitError: undefined }, en);
		expect(busy).toContain("unlanded commits, 1 uncommitted path (x.ts)");
		expect(busy).not.toContain("no unlanded");
	});

	test("the could-not-list line carries ovnfs's reason in both languages", () => {
		expect(slotsUnlistedLine("daemon is down", en)).toBe("checkout slots could not be listed: daemon is down");
		expect(slotsUnlistedLine("daemon is down", text => text.ko)).toContain("daemon is down");
	});
});

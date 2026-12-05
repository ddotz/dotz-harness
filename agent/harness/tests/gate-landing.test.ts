import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LandResult, landSlot, stampOf } from "../checkouts/land.ts";
import { lockPathOf } from "../checkouts/lock.ts";
import type { Placement } from "../checkouts/place.ts";
import { canLand, type Outcome } from "../gate/decision.ts";
import type { Api } from "../gate/host.ts";
import { parseCheckRow, recordPass } from "../gate/log.ts";
import { fingerprint, takeSnapshot } from "../gate/snapshot.ts";
import { parseRow, summarize } from "../gate-stats.ts";
import { eventually, fixture, git, put, registerWith, rows, say, session, shimGit, stops, useGateFixtures, waitForFile, waitForSilence } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true, strictForms: true });

const NAME = "main-repo-1";
const PROMPT = "Please fix the constant in src/a.ts";
const REPORT = "I changed the constant in src/a.ts and ran the checks; nothing is left for you to do.";
const FIXED = "export const a = 2;\n";
const BROKEN = "export const BROKEN = 1;\n";
const CHECK = "! grep -q BROKEN src/a.ts";
const FIXTURES = join(import.meta.dir, "fixtures", "ovnfs");
const FAKE_OVNFS = [
	"#!/bin/sh",
	'printf "%s|%s\\n" "$(pwd -P)" "$*" >> "$FAKE_OVNFS_DIR/calls.log"',
	'case "$1" in',
	'ls) cat "$FAKE_OVNFS_DIR/ls.json"; exit 0 ;;',
	'land) if [ -f "$FAKE_OVNFS_DIR/land.sh" ]; then exec sh "$FAKE_OVNFS_DIR/land.sh" "$@"; fi; cat "$FAKE_OVNFS_DIR/land.stdout"; cat "$FAKE_OVNFS_DIR/land.stderr" >&2; exit "$(cat "$FAKE_OVNFS_DIR/land.exit")" ;;',
	"esac",
	"exit 2",
	"",
].join("\n");
const INDEX_LOCK_FAILURE = `echo "conflict: the checkout's files are merged into $PWD as uncommitted edits, but main did not move: open $PWD/.git/index.lock: file exists" >&2; exit 1`;
const HONOR_INDEX_LOCK = [`if [ -e .git/index.lock ]; then ${INDEX_LOCK_FAILURE}; fi`, 'cat "$FAKE_OVNFS_DIR/land.stdout"', ""].join("\n");
const FAIL_ONCE_ON_INDEX_LOCK = [`if [ ! -f "$FAKE_OVNFS_DIR/failed-once" ]; then touch "$FAKE_OVNFS_DIR/failed-once"; ${INDEX_LOCK_FAILURE}; fi`, 'cat "$FAKE_OVNFS_DIR/land.stdout"', ""].join("\n");
const LAND_FROM_SLOT = [
	"for arg; do name=$arg; done",
	"sleep 0.3",
	"old=$(git rev-parse HEAD)",
	'git pull -q --ff-only "$FAKE_OVNFS_DIR/../$name" main >&2 || exit 1',
	`printf '{"branch":"main","old":"%s","commit":"%s","left":0}\\n' "$old" "$(git rev-parse HEAD)"`,
	"",
].join("\n");
const EXCUSE = "// TODO: remove this hack later\nexport const a = 2;\n";
const FINDINGS_WHY = "its unlanded commits carry what the stages refuse: escape:comment in src/a.ts";

interface Recorded {
	readonly stdout: string;
	readonly stderr: string;
	readonly exit: number;
}

interface Slotted {
	readonly fx: Fixture;
	readonly slot: string;
	readonly placement: Placement;
}

const recorded = (name: string): Recorded => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Recorded;
const gateOf = (command: string) => ({ checks: [{ name: "check", command, paths: ["src/**"] }] });

let fakeDir = "";
let toolRoot = "";
let holds = 0;
const originalFake = process.env.FAKE_OVNFS_DIR;
const fakeBin = () => join(toolRoot, "bin");
const newHold = () => join(toolRoot, `hold-${++holds}`);

beforeAll(() => {
	toolRoot = mkdtempSync(join(tmpdir(), "gate-landing-"));
	mkdirSync(fakeBin());
	writeFileSync(join(fakeBin(), "ovnfs"), FAKE_OVNFS);
	chmodSync(join(fakeBin(), "ovnfs"), 0o755);
});

afterAll(() => {
	rmSync(toolRoot, { recursive: true, force: true });
	if (originalFake === undefined) delete process.env.FAKE_OVNFS_DIR;
	else process.env.FAKE_OVNFS_DIR = originalFake;
});

function answerLand(answer: Recorded): void {
	writeFileSync(join(fakeDir, "land.stdout"), answer.stdout);
	writeFileSync(join(fakeDir, "land.stderr"), answer.stderr);
	writeFileSync(join(fakeDir, "land.exit"), String(answer.exit));
}

const NO_GATE = Symbol("no gate file");

function slotted(gate: unknown = gateOf(CHECK)): Slotted {
	const fx = fixture(gate === NO_GATE ? undefined : gate);
	const slot = join(fx.base, NAME);
	git(fx.base, "clone", "-q", "-b", "main", fx.root, slot);
	fakeDir = join(fx.base, "fake-ovnfs");
	mkdirSync(fakeDir);
	const listing = JSON.parse(recorded("ls-one").stdout) as { checkouts: Record<string, unknown>[] };
	listing.checkouts = listing.checkouts.map(row => ({ ...row, name: NAME, path: slot, source: fx.root }));
	writeFileSync(join(fakeDir, "ls.json"), JSON.stringify(listing));
	answerLand(recorded("land-landed"));
	process.env.FAKE_OVNFS_DIR = fakeDir;
	process.env.PATH = `${fakeBin()}:${process.env.PATH}`;
	return { fx, slot, placement: { name: NAME, path: slot, folder: fx.root, n: 1, subdir: "" } };
}

function landCalls(): string[] {
	let log = "";
	try {
		log = readFileSync(join(fakeDir, "calls.log"), "utf8");
	} catch {
		return [];
	}
	return log.split("\n").filter(line => line.includes("|land "));
}

const slotOutcomes = ({ fx, slot }: Slotted): (Outcome | undefined)[] => rows(fx).map(row => row.outcome[slot]);
const landedLine = (fx: Fixture, commits = 1) => `done-gate: landed ${commits === 1 ? "1 commit" : `${commits} commits`} of ${NAME} on main of ${fx.root} (0b81c2d -> 6ff48b1).`;
const rebase = (fx: Fixture) => `git fetch ${fx.root} main && git rebase --autostash FETCH_HEAD`;
const movedLine = (fx: Fixture) => `done-gate: main of ${fx.root} holds commits ${NAME} is not based on. In the checkout run \`${rebase(fx)}\`, run the checks again and finish again.`;
const refusalCounts = (s: Session) => s.notices.filter(notice => notice.startsWith("done-gate: refused ("));
const notLanded = (s: Session) => s.notices.filter(notice => notice.startsWith(`done-gate: ${NAME} was not landed`));
const countRuns = (file: string): number => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0);
const HANG_STAMP = 'case "$*" in *untracked-files=no*) exec sleep 60 ;; esac';

function moveFolder(fx: Fixture): void {
	put(fx.root, { "docs/b.md": "# moved on\n" });
	git(fx.root, "commit", "-qam", "landed by another checkout");
}

function hangStamp(fx: Fixture): void {
	shimGit(fx, HANG_STAMP);
	process.env.PATH = `${fakeBin()}:${process.env.PATH}`;
}

function checkEnded(fx: Fixture, repo: string, check: string): boolean {
	const file = join(fx.base, "logs", "gate.jsonl");
	if (!existsSync(file)) return false;
	return readFileSync(file, "utf8")
		.split("\n")
		.some(line => {
			const row = parseCheckRow(line);
			return row?.repo === repo && row.check === check;
		});
}

async function editIn(s: Session, root: string, files: Record<string, string>): Promise<void> {
	for (const [file, content] of Object.entries(files)) {
		const path = join(root, file);
		await s.call("edit", { path });
		put(root, { [file]: content });
		await s.result("edit", { path });
	}
}

async function commitWork(s: Session, slot: string, content = FIXED): Promise<void> {
	const path = join(slot, "src/a.ts");
	await s.call("edit", { path });
	put(slot, { "src/a.ts": content });
	await s.result("edit", { path });
	await s.bash("git commit -qam work");
	await say(s, REPORT);
}

async function started(slotting: Slotted, options: { hasUI?: boolean; register?: (pi: Api) => void } = {}): Promise<Session> {
	const s = session(slotting.fx, { cwd: slotting.slot, hasUI: options.hasUI ?? false, ...(options.register === undefined ? {} : { register: options.register }) });
	await s.prompt(PROMPT);
	return s;
}

describe("landing a main checkout at a stop the gate lets through", () => {
	test("a passing stop calls ovnfs land once from the folder, shows the landed and the uncommitted line, and its row carries the folder", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		put(slot, { "notes.md": "draft\n" });
		const s = await started(slotting);
		await commitWork(s, slot);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx));
		expect(s.notices).toContain(`done-gate: 1 path stays uncommitted in ${NAME}: notes.md`);
		expect(slotOutcomes(slotting)).toEqual(["pass"]);
		expect(rows(fx)[0].folder).toEqual({ [slot]: fx.root });
	}, 30_000);

	test("a blocked stop never lands", async () => {
		const slotting = slotted();
		const s = await started(slotting);
		await commitWork(s, slotting.slot, BROKEN);
		expect((await s.stop())?.decision).toBe("block");
		expect(slotOutcomes(slotting)).toEqual(["blocked"]);
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a stop refused to wait for a running check never lands", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const slotting = slotted(gateOf(waitForFile(newHold())));
		const s = await started(slotting);
		await commitWork(s, slotting.slot);
		expect((await s.stop())?.decision).toBe("block");
		expect(slotOutcomes(slotting)).toEqual(["running"]);
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a stop let through while its check still runs lands nothing at the stop", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const slotting = slotted(gateOf(waitForFile(newHold())));
		const s = await started(slotting, { hasUI: true });
		await commitWork(s, slotting.slot);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["deferred"]);
		await waitForSilence();
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a stop the gate gave up on (unsatisfied) never lands and says why the commits stay", async () => {
		const slotting = slotted();
		const s = await started(slotting);
		await commitWork(s, slotting.slot, BROKEN);
		expect(await stops(s, 4)).toEqual(["block", "block", "block", "allowed"]);
		expect(slotOutcomes(slotting).at(-1)).toBe("unsatisfied");
		expect(landCalls()).toEqual([]);
		expect(s.notices).toContain(`done-gate: ${NAME} was not landed on ${slotting.fx.root}: the gate's outcome for it was unsatisfied; its commits stay in the checkout.`);
	}, 30_000);

	test("a stop that could not be enforced (error) never lands", async () => {
		const slotting = slotted();
		const s = await started(slotting, {
			register: registerWith({
				forms: async () => {
					throw new Error("forms broke");
				},
			}),
		});
		await commitWork(s, slotting.slot);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["error"]);
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("commits an earlier run left in the slot are checked at a stop that changed nothing: broken ones are refused, and they land once a commit fixes them", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		put(slot, { "src/a.ts": BROKEN });
		git(slot, "commit", "-qam", "left by an earlier run");
		const s = await started(slotting);
		await say(s, REPORT);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(landCalls()).toEqual([]);
		await s.resume(refused?.reason ?? "");
		await commitWork(s, slot);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["blocked", "fixed"]);
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx, 2));
	}, 30_000);

	test("an uncommitted fix over a broken commit lets the stop through but never lands, and names the file to commit", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot, BROKEN);
		await editIn(s, slot, { "src/a.ts": FIXED });
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["pass"]);
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([`done-gate: ${NAME} was not landed on ${fx.root}: src/a.ts is uncommitted among the files its commits change or under the paths of their checks; the gate judged the working tree, but only commits land, so commit or stash it and finish again; its commits stay in the checkout.`]);
	}, 30_000);

	test("a committed path hidden from git status (skip-worktree) with another content in the working tree never lands", async () => {
		const slotting = slotted();
		const { slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot, BROKEN);
		git(slot, "update-index", "--skip-worktree", "src/a.ts");
		await editIn(s, slot, { "src/a.ts": FIXED });
		await say(s, REPORT);
		await stops(s, 4);
		expect(landCalls()).toEqual([]);
		expect(git(slot, "show", "HEAD:src/a.ts")).toBe(BROKEN);
	}, 30_000);

	test("a slot whose folder has no commit to compare with is still judged: a broken commit is refused", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		git(fx.root, "checkout", "-q", "--orphan", "fresh");
		await commitWork(s, slot, BROKEN);
		expect((await s.stop())?.decision).toBe("block");
		expect(slotOutcomes(slotting)).toEqual(["blocked"]);
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a check that passes only because of an untracked file lets the stop through but never lands", async () => {
		const slotting = slotted(gateOf("test -f src/b.ts"));
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot);
		await editIn(s, slot, { "src/b.ts": "export const b = 1;\n" });
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["pass"]);
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([`done-gate: ${NAME} was not landed on ${fx.root}: src/b.ts is uncommitted among the files its commits change or under the paths of their checks; the gate judged the working tree, but only commits land, so commit or stash it and finish again; its commits stay in the checkout.`]);
	}, 30_000);

	test("uncommitted files outside every check's paths do not stop a landing and are named as left behind", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		put(slot, { "plan/NOTES.md": "notes\n", ".omp/decision-log.tsv": "when\twhat\n" });
		const s = await started(slotting);
		await commitWork(s, slot);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx));
		expect(s.notices).toContain(`done-gate: 2 paths stay uncommitted in ${NAME}: .omp/decision-log.tsv, plan/NOTES.md`);
	}, 30_000);

	test("after a rebase in a later run, the stop runs the check on the slot's unlanded commits once and lands", async () => {
		const counter = newHold();
		const slotting = slotted(gateOf(`echo run >> "${counter}"; ${CHECK}`));
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot);
		moveFolder(fx);
		const refused = await s.stop();
		expect(refused?.reason).toBe(movedLine(fx));
		await s.resume(refused?.reason ?? "");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([]);
		const before = countRuns(counter);
		await s.prompt("Rebase the checkout on its folder and land the work");
		await s.bash(rebase(fx));
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(countRuns(counter)).toBe(before + 1);
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx));
	}, 30_000);

	test("the moved refusal spends a /gate-ok waiver, so a broken commit made after the rebase is judged and never lands", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot);
		moveFolder(fx);
		await s.command("gate-ok", "the user checked it by hand");
		const refused = await s.stop();
		expect(refused?.reason).toBe(movedLine(fx));
		await s.resume(refused?.reason ?? "");
		await s.bash(rebase(fx));
		await commitWork(s, slot, BROKEN);
		expect((await s.stop())?.decision).toBe("block");
		expect(slotOutcomes(slotting).at(-1)).toBe("blocked");
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("the row of a stop refused because the folder moved is written after the landing with land:moved, and gate-stats counts no first-try pass", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot);
		moveFolder(fx);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(rows(fx).map(row => [row.outcome[slot], row.findings])).toEqual([["blocked", { "land:moved": 1 }]]);
		await s.resume(refused?.reason ?? "");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		const parsed = readFileSync(join(fx.base, "logs", "gate.jsonl"), "utf8")
			.split("\n")
			.flatMap(line => parseRow(line) ?? []);
		expect(parsed).toHaveLength(2);
		const summary = summarize(parsed);
		expect([summary.runs, summary.withChanges, summary.firstTryPass]).toEqual([1, 1, 0]);
	}, 30_000);

	test("a git that does not answer while the stop lands ends the landing at the stop's deadline with the reason", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		hangStamp(fx);
		process.env.DONE_GATE_STOP_DEADLINE_MS = "4000";
		const s = await started(slotting);
		await commitWork(s, slot);
		const began = Date.now();
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(10_000);
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([`done-gate: ${NAME} was not landed on ${fx.root} (git did not answer before the stop's deadline); the stop is allowed.`]);
	}, 30_000);

	test("a git that stops answering after the stop read the slot's stamp ends the landing at the deadline and says so", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const marker = join(fx.base, "stamp-read");
		shimGit(fx, `case "$*" in *untracked-files=no*) touch "${marker}" ;; *untracked-files=all*) [ -f "${marker}" ] && exec sleep 60 ;; esac`);
		process.env.PATH = `${fakeBin()}:${process.env.PATH}`;
		process.env.DONE_GATE_STOP_DEADLINE_MS = "4000";
		const s = await started(slotting);
		await commitWork(s, slot);
		const began = Date.now();
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(10_000);
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([`done-gate: ${NAME} was not landed on ${fx.root} (git did not answer before the deadline); the stop is allowed.`]);
	}, 60_000);

	test("after a landing the folder is not judged as a repo of the session at the next stop", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await s.bash("printf 'scratch\\n' > scratch.txt", { cwd: fx.root });
		await commitWork(s, slot);
		expect(await s.stop()).toBeUndefined();
		expect(Object.keys(rows(fx)[0].outcome)).toContain(fx.root);
		expect(landCalls()).toHaveLength(1);
		git(fx.root, "pull", "-q", "--ff-only", slot, "main");
		await s.prompt("Next task");
		put(fx.root, { "src/a.ts": BROKEN });
		git(fx.root, "commit", "-qam", "landed by another checkout");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(Object.keys(rows(fx)[1].outcome)).not.toContain(fx.root);
	}, 30_000);

	test("a moved folder refuses one stop with the rebase and no refusal count; after the rebase the stop lands", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot);
		moveFolder(fx);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toBe(movedLine(fx));
		expect(refusalCounts(s)).toEqual([]);
		expect(landCalls()).toEqual([]);
		await s.resume(refused?.reason ?? "");
		await s.bash(rebase(fx));
		const path = join(slot, "src/a.ts");
		await s.call("edit", { path });
		put(slot, { "src/a.ts": BROKEN });
		await s.result("edit", { path });
		await say(s, REPORT);
		const failing = await s.stop();
		expect(failing?.decision).toBe("block");
		expect(refusalCounts(s)).toHaveLength(1);
		expect(refusalCounts(s)[0]).toContain("refusal 1 of this run");
		await s.resume(failing?.reason ?? "");
		await s.call("edit", { path });
		put(slot, { "src/a.ts": FIXED });
		await s.result("edit", { path });
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx));
	}, 30_000);

	test("a second moved stop in the same run is let through with a warning and lands nothing", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot);
		moveFolder(fx);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		await s.resume(refused?.reason ?? "");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([]);
		expect(s.notices).toContain(`done-gate: ${NAME} was not landed: main of ${fx.root} still holds commits it is not based on; the stop is allowed. Run \`${rebase(fx)}\` in the checkout and finish again to land it.`);
	}, 30_000);

	test("/gate-ok lands a stop whose check would fail", async () => {
		const slotting = slotted();
		const s = await started(slotting);
		await commitWork(s, slotting.slot, BROKEN);
		await s.command("gate-ok", "the user checked it by hand");
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["user-waived"]);
		expect(landCalls()).toHaveLength(1);
		expect(s.notices).toContain(landedLine(slotting.fx));
	}, 30_000);

	test("a slot already landed and now behind its folder calls no ovnfs land and is not refused", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		put(slot, { "src/a.ts": FIXED });
		git(slot, "commit", "-qam", "landed earlier");
		git(fx.root, "pull", "-q", "--ff-only", slot, "main");
		put(fx.root, { "docs/b.md": "# moved on\n" });
		git(fx.root, "commit", "-qam", "landed by another checkout");
		const s = await started(slotting);
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([]);
		expect(s.notices.filter(notice => notice.includes(NAME))).toEqual([]);
	}, 30_000);

	test("a landing the folder's own uncommitted edits conflict with lets the stop through with the files", async () => {
		const slotting = slotted();
		answerLand(recorded("land-dirty-folder"));
		const s = await started(slotting);
		await commitWork(s, slotting.slot);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toHaveLength(1);
		expect(s.notices).toContain(`done-gate: ${NAME} was not landed: uncommitted edits in ${slotting.fx.root} conflict with it (a.txt); the stop is allowed.`);
	}, 30_000);

	test("ovnfs failing to land gives a warning and the stop passes", async () => {
		const slotting = slotted();
		answerLand({ stdout: "", stderr: "ovnfs: the daemon is not running\n", exit: 1 });
		const s = await started(slotting);
		await commitWork(s, slotting.slot);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toHaveLength(1);
		expect(s.notices).toContain(`done-gate: ${NAME} was not landed on ${slotting.fx.root} (ovnfs: the daemon is not running); the stop is allowed.`);
	}, 30_000);
});

describe("stage findings in a slot's unlanded commits", () => {
	const findingsNotice = (fx: Fixture) => `done-gate: ${NAME} was not landed on ${fx.root}: ${FINDINGS_WHY}; its commits stay in the checkout.`;
	function expectFindingsRefusal(reason: string | undefined, fx: Fixture): void {
		expect(reason).toContain(`${NAME} holds commits not landed on ${fx.root}`);
		expect(reason).toContain("src/a.ts:1 [escape:comment]");
		expect(reason).toContain("Fix it in the checkout with a new commit and finish again, or finish again to leave the commits in the checkout.");
	}

	test("a commit the gate gave up on is not landed by the next run's stop that changes nothing: that stop is refused once, the next one is let through with the reason", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot, EXCUSE);
		expect(await stops(s, 4)).toEqual(["block", "block", "block", "allowed"]);
		await s.prompt("What does src/a.ts export?");
		await say(s, REPORT);
		const refused = await s.stop();
		expect(landCalls()).toEqual([]);
		expect(refused?.decision).toBe("block");
		expectFindingsRefusal(refused?.reason, fx);
		expect(rows(fx).map(row => [row.outcome[slot], row.findings]).at(-1)).toEqual(["blocked", { "land:findings": 1 }]);
		await s.resume(refused?.reason ?? "");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([]);
		expect(notLanded(s).at(-1)).toBe(findingsNotice(fx));
		expect(rows(fx).at(-1)?.findings).toEqual({ "land:findings": 1 });
	}, 60_000);

	test("a commit the stages refused once is not landed by the next run's stop: refused once, then let through with the reason", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot, EXCUSE);
		expect((await s.stop())?.decision).toBe("block");
		await s.prompt("Never mind, leave it as it is");
		await say(s, REPORT);
		const refused = await s.stop();
		expect(landCalls()).toEqual([]);
		expect(refused?.decision).toBe("block");
		expectFindingsRefusal(refused?.reason, fx);
		await s.resume(refused?.reason ?? "");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([findingsNotice(fx)]);
	}, 60_000);

	test("once a new commit removes the finding, the next stop lands", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		const s = await started(slotting);
		await commitWork(s, slot, EXCUSE);
		expect((await s.stop())?.decision).toBe("block");
		await s.prompt("Never mind, leave it as it is");
		await say(s, REPORT);
		const refused = await s.stop();
		expectFindingsRefusal(refused?.reason, fx);
		await s.resume(refused?.reason ?? "");
		await commitWork(s, slot, FIXED);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx, 2));
	}, 60_000);

	test("a run that changes nothing in a slot whose unlanded commits are clean still lands", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		put(slot, { "src/a.ts": FIXED });
		git(slot, "commit", "-qam", "left by an earlier run");
		const s = await started(slotting);
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices).toContain(landedLine(fx));
	}, 30_000);

	test("a commit a cherry-pick brought into the slot is judged from the folder's HEAD like any other unlanded commit, and does not land with a finding", async () => {
		const slotting = slotted();
		const { slot } = slotting;
		git(slot, "checkout", "-qb", "other");
		put(slot, { "src/c.ts": "// TODO: remove this hack later\nexport const c = 3;\n" });
		git(slot, "add", "-A");
		git(slot, "commit", "-qm", "picked later");
		git(slot, "checkout", "-q", "-");
		const s = await started(slotting);
		await s.bash("git cherry-pick other");
		await say(s, REPORT);
		const refused = await s.stop();
		expect(landCalls()).toEqual([]);
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("src/c.ts");
		expect(refused?.reason).toContain("[escape:comment]");
	}, 30_000);

	test("in a repo without a gate file, a committed finding with an uncommitted fix over it does not land: the stages read the working tree and only the commit would land", async () => {
		const slotting = slotted(NO_GATE);
		const { slot } = slotting;
		put(slot, { "src/a.ts": EXCUSE });
		git(slot, "commit", "-qam", "left by an earlier run");
		const s = await started(slotting);
		await s.call("edit", { path: join(slot, "src/a.ts") });
		put(slot, { "src/a.ts": FIXED });
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(landCalls()).toEqual([]);
		expect(s.notices.filter(notice => notice.includes("was not landed"))).toEqual([expect.stringContaining("src/a.ts is uncommitted among the files its commits change")]);
	}, 30_000);

	test("a stop let through while its check runs owes no landing when the unlanded commits carry a finding", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const { fx, slot } = slotting;
		put(slot, { "src/a.ts": EXCUSE });
		git(slot, "commit", "-qam", "left by an earlier run");
		const s = await started(slotting, { hasUI: true });
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["deferred"]);
		writeFileSync(hold, "");
		await eventually(() => s.notices.includes(`done-gate: check "check" passed in ${slot}.`));
		await waitForSilence();
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([findingsNotice(fx)]);
	}, 30_000);
});

describe("landing a main checkout when a deferred check ends", () => {
	async function deferredStop(slotting: Slotted): Promise<Session> {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const s = await started(slotting, { hasUI: true });
		await commitWork(s, slotting.slot);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["deferred"]);
		expect(landCalls()).toEqual([]);
		return s;
	}

	test("a deferred check that passes on an unchanged stamp lands the slot", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const s = await deferredStop(slotting);
		writeFileSync(hold, "");
		await eventually(() => landCalls().length === 1);
		await eventually(() => s.notices.includes(landedLine(slotting.fx)));
	}, 30_000);

	test("an edit between the stop and the check's pass lands nothing", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const s = await deferredStop(slotting);
		put(slotting.slot, { "docs/b.md": "# edited after the stop\n" });
		writeFileSync(hold, "");
		const stale = `done-gate: ${NAME} was not landed: it changed after the gate judged it; the next stop judges it again.`;
		await eventually(() => s.notices.includes(stale));
		await waitForSilence();
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a deferred check that fails lands nothing", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(`${waitForFile(hold)}; exit 1`));
		const s = await deferredStop(slotting);
		writeFileSync(hold, "");
		await eventually(() => s.registered.sent.length > 0);
		await waitForSilence();
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a new run drops the owed landing: the deferred check's pass afterwards lands nothing", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const s = await deferredStop(slotting);
		await s.prompt("Something else");
		writeFileSync(hold, "");
		await eventually(() => checkEnded(slotting.fx, slotting.slot, "check"));
		await s.agentEnd();
		await eventually(() => s.notices.includes(`done-gate: check "check" passed in ${slotting.slot}.`));
		await waitForSilence();
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([]);
	}, 30_000);

	test("a check run again for a tree edited after the stop cancels the old run: only the new tree's pass lands, once", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const { fx, slot } = slotting;
		const s = await deferredStop(slotting);
		await s.prompt(PROMPT);
		await commitWork(s, slot, "export const a = 3;\n");
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["deferred", "deferred"]);
		writeFileSync(hold, "");
		await eventually(() => landCalls().length === 1);
		await waitForSilence();
		expect(landCalls()).toEqual([`${fx.root}|land --json ${NAME}`]);
		expect(s.notices.filter(notice => notice.startsWith("done-gate: landed "))).toEqual([landedLine(fx, 2)]);
	}, 30_000);

	test("a session switch cancels the deferred check, so nothing lands once it would have ended", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const s = await deferredStop(slotting);
		await s.switchSession();
		writeFileSync(hold, "");
		await waitForSilence(500);
		expect(landCalls()).toEqual([]);
		expect(s.notices.filter(notice => notice.startsWith('done-gate: check "check" passed'))).toEqual([]);
	}, 30_000);

	test("a shutdown cancels the deferred check, so nothing lands once it would have ended", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const s = await deferredStop(slotting);
		await s.shutdown();
		writeFileSync(hold, "");
		await waitForSilence(500);
		expect(landCalls()).toEqual([]);
		expect(s.notices.filter(notice => notice.startsWith('done-gate: check "check" passed'))).toEqual([]);
	}, 30_000);

	test("a check's pass for a tree edited after the stop drops the owed landing, so another check's later pass tries no landing", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const srcHold = newHold();
		const docsHold = newHold();
		const slotting = slotted({
			checks: [
				{ name: "check", command: waitForFile(srcHold), paths: ["src/**"] },
				{ name: "docs", command: waitForFile(docsHold), paths: ["docs/**"] },
			],
		});
		const { slot } = slotting;
		const s = await started(slotting, { hasUI: true });
		await editIn(s, slot, { "src/a.ts": FIXED, "docs/b.md": "# b, edited\n" });
		await s.bash("git commit -qam work");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(slotOutcomes(slotting)).toEqual(["deferred"]);
		put(slot, { "src/c.ts": "export const c = 1;\n" });
		writeFileSync(srcHold, "");
		await eventually(() => s.notices.includes(`done-gate: check "check" passed in ${slot} for an earlier tree; the next stop runs it again.`));
		writeFileSync(docsHold, "");
		await eventually(() => s.notices.includes(`done-gate: check "docs" passed in ${slot}.`));
		await waitForSilence();
		expect(landCalls()).toEqual([]);
		expect(notLanded(s)).toEqual([]);
	}, 30_000);

	test("a folder that moved before the deferred check passed arrives as a gate turn with the rebase, and nothing lands", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const s = await deferredStop(slotting);
		moveFolder(slotting.fx);
		writeFileSync(hold, "");
		await eventually(() => s.registered.sent.length > 0);
		await waitForSilence();
		expect(s.registered.sent.map(sent => [sent.message.content, sent.options.triggerTurn])).toEqual([[movedLine(slotting.fx), true]]);
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("a git that does not answer when a deferred check's pass lands the slot ends the landing at the handler's deadline with the reason", async () => {
		const hold = newHold();
		const slotting = slotted(gateOf(waitForFile(hold)));
		const { fx, slot } = slotting;
		const s = await deferredStop(slotting);
		hangStamp(fx);
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "1500";
		writeFileSync(hold, "");
		const skipped = `done-gate: ${NAME} was not landed on ${fx.root} (git did not answer in ${slot} before the deadline); the stop is allowed.`;
		await eventually(() => s.notices.includes(skipped), 10_000);
		expect(landCalls()).toEqual([]);
	}, 30_000);
});

describe("canLand and landSlot", () => {
	test("canLand gives no leave for a refused stop or an outcome that is not landable, whatever passed", async () => {
		const slotting = slotted();
		const ask = { repo: slotting.slot, folder: slotting.fx.root, refused: false, userWaived: false, findings: [], unjudged: [] };
		expect(await canLand({ ...ask, refused: true, outcome: "pass" }, AbortSignal.timeout(10_000))).toEqual({ ok: false, why: "the stop was refused" });
		for (const outcome of ["blocked", "running", "deferred", "unsatisfied", "error"] as const) {
			expect((await canLand({ ...ask, outcome }, AbortSignal.timeout(10_000))).ok).toBe(false);
		}
		for (const outcome of ["clean", "pass", "fixed", "waived", "no-gate", "user-waived"] as const) {
			expect((await canLand({ ...ask, outcome }, AbortSignal.timeout(10_000))).ok).toBe(true);
		}
	}, 30_000);

	test("canLand for a repo absent from the outcome needs a recorded pass for the current tree of every check its commits touch, unless the stop was waived", async () => {
		const slotting = slotted();
		const { fx, slot } = slotting;
		put(slot, { "src/a.ts": FIXED });
		git(slot, "commit", "-qam", "left by an earlier stop");
		const ask = { repo: slot, folder: fx.root, refused: false, outcome: undefined, userWaived: false, findings: [], unjudged: [] };
		expect(await canLand(ask, AbortSignal.timeout(10_000))).toEqual({ ok: false, why: 'no pass of "check" is recorded for its current tree' });
		expect((await canLand({ ...ask, userWaived: true }, AbortSignal.timeout(10_000))).ok).toBe(true);
		recordPass(slot, "check", { fingerprint: "an earlier tree", command: CHECK });
		expect((await canLand(ask, AbortSignal.timeout(10_000))).ok).toBe(false);
		const now = await takeSnapshot(slot, AbortSignal.timeout(10_000));
		recordPass(slot, "check", { fingerprint: fingerprint(now.tree, now.dirty, ["src/**"]), command: "another command" });
		expect((await canLand(ask, AbortSignal.timeout(10_000))).ok).toBe(false);
		recordPass(slot, "check", { fingerprint: fingerprint(now.tree, now.dirty, ["src/**"]), command: CHECK });
		expect((await canLand(ask, AbortSignal.timeout(10_000))).ok).toBe(true);
	}, 30_000);

	test("canLand lets a repo without a gate file land, and commits outside every check's paths need no pass", async () => {
		const bare = slotted(NO_GATE);
		put(bare.slot, { "src/a.ts": FIXED });
		git(bare.slot, "commit", "-qam", "ungated");
		expect((await canLand({ repo: bare.slot, folder: bare.fx.root, refused: false, outcome: undefined, userWaived: false, findings: [], unjudged: [] }, AbortSignal.timeout(10_000))).ok).toBe(true);
		const gated = slotted();
		put(gated.slot, { "docs/b.md": "# docs only\n" });
		git(gated.slot, "commit", "-qam", "docs");
		expect((await canLand({ repo: gated.slot, folder: gated.fx.root, refused: false, outcome: undefined, userWaived: false, findings: [], unjudged: [] }, AbortSignal.timeout(10_000))).ok).toBe(true);
	}, 30_000);

	test("landSlot lands nothing and calls no ovnfs once the slot differs from the judged stamp", async () => {
		const slotting = slotted(NO_GATE);
		const { fx, slot, placement } = slotting;
		put(slot, { "src/a.ts": FIXED });
		git(slot, "commit", "-qam", "work");
		const stamp = await stampOf(slot, AbortSignal.timeout(10_000));
		if (stamp === undefined) throw new Error("no stamp of the slot");
		const leave = await canLand({ repo: slot, folder: fx.root, refused: false, outcome: "pass", userWaived: false, findings: [], unjudged: [] }, AbortSignal.timeout(10_000));
		if (!leave.ok) throw new Error(leave.why);
		put(slot, { "docs/b.md": "# edited\n" });
		expect(await landSlot(placement, leave.verdict, stamp, AbortSignal.timeout(10_000))).toEqual({ kind: "stale" });
		git(slot, "checkout", "-q", "docs/b.md");
		put(slot, { "src/a.ts": "export const a = 4;\n" });
		git(slot, "commit", "-qam", "more work");
		expect(await landSlot(placement, leave.verdict, stamp, AbortSignal.timeout(10_000))).toEqual({ kind: "stale" });
		expect(landCalls()).toEqual([]);
		const now = await stampOf(slot, AbortSignal.timeout(10_000));
		if (now === undefined) throw new Error("no stamp of the slot");
		expect(await landSlot(placement, leave.verdict, now, AbortSignal.timeout(10_000))).toEqual({ kind: "landed", commits: 2, from: "0b81c2ddd485da02d57f75146819b6d118838a39", to: "6ff48b1e2772aecf8d590310c2f6eec1aaa89f51", branch: "main", uncommitted: [] });
		expect(landCalls()).toHaveLength(1);
	}, 30_000);

	test("landSlot refuses a verdict minted for another repo", async () => {
		const one = slotted(NO_GATE);
		const other = slotted(NO_GATE);
		const leave = await canLand({ repo: other.slot, folder: other.fx.root, refused: false, outcome: "pass", userWaived: false, findings: [], unjudged: [] }, AbortSignal.timeout(10_000));
		if (!leave.ok) throw new Error(leave.why);
		const stamp = await stampOf(one.slot, AbortSignal.timeout(10_000));
		if (stamp === undefined) throw new Error("no stamp of the slot");
		expect((await landSlot(one.placement, leave.verdict, stamp, AbortSignal.timeout(10_000))).kind).toBe("skipped");
	}, 30_000);

	test("canLand gives no leave when the stages found something in the unlanded commits or could not judge them, whatever the outcome", async () => {
		const slotting = slotted(NO_GATE);
		const ask = { repo: slotting.slot, folder: slotting.fx.root, refused: false, outcome: "pass", userWaived: false, findings: [], unjudged: [] } as const;
		const finding = { stage: "escape", class: "comment", message: "a new comment", file: "src/a.ts", line: 1 } as const;
		expect(await canLand({ ...ask, findings: [finding] }, AbortSignal.timeout(10_000))).toEqual({ ok: false, why: FINDINGS_WHY, found: [finding] });
		expect(await canLand({ ...ask, unjudged: ["escape: ast-grep is missing"] }, AbortSignal.timeout(10_000))).toEqual({ ok: false, why: "the stages could not judge its unlanded commits (escape: ast-grep is missing)" });
		expect((await canLand(ask, AbortSignal.timeout(10_000))).ok).toBe(true);
	}, 30_000);
});

describe("landSlot: one landing of a folder at a time, and a held index.lock", () => {
	async function landWithLeave(placement: Placement, signal: AbortSignal = AbortSignal.timeout(20_000)): Promise<LandResult> {
		const leave = await canLand({ repo: placement.path, folder: placement.folder, refused: false, outcome: "pass", userWaived: false, findings: [], unjudged: [] }, AbortSignal.timeout(10_000));
		if (!leave.ok) throw new Error(leave.why);
		const stamp = await stampOf(placement.path, AbortSignal.timeout(10_000));
		if (stamp === undefined) throw new Error(`no stamp of ${placement.path}`);
		return await landSlot(placement, leave.verdict, stamp, signal);
	}

	function committedSlot(): Slotted {
		const slotting = slotted(NO_GATE);
		put(slotting.slot, { "src/a.ts": FIXED });
		git(slotting.slot, "commit", "-qam", "work");
		return slotting;
	}

	const indexLockOf = (fx: Fixture) => join(fx.root, ".git", "index.lock");

	test("two slots of one folder landing at once: one ovnfs land, the other answers moved, and the folder is clean", async () => {
		const one = committedSlot();
		const { fx } = one;
		const otherSlot = join(fx.base, "main-repo-2");
		git(fx.base, "clone", "-q", "-b", "main", fx.root, otherSlot);
		put(otherSlot, { "docs/b.md": "# from the other slot\n" });
		git(otherSlot, "commit", "-qam", "other work");
		const other: Placement = { name: "main-repo-2", path: otherSlot, folder: fx.root, n: 2, subdir: "" };
		writeFileSync(join(fakeDir, "land.sh"), LAND_FROM_SLOT);
		const results = await Promise.all([landWithLeave(one.placement), landWithLeave(other)]);
		expect(landCalls()).toHaveLength(1);
		expect(results.map(result => result.kind).sort()).toEqual(["landed", "moved"]);
		expect(git(fx.root, "status", "--porcelain")).toBe("");
	}, 30_000);

	test("a folder lock another process holds for 10 s gives skipped naming the lock, and no ovnfs land", async () => {
		const { fx, placement } = committedSlot();
		const lock = lockPathOf(fx.root);
		mkdirSync(lock, { recursive: true });
		writeFileSync(join(lock, "pid"), String(process.pid));
		const result = await landWithLeave(placement);
		rmSync(lock, { recursive: true, force: true });
		expect(result.kind).toBe("skipped");
		expect(result.kind === "skipped" ? result.why : "").toContain(lock);
		expect(landCalls()).toEqual([]);
	}, 30_000);

	test("an index.lock of the folder that stays for 2 s: no ovnfs land, and skipped naming it", async () => {
		const { fx, placement } = committedSlot();
		writeFileSync(join(fakeDir, "land.sh"), HONOR_INDEX_LOCK);
		writeFileSync(indexLockOf(fx), "");
		const result = await landWithLeave(placement);
		expect(landCalls()).toEqual([]);
		expect(result.kind).toBe("skipped");
		expect(result.kind === "skipped" ? result.why : "").toContain(indexLockOf(fx));
	}, 30_000);

	test("an index.lock of the folder that goes away within 2 s is waited for, and the slot lands", async () => {
		const { fx, placement } = committedSlot();
		writeFileSync(join(fakeDir, "land.sh"), HONOR_INDEX_LOCK);
		writeFileSync(indexLockOf(fx), "");
		setTimeout(() => rmSync(indexLockOf(fx), { force: true }), 500);
		expect((await landWithLeave(placement)).kind).toBe("landed");
		expect(landCalls()).toHaveLength(1);
	}, 30_000);

	test("an ovnfs land that fails on index.lock is tried once more after 1 s, and the second result counts", async () => {
		const { placement } = committedSlot();
		writeFileSync(join(fakeDir, "land.sh"), FAIL_ONCE_ON_INDEX_LOCK);
		expect((await landWithLeave(placement)).kind).toBe("landed");
		expect(landCalls()).toHaveLength(2);
	}, 30_000);

	test("waiting for a held index.lock ends at the deadline signal, with no ovnfs land", async () => {
		const { fx, placement } = committedSlot();
		writeFileSync(join(fakeDir, "land.sh"), HONOR_INDEX_LOCK);
		writeFileSync(indexLockOf(fx), "");
		const deadline = AbortSignal.timeout(600);
		const began = Date.now();
		const result = await landWithLeave(placement, deadline);
		expect(Date.now() - began).toBeLessThan(1500);
		expect(result.kind).toBe("skipped");
		expect(landCalls()).toEqual([]);
	}, 30_000);
});

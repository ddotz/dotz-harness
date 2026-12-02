import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { bootstrap, declineBootstrap, needsBootstrap } from "../gate/bootstrap.ts";
import { eligibleForBootstrap } from "../gate/stop.ts";
import { parseRow, render, summarize } from "../gate-stats";
import type { Row } from "../gate-stats";
import { countCommand, fixture, git, outcomes, put, repoAt, rows, runs, session, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const BOOTSTRAP = join(import.meta.dir, "..", "gate", "bootstrap.ts");
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const savedRoots = process.env.DONE_GATE_TEMP_ROOTS;

const noGateFile = (root: string): string =>
	`${root} has no gate file, so nothing checks a change here when a session stops. Run \`bun ${BOOTSTRAP} ${root}\` once: it finds the repo's typecheck, lint and test commands, keeps the ones that pass now within 20 s, and writes .omp/gate.json and the rule kit under .omp/lint. Then finish again.`;
const nothingRun = (root: string, count: number, file: string): string =>
	`You changed ${count} source file(s) in ${root} and ran nothing after the last edit (${file}). Run the check that exercises the change (the repo's tests or typecheck, or the changed program itself) and read its output before you finish. If nothing here can run it, say in your reply what blocks it.`;
const stillUngated = (root: string): string => `done-gate: ${root} still has no gate file; the next run will ask again.`;
const unverified = (root: string, file: string): string => `done-gate: ${root} finished without anything being run after the last edit of ${file}.`;

const stateFile = (fx: Fixture): string => join(fx.base, "state", "bootstrap.json");
const entries = (fx: Fixture): Record<string, Record<string, unknown>> => (existsSync(stateFile(fx)) ? JSON.parse(readFileSync(stateFile(fx), "utf8")) : {});
const entryOf = (fx: Fixture): Record<string, unknown> | undefined => entries(fx)[realpathSync(fx.root)];
const declineOf = (fx: Fixture): Record<string, unknown> | undefined => entries(fx)[realpathSync(join(fx.root, ".git"))];
const bootstrapCommand = (root: string, ...flags: string[]): string => [...[process.execPath, BOOTSTRAP, root].map(part => `"${part}"`), ...flags].join(" ");
const noticesAbout = (s: Session, text: string): string[] => s.notices.filter(notice => notice.includes(text));
const HAND_GATE = `${JSON.stringify({ checks: [{ name: "hand", command: "true", paths: ["src/**"] }] }, null, 2)}\n`;
const handWritten = (root: string): string => `done-gate: ${root} finished with a .omp/gate.json that is neither committed at HEAD nor the one the bootstrap script wrote.`;
const foreignGate = (root: string): string => `${root}/.omp/gate.json is not committed at HEAD and is not the file the bootstrap script wrote in this checkout, so it does not count as a gate.`;

beforeEach(() => {
	process.env.DONE_GATE_TEMP_ROOTS = "";
	process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
});

afterEach(() => {
	if (savedRoots === undefined) delete process.env.DONE_GATE_TEMP_ROOTS;
	else process.env.DONE_GATE_TEMP_ROOTS = savedRoots;
});

function withScripts(fx: Fixture, scripts: Record<string, string>): void {
	put(fx.root, { "package.json": JSON.stringify({ name: "fixture", scripts }), "bun.lock": "" });
	git(fx.root, "add", "-A");
	git(fx.root, "commit", "-qm", "scripts");
}

async function ran(s: Session, command: string): Promise<void> {
	await s.call("bash", { command });
	await s.result("bash", { command });
}

async function writeSource(s: Session, path: string, content: string): Promise<void> {
	const input = { path, content };
	await s.call("write", input);
	writeFileSync(path, content);
	await s.result("write", input);
}

async function editedSession(fx: Fixture, options: { ran?: boolean; cwd?: string } = {}): Promise<Session> {
	const s = session(fx, options);
	await s.prompt();
	await s.editFile("src/a.ts", "export const a = 2;\n");
	return s;
}

describe("done gate bootstrap: the gate rows of the D5 case table", () => {
	test("session edits src/a.ts in an eligible repo without a gate file, stops: refused with verify:no-gate-file", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fx.root));
		expect(refused?.reason).not.toContain("ran nothing");
		expect(outcomes(fx)).toEqual(["blocked"]);
		expect(rows(fx)[0].findings).toEqual({ "verify:no-gate-file": 1 });
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(existsSync(join(fx.root, ".omp"))).toBe(false);
		expect(existsSync(stateFile(fx))).toBe(false);
	}, 30_000);

	test("same, the repo is under a temporary root: not asked", async () => {
		delete process.env.DONE_GATE_TEMP_ROOTS;
		const fx = fixture(undefined);
		expect(await needsBootstrap(fx.root)).toBe(true);
		const s = await editedSession(fx);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["no-gate"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();
	}, 30_000);

	test("same, after the user's /gate-decline: not asked", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx);
		await s.command("gate-decline");
		expect(noticesAbout(s, "declined")).toHaveLength(1);
		expect(noticesAbout(s, "declined")[0]).toContain(fx.root);
		expect(declineOf(fx)).toMatchObject({ result: "declined" });
		expect(entryOf(fx)).toBeUndefined();
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["no-gate"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();
	}, 30_000);

	test("an agent runs bootstrap.ts <repo> --decline: usage error, exit 2, nothing recorded, and the stop still asks", async () => {
		const fx = fixture(undefined);
		const direct = Bun.spawn([process.execPath, BOOTSTRAP, fx.root, "--decline"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
		const [err, code] = await Promise.all([new Response(direct.stderr).text(), direct.exited]);
		expect(code).toBe(2);
		expect(err).toContain("usage:");
		expect(existsSync(stateFile(fx))).toBe(false);
		const s = await editedSession(fx, { ran: false });
		const output = await s.bash(bootstrapCommand(fx.root, "--decline"));
		expect(output).toContain("usage:");
		expect(existsSync(stateFile(fx))).toBe(false);
		expect(await needsBootstrap(fx.root)).toBe(true);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fx.root));
		expect(refused?.reason).not.toContain("ran nothing");
	}, 30_000);

	test("session edits only README.md: not asked", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "README.md": "# r\n" });
		const s = session(fx);
		await s.prompt();
		await s.editFile("README.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(await needsBootstrap(fx.root)).toBe(true);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();
	}, 30_000);

	test("session runs the script, a gate file appears, stops: allowed, and the new gate file's checks are judged at that stop", async () => {
		const fx = fixture(undefined);
		withScripts(fx, { test: countCommand(fx) });
		const s = await editedSession(fx, { ran: false });
		await s.bash(bootstrapCommand(fx.root));
		expect(existsSync(join(fx.root, ".omp", "gate.json"))).toBe(true);
		expect(runs(fx)).toBe(1);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(outcomes(fx)).toEqual(["pass"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].unverified).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();
	}, 60_000);
});

describe("done gate bootstrap: how the repo is asked within a run", () => {
	test("the repo is asked once per run: the second stop is allowed with the warning and an ungated row, and the next run asks again", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx);
		expect((await s.stop())?.decision).toBe("block");
		expect(await s.stop()).toBeUndefined();
		expect(noticesAbout(s, "still has no gate file")).toEqual([stillUngated(fx.root)]);
		const [asked, allowed] = rows(fx);
		expect(asked.findings).toEqual({ "verify:no-gate-file": 1 });
		expect(asked.ungated).toBeUndefined();
		expect(allowed.findings).toBeUndefined();
		expect(allowed.ungated).toEqual([fx.root]);
		expect(allowed.warnings).toEqual([stillUngated(fx.root)]);
		expect(allowed.unverified).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);

		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(again?.reason).toContain(noGateFile(fx.root));
	}, 30_000);

	test("the refusal about the gate file does not use up the one about the run", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx, { ran: false });
		await ran(s, "bun test");
		const first = await s.stop();
		expect(first?.reason).toContain(noGateFile(fx.root));
		expect(first?.reason).not.toContain("ran nothing");
		await s.resume(first?.reason ?? "");
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const second = await s.stop();
		expect(second?.decision).toBe("block");
		expect(second?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(second?.reason).not.toContain("has no gate file");
		expect(rows(fx).map(row => row.findings)).toEqual([{ "verify:no-gate-file": 1 }, { "verify:nothing-run": 1 }]);
		await s.resume(second?.reason ?? "");
		expect(await s.stop()).toBeUndefined();
		const [, , allowed] = rows(fx);
		expect(allowed.warnings).toEqual([unverified(fx.root, "src/a.ts"), stillUngated(fx.root)]);
		expect(allowed.unverified).toEqual([fx.root]);
		expect(allowed.ungated).toEqual([fx.root]);
	}, 30_000);

	test("the refusal about the run does not use up the one about the gate file", async () => {
		const fx = fixture(undefined);
		process.env.DONE_GATE_TEMP_ROOTS = fx.base;
		const s = await editedSession(fx, { ran: false });
		const first = await s.stop();
		expect(first?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(first?.reason).not.toContain("has no gate file");
		process.env.DONE_GATE_TEMP_ROOTS = "";
		await s.resume(first?.reason ?? "");
		await ran(s, "bun test");
		const second = await s.stop();
		expect(second?.decision).toBe("block");
		expect(second?.reason).toContain(noGateFile(fx.root));
		expect(second?.reason).not.toContain("ran nothing");
		expect(rows(fx).map(row => row.findings)).toEqual([{ "verify:nothing-run": 1 }, { "verify:no-gate-file": 1 }]);
	}, 30_000);

	test("both verify:nothing-run and verify:no-gate-file come in one refusal, the first one first", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx, { ran: false });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		const reason = refused?.reason ?? "";
		expect(reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(reason).toContain(noGateFile(fx.root));
		expect(reason.indexOf("ran nothing")).toBeLessThan(reason.indexOf("has no gate file"));
		expect(rows(fx)).toHaveLength(1);
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1, "verify:no-gate-file": 1 });
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);

	test("running a check that is not the script closes only the first: the second stop is allowed with the ungated warning and an ungated row", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx, { ran: false });
		const refused = await s.stop();
		await s.resume(refused?.reason ?? "");
		await ran(s, "bun test");
		expect(await s.stop()).toBeUndefined();
		const [, allowed] = rows(fx);
		expect(allowed.warnings).toEqual([stillUngated(fx.root)]);
		expect(allowed.ungated).toEqual([fx.root]);
		expect(allowed.unverified).toBeUndefined();
	}, 30_000);

	test("with no run after the refusal either, the second stop carries both warnings and both row fields", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx, { ran: false });
		expect((await s.stop())?.decision).toBe("block");
		expect(await s.stop()).toBeUndefined();
		const [, allowed] = rows(fx);
		expect(allowed.warnings).toEqual([unverified(fx.root, "src/a.ts"), stillUngated(fx.root)]);
		expect(allowed.unverified).toEqual([fx.root]);
		expect(allowed.ungated).toEqual([fx.root]);
	}, 30_000);

	test("the script satisfies both findings: refused for both, the script run, finish again: allowed and closed as fixed with nothing left to warn about", async () => {
		const fx = fixture(undefined);
		withScripts(fx, { test: "true" });
		const s = await editedSession(fx, { ran: false });
		const refused = await s.stop();
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(refused?.reason).toContain(noGateFile(fx.root));
		await s.resume(refused?.reason ?? "");
		await s.bash(bootstrapCommand(fx.root));
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
		const [, allowed] = rows(fx);
		expect(allowed.findings).toBeUndefined();
		expect(allowed.ungated).toBeUndefined();
		expect(allowed.unverified).toBeUndefined();
		expect(allowed.warnings).toBeUndefined();
	}, 60_000);

	test("/gate-ok lets the refusal through as for any other finding, naming it, and logs it as user-waived", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx);
		await s.command("gate-ok", "the user knows");
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.some(notice => notice.includes("/gate-ok let this stop through (the user knows)") && notice.includes(`${fx.root}: verify:no-gate-file`))).toBe(true);
		expect(outcomes(fx)).toEqual(["user-waived"]);
		expect(rows(fx)[0].ungated).toBeUndefined();
	}, 30_000);

	test("every repo is judged for itself: two repos without a gate file come in one refusal, and each is let through once", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined);
		const s = session(fx, { cwd: fx.base });
		await s.prompt();
		await writeSource(s, join(fx.root, "src/a.ts"), "export const a = 2;\n");
		await writeSource(s, join(other, "src/a.ts"), "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fx.root));
		expect(refused?.reason).toContain(noGateFile(other));
		expect(rows(fx)[0].findings).toEqual({ "verify:no-gate-file": 2 });
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "blocked", [other]: "blocked" });
		expect(await s.stop()).toBeUndefined();
		const [, allowed] = rows(fx);
		expect([...(allowed.ungated ?? [])].sort()).toEqual([fx.root, other].sort());
		expect(noticesAbout(s, "still has no gate file").sort()).toEqual([stillUngated(fx.root), stillUngated(other)].sort());
	}, 30_000);
});

describe("done gate bootstrap: when the question is not asked", () => {
	test("a repo whose state entry is nothing-passed with unchanged manifests is not asked; once its manifests change it is", async () => {
		const fx = fixture(undefined);
		expect((await bootstrap({ repo: fx.root })).result).toBe("nothing-passed");
		expect(entryOf(fx)).toMatchObject({ result: "nothing-passed" });
		const s = await editedSession(fx);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();

		put(fx.root, { "package.json": JSON.stringify({ name: "fixture", scripts: { test: "true" } }), "bun.lock": "" });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fx.root));
	}, 30_000);

	test("a repo with a gate file is never asked: its own question, the run, is the only one left", async () => {
		const fx = fixture({ checks: [{ name: "docs", command: "true", paths: ["docs/**"] }] });
		expect(await needsBootstrap(fx.root)).toBe(false);
		const s = await editedSession(fx, { ran: false });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(refused?.reason).not.toContain("has no gate file");
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("a source file written back to its text at the base of the run is no change: not asked", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await s.editFile("src/a.ts", "export const a = 1;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
	}, 30_000);

	test("a repo whose HEAD names no commit is not asked; once it has one it is", async () => {
		const fx = fixture(undefined);
		const fresh = join(fx.base, "fresh");
		mkdirSync(fresh);
		git(fresh, "init", "-q", "-b", "main");
		put(fresh, { "src/a.ts": "export const a = 1;\n" });
		const s = session(fx, { cwd: fresh });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();

		git(fresh, "add", "-A");
		git(fresh, "commit", "-qm", "init");
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fresh));
	}, 30_000);

	test("a second worktree of a bootstrapped repo is asked and calibrates itself: its own entry, its own gate file, and the first checkout's entry untouched", async () => {
		const fx = fixture(undefined);
		withScripts(fx, { test: "true" });
		expect((await bootstrap({ repo: fx.root })).result).toBe("created");
		const first = entryOf(fx);
		const second = join(fx.base, "second");
		git(fx.root, "worktree", "add", "-q", "-b", "second", second);
		expect(await needsBootstrap(second)).toBe(true);
		const s = session(fx, { cwd: second, ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.reason).toContain(noGateFile(second));
		await s.resume(refused?.reason ?? "");
		await s.bash(bootstrapCommand(second));
		expect(existsSync(join(second, ".omp", "gate.json"))).toBe(true);
		expect(entries(fx)[realpathSync(second)]).toMatchObject({ result: "created", included: ["test"] });
		expect(entries(fx)[realpathSync(second)]?.gateSha256).toBeString();
		expect(entryOf(fx)).toEqual(first);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).map(row => row.outcome[second])).toEqual(["blocked", "fixed"]);
		expect(rows(fx)[1].findings).toBeUndefined();
		expect(rows(fx)[1].ungated).toBeUndefined();
	}, 60_000);

	test("DONE_GATE_TEMP_ROOTS replaces the list at the stop: a list that does not hold the repo asks, one that holds it does not", async () => {
		const fx = fixture(undefined);
		process.env.DONE_GATE_TEMP_ROOTS = join(fx.base, "elsewhere");
		const s = await editedSession(fx);
		const refused = await s.stop();
		expect(refused?.reason).toContain(noGateFile(fx.root));

		process.env.DONE_GATE_TEMP_ROOTS = `${join(fx.base, "elsewhere")}:${fx.base}`;
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[1].findings).toBeUndefined();
	}, 30_000);

	test("a repo whose .omp/gate.json is only on another branch is still asked", async () => {
		const fx = fixture(undefined);
		git(fx.root, "checkout", "-q", "-b", "gated");
		put(fx.root, { ".omp/gate.json": HAND_GATE });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "gate");
		git(fx.root, "checkout", "-q", "main");
		expect(existsSync(join(fx.root, ".omp", "gate.json"))).toBe(false);
		expect(await needsBootstrap(fx.root)).toBe(true);
		const s = await editedSession(fx);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fx.root));
	}, 30_000);

	test("a gate file that existed at the base of the run and was not changed is not refused", async () => {
		const fx = fixture(JSON.parse(HAND_GATE));
		const s = await editedSession(fx);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["pass"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();
	}, 30_000);

	test("an environment-missing script run records nothing: the repo is asked again on the next run", async () => {
		const fx = fixture(undefined);
		withScripts(fx, { test: "definitely-not-a-command-xyz" });
		const s = await editedSession(fx);
		const output = await s.bash(bootstrapCommand(fx.root));
		expect(output).toContain("environment-missing");
		expect(existsSync(stateFile(fx))).toBe(false);
		expect(existsSync(join(fx.root, ".omp"))).toBe(false);
		expect(await needsBootstrap(fx.root)).toBe(true);
		const first = await s.stop();
		expect(first?.decision).toBe("block");
		expect(first?.reason).toContain(noGateFile(fx.root));
		await s.resume(first?.reason ?? "");
		expect(await s.stop()).toBeUndefined();

		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(again?.reason).toContain(noGateFile(fx.root));
	}, 60_000);

	test("the refusal shell-quotes a repo path with a space", async () => {
		const fx = fixture(undefined);
		const spaced = repoAt(join(fx.base, "my repo"), undefined, { "src/a.ts": "export const a = 1;\n" });
		const s = session(fx, { cwd: spaced });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(`\`bun ${BOOTSTRAP} '${spaced}'\``);
		expect(refused?.reason).not.toContain(`bun ${BOOTSTRAP} ${spaced}`);
	}, 30_000);

	test("a gate file written by hand and left untracked is refused once per run, in every run that changes source: the second stop of a run is allowed with the warning and an ungated row, the next run is refused again", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx);
		await s.editFile(".omp/gate.json", HAND_GATE);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(foreignGate(fx.root));
		expect(rows(fx)[0].findings).toEqual({ "verify:gate-not-from-script": 1 });
		await s.resume(refused?.reason ?? "");
		expect(await s.stop()).toBeUndefined();
		const [, allowed] = rows(fx);
		expect(allowed.findings).toBeUndefined();
		expect(allowed.warnings).toEqual([handWritten(fx.root)]);
		expect(allowed.ungated).toEqual([fx.root]);
		expect(noticesAbout(s, "neither committed at HEAD")).toEqual([handWritten(fx.root)]);

		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(again?.reason).toContain(foreignGate(fx.root));
		expect(rows(fx)[2].findings).toEqual({ "verify:gate-not-from-script": 1 });
	}, 30_000);

	test("an untracked gate file from before the run is left alone in a run that changes nothing and refused in one that changes source", async () => {
		const fx = fixture(undefined);
		put(fx.root, { ".omp/gate.json": HAND_GATE });
		const quiet = session(fx);
		await quiet.prompt();
		expect(await quiet.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].warnings).toBeUndefined();

		const s = await editedSession(fx);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(foreignGate(fx.root));
	}, 30_000);

	test("a gate file the script wrote and the session then edited in the same run is refused", async () => {
		const fx = fixture(undefined);
		withScripts(fx, { test: "true" });
		const s = await editedSession(fx, { ran: false });
		await s.bash(bootstrapCommand(fx.root));
		const written = readFileSync(join(fx.root, ".omp", "gate.json"), "utf8");
		await s.editFile(".omp/gate.json", written.replace('"test"', '"edited"'));
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(foreignGate(fx.root));
		expect(rows(fx)[0].findings).toEqual({ "verify:gate-not-from-script": 1 });
	}, 60_000);

	test("a gate file tracked at HEAD is accepted whoever wrote it", async () => {
		const fx = fixture(undefined);
		put(fx.root, { ".omp/gate.json": HAND_GATE });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "gate");
		const s = await editedSession(fx);
		await s.editFile(".omp/gate.json", HAND_GATE);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
	}, 30_000);
});

describe("done gate bootstrap: /gate-decline", () => {
	test("from a subdirectory it declines the repo root, whose manifests are the ones recorded, and says so", async () => {
		const fx = fixture(undefined);
		withScripts(fx, { test: "true" });
		const s = session(fx, { cwd: join(fx.root, "src") });
		await s.command("gate-decline");
		expect(noticesAbout(s, "declined")).toHaveLength(1);
		expect(noticesAbout(s, "declined")[0]).toContain(fx.root);
		expect(Object.keys(entries(fx))).toEqual([realpathSync(join(fx.root, ".git"))]);
		const viaCommand = declineOf(fx);
		expect(viaCommand).toMatchObject({ result: "declined", included: [], excluded: [] });
		await declineBootstrap(fx.root);
		expect(viaCommand?.manifests).toBe(declineOf(fx)?.manifests);
		expect(await needsBootstrap(fx.root)).toBe(false);
		expect(existsSync(join(fx.root, ".omp"))).toBe(false);
	}, 30_000);

	test("it declines every checkout of the repo", async () => {
		const fx = fixture(undefined);
		const second = join(fx.base, "second");
		git(fx.root, "worktree", "add", "-q", "-b", "second", second);
		const s = session(fx);
		await s.command("gate-decline");
		expect(await needsBootstrap(second)).toBe(false);
		const other = session(fx, { cwd: second });
		await other.prompt();
		await other.editFile("src/a.ts", "export const a = 2;\n");
		expect(await other.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("outside a git repo it says so and records nothing", async () => {
		const fx = fixture(undefined);
		const outside = join(fx.base, "outside");
		mkdirSync(outside);
		const s = session(fx, { cwd: outside });
		await s.command("gate-decline");
		expect(s.notices).toHaveLength(1);
		expect(s.notices[0]).toContain(outside);
		expect(s.notices[0]).toContain("not inside a git repo");
		expect(s.notices[0]).toContain("nothing was recorded");
		expect(existsSync(stateFile(fx))).toBe(false);
		expect(await needsBootstrap(fx.root)).toBe(true);
	}, 30_000);

	test("a decline that cannot be recorded is reported and leaves the question open", async () => {
		const fx = fixture(undefined);
		mkdirSync(join(fx.base, "state"), { recursive: true });
		symlinkSync("bootstrap.json", stateFile(fx));
		const s = session(fx);
		await s.command("gate-decline");
		expect(s.notices).toHaveLength(1);
		expect(s.notices[0]).toContain(`the decline for ${fx.root} could not be recorded`);
		expect(s.notices[0]).toContain("is not a regular file");
	}, 30_000);

	test("/gate-decline undo removes the decline: the repo is asked again, and a second undo says nothing was declined", async () => {
		const fx = fixture(undefined);
		const s = await editedSession(fx);
		await s.command("gate-decline");
		expect(declineOf(fx)).toMatchObject({ result: "declined" });
		expect(await needsBootstrap(fx.root)).toBe(false);
		await s.command("gate-decline", "undo");
		expect(noticesAbout(s, "is removed")).toHaveLength(1);
		expect(noticesAbout(s, "is removed")[0]).toContain(fx.root);
		expect(declineOf(fx)).toBeUndefined();
		expect(await needsBootstrap(fx.root)).toBe(true);
		await s.command("gate-decline", "undo");
		expect(noticesAbout(s, "is not declined")).toHaveLength(1);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(noGateFile(fx.root));
	}, 30_000);
});

describe("done gate bootstrap: an error while deciding", () => {
	test("it yields no finding and goes to the result's errors: the stop is allowed and says the gate was not enforced", async () => {
		const fx = fixture(undefined);
		mkdirSync(join(fx.base, "state"), { recursive: true });
		symlinkSync("bootstrap.json", stateFile(fx));
		const s = await editedSession(fx);
		expect(await s.stop()).toBeUndefined();
		expect(noticesAbout(s, "not enforced")).toHaveLength(1);
		expect(noticesAbout(s, "not enforced")[0]).toContain("is not a regular file");
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].error).toContain("is not a regular file");
		expect(outcomes(fx)).toEqual(["error"]);
	}, 30_000);

	test("the finding about the run is not lost with it", async () => {
		const fx = fixture(undefined);
		mkdirSync(join(fx.base, "state"), { recursive: true });
		symlinkSync("bootstrap.json", stateFile(fx));
		const s = await editedSession(fx, { ran: false });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(refused?.reason).not.toContain("has no gate file");
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
		expect(rows(fx)[0].error).toContain("is not a regular file");
	}, 30_000);

	test("a FIFO in place of the state file does not hang the stop: allowed with the error, well inside the deadline", async () => {
		const fx = fixture(undefined);
		mkdirSync(join(fx.base, "state"), { recursive: true });
		execFileSync("mkfifo", [stateFile(fx)]);
		const s = await editedSession(fx);
		const started = Date.now();
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(noticesAbout(s, "not enforced")).toHaveLength(1);
		expect(noticesAbout(s, "not enforced")[0]).toContain("is not a regular file");
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].ungated).toBeUndefined();
		expect(rows(fx)[0].error).toContain("is not a regular file");
		expect(outcomes(fx)).toEqual(["error"]);
	}, 30_000);
});

describe("done gate bootstrap: which repos are eligible", () => {
	test("with DONE_GATE_TEMP_ROOTS unset, the system temp directory and the usual temporary roots are temporary", () => {
		delete process.env.DONE_GATE_TEMP_ROOTS;
		for (const repo of [join(tmpdir(), "x", "repo"), "/tmp", "/tmp/x", "/private/tmp/x/y", "/var/folders/ab/cd/T/repo", "/private/var/folders/ab/cd/T/repo"]) {
			expect(eligibleForBootstrap(repo, HEAD, "/home/u")).toBe(false);
		}
		for (const repo of ["/home/u/code/repo", "/tmpfoo/repo", "/var/foldersx/repo", "/work/tmp/repo"]) {
			expect(eligibleForBootstrap(repo, HEAD, "/home/u")).toBe(true);
		}
	});

	test("a colon-separated DONE_GATE_TEMP_ROOTS replaces the list; an empty value means no root is temporary", () => {
		process.env.DONE_GATE_TEMP_ROOTS = "/scratch:/work/tmp";
		expect(eligibleForBootstrap("/scratch/repo", HEAD, "/home/u")).toBe(false);
		expect(eligibleForBootstrap("/work/tmp/a/b", HEAD, "/home/u")).toBe(false);
		expect(eligibleForBootstrap("/work/tmp", HEAD, "/home/u")).toBe(false);
		expect(eligibleForBootstrap("/tmp/x", HEAD, "/home/u")).toBe(true);
		expect(eligibleForBootstrap(join(tmpdir(), "x", "repo"), HEAD, "/home/u")).toBe(true);
		expect(eligibleForBootstrap("/scratchy/repo", HEAD, "/home/u")).toBe(true);
		process.env.DONE_GATE_TEMP_ROOTS = "";
		expect(eligibleForBootstrap("/tmp/x", HEAD, "/home/u")).toBe(true);
		process.env.DONE_GATE_TEMP_ROOTS = ":/scratch:";
		expect(eligibleForBootstrap("/tmp/x", HEAD, "/home/u")).toBe(true);
		expect(eligibleForBootstrap("/scratch/x", HEAD, "/home/u")).toBe(false);
	});

	test("a root that is a symlink is compared by its real path too", () => {
		const fx = fixture(undefined);
		const link = join(fx.base, "link");
		symlinkSync(fx.root, link);
		process.env.DONE_GATE_TEMP_ROOTS = link;
		expect(eligibleForBootstrap(fx.root, HEAD, "/home/u")).toBe(false);
		expect(eligibleForBootstrap(join(fx.root, "src"), HEAD, "/home/u")).toBe(false);
		expect(eligibleForBootstrap(fx.base, HEAD, "/home/u")).toBe(true);
	});

	test("the home directory itself is not eligible, also through a symlink, but a repo inside it is", () => {
		const fx = fixture(undefined);
		const link = join(fx.base, "home-link");
		symlinkSync(fx.base, link);
		expect(eligibleForBootstrap(fx.base, HEAD, fx.base)).toBe(false);
		expect(eligibleForBootstrap(fx.base, HEAD, link)).toBe(false);
		expect(eligibleForBootstrap(fx.root, HEAD, fx.base)).toBe(true);
		expect(eligibleForBootstrap(fx.root, HEAD, link)).toBe(true);
	});

	test("a HEAD that names no commit is not eligible", () => {
		expect(eligibleForBootstrap("/home/u/code/repo", "none", "/home/u")).toBe(false);
		expect(eligibleForBootstrap("/home/u/code/repo", HEAD, "/home/u")).toBe(true);
	});
});

describe("done gate bootstrap: gate-stats", () => {
	const line = (at: string, id: string, outcome: Record<string, string>, extra: Record<string, unknown> = {}): string =>
		JSON.stringify({ at: `2026-11-17T${at}:00.000Z`, session: id, cwd: "/w", repos: Object.keys(outcome), changed: 1, skills: [], outcome, ...extra });
	const rowsOf = (...lines: string[]): Row[] => lines.flatMap(text => parseRow(text) ?? []);

	test("parseRow keeps the repos of ungated and nothing else", () => {
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }, { ungated: ["/r", 3, "/q"] }))?.ungated).toEqual(["/r", "/q"]);
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }, { ungated: "/r" }))?.ungated).toBeUndefined();
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }, { ungated: [] }))?.ungated).toBeUndefined();
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }))?.ungated).toBeUndefined();
	});

	test("summarize counts each run with an ungated row once; render prints the count right after the unverified line", () => {
		const summary = summarize(
			rowsOf(
				line("01:00", "s1", { "/r": "blocked" }, { findings: { "verify:no-gate-file": 1 } }),
				line("01:05", "s1", { "/r": "fixed" }, { ungated: ["/r"] }),
				line("02:00", "s2", { "/r": "pass" }),
				line("03:00", "s3", { "/r": "blocked" }),
				line("03:05", "s3", { "/r": "blocked" }, { ungated: ["/r"] }),
				line("03:10", "s3", { "/r": "fixed" }, { ungated: ["/r"], unverified: ["/r"] }),
				line("04:00", "s4", { "/r": "no-gate" }, { unverified: ["/r"] }),
				line("05:00", "s5", { "/r": "blocked" }, { findings: { "verify:no-gate-file": 1 } }),
			),
		);
		expect(summary.runs).toBe(5);
		expect(summary.ungated).toBe(2);
		expect(summary.unverified).toBe(2);
		expect(summary.refusals).toEqual({ "verify:no-gate-file": 2 });
		expect(render(summary, 7)).toContain(
			"  unverified (finished with source changed and nothing run after the last edit): 2\n  ungated (finished with source changed in a repo with no gate file, after being asked for one): 2\n",
		);
		expect(render(summarize([]), 7)).toContain("ungated (finished with source changed in a repo with no gate file, after being asked for one): 0");
	});
});

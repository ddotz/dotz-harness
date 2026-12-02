import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isSourceFile } from "../gate/session.ts";
import { parseRow, render, summarize } from "../gate-stats";
import type { Row } from "../gate-stats";
import { NOTHING_FOUND, appears, dies, fixture, git, outcomes, pidFile, pidOf, put, registerWith, rows, session, shimGit, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const nothingRun = (root: string, count: number, file: string): string =>
	`You changed ${count} source file(s) in ${root} and ran nothing after the last edit (${file}). Run the check that exercises the change (the repo's tests or typecheck, or the changed program itself) and read its output before you finish. If nothing here can run it, say in your reply what blocks it.`;
const unverified = (root: string, file: string): string => `done-gate: ${root} finished without anything being run after the last edit of ${file}.`;
const warnings = (s: Session): string[] => s.notices.filter(notice => notice.includes("finished without anything being run"));

const EXTENSIONS = ["ts", "tsx", "py", "go", "rs", "sh", "vue"];

async function ran(s: Session, command: string, isError = false): Promise<void> {
	await s.call("bash", { command });
	await s.result("bash", { command }, { isError });
}

async function writeSource(s: Session, path: string, content: string): Promise<void> {
	const input = { path, content };
	await s.call("write", input);
	writeFileSync(path, content);
	await s.result("write", input);
}

async function viaHandlers(s: Session, id: string, tool: string, input: Record<string, unknown>): Promise<void> {
	const { tool_call, tool_result } = s.registered.handlers;
	await tool_call?.({ toolName: tool, toolCallId: id, input }, s.ctx);
	await tool_result?.({ toolName: tool, toolCallId: id }, s.ctx);
}

async function removeSource(s: Session, path: string): Promise<void> {
	const input = { path };
	await s.call("edit", input);
	rmSync(path);
	await s.result("edit", input);
}

function patchFile(fx: Fixture, files: Record<string, string>): string {
	put(fx.root, files);
	const patch = join(fx.base, "change.patch");
	writeFileSync(patch, git(fx.root, "diff"));
	git(fx.root, "checkout", "--", ".");
	return patch;
}

function otherBranch(fx: Fixture): void {
	git(fx.root, "checkout", "-q", "-b", "other");
	put(fx.root, { "src/a.ts": "export const a = 5;\n", "src/b.ts": "export const b = 1;\n" });
	git(fx.root, "add", "-A");
	git(fx.root, "commit", "-qm", "other work");
	git(fx.root, "checkout", "-q", "main");
}

describe("done gate floor: a changed source file with nothing run after the last edit", () => {
	test("(a) a source file edited and nothing run is refused with the contract text and logged as a verify:nothing-run finding", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(outcomes(fx)).toEqual(["blocked"]);
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
		expect(rows(fx)[0].unverified).toBeUndefined();
	}, 30_000);

	test("(b) something run after the refusal allows the stop, and the refusal is closed as fixed", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		await s.resume(refused?.reason ?? "");
		await ran(s, "bun test");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
		expect(rows(fx)[1].unverified).toBeUndefined();
		expect(warnings(s)).toEqual([]);
	}, 30_000);

	test("(b) a run that failed is still a run: the floor asks that something was executed, not that it passed", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test", true);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)).toHaveLength(1);
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("(c) after a refusal, git status is no run: the next stop is allowed with the warning and an unverified row, and the repo is not asked twice", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		await s.resume(refused?.reason ?? "");
		await ran(s, "git status");
		expect(await s.stop()).toBeUndefined();
		expect(warnings(s)).toEqual([unverified(fx.root, "src/a.ts")]);
		const [first, second] = rows(fx);
		expect(second.unverified).toEqual([fx.root]);
		expect(second.warnings).toEqual([unverified(fx.root, "src/a.ts")]);
		expect(second.findings).toBeUndefined();
		expect(first.unverified).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
	}, 30_000);

	test("(c) an edit after the refusal does not reopen the question within the run: the warning names the last edit", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.decision).toBe("block");
		await s.editFile("src/b.ts", "export const b = 1;\n");
		expect(await s.stop()).toBeUndefined();
		expect(warnings(s)).toEqual([unverified(fx.root, "src/b.ts")]);
		expect(rows(fx).map(row => row.unverified)).toEqual([undefined, [fx.root]]);
	}, 30_000);

	test("(d) a change to README.md only is not refused", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "README.md": "# r\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("README.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].unverified).toBeUndefined();
		expect(outcomes(fx)).toEqual(["no-gate"]);
	}, 30_000);

	test("(e) an edit after the last run reopens the question: edit, bun test, edit again is refused naming the last edit", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("(e) an edit of a file that is not source after the last run does not reopen it", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		await s.editFile("docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("(e) an edit that failed changed nothing and does not reopen it", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		const input = { path: join(fx.root, "src/a.ts") };
		await s.call("edit", input);
		await s.result("edit", input, { isError: true });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("(e) the write tool is an edit too: write, bun test, write again is refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		const path = join(fx.root, "src/a.ts");
		await writeSource(s, path, "export const a = 2;\n");
		await ran(s, "bun test");
		await writeSource(s, path, "export const a = 3;\n");
		expect((await s.stop())?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("(f) a repo whose gate file has a check for the edited file is not asked: its check is the run", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "true", paths: ["src/**"] }] });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["pass"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].unverified).toBeUndefined();
	}, 30_000);

	test("(f) a gate file whose checks do not cover the edited file leaves the question open", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "true", paths: ["docs/**"] }] });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("(h) a new run starts with nothing remembered: not the repos asked, not the writes, not the runs", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.decision).toBe("block");
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const asked = await s.stop();
		expect(asked?.decision).toBe("block");
		expect(asked?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("(h) a run that ran something does not excuse the next run's edit", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("tool calls of one batch are announced before they run: a run announced after the edit follows it, one announced before does not", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		const input = { path: join(fx.root, "src/a.ts") };
		await s.prompt();
		await s.call("edit", input);
		await s.call("bash", { command: "bun test" });
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		await s.result("edit", input);
		await s.result("bash", { command: "bun test" });
		expect(await s.stop()).toBeUndefined();

		await s.prompt();
		await s.call("bash", { command: "bun test" });
		await s.call("edit", input);
		put(fx.root, { "src/a.ts": "export const a = 3;\n" });
		await s.result("bash", { command: "bun test" });
		await s.result("edit", input);
		expect((await s.stop())?.decision).toBe("block");
	}, 30_000);

	test("a result that does not carry the input is judged by the input of its call: bun test counts, git status does not", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await viaHandlers(s, "later-1", "bash", { command: "git status" });
		expect((await s.stop())?.decision).toBe("block");
		await viaHandlers(s, "later-2", "bash", { command: "bun test" });
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
	}, 30_000);

	test("a run in another directory counts: the floor looks for a run anywhere", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await s.call("bash", { command: "bun test", cwd: other });
		await s.result("bash", { command: "bun test" });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("every repo is judged for itself: two repos changed, nothing run, one refusal names both with their own counts", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" });
		const s = session(fx, { cwd: fx.base, ran: false });
		await s.prompt();
		await writeSource(s, join(fx.root, "src/a.ts"), "export const a = 2;\n");
		await writeSource(s, join(other, "src/a.ts"), "export const a = 2;\n");
		await writeSource(s, join(other, "src/b.ts"), "export const b = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(refused?.reason).toContain(nothingRun(other, 2, "src/b.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 2 });
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "blocked", [other]: "blocked" });
	}, 30_000);

	test("/gate-ok lets the stop through as for any other finding, naming it, and logs it as user-waived", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await s.command("gate-ok", "checked by hand");
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.some(notice => notice.includes("/gate-ok let this stop through (checked by hand)") && notice.includes(`${fx.root}: verify:nothing-run`))).toBe(true);
		expect(outcomes(fx)).toEqual(["user-waived"]);
		expect(rows(fx)[0].unverified).toBeUndefined();
	}, 30_000);

	test("a session whose stop runs a check first, as the other gate tests do by default, is never asked", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);
});

describe("done gate floor: only what the session wrote counts, and only when it differs from the base text", () => {
	test("an edit followed by an edit back to the base text changed nothing: not refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await s.editFile("src/a.ts", "export const a = 1;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].unverified).toBeUndefined();
	}, 30_000);

	test("an edit that failed wrote nothing: not refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		const input = { path: join(fx.root, "src/a.ts") };
		await s.call("edit", input);
		await s.result("edit", input, { isError: true });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a write of the content the file already has: not refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await writeSource(s, join(fx.root, "src/a.ts"), "export const a = 1;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a rewrite that differs from the base text only in its line endings or a leading BOM is not a change", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await writeSource(s, join(fx.root, "src/a.ts"), "\uFEFFexport const a = 1;\r\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a run that only does git checkout of another branch is not refused", async () => {
		const fx = fixture(undefined);
		otherBranch(fx);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash("git checkout -q other");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].unverified).toBeUndefined();
	}, 30_000);

	test("the user's own uncommitted change, present from the start, which the agent only commits: not refused", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash("git add -A && git commit -qm 'wip: my change'");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("an edit that puts back the user's own uncommitted text changed nothing; one that goes elsewhere did", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 3;\n");
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 4;\n");
		expect((await s.stop())?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("a source file the session deleted differs from its base text: refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await removeSource(s, join(fx.root, "src/a.ts"));
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("a source file the session created and deleted again is absent before and after: not refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await writeSource(s, join(fx.root, "src/new.ts"), "export const n = 1;\n");
		await removeSource(s, join(fx.root, "src/new.ts"));
		await s.editFile("docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("bun test, then git apply of a patch touching src: refused, naming the patched file", async () => {
		const fx = fixture(undefined);
		const patch = patchFile(fx, { "src/a.ts": "export const a = 99;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await ran(s, "bun test");
		await s.bash(`git apply ${patch}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("git apply of a patch, then bun test: not refused", async () => {
		const fx = fixture(undefined);
		const patch = patchFile(fx, { "src/a.ts": "export const a = 99;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git apply ${patch}`);
		await ran(s, "bun test");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a patch call that brought nothing in does not reopen the writes the run already checked", async () => {
		const fx = fixture(undefined);
		const patch = patchFile(fx, { "src/a.ts": "export const a = 99;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		await ran(s, `git apply --check ${patch}`);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("an edit of src/b.ts, bun test, then a patch for src/a.ts: the patch call is the last write of the file no edit tool wrote", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n", "docs/b.md": "# b\n" });
		const patch = patchFile(fx, { "src/a.ts": "export const a = 99;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/b.ts", "export const b = 2;\n");
		await ran(s, "bun test");
		await s.bash(`git apply ${patch}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 2, "src/a.ts"));
	}, 30_000);

	test("a task call, then a source file changed on disk during the run: refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		const input = { tasks: [{ task: "fix a" }] };
		await s.call("task", input);
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		await s.result("task", input);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("a task call after which something ran, or that changed nothing on disk: not refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		const input = { tasks: [{ task: "fix a" }] };
		await s.prompt();
		await s.call("task", input);
		await s.result("task", input);
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.call("task", input);
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		await s.result("task", input);
		await ran(s, "bun test");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).map(row => row.findings)).toEqual([undefined, undefined]);
	}, 30_000);

	test("a gate file whose check covers docs/** only, with docs/b.md and src/a.ts edited: refused for src/a.ts alone", async () => {
		const fx = fixture({ checks: [{ name: "docs", command: "true", paths: ["docs/**"] }] });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("docs/b.md", "# changed\n");
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("the count and the file named are those of the uncovered files: a covered file written last is left out", async () => {
		const fx = fixture({ checks: [{ name: "api", command: "true", paths: ["src/api/**"] }] });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/b.ts", "export const b = 1;\n");
		await s.editFile("src/c.ts", "export const c = 1;\n");
		await s.editFile("src/api/x.ts", "export const x = 1;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 2, "src/c.ts"));
	}, 30_000);

	test("a gate file whose checks together cover every edited file: not refused", async () => {
		const fx = fixture({
			checks: [
				{ name: "api", command: "true", paths: ["src/api/**"] },
				{ name: "lib", command: "true", paths: ["src/lib/**"] },
			],
		});
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/api/x.ts", "export const x = 1;\n");
		await s.editFile("src/lib/y.ts", "export const y = 1;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["pass"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].unverified).toBeUndefined();
	}, 30_000);

	test("an error while computing the floor gives no finding and a stage error", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const path = join(fx.root, "src/a.ts");
		rmSync(path);
		mkdirSync(path);
		writeFileSync(join(path, "inner.txt"), "x\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].error).toContain("EISDIR");
		expect(outcomes(fx)).toEqual(["error"]);
		expect(s.notices.some(notice => notice.includes("not enforced") && notice.includes("EISDIR"))).toBe(true);
	}, 30_000);

	test("the host aborting the stop ends the floor's read of a base text at once and leaves no process behind", async () => {
		const fx = fixture(undefined);
		const spawned = pidFile(fx, "base-read");
		shimGit(fx, `if [ "$1" = "cat-file" ] && [ "$2" = "blob" ]; then echo $$ > "${spawned}"; exec sleep 600; fi`);
		const s = session(fx, { ran: false, register: registerWith({ escape: async () => NOTHING_FOUND }) });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const host = new AbortController();
		const stopping = s.stop(host.signal);
		await appears(spawned);
		const aborted = Date.now();
		host.abort();
		expect(await stopping).toBeUndefined();
		expect(Date.now() - aborted).toBeLessThan(2000);
		expect(await dies(pidOf(spawned))).toBe(true);
		expect(rows(fx)).toEqual([]);
	}, 30_000);
});

describe("done gate floor: what counts as a source file", () => {
	test.each(EXTENSIONS)("a .%s file is source", extension => {
		expect(isSourceFile(`src/dir/name.${extension}`)).toBe(true);
	});

	test.each(["README.md", "package.json", "config.yml", "notes.txt", "Makefile", ".bashrc", "src/a", "dist/a.js.map", "docs/a.ts.md", "lock.toml", "a.constructor", "a.toString", "a.__proto__"])("%s is not source", file => {
		expect(isSourceFile(file)).toBe(false);
	});

	test("a double extension is judged by the last one", () => {
		expect(isSourceFile("src/a.test.ts")).toBe(true);
		expect(isSourceFile("types/a.d.ts")).toBe(true);
	});
});

describe("done gate floor: gate-stats", () => {
	const line = (at: string, id: string, outcome: Record<string, string>, extra: Record<string, unknown> = {}): string =>
		JSON.stringify({ at: `2026-11-16T${at}:00.000Z`, session: id, cwd: "/w", repos: Object.keys(outcome), changed: 1, skills: [], outcome, ...extra });
	const rowsOf = (...lines: string[]): Row[] => lines.flatMap(text => parseRow(text) ?? []);

	test("parseRow keeps the repos of unverified and nothing else", () => {
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }, { unverified: ["/r", 3, "/q"] }))?.unverified).toEqual(["/r", "/q"]);
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }, { unverified: "/r" }))?.unverified).toBeUndefined();
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }, { unverified: [] }))?.unverified).toBeUndefined();
		expect(parseRow(line("01:00", "s1", { "/r": "fixed" }))?.unverified).toBeUndefined();
	});

	test("summarize counts each run with an unverified row once; render prints the count right after the unsatisfied line", () => {
		const summary = summarize(
			rowsOf(
				line("01:00", "s1", { "/r": "blocked" }, { findings: { "verify:nothing-run": 1 } }),
				line("01:05", "s1", { "/r": "fixed" }, { unverified: ["/r"] }),
				line("02:00", "s2", { "/r": "pass" }),
				line("03:00", "s3", { "/r": "blocked" }),
				line("03:05", "s3", { "/r": "blocked" }, { unverified: ["/r"] }),
				line("03:10", "s3", { "/r": "fixed" }, { unverified: ["/r"] }),
				line("04:00", "s4", { "/r": "no-gate" }, { unverified: ["/r"] }),
				line("05:00", "s5", { "/r": "blocked" }, { findings: { "verify:nothing-run": 1 } }),
			),
		);
		expect(summary.runs).toBe(5);
		expect(summary.unverified).toBe(3);
		expect(summary.refusals).toEqual({ "verify:nothing-run": 2 });
		const text = render(summary, 7);
		expect(text).toContain("  unsatisfied (the gate gave up and let the session finish): 0\n  unverified (finished with source changed and nothing run after the last edit): 3\n");
		expect(render(summarize([]), 7)).toContain("unverified (finished with source changed and nothing run after the last edit): 0");
	});
});

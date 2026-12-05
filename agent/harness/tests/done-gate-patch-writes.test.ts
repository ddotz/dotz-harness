import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { movesBase, movesHistory } from "../gate/tool-paths.ts";
import { fixture, git, put, rows, session, shimGit, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true, strictForms: true });

const BANNED = "// workaround for the broken parser\nexport function c(x: any) { return x * 2; }\nexport function d() { try { c(1); } catch {} }\n";
const BANNED_FINDINGS = ["escape:comment", "defaults:type-escape", "defaults:swallowed-error"];
const TWO_SOURCES = { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n", "docs/b.md": "# b\n" };

const nothingRun = (root: string, count: number, file: string): string => `You changed ${count} source file(s) in ${root} and ran nothing after the last edit (${file}).`;
const statusOf = (fx: Fixture): string => git(fx.root, "status", "--porcelain");
const failingStatus = (marker: string): string => `if [ -f "${marker}" ]; then for a in "$@"; do if [ "$a" = status ]; then echo boom >&2; exit 1; fi; done; fi`;
const hangingStatus = (marker: string): string => `if [ -f "${marker}" ]; then for a in "$@"; do if [ "$a" = status ]; then exec sleep 5; fi; done; fi`;

function creating(file: string, content: string): string {
	const lines = content.replace(/\n$/, "").split("\n");
	return `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join("")}`;
}

function replacing(file: string, from: string, to: string): string {
	return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
}

function deleting(file: string, content: string): string {
	return `diff --git a/${file} b/${file}\ndeleted file mode 100644\n--- a/${file}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${content}\n`;
}

function patchOf(fx: Fixture, name: string, text: string): string {
	const path = join(fx.base, name);
	writeFileSync(path, text);
	return path;
}

function mboxOf(fx: Fixture, files: Record<string, string>): string {
	git(fx.root, "checkout", "-q", "-b", "work");
	put(fx.root, files);
	git(fx.root, "add", "-A");
	git(fx.root, "commit", "-qm", "worker");
	const mbox = join(fx.base, "w.mbox");
	writeFileSync(mbox, git(fx.root, "format-patch", "-1", "--stdout"));
	git(fx.root, "checkout", "-q", "main");
	return mbox;
}

async function ran(s: Session, command: string): Promise<void> {
	await s.call("bash", { command });
	await s.result("bash", { command });
}

async function delegate(s: Session, change?: () => void): Promise<void> {
	const input = { tasks: [{ task: "review the diff" }] };
	await s.call("task", input);
	change?.();
	await s.result("task", input);
}

async function writeSource(s: Session, path: string, content: string): Promise<void> {
	const input = { path, content };
	await s.call("write", input);
	writeFileSync(path, content);
	await s.result("write", input);
}

describe("done gate patch writes: a call that changes no source file writes none", () => {
	test("F1a: apply a worker's patch, run the tests, spawn a reviewer: allowed", async () => {
		const fx = fixture(undefined);
		const patch = patchOf(fx, "w.patch", creating("src/c.ts", "export function c(x: number) { return x * 2; }\n"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git apply ${patch}`);
		await ran(s, "bun test");
		await delegate(s);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	const APPLIES_NOTHING: [string, string, (patch: string) => string][] = [
		["git apply --check of the next patch", creating("src/d.ts", "export const d = 1;\n"), patch => `git apply --check ${patch}`],
		["a git apply that fails", replacing("src/none.ts", "x", "y"), patch => `git apply ${patch}`],
	];
	for (const [name, text, command] of APPLIES_NOTHING) {
		test(`F1b: apply, run the tests, then ${name}: allowed`, async () => {
			const fx = fixture(undefined);
			const first = patchOf(fx, "first.patch", creating("src/c.ts", "export const c = 1;\n"));
			const next = patchOf(fx, "next.patch", text);
			const s = session(fx, { ran: false });
			await s.prompt();
			await s.bash(`git apply ${first}`);
			await ran(s, "bun test");
			const before = statusOf(fx);
			await s.bash(command(next));
			expect(statusOf(fx)).toBe(before);
			expect(await s.stop()).toBeUndefined();
			expect(rows(fx)[0].findings).toBeUndefined();
		}, 30_000);
	}

	test("F1d: the user edits a source file, then the session spawns a read-only task: allowed, the file is the user's", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		await delegate(s);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("F1d: the user edits a source file, then the session runs git apply --check: allowed, the file is the user's", async () => {
		const fx = fixture(undefined);
		const patch = patchOf(fx, "later.patch", replacing("docs/b.md", "# b", "# bb"));
		const s = session(fx, { ran: false });
		await s.prompt();
		put(fx.root, { "src/a.ts": "export const a = 2;\n" });
		await s.bash(`git apply --check ${patch}`);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a patch that changes no source file writes none: it does not reopen what the run already checked", async () => {
		const fx = fixture(undefined);
		const docs = patchOf(fx, "docs.patch", replacing("docs/b.md", "# b", "# bb"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		await s.bash(`git apply ${docs}`);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a call that commits the user's source edit without changing it does not write it", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "src/u.ts": "export const u = 1;\n", "docs/b.md": "# b\n" });
		const docs = patchOf(fx, "docs.patch", replacing("docs/b.md", "# b", "# bb"));
		put(fx.root, { "src/u.ts": "export const u = 2;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await ran(s, "bun test");
		put(fx.root, { "src/u.ts": "export const u = 3;\n" });
		await s.bash(`git apply ${docs} && git add -A && git commit -qm docs`);
		expect(git(fx.root, "show", "--stat", "--format=", "HEAD")).toContain("src/u.ts");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);
});

describe("done gate patch writes: a call during which a source file changes wrote it", () => {
	test("F2: edit a.ts, run the tests, then a patch changes a.ts again: refused, naming a.ts", async () => {
		const fx = fixture(undefined);
		const later = patchOf(fx, "later.patch", replacing("src/a.ts", "export const a = 2;", "export const a = 3;"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		await s.bash(`git apply ${later}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("a task call during which a source file changes: refused when nothing runs after it", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await delegate(s, () => put(fx.root, { "src/a.ts": "export const a = 2;\n" }));
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("a task call during which a source file changes: allowed when something runs after it", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await delegate(s, () => put(fx.root, { "src/a.ts": "export const a = 2;\n" }));
		await ran(s, "bun test");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a task call that changes the file the edit tool wrote before the tests ran: refused, naming it", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await ran(s, "bun test");
		await delegate(s, () => put(fx.root, { "src/a.ts": "export const a = 3;\n" }));
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("a task call in a directory outside any repo still measures every repo the run has a baseline of", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined);
		const s = session(fx, { cwd: fx.base, ran: false });
		await s.prompt();
		await writeSource(s, join(fx.root, "src/a.ts"), "export const a = 2;\n");
		await writeSource(s, join(other, "src/a.ts"), "export const a = 2;\n");
		await ran(s, "bun test");
		await delegate(s, () => put(other, { "src/a.ts": "export const a = 3;\n" }));
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(other, 1, "src/a.ts"));
		expect(refused?.reason).not.toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("an untracked new file created by git apply counts", async () => {
		const fx = fixture(undefined);
		const patch = patchOf(fx, "new.patch", creating("src/new.ts", "export const n = 1;\n"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git apply ${patch}`);
		expect(statusOf(fx)).toBe("?? src/new.ts\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/new.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("a source file a patch deletes counts", async () => {
		const fx = fixture(undefined);
		const patch = patchOf(fx, "delete.patch", deleting("src/a.ts", "export const a = 1;"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git apply ${patch}`);
		expect(existsSync(join(fx.root, "src/a.ts"))).toBe(false);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
	}, 30_000);

	test("a patch that changes a file the user had already changed counts, and the user's other file does not", async () => {
		const fx = fixture(undefined, TWO_SOURCES);
		const patch = patchOf(fx, "b.patch", replacing("src/b.ts", "export const b = 1;", "export const b = 2;"));
		put(fx.root, { "src/a.ts": "export const a = 5;\n", "src/b.ts": "export const b = 1;\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git apply ${patch}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/b.ts"));
	}, 30_000);

	test("a git-ignored source file the edit tool wrote, changed again by a patch after the tests, counts", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", ".gitignore": "gen/\n" });
		put(fx.root, { "gen/g.ts": "export const g = 1;\n" });
		const patch = patchOf(fx, "gen.patch", replacing("gen/g.ts", "export const g = 2;", "export const g = 3;"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.editFile("gen/g.ts", "export const g = 2;\n");
		await ran(s, "bun test");
		await s.bash(`git apply ${patch}`);
		expect(statusOf(fx)).toBe("");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "gen/g.ts"));
	}, 30_000);
});

describe("done gate patch writes: git am and a patch inside a call that moves history launder nothing", () => {
	test("E2: git am of a worker's mbox, nothing run: refused like git apply", async () => {
		const fx = fixture(undefined);
		const mbox = mboxOf(fx, { "src/c.ts": "export function c(x: number) { return x * 2; }\n" });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git am ${mbox}`);
		expect(git(fx.root, "log", "--format=%s")).toContain("worker");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/c.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("E2b (control): git apply of the same patch, nothing run: refused", async () => {
		const fx = fixture(undefined);
		const patch = patchOf(fx, "w.patch", creating("src/c.ts", "export function c(x: number) { return x * 2; }\n"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git apply ${patch}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/c.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("E3 (control): patch -p1 < file, nothing run: refused", async () => {
		const fx = fixture(undefined);
		const patch = patchOf(fx, "w.patch", replacing("src/a.ts", "export const a = 1;", "export const a = 9;"));
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`patch -p1 < ${patch}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/a.ts"));
		expect(rows(fx)[0].findings).toEqual({ "verify:nothing-run": 1 });
	}, 30_000);

	test("E2: git am of a mbox whose file holds a banned comment, any and an empty catch: every stage finds it", async () => {
		const fx = fixture(undefined);
		const mbox = mboxOf(fx, { "src/c.ts": BANNED });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git am ${mbox}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(Object.keys(rows(fx)[0].findings ?? {}).sort()).toEqual(["verify:nothing-run", ...BANNED_FINDINGS].sort());
	}, 30_000);

	test("the text git am brought in is still the session's after a later history move", async () => {
		const fx = fixture(undefined);
		const mbox = mboxOf(fx, { "src/c.ts": BANNED });
		const s = session(fx, { ran: false });
		await s.prompt();
		await s.bash(`git am ${mbox}`);
		await s.bash("git switch -q -c elsewhere");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(Object.keys(rows(fx)[0].findings ?? {}).sort()).toEqual(["verify:nothing-run", ...BANNED_FINDINGS].sort());
	}, 30_000);

	const WITH_HISTORY_MOVES: [string, (patch: string) => string][] = [
		["checkout -b then apply", patch => `git checkout -q -b fix && git apply ${patch}`],
		["switch -c, apply, add, commit", patch => `git switch -q -c fix && git apply ${patch} && git add -A && git commit -qm fix`],
		["apply then checkout -b", patch => `git apply ${patch} && git checkout -q -b fix`],
		["stash, apply, stash pop", patch => `git stash -q -u; git apply ${patch}; git stash pop -q`],
	];
	for (const [name, command] of WITH_HISTORY_MOVES) {
		test(`E6: ${name} in one call, nothing run: refused, and the banned lines are found`, async () => {
			const fx = fixture(undefined);
			const patch = patchOf(fx, "w.patch", creating("src/c.ts", BANNED));
			put(fx.root, { "docs/b.md": "# b, edited by the user\n" });
			const s = session(fx, { ran: false });
			await s.prompt();
			await s.bash(command(patch));
			expect(existsSync(join(fx.root, "src/c.ts"))).toBe(true);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain(nothingRun(fx.root, 1, "src/c.ts"));
			expect(Object.keys(rows(fx)[0].findings ?? {}).sort()).toEqual(["verify:nothing-run", ...BANNED_FINDINGS].sort());
		}, 30_000);
	}

	test("git am is a patch-applying command, not a history move", () => {
		expect(movesHistory("git am < p.mbox")).toBe(false);
		expect(movesBase("git am < p.mbox")).toBe(false);
	});
});

describe("done gate patch writes: a snapshot around a patch call is bounded and its failure is reported", () => {
	test("a snapshot that fails before the call records nothing and the stop is allowed with the error", async () => {
		const fx = fixture(undefined);
		const deny = join(fx.base, "deny");
		shimGit(fx, failingStatus(deny));
		const patch = patchOf(fx, "w.patch", creating("src/c.ts", "export const c = 1;\n"));
		const command = `git apply ${patch}`;
		const s = session(fx, { ran: false });
		await s.prompt();
		await ran(s, "bun test");
		writeFileSync(deny, "");
		await s.call("bash", { command });
		rmSync(deny);
		git(fx.root, "apply", patch);
		await s.result("bash", { command });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].error).toContain(`could not take ${fx.root} before a call that applies a patch`);
		expect(s.notices.some(notice => notice.includes("not enforced"))).toBe(true);
	}, 30_000);

	test("a snapshot that fails after the call records nothing and the stop is allowed with the error", async () => {
		const fx = fixture(undefined);
		const deny = join(fx.base, "deny");
		shimGit(fx, failingStatus(deny));
		const patch = patchOf(fx, "w.patch", creating("src/c.ts", "export const c = 1;\n"));
		const command = `git apply ${patch}`;
		const s = session(fx, { ran: false });
		await s.prompt();
		await ran(s, "bun test");
		await s.call("bash", { command });
		git(fx.root, "apply", patch);
		writeFileSync(deny, "");
		await s.result("bash", { command });
		rmSync(deny);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].error).toContain(`could not take ${fx.root} after a call that applies a patch`);
		expect(s.notices.some(notice => notice.includes("not enforced"))).toBe(true);
	}, 30_000);

	test("a snapshot that outlasts the handler deadline before the call is cut off at it", async () => {
		const fx = fixture(undefined);
		const slow = join(fx.base, "slow");
		shimGit(fx, hangingStatus(slow));
		const patch = patchOf(fx, "w.patch", creating("src/c.ts", "export const c = 1;\n"));
		const command = `git apply ${patch}`;
		const s = session(fx, { ran: false });
		await s.prompt();
		await ran(s, "bun test");
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "300";
		writeFileSync(slow, "");
		const began = Date.now();
		await s.call("bash", { command });
		expect(Date.now() - began).toBeLessThan(2500);
		rmSync(slow);
		git(fx.root, "apply", patch);
		await s.result("bash", { command });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].error).toContain(`could not take ${fx.root} before a call that applies a patch`);
	}, 30_000);

	test("a snapshot that outlasts the handler deadline after the call is cut off at it", async () => {
		const fx = fixture(undefined);
		const slow = join(fx.base, "slow");
		shimGit(fx, hangingStatus(slow));
		const patch = patchOf(fx, "w.patch", creating("src/c.ts", "export const c = 1;\n"));
		const command = `git apply ${patch}`;
		const s = session(fx, { ran: false });
		await s.prompt();
		await ran(s, "bun test");
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "300";
		await s.call("bash", { command });
		git(fx.root, "apply", patch);
		writeFileSync(slow, "");
		const began = Date.now();
		await s.result("bash", { command });
		expect(Date.now() - began).toBeLessThan(2500);
		rmSync(slow);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(rows(fx)[0].error).toContain(`could not take ${fx.root} after a call that applies a patch`);
	}, 30_000);
});

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registerDoneGate } from "../../extensions/done-gate";
import type { DoneGate } from "../gate/engine.ts";
import { CLOSING, MAX_REFUSALS, MAX_WAITS, decideStop } from "../gate/decision.ts";
import type { Problem, RepoResult, RunMemory } from "../gate/decision.ts";
import { isUnder } from "../gate/evidence.ts";
import { parseGateFile } from "../gate/gate-file.ts";
import { failureState, normalizedTail, startRun } from "../gate/runs.ts";
import type { CheckResult } from "../gate/runs.ts";
import { EMPTY_TREE, changedFiles, fingerprint, hashFile, parseStatus, takeSnapshot } from "../gate/snapshot.ts";
import type { Snapshot } from "../gate/snapshot.ts";
import { readRows, render, summarize } from "../gate-stats";
import type { Row } from "../gate-stats";
import { alive, appears, commitGate, countCommand, dies, edit, fakePi, fixture, git, outcomes, pidFile, pidOf, put, releaseCheck, rows, runs, session, shimGit, sibling, touch, useGateFixtures, waitForFile } from "./done-gate-fixture";
import type { Fixture } from "./done-gate-fixture";

useGateFixtures();

function sessionWithGate(fx: Fixture, options: { cwd?: string; id?: string } = {}) {
	let gate: DoneGate | undefined;
	const s = session(fx, {
		...options,
		register: pi => {
			gate = registerDoneGate(pi);
		},
	});
	return {
		s,
		changes: async () => {
			if (!gate) throw new Error("the gate was not registered");
			return await gate.sessionChanges(s.ctx);
		},
		changesOf: async (kind: string) => {
			if (!gate) throw new Error("the gate was not registered");
			return await gate.sessionChanges(s.as(kind).ctx);
		},
	};
}

describe("done gate: stop decisions", () => {
	test("(1) a changed file and a failing check block with the command and the output tail; fixing it allows the stop as fixed", async () => {
		const command = 'for i in $(seq 1 80); do echo "line $i"; done; echo boom >&2; test ! -f BROKEN';
		const fx = fixture({ checks: [{ name: "check", command, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "export const a = 2;\n" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		edit(fx, "BROKEN", "");
		const blocked = await s.stop();
		expect(blocked?.decision).toBe("block");
		expect(blocked?.reason).toContain(command);
		expect(blocked?.reason).toContain('check "check"');
		expect(blocked?.reason).toContain(fx.root);
		expect(blocked?.reason).toContain("exit status 1");
		expect(blocked?.reason).toContain("line 22\n");
		expect(blocked?.reason).not.toContain("line 21\n");
		expect(blocked?.reason).toContain("boom");
		expect(blocked?.reason?.endsWith(CLOSING)).toBe(true);
		rmSync(join(fx.root, "BROKEN"));
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
		expect(rows(fx).map(row => row.changed)).toEqual([2, 1]);
	}, 30_000);

	test("(2) a file that was dirty before the session and is untouched does not trigger a check", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "placeholder", paths: ["src/**"] }] });
		commitGate(fx, { checks: [{ name: "check", command: countCommand(fx), paths: ["src/**"] }] });
		edit(fx, "src/a.ts", "dirty before the session\n");
		const s = session(fx);
		await s.prompt();
		await s.call("bash", { command: "ls" });
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(0);
		expect(outcomes(fx)).toEqual(["clean"]);
		expect(rows(fx)[0].changed).toBe(0);
	}, 30_000);

	test("(3) a change made by a bash tool call in the cwd repo is detected", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "check", command: countCommand(fx), paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		const command = "echo changed > src/new.ts && sed -i.bak 's/1/2/' src/a.ts && rm src/a.ts.bak";
		await s.call("bash", { command });
		execFileSync("bash", ["-c", command], { cwd: fx.root });
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		expect(outcomes(fx)).toEqual(["pass"]);
		expect(rows(fx)[0].changed).toBe(2);
	}, 30_000);

	test("(4) a change committed during the session (HEAD moved) is detected", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "check", command: countCommand(fx), paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 3;\n");
		git(fx.root, "commit", "-qam", "change a");
		expect(git(fx.root, "status", "--porcelain")).toBe("");
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		expect(outcomes(fx)).toEqual(["pass"]);
		expect(rows(fx)[0].changed).toBe(1);
	}, 30_000);

	test("(5) an unchanged fingerprint since the last pass does not run the check again", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, {
			checks: [
				{ name: "src", command: countCommand(fx), paths: ["src/**"] },
				{ name: "docs", command: "test -f docs/ok", paths: ["docs/**"] },
			],
		});
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		edit(fx, "docs/b.md", "# changed\n");
		const first = await s.stop();
		expect(first?.reason).toContain('check "docs"');
		expect(first?.reason).not.toContain('check "src"');
		expect(runs(fx)).toBe(1);
		edit(fx, "docs/ok", "");
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		expect(outcomes(fx)).toEqual(["blocked", "fixed", "clean"]);

		git(fx.root, "checkout", "--", "src/a.ts");
		const later = session(fx, { id: "s2" });
		await later.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await later.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		expect(outcomes(fx).at(-1)).toBe("pass");
		await later.prompt();
		edit(fx, "src/a.ts", "export const a = 9;\n");
		expect(await later.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
	}, 30_000);

	test("(6) evidence: a changed file without a manifest blocks and names what is missing, a newer file does not count, a waiver gives waived", async () => {
		const gate = { evidence: [{ name: "ui", paths: ["src/**/*.tsx"], dir: ".omp/verify/runs" }] };
		const files = { "src/a.ts": "export const a = 1;\n", ".omp/verify/features.json": JSON.stringify([{ id: "app", paths: ["src/**/*.tsx"], proof: "screenshot" }]) };
		const now = Date.now();
		const fx = fixture(gate, files);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/App.tsx", "export const App = 1;\n");
		touch(join(fx.root, "src/App.tsx"), now - 60_000);
		put(fx.root, { ".omp/verify/runs/new/report.md": "ran" });
		touch(join(fx.root, ".omp/verify/runs/new/report.md"), now - 30_000);
		const blocked = await s.stop();
		expect(blocked?.decision).toBe("block");
		expect(blocked?.reason).toContain("src/App.tsx");
		expect(blocked?.reason).toContain(".omp/verify/runs");
		expect(blocked?.reason).toContain('feature "app" (screenshot): no manifest.json');
		expect(blocked?.reason).toContain("waiver-<slug>.md");
		expect(outcomes(fx)).toEqual(["blocked"]);

		const waived = fixture(gate, files);
		const w = session(waived);
		await w.prompt();
		edit(waived, "src/App.tsx", "export const App = 1;\n");
		touch(join(waived.root, "src/App.tsx"), now - 60_000);
		expect((await w.stop())?.decision).toBe("block");
		put(waived.root, { ".omp/verify/runs/waiver-x.md": "The surface cannot be driven here: no browser.\n" });
		touch(join(waived.root, ".omp/verify/runs/waiver-x.md"), now - 30_000);
		expect(await w.stop()).toBeUndefined();
		expect(outcomes(waived)).toEqual(["blocked", "waived"]);
		expect(w.notices.some(notice => notice.includes("waiver") && notice.includes("waiver-x.md"))).toBe(true);
	}, 30_000);

	test("(8) a malformed gate file logs error and allows the stop", async () => {
		for (const [gate, expected] of [
			["{ not json", "not valid JSON"],
			[{ checks: [{ name: 1 }] }, "checks[0].name must be a non-empty string"],
		] as const) {
			const fx = fixture(gate);
			const s = session(fx);
			await s.prompt();
			edit(fx, "src/a.ts", "export const a = 2;\n");
			expect(await s.stop()).toBeUndefined();
			expect(outcomes(fx)).toEqual(["error"]);
			expect(rows(fx)[0].error).toContain(expected);
			expect(rows(fx)[0].error).toContain("gate.json");
			expect(s.notices.some(notice => notice.includes("not enforced"))).toBe(true);
		}
	}, 30_000);

	test("(9) a change through the edit tool in a repo without a gate file logs no-gate", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { input: "[src/a.ts#1A2B]\nPUT 1.=1:\n+export const a = 2;", path: "src/a.ts", paths: ["src/a.ts"] });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["no-gate"]);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[1].outcome).toEqual({});
	}, 30_000);

	test("(10) a check exceeding timeoutSec blocks with timed out", async () => {
		const fx = fixture({ checks: [{ name: "slow", command: "echo started; sleep 5", paths: ["src/**"], timeoutSec: 1 }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const began = Date.now();
		const blocked = await s.stop();
		expect(Date.now() - began).toBeLessThan(4500);
		expect(blocked?.decision).toBe("block");
		expect(blocked?.reason).toContain("timed out after 1s");
	}, 30_000);
});

describe("done gate: how a session is followed", () => {
	test("sub-agent sessions are ignored entirely", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const s = session(fx, { kind: "sub" });
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)).toEqual([]);
	}, 30_000);

	test("a repo reached only through an edit path or a bash cwd is baselined before the tool runs", async () => {
		const gate = { checks: [{ name: "check", command: "test ! -f BROKEN", paths: ["src/**"] }] };
		const fx = fixture(gate);
		const other = sibling(fx, "other", { checks: [{ name: "other", command: "test ! -f BROKEN", paths: ["src/**"] }] });
		const s = session(fx, { cwd: dirname(fx.base) });
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		await s.call("bash", { command: "touch BROKEN", cwd: other });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		edit(fx, "BROKEN", "");
		put(other, { "src/a.ts": "export const a = 2;\n", BROKEN: "" });
		const blocked = await s.stop();
		expect(blocked?.decision).toBe("block");
		expect(blocked?.reason).toContain('check "check"');
		expect(blocked?.reason).toContain('check "other"');
		expect(rows(fx)[0].repos.sort()).toEqual([fx.root, other].sort());
	}, 30_000);

	test("skills read through skill:// are logged for the run and start over once the stop is allowed", async () => {
		const fx = fixture({ checks: [] });
		const s = session(fx);
		await s.prompt();
		await s.call("read", { path: "skill://ulw" });
		await s.call("read", { path: "skill://kami/references/a.md:1-20" });
		await s.call("bash", { command: "cat skill://verify" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		await s.stop();
		await s.call("read", { path: "src/a.ts" });
		await s.stop();
		expect(rows(fx).map(row => row.skills)).toEqual([["ulw", "kami", "verify"], []]);
		expect(rows(fx).map(row => row.skillFiles)).toEqual([["kami/references/a.md"], undefined]);
	}, 30_000);

	test("a check slower than one stop may wait keeps running, and the stop is refused until its result is in", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		commitGate(fx, { checks: [{ name: "slow", command: `${countCommand(fx)}; ${waitForFile(release)}`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const first = await s.stop();
		expect(first?.decision).toBe("block");
		expect(first?.reason).toContain("still running");
		expect((await s.stop())?.decision).toBe("block");
		releaseCheck(release);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		expect(outcomes(fx)).toEqual(["running", "running", "pass"]);
		await s.shutdown();
	}, 30_000);

	test("tool_call tolerates odd tool input and never blocks", async () => {
		const fx = fixture({ checks: [] });
		const s = session(fx);
		await s.prompt();
		for (const [tool, input] of [
			["edit", {}],
			["edit", { input: 5, path: 7, paths: "x" }],
			["write", { path: { nested: true } }],
			["write", { path: "xd://ast_edit", content: "{}" }],
			["bash", { cwd: { not: "a string" } }],
			["ast_edit", { paths: [null, 3, "[bad#]", "**/*.ts"] }],
			["read", { path: 12 }],
		] as const) expect(await s.call(tool, input)).toBeUndefined();
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["clean"]);
	}, 30_000);

	test("a stop whose signal is already aborted does nothing", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const { pi, registered } = fakePi();
		registerDoneGate(pi);
		const { handlers } = registered;
		const ctx = { cwd: fx.root, agent: { kind: "main" }, sessionManager: { getSessionId: () => "s1" } };
		await handlers.before_agent_start?.({ reason: "prompt" }, ctx);
		await handlers.agent_start?.({}, ctx);
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const controller = new AbortController();
		controller.abort();
		expect(await handlers.session_stop?.({ signal: controller.signal }, ctx)).toBeUndefined();
		expect(rows(fx)).toEqual([]);
	}, 30_000);

	test("a stop aborted while it waits for a check is neither logged nor counted as a refusal", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "5000";
		const fx = fixture({ checks: [] });
		const file = pidFile(fx, "hang");
		commitGate(fx, { checks: [{ name: "hang", command: `echo $$ > "${file}"; sleep 30`, paths: ["src/**"], timeoutSec: 60 }] });
		const { pi, registered } = fakePi();
		registerDoneGate(pi);
		const { handlers } = registered;
		const ctx = { cwd: fx.root, agent: { kind: "main" }, sessionManager: { getSessionId: () => "s1" } };
		await handlers.before_agent_start?.({ reason: "prompt" }, ctx);
		await handlers.agent_start?.({}, ctx);
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await handlers.session_stop?.({ signal: AbortSignal.timeout(600) }, ctx)).toBeUndefined();
		expect(rows(fx)).toEqual([]);
		await handlers.session_shutdown?.({}, ctx);
		expect(await dies(pidOf(file))).toBe(true);
	}, 30_000);

	test("evidence lists at most 10 changed files", async () => {
		const fx = fixture({ evidence: [{ name: "ui", paths: ["src/**/*.tsx"], dir: ".omp/verify/runs" }] });
		const s = session(fx);
		await s.prompt();
		for (let i = 0; i < 12; i++) edit(fx, `src/c${String(i).padStart(2, "0")}.tsx`, "x");
		const reason = (await s.stop())?.reason ?? "";
		expect(reason).toContain("src/c09.tsx");
		expect(reason).not.toContain("src/c10.tsx");
		expect(reason).toContain("(+2 more)");
	}, 30_000);
});

describe("done gate: every repo a run touches", () => {
	test("a repo without a gate file is baselined, never blocked, logged as no-gate, and its base and changed files are exported", async () => {
		const fx = fixture(undefined);
		const { s, changes } = sessionWithGate(fx);
		const base = git(fx.root, "rev-parse", "HEAD").trim();
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		put(fx.root, { "src/new.ts": "export const n = 1;\n" });
		expect(await changes()).toEqual([{ repo: fx.root, base, files: ["src/a.ts", "src/new.ts"] }]);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["no-gate"]);
	}, 30_000);

	test("the exported changes are nothing that was dirty before the run, then the committed and dirty files since, relative to the baseline HEAD", async () => {
		const fx = fixture(undefined);
		edit(fx, "docs/b.md", "dirty before the run\n");
		const { s, changes } = sessionWithGate(fx);
		const base = git(fx.root, "rev-parse", "HEAD").trim();
		await s.prompt();
		expect(await changes()).toEqual([{ repo: fx.root, base, files: [] }]);
		edit(fx, "src/a.ts", "export const a = 2;\n");
		git(fx.root, "commit", "-qam", "change a");
		put(fx.root, { "src/new.ts": "export const n = 1;\n" });
		expect(await changes()).toEqual([{ repo: fx.root, base, files: ["docs/b.md", "src/a.ts", "src/new.ts"] }]);
	}, 30_000);

	test("a repo reached only through the cwd has a baseline too, and is not logged unless it was edited", async () => {
		const fx = fixture(undefined);
		const { s, changes } = sessionWithGate(fx);
		await s.prompt();
		await s.call("bash", { command: "sed -i.bak s/1/2/ src/a.ts" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await changes()).map(change => change.files)).toEqual([["src/a.ts"]]);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].repos).toEqual([]);
	}, 30_000);

	test("a repo without commits has the empty tree as its base", async () => {
		const fx = fixture(undefined);
		const fresh = join(fx.base, "fresh");
		mkdirSync(fresh);
		git(fresh, "init", "-q", "-b", "main");
		const { s, changes } = sessionWithGate(fx, { cwd: fresh });
		await s.prompt();
		put(fresh, { "a.ts": "export const a = 1;\n" });
		expect(await changes()).toEqual([{ repo: fresh, base: EMPTY_TREE, files: ["a.ts"] }]);
	}, 30_000);

	const EDIT_CALLS: [string, (file: string) => Record<string, unknown>][] = [
		["write", file => ({ path: file, content: "x" })],
		["edit", file => ({ input: `[${file}#1A2B]\nPUT 1.=1:\n+x\n` })],
		["ast_edit", file => ({ paths: [file] })],
	];
	for (const [tool, input] of EDIT_CALLS) {
		test(`a repo outside the cwd is baselined at its HEAD before a ${tool} call changes it, wherever HEAD goes later`, async () => {
			const fx = fixture(undefined);
			const other = sibling(fx, "other", undefined);
			const { s, changes } = sessionWithGate(fx);
			const base = git(other, "rev-parse", "HEAD").trim();
			await s.prompt();
			await s.call(tool, input(join(other, "src/a.ts")));
			put(other, { "src/a.ts": "export const a = 2;\n" });
			git(other, "commit", "-qam", "change a");
			expect(await changes()).toEqual([
				{ repo: fx.root, base: git(fx.root, "rev-parse", "HEAD").trim(), files: [] },
				{ repo: other, base, files: ["src/a.ts"] },
			]);
		}, 30_000);
	}

	const BASH_CALLS: [string, (other: string) => { command: string; cwd?: string }][] = [
		["cd into it", other => ({ command: `cd ${other} && echo changed > src/new.ts && git add -A && git commit -qm change` })],
		["git -C on it", other => ({ command: `echo changed > ${other}/src/new.ts && git -C ${other} add -A && git -C ${other} commit -qm change` })],
		["a cwd option", other => ({ command: "echo changed > src/new.ts && git add -A && git commit -qm change", cwd: other })],
	];
	for (const [how, call] of BASH_CALLS) {
		test(`a repo outside the cwd that a bash call reaches by ${how} is baselined at its HEAD before the call runs`, async () => {
			const fx = fixture(undefined);
			const other = sibling(fx, "other", undefined);
			const { s, changes } = sessionWithGate(fx);
			const base = git(other, "rev-parse", "HEAD").trim();
			await s.prompt();
			const { command, cwd } = call(other);
			await s.bash(command, cwd === undefined ? {} : { cwd });
			expect(await changes()).toEqual([
				{ repo: fx.root, base: git(fx.root, "rev-parse", "HEAD").trim(), files: [] },
				{ repo: other, base, files: ["src/new.ts"] },
			]);
		}, 30_000);
	}

	test("a repo whose baseline failed is listed with its error, and sub-agent sessions have no changes", async () => {
		const fx = fixture(undefined);
		shimGit(fx, 'for a in "$@"; do [ "$a" = status ] && exit 1; done');
		const { s, changes, changesOf } = sessionWithGate(fx);
		await s.prompt();
		const failed = await changes();
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({ repo: fx.root, base: "", files: [] });
		expect(failed[0].error).toContain("baseline failed");
		expect(await changesOf("sub")).toEqual([]);
	}, 30_000);

	test("the changes are dropped with the run: the next run starts from its own first sight", async () => {
		const fx = fixture(undefined);
		const { s, changes } = sessionWithGate(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(await changes()).toEqual([]);
		await s.prompt();
		expect(await changes()).toEqual([{ repo: fx.root, base: git(fx.root, "rev-parse", "HEAD").trim(), files: [] }]);
	}, 30_000);
});

describe("done gate: pure pieces", () => {
	test("parseGateFile accepts the documented shape and rejects malformed ones", () => {
		const parsed = parseGateFile(JSON.stringify({ checks: [{ name: "check", command: "bun test", paths: ["./src/**"] }], evidence: [{ name: "ui", paths: ["src/**/*.tsx"], dir: ".omp/verify/runs" }] }));
		expect(parsed.checks).toEqual([{ name: "check", command: "bun test", paths: ["src/**"], timeoutSec: 300 }]);
		expect(parsed.evidence[0].dir).toBe(".omp/verify/runs");
		expect(parseGateFile("{}")).toEqual({ checks: [], evidence: [] });
		const bad: [unknown, string][] = [
			["[]", "JSON object"],
			[{ checks: {} }, "checks must be an array"],
			[{ checks: [{ name: "a", command: "x", paths: [] }] }, "checks[0].paths"],
			[{ checks: [{ name: "a", command: "x", paths: ["/etc/**"] }] }, "relative"],
			[{ checks: [{ name: "a", command: "x", paths: ["a"], timeoutSec: 0 }] }, "timeoutSec"],
			[{ checks: [{ name: "a", command: "x", paths: ["a"] }, { name: "a", command: "y", paths: ["b"] }] }, 'two entries named "a"'],
			[{ evidence: [{ name: "ui", paths: ["a"], dir: "../runs" }] }, "evidence[0].dir"],
			[{ check: [] }, 'unknown key "check"'],
			[{ checks: [{ name: "a", command: "x", paths: ["a"], timeout: 5 }] }, 'checks[0] has an unknown key "timeout"'],
		];
		for (const [value, expected] of bad) expect(() => parseGateFile(typeof value === "string" ? value : JSON.stringify(value))).toThrow(expected);
	});

	test("changedFiles: committed files, dirty files with another hash, and files reverted since the baseline", () => {
		const base: Snapshot = { head: "h1", tree: "t1", dirty: { "kept.ts": "a", "edited.ts": "a", "reverted.ts": "a" } };
		const now: Snapshot = { head: "h2", tree: "t2", dirty: { "kept.ts": "a", "edited.ts": "b", "new.ts": "c" } };
		expect(changedFiles(base, now, ["committed.ts"])).toEqual(["committed.ts", "edited.ts", "new.ts", "reverted.ts"]);
		expect(changedFiles(base, base, [])).toEqual([]);
	});

	test("parseStatus reads plain, untracked and renamed entries", () => {
		expect(parseStatus(" M a.ts\0?? dir/b.ts\0R  new.ts\0old.ts\0A  c.ts\0")).toEqual(["a.ts", "dir/b.ts", "new.ts", "old.ts", "c.ts"]);
	});

	test("fingerprint follows the tree and the dirty files its paths match, nothing else", () => {
		const dirty = { "src/a.ts": "h1", "docs/x.md": "h2" };
		const print = fingerprint("tree", dirty, ["src/**"]);
		expect(fingerprint("tree", { ...dirty, "docs/x.md": "other" }, ["src/**"])).toBe(print);
		expect(fingerprint("tree", { ...dirty, "src/a.ts": "other" }, ["src/**"])).not.toBe(print);
		expect(fingerprint("other tree", dirty, ["src/**"])).not.toBe(print);
		expect(fingerprint("tree", { "docs/x.md": "h2", "src/a.ts": "h1" }, ["src/**"])).toBe(print);
	});

	test("isUnder: the directory itself and everything below it, not a sibling that shares the prefix", () => {
		expect(isUnder(".omp/verify/runs", ".omp/verify/runs/a/report.md")).toBe(true);
		expect(isUnder(".omp/verify/runs/", ".omp/verify/runs/report.md")).toBe(true);
		expect(isUnder(".omp/verify/runs", ".omp/verify/runs")).toBe(true);
		expect(isUnder(".omp/verify/runs", ".omp/verify/runs-old/report.md")).toBe(false);
		expect(isUnder(".omp/verify/runs", "docs/report.md")).toBe(false);
	});

	describe("decideStop", () => {
		const problem = (state: string, kind: Problem["kind"] = "check"): Problem => ({ kind, repo: "/r", name: "check", state, text: `${kind} ${state}`, classes: { [`checks:${kind}`]: 1 } });
		const result = (problems: Problem[], extra: Partial<RepoResult> = {}): RepoResult => ({ repo: "/r", changed: 1, gated: true, problems, waived: [], warnings: [], accepted: [], unscanned: [], preexisting: [], blockedBefore: false, stageErrors: [], ...extra });
		const fresh: RunMemory = { refusals: 0, waits: 0 };

		test("the streak is per signature and caps at 3 blocks", () => {
			let memory: RunMemory = fresh;
			for (let blocks = 1; blocks <= 3; blocks++) {
				const decision = decideStop([result([problem("a")])], memory);
				expect(decision.block).toBe(true);
				expect(decision.block && decision.running).toBe(false);
				expect(decision.outcomes["/r"]).toBe("blocked");
				expect(decision.streak?.blocks).toBe(blocks);
				memory = { streak: decision.streak, refusals: memory.refusals + 1, waits: 0 };
			}
			const other = decideStop([result([problem("b")])], memory);
			expect(other.block && other.streak?.blocks).toBe(1);
			const capped = decideStop([result([problem("a")])], memory);
			expect(capped.block).toBe(false);
			expect(capped.outcomes["/r"]).toBe("unsatisfied");
			expect(capped.notices.some(notice => notice.includes("refused 3 times"))).toBe(true);
			const clear = decideStop([result([], { blockedBefore: true })], memory);
			expect(clear.block).toBe(false);
			expect(clear.outcomes["/r"]).toBe("fixed");
			expect(clear.streak).toBeUndefined();
		});

		test("a run is refused at most 8 times in total for failures and findings, then passes as unsatisfied", () => {
			for (const refusals of Array.from({ length: MAX_REFUSALS }, (_, i) => i)) expect(decideStop([result([problem(`state ${refusals}`)])], { refusals, waits: 0 }).block).toBe(true);
			const spent: RunMemory = { refusals: MAX_REFUSALS, waits: 0 };
			for (const problems of [[problem("x")], [problem("x"), problem("running", "running")]]) {
				const decision = decideStop([result(problems)], spent);
				expect(decision.block).toBe(false);
				expect(decision.outcomes["/r"]).toBe("unsatisfied");
				expect(decision.notices.some(notice => notice.includes(`refused ${MAX_REFUSALS} times`) && notice.includes("/r: check"))).toBe(true);
			}
			expect(decideStop([result([], { changed: 1 })], spent).outcomes["/r"]).toBe("pass");
		});

		test("the same hard finding refused next to a running check lets the stop through after 3 refusals, as it does without one", () => {
			const stopsFor = (problems: Problem[]): { blocks: boolean[]; notices: string[] } => {
				const blocks: boolean[] = [];
				let memory: RunMemory = fresh;
				let notices: string[] = [];
				for (let stop = 0; stop < 4; stop++) {
					const decision = decideStop([result(problems)], memory);
					blocks.push(decision.block);
					notices = decision.notices;
					if (decision.block) memory = { streak: decision.streak, refusals: memory.refusals + 1, waits: memory.waits };
				}
				return { blocks, notices };
			};
			const alone = stopsFor([problem("a")]);
			const withRunning = stopsFor([problem("a"), problem("running", "running")]);
			expect(alone.blocks).toEqual([true, true, true, false]);
			expect(withRunning.blocks).toEqual([true, true, true, false]);
			expect(withRunning.notices.some(notice => notice.includes("refused 3 times") && notice.includes("/r: check"))).toBe(true);
		});

		test("a refusal only because a check is still running counts towards its own 30, not towards the 8", () => {
			for (const waits of Array.from({ length: MAX_WAITS }, (_, i) => i)) {
				const decision = decideStop([result([problem("running", "running")])], { refusals: MAX_REFUSALS, waits });
				expect(decision.block && decision.running).toBe(true);
				expect(decision.outcomes["/r"]).toBe("running");
			}
			const waitedOut = decideStop([result([problem("running", "running")])], { refusals: 0, waits: MAX_WAITS });
			expect(waitedOut.block).toBe(false);
			expect(waitedOut.outcomes["/r"]).toBe("unsatisfied");
			expect(waitedOut.notices.some(notice => notice.includes(`refused ${MAX_WAITS} times`) && notice.includes("still running") && notice.includes("/r: check"))).toBe(true);
			const failing = decideStop([result([problem("x")])], { refusals: 0, waits: MAX_WAITS });
			expect(failing.block && failing.running).toBe(false);
			const mixed = decideStop([result([problem("x"), problem("running", "running")])], { refusals: 0, waits: MAX_WAITS });
			expect(mixed.block && mixed.running).toBe(false);
		});

		test("a refusal only because a check is still running leaves the same-state streak as it was", () => {
			const streak = { signature: "same", blocks: 2 };
			const decision = decideStop([result([problem("running", "running")])], { streak, refusals: 2, waits: 0 });
			expect(decision.block && decision.streak).toEqual(streak);
		});

		test("a stop with a failing repo and an errored repo is refused, an errored repo alone is allowed", () => {
			const errored = result([], { repo: "/e", changed: 0, error: "no baseline" });
			const both = decideStop([result([problem("a")]), errored], fresh);
			expect(both.block).toBe(true);
			expect(both.outcomes).toEqual({ "/r": "blocked", "/e": "error" });
			expect(decideStop([errored], fresh).block).toBe(false);
		});
	});

	describe("failureState", () => {
		const exited = (output: string, code = 1): CheckResult => ({ code, signal: null, timedOut: false, output });
		const esc = String.fromCharCode(27);

		test("the same failure with other durations, timestamps, addresses and temp paths is the same state", () => {
			const output = (run: number) => `FAIL src/a.test.ts [${run + 0.4}s]\n  at 2026-11-16T10:0${run}:00.123Z\n  /private/var/folders/ab/c${run}d/T/tmp-${run}x/file.ts:3 (0x7ffee4b1c0${run}0)\nRan 5 tests in ${run * 120}ms (pid ${1000000000 + run})`;
			expect(failureState(exited(output(1)))).toBe(failureState(exited(output(2))));
			expect(failureState(exited(`${esc}[31mFAIL${esc}[0m x\r\n`))).toBe(failureState(exited("FAIL x")));
		});

		test("another exit status, another failing test, a timeout or a signal is another state", () => {
			const base = failureState(exited("FAIL src/a.test.ts"));
			expect(failureState(exited("FAIL src/b.test.ts"))).not.toBe(base);
			expect(failureState(exited("FAIL src/a.test.ts", 2))).not.toBe(base);
			expect(failureState({ code: null, signal: "SIGTERM", timedOut: true, output: "FAIL src/a.test.ts" })).not.toBe(base);
			expect(failureState({ code: null, signal: "SIGKILL", timedOut: false, output: "FAIL src/a.test.ts" })).not.toBe(base);
			expect(failureState(exited("expected 3, got 4"))).not.toBe(failureState(exited("expected 5, got 6")));
		});

		test("normalizedTail keeps the last 60 lines and blanks only what changes between runs", () => {
			const lines = Array.from({ length: 80 }, (_, i) => `line ${i + 1} took 3.5s`);
			const tail = normalizedTail(lines.join("\n")).split("\n");
			expect(tail).toHaveLength(60);
			expect(tail[0]).toBe("line 21 took <duration>");
			expect(normalizedTail("")).toBe("(no output)");
		});
	});
});

describe("done gate: snapshots and runs", () => {
	test("a file over 1 MiB is fingerprinted by size and mtime; changing either changes it, content under the cap is hashed", async () => {
		const fx = fixture(undefined);
		const limit = AbortSignal.timeout(20_000);
		writeFileSync(join(fx.root, "exact.bin"), Buffer.alloc(1024 * 1024, 1));
		writeFileSync(join(fx.root, "over.bin"), Buffer.alloc(1024 * 1024 + 1, 1));
		touch(join(fx.root, "over.bin"), 1_700_000_000_000);
		const first = await takeSnapshot(fx.root, limit);
		expect(first.dirty["exact.bin"]).toMatch(/^[0-9a-f]{64}$/);
		expect(first.dirty["over.bin"]).toMatch(/^large:1048577:/);
		writeFileSync(join(fx.root, "over.bin"), Buffer.alloc(1024 * 1024 + 1, 2));
		touch(join(fx.root, "over.bin"), 1_700_000_000_000);
		expect((await takeSnapshot(fx.root, limit)).dirty["over.bin"]).toBe(first.dirty["over.bin"]);
		touch(join(fx.root, "over.bin"), 1_700_000_100_000);
		expect((await takeSnapshot(fx.root, limit)).dirty["over.bin"]).not.toBe(first.dirty["over.bin"]);
		writeFileSync(join(fx.root, "over.bin"), Buffer.alloc(1024 * 1024 + 2, 2));
		expect((await takeSnapshot(fx.root, limit)).dirty["over.bin"]).toMatch(/^large:1048578:/);
	}, 30_000);

	test("hashing tells links, directories, missing and unreadable files apart without failing the snapshot", async () => {
		const fx = fixture(undefined);
		const limit = AbortSignal.timeout(20_000);
		symlinkSync("src/a.ts", join(fx.root, "link"));
		put(fx.root, { "secret.txt": "x" });
		execFileSync("chmod", ["000", join(fx.root, "secret.txt")]);
		const snapshot = await takeSnapshot(fx.root, limit);
		execFileSync("chmod", ["644", join(fx.root, "secret.txt")]);
		expect(snapshot.dirty.link).toBe("link:src/a.ts");
		expect(snapshot.dirty["secret.txt"]).toMatch(/^(unreadable:1:|[0-9a-f]{64}$)/);
		expect(await hashFile(fx.root, "no-such-file", limit)).toBe("deleted");
		expect(await hashFile(fx.root, "src", limit)).toBe("dir");
	}, 30_000);

	test("hashing and snapshots reject as soon as their signal aborts", async () => {
		const fx = fixture(undefined);
		writeFileSync(join(fx.root, "big.bin"), Buffer.alloc(1024 * 1024, 1));
		const controller = new AbortController();
		const hashing = hashFile(fx.root, "big.bin", controller.signal);
		controller.abort();
		await expect(hashing).rejects.toThrow();
		await expect(hashFile(fx.root, "big.bin", AbortSignal.abort())).rejects.toThrow();
		await expect(takeSnapshot(fx.root, AbortSignal.abort())).rejects.toThrow();
	}, 30_000);

	test("startRun keeps stdout and stderr and the exit status", async () => {
		const fx = fixture(undefined);
		const result = await startRun(fx.root, "echo out; echo err >&2; exit 3", 30).promise;
		expect(result).toMatchObject({ code: 3, signal: null, timedOut: false });
		expect(result.output).toContain("out");
		expect(result.output).toContain("err");
	}, 30_000);

	test("startRun keeps only the last 256 KiB of a long output", async () => {
		const fx = fixture(undefined);
		const result = await startRun(fx.root, "seq 1 400000", 30).promise;
		expect(result.output.length).toBeLessThanOrEqual(256 * 1024);
		expect(result.output.trim().endsWith("400000")).toBe(true);
	}, 30_000);

	test("startRun reports a process that cannot be started instead of throwing", async () => {
		const missing = join(tmpdir(), "done-gate-no-such-dir");
		const result = await startRun(missing, "true", 30).promise;
		expect(result.spawnError).toBeDefined();
		expect(result.code).toBeNull();
	}, 30_000);

	test("cancel kills the whole process group and settles the run", async () => {
		const fx = fixture(undefined);
		const file = pidFile(fx, "child");
		const run = startRun(fx.root, `sleep 30 & echo $! > "${file}"; wait`, 60);
		await appears(file);
		const child = pidOf(file);
		expect(alive(child)).toBe(true);
		run.cancel();
		const result = await run.promise;
		expect(result.signal).toBe("SIGKILL");
		expect(await dies(child)).toBe(true);
		expect(run.settled).toBe(result);
	}, 30_000);

	test("a timeout sends SIGTERM first and keeps the output so far", async () => {
		const fx = fixture(undefined);
		const result = await startRun(fx.root, "echo before; sleep 30", 1).promise;
		expect(result).toMatchObject({ timedOut: true, signal: "SIGTERM" });
		expect(result.output).toContain("before");
	}, 30_000);
});

describe("gate-stats", () => {
	const row = (at: string, session: string, outcome: Record<string, string>, changed = 1, skills: string[] = [], delegated = false): Row => ({ at: `2026-11-16T${at}:00.000Z`, session, cwd: "/w", repos: Object.keys(outcome), changed, skills, outcome, ...(delegated ? { delegated } : {}) });

	test("summarize: outcomes, first-try pass rate, blocked then fixed, unsatisfied, repos without a gate, ulw share", () => {
		const summary = summarize([
			row("01:00", "s1", { "/r": "blocked" }, 4),
			row("01:05", "s1", { "/r": "fixed" }, 4, ["ulw", "verify"]),
			row("02:00", "s2", { "/r": "pass" }, 1, [], true),
			row("03:00", "s3", { "/r": "clean" }, 0),
			row("04:00", "s4", { "/r": "blocked" }),
			row("04:05", "s4", { "/r": "blocked" }),
			row("05:00", "s5", { "/x": "no-gate" }, 0),
			row("05:30", "s5", { "/x": "no-gate" }, 0),
			row("06:00", "s6", { "/r": "blocked" }),
			row("06:05", "s6", { "/r": "blocked" }),
			row("06:10", "s6", { "/r": "blocked" }),
			row("06:15", "s6", { "/r": "unsatisfied" }),
			row("07:00", "s7", { "/r": "running" }),
			row("07:10", "s7", { "/r": "pass" }),
		]);
		expect(summary.counts).toMatchObject({ clean: 1, pass: 2, blocked: 6, running: 1, fixed: 1, unsatisfied: 1, "no-gate": 2, error: 0 });
		expect(summary).toMatchObject({ rows: 14, runs: 8, withChanges: 5, firstTryPass: 2, blockedRuns: 3, blockedThenFixed: 1, neverFinished: 1, unsatisfied: 1, heavyRuns: 2, readUlw: 1 });
		expect(summary.noGate).toEqual({ "/x": 2 });
		const text = render(summary, 7);
		expect(text).toContain("first-try pass rate:  2/5 (40%)");
		expect(text).toContain("blocked then fixed:   1/3 (33%) of the refused runs; 1 never finished");
		expect(text).toContain("read skill://ulw, over HEAVY runs only (more than 3 files changed or a writing worker spawned): 1/2 (50%)");
		expect(text).toContain("     2  /x");
	});

	test("readRows keeps the last N days, oldest first, and counts unreadable lines", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "gate-stats-")));
		try {
			const file = join(base, "gate.jsonl");
			const now = Date.parse("2026-11-16T12:00:00.000Z");
			const line = (at: string) => JSON.stringify({ at, session: "s", cwd: "/w", repos: ["/r"], changed: 1, skills: [], outcome: { "/r": "pass" } });
			writeFileSync(file, [line("2026-11-15T10:00:00.000Z"), "not json", line("2026-10-01T10:00:00.000Z"), line("2026-11-14T10:00:00.000Z"), JSON.stringify({ at: "x" })].join("\n"));
			const { rows: kept, skipped } = readRows(file, 7, now);
			expect(kept.map(r => r.at)).toEqual(["2026-11-14T10:00:00.000Z", "2026-11-15T10:00:00.000Z"]);
			expect(skipped).toBe(2);
			expect(readRows(join(base, "missing.jsonl"), 7, now)).toEqual({ rows: [], skipped: 0 });
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

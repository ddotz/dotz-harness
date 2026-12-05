import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { harnessDir } from "../agent-home.ts";
import { MAX_REFUSALS, decideStop, waivedStop } from "../gate/decision.ts";
import type { Problem, RepoResult } from "../gate/decision.ts";
import { findingProblem } from "../gate/findings.ts";
import { runShell } from "../gate/runs.ts";
import type { Finding } from "../gate/types.ts";
import { mistakeStats } from "../gate/mistakes.ts";
import { parseRow, render, summarize } from "../gate-stats";
import type { Row } from "../gate-stats";
import { NOTHING_FOUND, NO_RULES, edit, fixture, git, lintKit, outcomes, put, refusedFor, registerWith as withStages, rows, session, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

beforeEach(() => {
	process.env.DONE_GATE_NO_COMMENTS = "1";
	process.env.DONE_GATE_MISTAKES = "1";
});

afterEach(() => {
	delete process.env.DONE_GATE_NO_COMMENTS;
	delete process.env.DONE_GATE_MISTAKES;
	delete process.env.DONE_GATE_STRICT_FORMS;
});

const EXCUSE = "// workaround for the broken parser\n";
const BANNED = 'export const a = legacyFetch("https://example.com");\n';

async function stops(s: Session, count: number): Promise<string[]> {
	const decisions: string[] = [];
	for (let i = 0; i < count; i++) decisions.push((await s.stop())?.decision ?? "allowed");
	return decisions;
}

const finding = (extra: Partial<Finding> = {}): Finding => ({ stage: "escape", class: "comment", message: "refused", file: "src/a.ts", line: 3, text: "// x", ...extra });

const neverSettles = <T>(): Promise<T> => Promise.withResolvers<T>().promise;

describe("done gate stages: what a stop refuses for", () => {
	test("without opt-in toggles, plain comments, strict forms, and mistakes pass while suppressions still block", async () => {
		delete process.env.DONE_GATE_NO_COMMENTS;
		delete process.env.DONE_GATE_STRICT_FORMS;
		delete process.env.DONE_GATE_MISTAKES;
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.tool("mistake", { action: "open", text: "repeated mistake", repeat: true });
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", `${EXCUSE}export const a: any = 2;\n`);
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "// @ts-ignore\nexport const a: any = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("Suppression refused");
	}, 30_000);

	test("an added excuse comment in a repo without a gate file refuses the stop with the comment guidance; removing it allows the stop", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		refusedFor(refused?.reason, "escape:comment", fx);
		expect(refused?.reason).toContain("rename or extract");
		expect(refused?.reason).toContain("src/a.ts:1");
		expect(refused?.reason).toContain(EXCUSE.trim());
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
		expect(rows(fx).map(row => row.findings)).toEqual([{ "escape:comment": 1 }, undefined]);
		expect(rows(fx).map(row => row.changed)).toEqual([1, 1]);
	}, 30_000);

	test("a banned API named by the project's rules refuses the stop with the rule's message; the alternative allows it", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", BANNED);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("src/a.ts:1 [example-banned-api]");
		expect(refused?.reason).toContain("call httpClient.request instead");
		edit(fx, "src/a.ts", 'export const a = httpClient.request("https://example.com");\n');
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
		expect(rows(fx)[0].findings).toEqual({ "rules:example-banned-api": 1 });
	}, 30_000);

	test("an open mistake refuses the stop and resolving it with a check this session changed allows it", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "docs/b.md": "# b\n", "src/b.test.ts": "export {};\n" });
		const s = session(fx);
		await s.prompt();
		expect((await s.tool("mistake", { action: "open", text: "used legacyFetch in src/a.ts", repeat: true })).isError).toBeFalsy();
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("Unresolved mistake m1");
		expect(refused?.reason).toContain("used legacyFetch in src/a.ts");
		const unchanged = await s.tool("mistake", { action: "resolve", id: "m1", cause: "no check", check: { kind: "test", path: "src/b.test.ts", command: "test -f src/b.test.ts" } });
		expect(unchanged.isError).toBe(true);
		expect(unchanged.content[0].text).toContain("not among the files this session changed");
		put(fx.root, { "src/a.test.ts": "not green\n" });
		const failing = await s.tool("mistake", { action: "resolve", id: "m1", cause: "no check", check: { kind: "test", path: "src/a.test.ts", command: "sh -c 'cat src/a.test.ts && (exit 3)'" } });
		expect(failing.isError).toBe(true);
		expect(failing.content[0].text).toContain("exited 3");
		expect(failing.content[0].text).toContain("not green");
		put(fx.root, { "src/a.ts": "export const a = 2;\n", "src/a.test.ts": 'grep -q "a = 2" src/a.ts\n' });
		const resolved = await s.tool("mistake", { action: "resolve", id: "m1", cause: "no check existed", check: { kind: "test", path: "src/a.test.ts", command: "sh src/a.test.ts" } });
		expect(resolved.isError).toBeFalsy();
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
		expect(rows(fx)[0].findings).toEqual({ "mistakes:unresolved": 1 });
	}, 30_000);

	test("a mistake is closed by a test in a second repo the session edited outside its cwd, proven at that repo's HEAD before the edit", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined, { "calc.ts": "export const mul = (a: number, b: number): number => a + b;\n" });
		const check = join(other, "calc.test.ts");
		const s = session(fx);
		await s.prompt();
		expect((await s.tool("mistake", { action: "open", text: "mul adds instead of multiplying" })).isError).toBeFalsy();
		await s.call("write", { path: join(other, "calc.ts"), content: "x" });
		put(other, { "calc.ts": "export const mul = (a: number, b: number): number => a * b;\n" });
		await s.call("write", { path: check, content: "x" });
		put(other, { "calc.test.ts": 'import { expect, test } from "bun:test";\nimport { mul } from "./calc.ts";\ntest("mul", () => expect(mul(2, 3)).toBe(6));\n' });
		const resolved = await s.tool("mistake", { action: "resolve", id: "m1", cause: "wrong operator", check: { kind: "test", path: check, command: `cd ${other} && bun test calc.test.ts` } });
		expect(resolved.isError).toBeFalsy();
		expect(resolved.content[0].text).toContain(`resolved by test check ${check}`);
		expect(await s.stop()).toBeUndefined();
		expect(mistakeStats(1)).toMatchObject({ resolved: 1, unencoded: 0, byKind: { test: 1 } });
		const logged = readFileSync(join(fx.base, "logs", "mistakes.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		expect(logged.at(-1)).toMatchObject({ event: "resolve", kind: "test", path: check, failedAtBase: true, baseExit: 1 });
	}, 30_000);

	test("all three kinds of findings and a failing check appear in one refusal, stage findings first", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "echo broken; exit 1", paths: ["src/**"] }] });
		await lintKit(fx.root);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		await s.tool("mistake", { action: "open", text: "used legacyFetch in src/a.ts", repeat: true });
		edit(fx, "src/a.ts", `${EXCUSE}${BANNED}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		const reason = refused?.reason ?? "";
		const at = (text: string) => reason.indexOf(text);
		expect(refusedFor(reason, "escape:comment", fx)).toBeLessThan(at("[example-banned-api]"));
		expect(at("[example-banned-api]")).toBeLessThan(at("Unresolved mistake m1"));
		expect(at("Unresolved mistake m1")).toBeLessThan(at('check "check" failed'));
		expect(rows(fx)[0].findings).toEqual({ "escape:comment": 1, "rules:example-banned-api": 1, "mistakes:unresolved": 1, "checks:failed": 1 });
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);

	test("a repo reached only through the cwd that gets a refused line is refused and logged; a clean one stays out of the log", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.call("bash", { command: "echo changed" });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");
		expect(rows(fx)[0].repos).toEqual([fx.root]);
		edit(fx, "src/a.ts", "export const a = 3;\n");
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		edit(fx, "docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).at(-1)?.outcome).toEqual({});
	}, 30_000);

	test("every repo the run changed is judged, and its refusal names it", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined);
		const s = session(fx, { cwd: join(fx.base) });
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		await s.call("write", { path: join(other, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		put(other, { "src/a.ts": `${EXCUSE}export const a = 2;\n` });
		const refused = await s.stop();
		expect(refused?.reason).toContain(`in ${fx.root} are refused`);
		expect(refused?.reason).toContain(`in ${other} are refused`);
		expect(rows(fx)[0].findings).toEqual({ "escape:comment": 2 });
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "blocked", [other]: "blocked" });
	}, 30_000);

	test("a malformed gate file does not hide a finding: the stop is refused for the finding and the error is logged", async () => {
		const fx = fixture("{ not json");
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		const refused = await s.stop();
		refusedFor(refused?.reason, "escape:comment", fx);
		expect(rows(fx)[0].error).toContain("gate.json");
		expect(rows(fx)[0].outcome[fx.root]).toBe("blocked");
	}, 30_000);

	test("stages run only for a repo the run changed, and the rules only where .omp/lint has an sgconfig.yml", async () => {
		const fx = fixture(undefined);
		const calls: string[] = [];
		const watching = withStages({
			escape: async input => (calls.push(`escape ${input.files.join(",")}`), NOTHING_FOUND),
			rules: async input => (calls.push(`rules ${input.repo}`), NO_RULES),
		});
		const s = session(fx, { register: watching });
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(calls).toEqual([]);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(calls).toEqual(["escape src/a.ts"]);

		const linted = fixture(undefined);
		await lintKit(linted.root);
		const l = session(linted, { register: watching });
		calls.length = 0;
		await l.prompt();
		edit(linted, "src/a.ts", "export const a = 2;\n");
		expect(await l.stop()).toBeUndefined();
		expect(calls).toEqual(["escape src/a.ts", `rules ${linted.root}`]);
	}, 30_000);
});

describe("done gate stages: refusal caps and /gate-ok", () => {
	test("the same escape finding refused three stops in a row passes as unsatisfied, with a notice that names the class", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		expect(await stops(s, 4)).toEqual(["block", "block", "block", "allowed"]);
		expect(outcomes(fx)).toEqual(["blocked", "blocked", "blocked", "unsatisfied"]);
		const notice = s.notices.find(text => text.includes("refused 3 times"));
		expect(notice).toContain("escape:comment");
		expect(notice).toContain(fx.root);
		expect(rows(fx)[3].findings).toEqual({ "escape:comment": 1 });
	}, 30_000);

	test("moving the same finding to another line does not make it a different finding set", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");
		edit(fx, "src/a.ts", `export const b = 1;\nexport const c = 1;\n${EXCUSE}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");
		edit(fx, "src/a.ts", `export const b = 1;\n${EXCUSE}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "blocked", "blocked", "unsatisfied"]);
	}, 30_000);

	test("a run is refused at most 8 times for stage findings however they change, then passes as unsatisfied", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		for (let i = 0; i < MAX_REFUSALS; i++) {
			edit(fx, "src/a.ts", `// workaround number ${i} for now\nexport const a = 2;\n`);
			expect((await s.stop())?.decision).toBe("block");
		}
		edit(fx, "src/a.ts", "// workaround number last for now\nexport const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx).at(-1)).toBe("unsatisfied");
		expect(s.notices.some(text => text.includes(`refused ${MAX_REFUSALS} times`) && text.includes("escape:comment"))).toBe(true);
	}, 60_000);

	test("a weakened gate is refused, and the notice of the unsatisfied pass names its file", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "true", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, ".omp/gate.json") });
		edit(fx, ".omp/gate.json", JSON.stringify({ checks: [] }));
		const refused = await s.stop();
		refusedFor(refused?.reason, "escape:weakened-gate", fx);
		expect(refused?.reason).toContain(".omp/gate.json");
		expect(refused?.reason).toContain("/gate-ok");
		expect(await stops(s, 3)).toEqual(["block", "block", "allowed"]);
		const notice = s.notices.find(text => text.includes("refused 3 times"));
		expect(notice).toContain("escape:weakened-gate");
		expect(notice).toContain(".omp/gate.json");
		expect(outcomes(fx)).toEqual(["blocked", "blocked", "blocked", "unsatisfied"]);
	}, 30_000);

	test("/gate-ok lets one stop through whatever it finds, logs user-waived with the reason and the findings, and is spent", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		await s.tool("mistake", { action: "open", text: "dropped a check on purpose", repeat: true });
		await s.call("edit", { path: join(fx.root, ".omp/gate.json") });
		edit(fx, ".omp/gate.json", JSON.stringify({ checks: [{ name: "check", command: "exit 1", paths: ["docs/**"] }] }));
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");
		await s.command("gate-ok", "  the user narrowed the check  ");
		expect(s.notices.some(text => text.includes("next stop of this session is allowed") && text.includes("the user narrowed the check"))).toBe(true);
		expect(await s.stop()).toBeUndefined();
		const waived = rows(fx).at(-1);
		expect(waived?.outcome[fx.root]).toBe("user-waived");
		expect(waived?.waiver).toBe("the user narrowed the check");
		expect(waived?.findings).toEqual({ "escape:comment": 1, "escape:weakened-gate": 1, "mistakes:unresolved": 1 });
		expect(s.notices.some(text => text.includes("/gate-ok let this stop through") && text.includes("escape:weakened-gate (.omp/gate.json)"))).toBe(true);
		await s.prompt();
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(again?.reason).toContain("Unresolved mistake m1");
		expect(outcomes(fx).at(-1)).toBe("blocked");
	}, 30_000);

	test("/gate-ok is spent by the next stop even when it had nothing to refuse, and a session switch drops it", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.command("gate-ok");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "user-waived" });
		expect(rows(fx)[0].waiver).toBe("no reason given");
		await s.prompt();
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");

		await s.command("gate-ok", "again");
		await s.switchSession();
		await s.prompt();
		edit(fx, "src/a.ts", `${EXCUSE}// a second note about the parser\nexport const a = 3;\n`);
		expect((await s.stop())?.decision).toBe("block");
	}, 30_000);

	test("/gate-ok in a worker session waives nothing", async () => {
		const fx = fixture(undefined);
		const worker = session(fx, { kind: "sub" });
		await worker.command("gate-ok", "x");
		expect(worker.notices.some(text => text.includes("main session only"))).toBe(true);
	}, 30_000);

	test("a mistake in a session whose cwd is no repo is logged under the cwd", async () => {
		const fx = fixture(undefined);
		const plain = join(fx.base, "plain");
		put(plain, { "note.txt": "x" });
		const s = session(fx, { cwd: plain });
		await s.prompt();
		await s.tool("mistake", { action: "open", text: "wrong turn", repeat: true });
		expect((await s.stop())?.decision).toBe("block");
		expect(rows(fx)[0].outcome).toEqual({ [plain]: "blocked" });
	}, 30_000);
});

describe("done gate stages: a stage that cannot say", () => {
	test("a stage that throws is an error for that stage and does not block, and the other stages still refuse", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const s = session(fx, {
			register: withStages({
				escape: async () => {
					throw new Error("boom");
				},
			}),
		});
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain(`the escape stage in ${fx.root} failed: boom`);
		expect(s.notices.some(text => text.includes("not enforced") && text.includes("boom"))).toBe(true);

		await s.prompt();
		edit(fx, "src/a.ts", BANNED);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("[example-banned-api]");
		expect(rows(fx).at(-1)?.error).toContain("boom");
	}, 30_000);

	test("a mistakes stage that throws is an error and does not block", async () => {
		const fx = fixture(undefined);
		const s = session(fx, {
			register: withStages({
				mistakes: () => {
					throw new Error("state unreadable");
				},
			}),
		});
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].error).toContain("the mistakes stage failed: state unreadable");
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "error" });
	}, 30_000);

	test("a stage that outlasts its share of the stop budget is an error and is not waited for", async () => {
		process.env.DONE_GATE_STAGE_BUDGET_MS = "100";
		const fx = fixture(undefined);
		const s = session(fx, { register: withStages({ escape: neverSettles }) });
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const began = Date.now();
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(1200);
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain("took longer than 0.1 s");
	}, 30_000);

	test("a missing ast-grep binary is one error with the way to restore it, and does not block", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined);
		const s = session(fx, { cwd: fx.base, register: withStages({ astGrep: join(fx.base, "no-such-ast-grep") }) });
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		await s.call("write", { path: join(other, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		put(other, { "src/a.ts": `${EXCUSE}export const a = 2;\n` });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "error", [other]: "error" });
		const error = rows(fx)[0].error ?? "";
		expect(error).toContain(`cd "${harnessDir()}" && bun install`);
		expect(error.split("ast-grep is missing")).toHaveLength(2);
		expect(s.notices.some(text => text.includes("not enforced") && text.includes("bun install"))).toBe(true);
	}, 30_000);

	test("the real escape stage hitting the ast-grep output cap is a stage error: the stop is allowed, the row says so and the user gets the not-enforced notice", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		process.env.DONE_GATE_ESCAPE_MAX_OUTPUT_BYTES = "6000";
		try {
			const lines = Array.from({ length: 60 }, (_, index) => `export const v${index} = "literal number ${index}"; // note ${index}\n`);
			edit(fx, "src/a.ts", lines.join(""));
			expect(await s.stop()).toBeUndefined();
		} finally {
			delete process.env.DONE_GATE_ESCAPE_MAX_OUTPUT_BYTES;
		}
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain("printed more than 6000 bytes");
		expect(s.notices.filter(text => text.includes("not enforced") && text.includes("printed more than 6000 bytes"))).toHaveLength(1);
	}, 30_000);

	test("a repo with a 150 KB line in a generated .js and a banned comment in a normal file refuses for the comment, lists the big file as unscanned once the comment is gone, and logs no error", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		const header = `// bundle\n${"\n".repeat(8)}// @generated by the build tool\n`;
		put(fx.root, { "web/app.js": `${header}var a="${"x".repeat(150_000)}";\n` });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		refusedFor(refused?.reason, "escape:comment", fx);
		expect(refused?.reason).toContain("src/a.ts:1");
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.filter(text => text.includes("web/app.js"))).toHaveLength(1);
		expect(rows(fx).map(row => row.error)).toEqual([undefined, undefined]);
		expect(s.notices.filter(text => text.includes("not enforced"))).toEqual([]);
	}, 60_000);
});

describe("done gate stages: edit feedback", () => {
	const input = { input: "[src/a.ts#1A2B]\nPUT >$:\n+// workaround for the parser", path: "src/a.ts", paths: ["src/a.ts"] };

	test("the result of an edit that added a comment tells the session which line, once", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.call("edit", input);
		edit(fx, "src/a.ts", "export const a = 1;\n// workaround for the parser\n");
		const first = await s.result("edit", input);
		const context = first?.additionalContext ?? "";
		expect(context.split("\n")[0]).toContain("will be refused when you finish");
		expect(context).toContain("fix them now");
		refusedFor(context, "escape:comment");
		expect(context).toContain("src/a.ts:2");
		expect(context).toContain("// workaround for the parser");
		expect(await s.result("edit", input)).toBeUndefined();
	}, 30_000);

	test("a worker session gets no done-gate notice for an edit that added a comment", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { kind: "sub" });
		await s.call("edit", input);
		edit(fx, "src/a.ts", "export const a = 1;\n// workaround for the parser\n");
		expect(await s.result("edit", input)).toBeUndefined();
	}, 30_000);

	test("feedback repeats only when a file's finding set changes, and starts over after a fix", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		const both = { paths: ["src/a.ts", "src/c.ts"] };
		await s.call("edit", both);
		edit(fx, "src/a.ts", "export const a = 1;\n// first excuse here\n");
		put(fx.root, { "src/c.ts": "export const c = 1;\n// second excuse here\n" });
		const first = (await s.result("edit", both))?.additionalContext ?? "";
		expect(first).toContain("src/a.ts:2");
		expect(first).toContain("src/c.ts:2");
		expect(await s.result("edit", both)).toBeUndefined();
		edit(fx, "src/c.ts", "export const c = 1;\n// third excuse here\n");
		const changed = (await s.result("edit", both))?.additionalContext ?? "";
		expect(changed).toContain("src/c.ts:2");
		expect(changed).not.toContain("src/a.ts");
		edit(fx, "src/a.ts", "export const a = 1;\n");
		expect(await s.result("edit", both)).toBeUndefined();
		edit(fx, "src/a.ts", "export const a = 1;\n// first excuse here\n");
		expect((await s.result("edit", both))?.additionalContext).toContain("src/a.ts:2");
	}, 30_000);

	test("an error result, another tool and a clean file give no feedback", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 1;\n// workaround for the parser\n");
		expect(await s.result("edit", input, { isError: true })).toBeUndefined();
		expect(await s.result("read", { path: "src/a.ts" })).toBeUndefined();
		expect(await s.result("bash", { command: "ls" })).toBeUndefined();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.result("edit", input)).toBeUndefined();
	}, 30_000);

	test("the base is the session baseline: a comment committed during the session is reported", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "// workaround for the parser\nexport const a = 2;\n");
		git(fx.root, "commit", "-qam", "commit with a comment");
		expect(await s.result("edit", input)).toBeDefined();
	}, 30_000);

	test("a comment that was already in the file before the change is not reported", async () => {
		const fx = fixture(undefined, { "src/a.ts": "// workaround for the parser\nexport const a = 1;\n" });
		const s = session(fx);
		await s.prompt();
		await s.call("edit", input);
		edit(fx, "src/a.ts", "// workaround for the parser\nexport const a = 2;\n");
		expect(await s.result("edit", input)).toBeUndefined();
	}, 30_000);

	test("a weakened gate file is reported straight after the edit that weakened it", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "true", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, ".omp/gate.json"), content: "{}" });
		edit(fx, ".omp/gate.json", JSON.stringify({ checks: [] }));
		const reply = await s.result("write", { path: join(fx.root, ".omp/gate.json"), content: "{}" });
		refusedFor(reply?.additionalContext, "escape:weakened-gate");
	}, 30_000);

	test("an ast_edit reports once it has applied, at its own result or through the resolve that applied its proposal, not while staged", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 1;\n// workaround for the parser\n");
		const args = { paths: ["src/a.ts"] };
		expect(await s.result("ast_edit", args, { details: { applied: false, files: ["src/a.ts"], cwd: fx.root } })).toBeUndefined();
		const resolveInput = { path: "xd://resolve", content: "apply it" };
		const proposal = { xdev: { tool: "ast_edit", inner: { applied: false, files: ["src/a.ts"] } } };
		expect(await s.result("write", { path: "xd://ast_edit", content: "{}" }, { details: proposal })).toBeUndefined();
		const applied = { xdev: { tool: "resolve", inner: { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["src/a.ts"] } } } };
		const viaResolve = await s.result("write", resolveInput, { details: applied });
		expect(viaResolve?.additionalContext).toContain("src/a.ts:2");
		const own = await s.result("ast_edit", args, { details: { applied: true, files: ["src/a.ts"], cwd: fx.root } });
		expect(own).toBeUndefined();
		edit(fx, "src/a.ts", "export const a = 1;\n// another excuse here\n");
		expect((await s.result("ast_edit", args, { details: { applied: true, files: ["src/a.ts"], cwd: fx.root } }))?.additionalContext).toContain("another excuse here");
	}, 30_000);

	test("feedback returns nothing at its deadline and when the stage throws", async () => {
		process.env.DONE_GATE_FEEDBACK_DEADLINE_MS = "100";
		const fx = fixture(undefined);
		const slow = session(fx, { register: withStages({ escape: neverSettles }) });
		await slow.prompt();
		await slow.call("edit", input);
		edit(fx, "src/a.ts", "export const a = 1;\n// workaround for the parser\n");
		const began = Date.now();
		expect(await slow.result("edit", input)).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(1200);
		const broken = session(fx, {
			register: withStages({
				escape: async () => {
					throw new Error("boom");
				},
			}),
		});
		await broken.prompt();
		await broken.call("edit", input);
		expect(await broken.result("edit", input)).toBeUndefined();
	}, 30_000);
});

describe("done gate stages: pieces", () => {
	test("rule findings read file:line [class] message, mistakes read as their message", () => {
		const rule = findingProblem("/r", "rules", [{ stage: "rules", class: "no-legacy", message: "use the client", file: "src/a.ts", line: 4 }]);
		expect(rule?.text).toContain("src/a.ts:4 [no-legacy] use the client");
		const mistake = findingProblem("/r", "mistakes", [{ stage: "mistakes", class: "unresolved", message: "Unresolved mistake m1", text: "m" }]);
		expect(mistake?.text).toBe("Unresolved mistake m1");
	});

	test("a refusal lists escape, rules and mistakes findings before a running check, failed checks and missing evidence", () => {
		const item = (kind: Problem["kind"], name: string, text: string): Problem => ({ kind, repo: "/r", name, state: text, text, classes: { [`${name}:x`]: 1 } });
		const result: RepoResult = {
			repo: "/r",
			changed: 1,
			gated: true,
			problems: [item("check", "c", "CHECK"), item("evidence", "e", "EVIDENCE"), item("finding", "mistakes", "MISTAKES"), item("finding", "rules", "RULES"), item("finding", "escape", "ESCAPE"), item("running", "r", "RUNNING")],
			waived: [],
			warnings: [],
			accepted: [],
			unscanned: [],
			preexisting: [],
			blockedBefore: false,
			stageErrors: [],
		};
		const decision = decideStop([result], { refusals: 0, waits: 0 });
		expect(decision.block && decision.reason.split("\n\n").slice(0, 6)).toEqual(["ESCAPE", "RULES", "MISTAKES", "RUNNING", "CHECK", "EVIDENCE"]);
	});

	test("waivedStop allows, marks every repo user-waived and names what it let through", () => {
		const problem = findingProblem("/r", "escape", [finding({ class: "weakened-gate", file: ".omp/gate.json", line: undefined })]);
		const decision = waivedStop([{ repo: "/r", changed: 1, gated: true, problems: problem ? [problem] : [], waived: [], warnings: [], accepted: [], unscanned: [], preexisting: [], blockedBefore: false, stageErrors: [] }], "ok by me");
		expect(decision.block).toBe(false);
		expect(decision.outcomes).toEqual({ "/r": "user-waived" });
		expect(decision.notices[0]).toContain("ok by me");
		expect(decision.notices[0]).toContain("escape:weakened-gate (.omp/gate.json)");
	});

	test("runShell captures output and exit codes, and reports a directory that is missing", async () => {
		const fx = fixture(undefined);
		expect(await runShell("echo out; echo err >&2; exit 3", fx.root)).toEqual({ exitCode: 3, output: expect.stringContaining("out") });
		expect((await runShell("echo out; echo err >&2", fx.root)).output).toContain("err");
		expect((await runShell("kill -9 $$", fx.root)).exitCode).toBe(137);
		const missing = await runShell("true", join(fx.base, "no-such-dir"));
		expect(missing.exitCode).toBe(127);
		expect(missing.output).toContain("could not start bash");
	}, 30_000);
});

describe("gate-stats: findings, waivers and mistakes", () => {
	const row = (at: string, session: string, outcome: Record<string, string>, findings?: Record<string, number>, waiver?: string): Row => ({
		at: `2026-11-16T${at}:00.000Z`,
		session,
		cwd: "/w",
		repos: Object.keys(outcome),
		changed: 1,
		skills: [],
		outcome,
		...(findings ? { findings } : {}),
		...(waiver ? { waiver } : {}),
	});

	test("refusals are counted once per stop for each class among its findings; waived and unsatisfied stops are not refusals", () => {
		const summary = summarize([
			row("01:00", "s1", { "/r": "blocked" }, { "escape:comment": 2, "rules:no-legacy": 1 }),
			row("01:05", "s1", { "/r": "blocked" }, { "escape:comment": 1 }),
			row("01:10", "s1", { "/r": "user-waived" }, { "escape:comment": 1 }, "intentional"),
			row("02:00", "s2", { "/r": "blocked" }, { "mistakes:unresolved": 1, "checks:failed": 1 }),
			row("02:05", "s2", { "/r": "unsatisfied" }, { "mistakes:unresolved": 1 }),
			row("03:00", "s3", { "/r": "running" }, { "checks:running": 1 }),
		]);
		expect(summary.refusals).toEqual({ "escape:comment": 2, "rules:no-legacy": 1, "mistakes:unresolved": 1, "checks:failed": 1, "checks:running": 1 });
		expect(summary.userWaived).toBe(1);
		expect(summary.counts["user-waived"]).toBe(1);
	});

	test("render prints refusals per class, the user-waived count and the mistake numbers", () => {
		const summary = summarize([row("01:00", "s1", { "/r": "blocked" }, { "escape:comment": 2 }), row("01:05", "s1", { "/r": "user-waived" }, { "escape:comment": 2 }, "why")]);
		const text = render(summary, 7, 0, { opened: 5, resolved: 3, unencoded: 1, refused: 2, byKind: { lint: 2, test: 1 } });
		expect(text).toContain("stops refused, per finding class:\n     1  escape:comment");
		expect(text).toContain("let through by /gate-ok (user-waived stops): 1");
		expect(text).toContain("opened:     5");
		expect(text).toContain("resolved:   3 (lint 2, test 1)");
		expect(text).toContain("unencoded:  1");
		expect(text).toContain("refused checks: 2");
		expect(text).toContain("3/4 (75%)");
		expect(render(summarize([]), 7)).toContain("stops refused, per finding class:\n  none");
		expect(render(summarize([]), 7)).not.toContain("mistake obligations");
	});

	test("parseRow keeps findings and the waiver and drops anything that is not a count", () => {
		const line = JSON.stringify({ at: "2026-11-16T01:00:00.000Z", session: "s", cwd: "/w", changed: 1, skills: [], outcome: { "/r": "user-waived" }, findings: { "escape:comment": 2, bad: "x" }, waiver: "ok" });
		expect(parseRow(line)).toMatchObject({ findings: { "escape:comment": 2 }, waiver: "ok" });
		expect(parseRow(JSON.stringify({ at: "2026-11-16T01:00:00.000Z", outcome: {}, findings: [1] }))?.findings).toBeUndefined();
	});

	test("the mistake numbers come from what the mistake tool logged", async () => {
		const fx: Fixture = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		put(fx.root, { "src/a.ts": "export const a = 1;\n" });
		await s.tool("mistake", { action: "open", text: "one" });
		put(fx.root, { "src/a.ts": "export const a = 2;\n", "src/a.test.ts": 'grep -q "a = 2" src/a.ts\n' });
		await s.tool("mistake", { action: "resolve", id: "m1", cause: "c", check: { kind: "test", path: "src/a.test.ts", command: "sh src/a.test.ts" } });
		expect(mistakeStats(7)).toEqual({ opened: 1, resolved: 1, unencoded: 0, refused: 0, byKind: { test: 1 } });
		expect(render(summarize([]), 7, 0, mistakeStats(7))).toContain("resolved:   1 (test 1)");
	}, 30_000);
});

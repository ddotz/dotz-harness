import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, lintKit, refusedFor, registerWith, rows, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true, strictForms: true, mistakes: true });

const savedRoots = process.env.DONE_GATE_TEMP_ROOTS;

afterEach(() => {
	if (savedRoots === undefined) delete process.env.DONE_GATE_TEMP_ROOTS;
	else process.env.DONE_GATE_TEMP_ROOTS = savedRoots;
});

const PAIR = "export function encodeToken(v: string): string {\n\treturn btoa(v);\n}\nexport function decodeToken(v: string): string {\n\ttry {\n\t\treturn atob(v);\n\t} catch {}\n\treturn v;\n}\n";
const BANNED = 'export const a = legacyFetch("https://example.com");\n';
const EXCUSE = "// workaround for the broken parser\nexport const c = 1;\n";
const UI_GATE = { evidence: [{ name: "ui", paths: ["src/**/*.tsx"], dir: ".omp/verify/runs" }] };
const NO_GATE_HEADS_UP = "has no gate file, so nothing checks a change here when a session stops";

async function ran(s: Session, command: string): Promise<string | undefined> {
	await s.call("bash", { command });
	return (await s.result("bash", { command }))?.additionalContext;
}

function creating(file: string, content: string): string {
	const lines = content.replace(/\n$/, "").split("\n");
	return `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join("")}`;
}

async function applied(s: Session, fx: Fixture, patch: string): Promise<string | undefined> {
	const path = join(fx.base, "change.patch");
	writeFileSync(path, patch);
	const command = `git apply ${path}`;
	await s.call("bash", { command });
	execFileSync("git", ["apply", path], { cwd: fx.root });
	return (await s.result("bash", { command }))?.additionalContext;
}

const lineCount = (text: string | undefined): number => (text ?? "").split("\n").length;

describe("early notices: edit-time feedback carries the rules and defaults findings the stop would report", () => {
	test("(REQ1) a session's edit adding a swallowed error is told the defaults finding, and the same edit again is told nothing", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		const told = (await s.editFile("src/token.ts", PAIR))?.additionalContext;
		expect(told).toContain("src/token.ts:7 [swallowed-error]");
		expect(await s.editFile("src/token.ts", PAIR)).toBeUndefined();
	}, 30_000);

	test("(REQ1) a session's edit adding a call the project rules ban is told the rule", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const s = session(fx);
		await s.prompt();
		expect((await s.editFile("src/a.ts", BANNED))?.additionalContext).toContain("src/a.ts:1 [example-banned-api]");
	}, 30_000);
});

describe("early notices: a patch-applying call gets the feedback of an edit", () => {
	test("(REQ2) a `git apply` that adds a refused comment is told the escape finding on that bash result", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		const told = await applied(s, fx, creating("src/c.ts", EXCUSE));
		refusedFor(told, "escape:comment");
		expect(told).toContain("src/c.ts:1");
	}, 30_000);
});

describe("early notices: the gate file and the evidence the stop will ask for", () => {
	beforeEach(() => {
		process.env.DONE_GATE_TEMP_ROOTS = "";
	});

	test("(REQ3) the first source write in a repo the stop will ask a gate file of is told once, and the first stop is still refused with verify:no-gate-file", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		const told = (await s.editFile("src/a.ts", "export const a = 2;\n"))?.additionalContext;
		expect(told).toContain(`${fx.root} ${NO_GATE_HEADS_UP}`);
		expect(lineCount(told)).toBeLessThanOrEqual(12);
		expect(await s.editFile("src/a.ts", "export const a = 3;\n")).toBeUndefined();
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(`${fx.root} ${NO_GATE_HEADS_UP}`);
		expect(rows(fx)[0].findings).toEqual({ "verify:no-gate-file": 1 });
	}, 30_000);

	test("(REQ3) a subagent session is told nothing about the gate file", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { kind: "sub" });
		expect(await s.editFile("src/a.ts", "export const a = 2;\n")).toBeUndefined();
	}, 30_000);

	test("(REQ3) a write matching an evidence entry is told once per entry what the stop will ask for, and the first stop is still refused with evidence:missing", async () => {
		const fx = fixture(UI_GATE, { "src/a.ts": "export const a = 1;\n" });
		const s = session(fx);
		await s.prompt();
		const told = (await s.editFile("src/App.tsx", "export const App = 1;\n"))?.additionalContext;
		expect(told).toContain('evidence "ui"');
		expect(told).toContain("waiver-<slug>.md");
		expect(lineCount(told)).toBeLessThanOrEqual(12);
		expect(await s.editFile("src/Other.tsx", "export const Other = 1;\n")).toBeUndefined();
		expect(await s.editFile("src/a.ts", "export const a = 2;\n")).toBeUndefined();
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain('evidence "ui" is missing');
		expect(rows(fx)[0].findings).toEqual({ "evidence:missing": 1 });
	}, 30_000);
});

describe("early notices: open mistakes at the first verification after the last write", () => {
	test("(REQ4) a command run after the last source write is told the open mistake once", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		expect((await s.tool("mistake", { action: "open", text: "used legacyFetch in src/a.ts", repeat: true })).isError).toBeFalsy();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const told = await ran(s, "bun test");
		expect(told).toContain("Unresolved mistake m1");
		expect(lineCount(told)).toBeLessThanOrEqual(12);
		expect(await ran(s, "bun test")).toBeUndefined();
		expect((await s.stop())?.reason).toContain("Unresolved mistake m1");
	}, 30_000);

	test("(REQ4) a command run after the last source write is told nothing when no mistake is open", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await ran(s, "bun test")).toBeUndefined();
	}, 30_000);
});

describe("early notices: they fail open", () => {
	test("(REQ5) a rules stage that throws adds no notice and no error, and the defaults finding of the same edit is still told", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const s = session(fx, {
			register: registerWith({
				rules: async () => {
					throw new Error("rules failed");
				},
			}),
		});
		await s.prompt();
		const told = (await s.editFile("src/token.ts", `${BANNED}${PAIR}`))?.additionalContext;
		expect(told).toContain("[swallowed-error]");
		expect(told).not.toContain("rules failed");
		expect(told).not.toContain("[example-banned-api]");
	}, 30_000);

	test("(REQ5) a mistakes stage that throws at a command after the last write adds no notice and no error", async () => {
		const fx = fixture(undefined);
		const s = session(fx, {
			register: registerWith({
				mistakes: () => {
					throw new Error("state unreadable");
				},
			}),
		});
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await ran(s, "bun test")).toBeUndefined();
	}, 30_000);

	test("(REQ5) a forms stage that never settles is cut at the feedback deadline and the escape finding is still told", async () => {
		process.env.DONE_GATE_FEEDBACK_DEADLINE_MS = "1500";
		const fx = fixture(undefined);
		const s = session(fx, { register: registerWith({ forms: () => new Promise(() => undefined) }) });
		await s.prompt();
		const began = Date.now();
		const told = (await s.editFile("src/a.ts", "export const a = 1;\n// workaround\n"))?.additionalContext;
		expect(Date.now() - began).toBeLessThan(3000);
		expect(told).toContain("src/a.ts:2");
	}, 30_000);
});

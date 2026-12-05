import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { EscapeInput, Finding } from "../gate/types.ts";
import { edit, fixture, registerWith, session, useGateFixtures } from "./done-gate-fixture";

useGateFixtures();

beforeEach(() => {
	process.env.DONE_GATE_NO_COMMENTS = "1";
	process.env.DONE_GATE_STRICT_FORMS = "1";
});

afterEach(() => {
	delete process.env.DONE_GATE_NO_COMMENTS;
	delete process.env.DONE_GATE_STRICT_FORMS;
});

const MOVED = "// Retries twice because the upstream API drops the first request after idle.\nexport function fetchTwice() {\n\treturn 2;\n}\n";
const HOME = { "src/a.ts": `export const a = 1;\n${MOVED}`, "src/b.ts": "export const b = 1;\n" };

const commentIn = (file: string): Finding => ({ stage: "escape", class: "comment", message: "New comment refused.", file, line: 1, text: `// in ${file}` });

function everyFileFound(inputs: EscapeInput[]) {
	return registerWith({
		escape: async input => (inputs.push(input), { findings: input.files.map(commentIn), accepted: [], unscanned: [] }),
	});
}

describe("done gate feedback: it agrees with the stop", () => {
	for (const kind of ["main", "sub"]) {
		test(`(item 5) a ${kind} session that removes a comment from one file and writes it in another is told nothing: the comment is carried`, async () => {
			const fx = fixture(undefined, HOME);
			const s = session(fx, { kind });
			await s.prompt();
			await s.call("edit", { path: join(fx.root, "src/a.ts") });
			edit(fx, "src/a.ts", "export const a = 1;\n");
			expect(await s.result("edit", { path: join(fx.root, "src/a.ts") })).toBeUndefined();
			await s.call("write", { path: join(fx.root, "src/b.ts"), content: "x" });
			edit(fx, "src/b.ts", `export const b = 1;\n${MOVED}`);
			expect(await s.result("write", { path: join(fx.root, "src/b.ts"), content: "x" })).toBeUndefined();
			if (kind === "main") expect(await s.stop()).toBeUndefined();
		}, 30_000);
	}

	test("(item 5) the same comment written in a second file while the first still holds it is reported, as the stop would at that moment", async () => {
		const fx = fixture(undefined, HOME);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/b.ts"), content: "x" });
		edit(fx, "src/b.ts", `export const b = 1;\n${MOVED}`);
		const reply = await s.result("write", { path: join(fx.root, "src/b.ts"), content: "x" });
		expect(reply?.additionalContext).toContain("src/b.ts:2");
		expect((await s.stop())?.decision).toBe("block");
	}, 30_000);

	test("(item 5) a main session's feedback scans every file the session changed in the repo, bash changes included, and reports only the files of the call", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "src/d.ts": "export const d = 1;\n" });
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: everyFileFound(inputs) });
		await s.prompt();
		await s.bash("printf 'export const d = 2;\\n' > src/d.ts");
		const reply = await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(inputs.at(-1)?.files).toEqual(["src/a.ts", "src/d.ts"]);
		expect([...(inputs.at(-1)?.toolEdited ?? [])]).toEqual(["src/a.ts"]);
		expect(typeof inputs.at(-1)?.baseText).toBe("function");
		expect(typeof inputs.at(-1)?.acceptedText).toBe("function");
		expect(reply?.additionalContext).toContain("src/a.ts:1");
		expect(reply?.additionalContext).not.toContain("src/d.ts");
	}, 30_000);

	test("(item 5) at most 200 files are scanned for one feedback, and the files of the call are among them", async () => {
		const fx = fixture(undefined);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: everyFileFound(inputs) });
		await s.prompt();
		await s.bash('for i in $(seq 1 250); do printf "export const f%s = 1;\\n" $i > src/f$i.ts; done');
		await s.editFile("src/a.ts", "export const a = 2;\n");
		const files = inputs.at(-1)?.files ?? [];
		expect(files.length).toBeLessThanOrEqual(200);
		expect(files).toContain("src/a.ts");
	}, 30_000);
});

describe("done gate feedback: its stage work is cancelled when the handler stops waiting", () => {
	test("(item 6) a session's stage gets a signal that fires at the feedback deadline", async () => {
		process.env.DONE_GATE_FEEDBACK_DEADLINE_MS = "100";
		const fx = fixture(undefined);
		const signals: (AbortSignal | undefined)[] = [];
		const hanging = registerWith({
			escape: input => {
				signals.push(input.signal);
				const { promise, reject } = Promise.withResolvers<never>();
				input.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
				return promise;
			},
		});
		const s = session(fx, { register: hanging });
		await s.prompt();
		const began = Date.now();
		expect(await s.editFile("src/a.ts", "export const a = 2;\n// workaround\n")).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(1500);
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(true);
	}, 30_000);

	test("(item 6) a feedback that finished in time leaves no signal unfired either", async () => {
		const fx = fixture(undefined);
		const signals: (AbortSignal | undefined)[] = [];
		const s = session(fx, { register: registerWith({ escape: async input => (signals.push(input.signal), { findings: [], accepted: [], unscanned: [] }) }) });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(signals.length).toBeGreaterThan(0);
		expect(signals.every(signal => signal?.aborted === true)).toBe(true);
	}, 30_000);
});

const PRODUCT = { "src/a.ts": "export const a = 1;\n", "src/a.test.ts": "export const t = 1;\n" };
const EMPTY_CATCH = "export function f() {\n\ttry {\n\t\tg();\n\t} catch {}\n}\n";

describe("done gate feedback: swallowed errors and any", () => {
	test("without opt-in toggles, plain comments and strict forms emit no feedback while suppressions still do", async () => {
		delete process.env.DONE_GATE_NO_COMMENTS;
		delete process.env.DONE_GATE_STRICT_FORMS;
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx);
		await s.prompt();
		expect(await s.editFile("src/a.ts", "// plain comment\nexport const a: any = 1;\n")).toBeUndefined();
		const suppressed = await s.editFile("src/a.ts", "// @ts-ignore\nexport const a: any = 1;\n");
		expect(suppressed?.additionalContext).toContain("Suppression refused");
	}, 30_000);

	test("an edit adding an empty catch is told which class it is, with the line", async () => {
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx);
		await s.prompt();
		const reply = await s.editFile("src/a.ts", EMPTY_CATCH);
		expect(reply?.additionalContext).toContain("src/a.ts:4 [swallowed-error]");
		expect(reply?.additionalContext).toContain("catch {}");
	}, 30_000);

	test("an edit adding `: any` in a product file is told it is a type-escape", async () => {
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx);
		await s.prompt();
		const reply = await s.editFile("src/a.ts", "export const a: any = 1;\n");
		expect(reply?.additionalContext).toContain("src/a.ts:1 [type-escape]");
	}, 30_000);

	test("the same edit in a test file is told nothing", async () => {
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx);
		await s.prompt();
		expect(await s.editFile("src/a.test.ts", "export const t: any = 1;\n")).toBeUndefined();
	}, 30_000);

	test("re-indenting an existing empty catch is told nothing", async () => {
		const fx = fixture(undefined, { "src/a.ts": EMPTY_CATCH });
		const s = session(fx);
		await s.prompt();
		expect(await s.editFile("src/a.ts", EMPTY_CATCH.replaceAll("\t", "  "))).toBeUndefined();
	}, 30_000);

	test("an unchanged finding set is not repeated on the next edit of the file, and a newly added one is", async () => {
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx);
		await s.prompt();
		expect((await s.editFile("src/a.ts", "export const a: any = 1;\n"))?.additionalContext).toContain("[type-escape]");
		expect(await s.editFile("src/a.ts", "export const a: any = 1;\nexport const b = 2;\n")).toBeUndefined();
		const more = await s.editFile("src/a.ts", "export const a: any = 1;\nexport const b: any = 2;\n");
		expect(more?.additionalContext).toContain("[type-escape]");
	}, 30_000);

	test("a forms stage that throws still delivers the escape finding of the same edit", async () => {
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx, {
			register: registerWith({
				forms: async () => {
					throw new Error("forms failed");
				},
			}),
		});
		await s.prompt();
		const reply = await s.editFile("src/a.ts", "export const a = 1;\n// workaround\n");
		expect(reply?.additionalContext).toContain("src/a.ts:2");
	}, 30_000);

	test("a forms stage cut by the feedback deadline still delivers the escape finding", async () => {
		process.env.DONE_GATE_FEEDBACK_DEADLINE_MS = "1500";
		const fx = fixture(undefined, PRODUCT);
		const s = session(fx, { register: registerWith({ forms: () => new Promise(() => undefined) }) });
		await s.prompt();
		const reply = await s.editFile("src/a.ts", "export const a = 1;\n// workaround\n");
		expect(reply?.additionalContext).toContain("src/a.ts:2");
	}, 30_000);
});

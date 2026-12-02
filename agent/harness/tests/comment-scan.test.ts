import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { refusedComments } from "../checks/comments.ts";

const SCRIPT = join(import.meta.dir, "..", "checks", "comments.ts");
const FILES: Record<string, string> = {
	"allowed-why.ts": ["export const reach = 1;", "// why(platform): POSIX unlink(2) man page reports a missing file as ENOENT", "export const missing = 2;", ""].join("\n"),
	"allowed-doc.ts": ["/** Doubles `value`. */", "export function double(value: number): number {", "\treturn value * 2;", "}", ""].join("\n"),
	"refused-doc.ts": ["/** Doubles `value`. */", "function double(value: number): number {", "\treturn value * 2;", "}", "export const used = double(1);", ""].join("\n"),
	"refused-plain.ts": ["export const value = 1;", "// says what the next line does", "export const other = 2;", ""].join("\n"),
	"refused-why-without-reference.ts": ["export const value = 1;", "// why(platform): the platform behaves oddly here", "export const other = 2;", ""].join("\n"),
	"literals.ts": ['export const text = "// not a comment";', "export const template = `/* not a comment */ ${1 + 1} // still text`;", "export const pattern = /\\/\\/ not a comment/;", ""].join("\n"),
	"nested/inner.ts": ["export const kept = 1;", "// nested plain comment", ""].join("\n"),
	"tests/skipped.ts": "// test files are not scanned\nexport const t = 1;\n",
	"node_modules/dep.ts": "// vendored\nexport const d = 1;\n",
	"checks/fixtures/sample.ts": "// fixture\nexport const f = 1;\n",
	"widget.test.ts": "// named as a test\nexport const w = 1;\n",
};

let root = "";

function cli(...args: string[]): { code: number; out: string; err: string } {
	const run = Bun.spawnSync(["bun", SCRIPT, ...args], { cwd: root });
	return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "comment-scan-"));
	for (const [name, text] of Object.entries(FILES)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("refusedComments", () => {
	test("a why line with a checkable reference is allowed", async () => {
		expect(await refusedComments([join(root, "allowed-why.ts")])).toEqual([]);
	});

	test("a doc comment directly above an export is allowed", async () => {
		expect(await refusedComments([join(root, "allowed-doc.ts")])).toEqual([]);
	});

	test("a doc comment above a function that is not exported is refused", async () => {
		const refused = await refusedComments([join(root, "refused-doc.ts")]);
		expect(refused.map(item => item.line)).toEqual([1]);
		expect(refused[0].text).toBe("/** Doubles `value`. */");
	});

	test("a plain // comment is refused at its line", async () => {
		const refused = await refusedComments([join(root, "refused-plain.ts")]);
		expect(refused).toEqual([{ file: join(root, "refused-plain.ts"), line: 2, text: "// says what the next line does" }]);
	});

	test("a why line without a checkable reference is refused", async () => {
		const refused = await refusedComments([join(root, "refused-why-without-reference.ts")]);
		expect(refused.map(item => item.line)).toEqual([2]);
	});

	test("comment markers inside strings, templates and regular expressions are not comments", async () => {
		expect(await refusedComments([join(root, "literals.ts")])).toEqual([]);
	});

	test("a directory is searched without tests, node_modules, checks/fixtures and test-named files", async () => {
		const files = (await refusedComments([root])).map(item => item.file.slice(root.length + 1));
		expect(files).toEqual(["nested/inner.ts", "refused-doc.ts", "refused-plain.ts", "refused-why-without-reference.ts"]);
	});

	test("an excluded file or directory is skipped", async () => {
		const files = (await refusedComments([root], [join(root, "nested"), join(root, "refused-doc.ts")])).map(item => item.file.slice(root.length + 1));
		expect(files).toEqual(["refused-plain.ts", "refused-why-without-reference.ts"]);
	});
});

describe("comments CLI", () => {
	test("exits 0 and prints nothing when every comment is allowed", () => {
		const run = cli("allowed-why.ts", "allowed-doc.ts", "literals.ts");
		expect(run).toEqual({ code: 0, out: "", err: "" });
	});

	test("exits 1 and lists file:line: text for each refused comment", () => {
		const run = cli("refused-plain.ts", "allowed-doc.ts");
		expect(run.code).toBe(1);
		expect(run.out).toBe("refused-plain.ts:2: // says what the next line does\n");
		expect(run.err).toContain("1 refused comment");
	});

	test("--exclude drops a file from the scan", () => {
		expect(cli("refused-plain.ts", "refused-doc.ts", "--exclude", "refused-plain.ts", "--exclude=refused-doc.ts").code).toBe(0);
		expect(cli("refused-plain.ts", "refused-doc.ts", "--exclude", "refused-plain.ts").out).toBe("refused-doc.ts:1: /** Doubles `value`. */\n");
	});

	test("a missing path exits 2", () => {
		const run = cli("does-not-exist.ts");
		expect(run.code).toBe(2);
		expect(run.err).not.toBe("");
	});
});

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type FormsInput, formsScan } from "../gate/forms.ts";
import type { Finding } from "../gate/types.ts";

setDefaultTimeout(60_000);

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "forms-test", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "forms-test", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const SWALLOWED_MESSAGE = "An error is caught and dropped here. Handle it, let it propagate, or catch only the case you expect and rethrow the rest.";
const ESCAPE_MESSAGE = "`any` switches the type checker off for this value. Type it; for data from outside use `unknown` and narrow it; for a library with wrong types, fix the declaration.";
const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

interface TestRepo {
	dir: string;
	base: string;
	write(path: string, content: string): void;
	remove(path: string): void;
}

type Case = readonly [name: string, source: string, line: number];
type Named = readonly [name: string, file: string, source: string];
type Edit = readonly [name: string, file: string, before: string, after: string];

beforeAll(() => {
	for (const [key, value] of Object.entries(GIT_ENV)) {
		savedEnv[key] = process.env[key];
		process.env[key] = value;
	}
});

afterAll(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(repo: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
}

function makeRepo(files: Record<string, string> = {}): TestRepo {
	const dir = mkdtempSync(join(tmpdir(), "forms-test-"));
	tempDirs.push(dir);
	git(dir, "init", "-q");
	const write = (path: string, content: string): void => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	};
	write("README.md", "fixture\n");
	for (const [path, content] of Object.entries(files)) write(path, content);
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "base");
	return { dir, base: git(dir, "rev-parse", "HEAD"), write, remove: path => rmSync(join(dir, path)) };
}

function src(...lines: string[]): string {
	return `${lines.join("\n")}\n`;
}

function scan(repo: TestRepo, files: string[], extra: Partial<FormsInput> = {}): Promise<Finding[]> {
	return formsScan({ repo: repo.dir, base: repo.base, files, ...extra });
}

async function afterEdit(before: Record<string, string>, after: Record<string, string | null>, extra: Partial<FormsInput> = {}): Promise<string[]> {
	const repo = makeRepo(before);
	for (const [path, content] of Object.entries(after)) {
		if (content === null) repo.remove(path);
		else repo.write(path, content);
	}
	const files = [...new Set([...Object.keys(before), ...Object.keys(after)])];
	return (await scan(repo, files, extra)).map(item => `${item.file} ${item.class} ${item.line ?? "-"}`);
}

async function fresh(file: string, source: string, extra: Partial<FormsInput> = {}): Promise<string[]> {
	return (await afterEdit({}, { [file]: source }, extra)).map(row => row.slice(file.length + 1));
}

const SWALLOWING: readonly Case[] = [
	["catch without a binding", src("try {", "\trun();", "} catch {}"), 3],
	["catch with a binding", src("try {", "\trun();", "} catch (error) {}"), 3],
	["catch with a destructured binding", src("try {", "\trun();", "} catch ({ message }) {}"), 3],
	["catch and try on one line", src("try { run(); } catch (error) {}"), 1],
	["catch holding only a line comment", src("try {", "\trun();", "} catch (error) {", "\t// nothing to do", "}"), 3],
	["catch holding only a block comment", src("try {", "\trun();", "} catch {", "\t/* nothing to do */", "}"), 3],
	["catch holding only an accepted why comment", src("try {", "\tunlink(path);", "} catch {", "\t// why(platform): the file may be gone already, see man unlink(2)", "}"), 3],
	["catch inside a method", src("class Cleaner {", "\tstop(): void {", "\t\ttry {", "\t\t\tthis.run();", "\t\t} catch {}", "\t}", "}"), 5],
	[".catch with an empty arrow function", src("load().catch(() => {});"), 1],
	[".catch with an arrow function that takes the error", src("load().catch(error => {});"), 1],
	[".catch with a parenthesised parameter", src("load().catch((error) => {});"), 1],
	[".catch with an async arrow function", src("load().catch(async () => {});"), 1],
	[".catch returning undefined", src("load().catch(() => undefined);"), 1],
	[".catch returning null", src("load().catch(() => null);"), 1],
	[".catch returning void 0", src("load().catch(() => void 0);"), 1],
	[".catch with an empty function expression", src("load().catch(function () {});"), 1],
	[".catch whose callback holds only a comment", src("load().catch(() => {", "\t// nothing to do", "});"), 1],
	[".catch on an optional chain", src("load()?.catch(() => {});"), 1],
	[".catch ending a chain", src("export const done = load()", "\t.then(use)", "\t.catch(() => {});"), 3],
];

const PYTHON_SWALLOWING: readonly Case[] = [
	["bare except with pass", src("try:", "    run()", "except:", "    pass"), 3],
	["typed except with pass on the same line", src("try:", "    run()", "except ValueError: pass"), 3],
	["typed except with ... below", src("try:", "    run()", "except ValueError:", "    ..."), 3],
	["bare except with ... below", src("try:", "    run()", "except:", "    ..."), 3],
	["typed except with continue below", src("for item in items:", "    try:", "        run(item)", "    except ValueError:", "        continue"), 4],
	["except holding a comment and pass", src("try:", "    run()", "except OSError:", "    # nothing to do", "    pass"), 3],
	["tuple except with an alias", src("try:", "    run()", "except (OSError, ValueError) as error:", "    pass"), 3],
	["except* group", src("try:", "    run()", "except* ValueError:", "    pass"), 3],
];

const NOT_SWALLOWING: readonly Named[] = [
	["a catch with a statement", "a.ts", src("try {", "\trun();", "} catch (error) {", "\treport(error);", "}")],
	["a catch that rethrows", "a.ts", src("try {", "\trun();", "} catch (error) {", "\tthrow error;", "}")],
	["a catch that returns", "a.ts", src("export function read(): string {", "\ttry {", "\t\treturn load();", "\t} catch {", "\t\treturn \"\";", "\t}", "}")],
	["a try with finally and no catch", "a.ts", src("try {", "\trun();", "} finally {", "\tclose();", "}")],
	[".catch(handle)", "a.ts", src("load().catch(handle);")],
	[".catch(e => log(e))", "a.ts", src("load().catch(e => log(e));")],
	[".catch with a callback that logs", "a.ts", src("load().catch(error => {", "\tlog(error);", "});")],
	[".catch with a callback that returns a value", "a.ts", src("load().catch(() => {", "\treturn fallback;", "});")],
	[".catch with two arguments", "a.ts", src("load().catch(() => {}, retries);")],
	[".catch passed on as a value", "a.ts", src("use(load().catch);")],
	["a property named catch holding an arrow function", "a.ts", src("export const thenable = { catch: () => {} };")],
	["a class method named catch with an empty body", "a.js", src("export class NoopThenable {", "\tthen(resolve) {}", "\tcatch(reject) {}", "}")],
	["a class method named catch in TypeScript", "a.ts", src("export class NoopThenable {", "\tthen(resolve: () => void): void {}", "\tcatch(reject: () => void): void {}", "}")],
	["an interface method named catch", "a.ts", src("export interface Thenable {", "\tcatch(onRejected: () => void): Thenable;", "}")],
	["an object method named catch with an empty body", "a.js", src("export const thenable = { catch() {} };")],
	["the text catch {} in a string", "a.ts", src("export const sample = \"try { run(); } catch {}\";")],
	["the text catch {} in a template string", "a.ts", src("export const sample = `try { run(); } catch (error) {}`;")],
	["the text catch {} in a line comment", "a.ts", src("// try { run(); } catch {}", "export const value = 1;")],
	["the text catch {} in a block comment", "a.ts", src("/* try { run(); } catch (error) {} */", "export const value = 1;")],
	["the text .catch(() => {}) in a string", "a.ts", src("export const sample = \"load().catch(() => {})\";")],
	["contextlib.suppress", "a.py", src("import contextlib", "", "with contextlib.suppress(ValueError):", "    run()")],
	["an except that handles the error", "a.py", src("try:", "    run()", "except ValueError as error:", "    log(error)")],
	["an except that re-raises", "a.py", src("try:", "    run()", "except ValueError:", "    raise")],
	["an except that breaks", "a.py", src("for item in items:", "    try:", "        run(item)", "    except ValueError:", "        break")],
	["an except holding a statement and pass", "a.py", src("try:", "    run()", "except ValueError:", "    log()", "    pass")],
	["a method named catch", "a.py", src("class Thenable:", "    def catch(self):", "        pass")],
	["the text except: pass in a string", "a.py", src("SAMPLE = \"try: run() except: pass\"")],
	["the text except: pass in a comment", "a.py", src("# except ValueError: pass", "VALUE = 1")],
];

const CATCH_PLAIN = src("export function run(): void {", "\ttry {", "\t\tstep();", "\t} catch (error) {}", "}");
const CHAIN_PLAIN = src("export const done = load().then(use).catch(() => {});");
const EXCEPT_PLAIN = src("def run():", "    try:", "        step()", "    except OSError:", "        pass");

const UNCHANGED_SWALLOWING: readonly Edit[] = [
	["a catch re-indented", "a.ts", src("export function run(): void {", "  try {", "    step();", "  } catch (error) {}", "}"), src("export function run(): void {", "    try {", "        step();", "    } catch (error) {}", "}")],
	["a catch wrapped in a new block", "a.ts", CATCH_PLAIN, src("export function run(ready: boolean): void {", "\tif (ready) {", "\t\ttry {", "\t\t\tstep();", "\t\t} catch (error) {}", "\t}", "}")],
	["a catch moved into a class", "a.ts", CATCH_PLAIN, src("export class Runner {", "\tstatic run(): void {", "\t\ttry {", "\t\t\tstep();", "\t\t} catch (error) {}", "\t}", "}")],
	["a catch reformatted across lines", "a.ts", src("try { step(); } catch (error) {}"), src("try {", "\tstep();", "} catch (error) {", "}")],
	["a catch joined onto one line", "a.ts", src("try {", "\tstep();", "} catch (error) {", "}"), src("try { step(); } catch (error) {}")],
	["a catch given a comment inside", "a.ts", src("try {", "\tstep();", "} catch (error) {}"), src("try {", "\tstep();", "} catch (error) {", "\t// why(platform): step fails with ENOENT when the file is gone, see man unlink(2)", "}")],
	["a catch with a comment, given more comments", "a.ts", src("try {", "\tstep();", "} catch (error) {", "\t// one", "}"), src("try {", "\tstep();", "} catch (error) {", "\t// one", "\t// two", "}")],
	["a catch on a method of a function renamed", "a.ts", CATCH_PLAIN, CATCH_PLAIN.replace("run", "execute")],
	["a .catch re-indented", "a.ts", src("export function run() {", "  return load().catch(() => {});", "}"), src("export function run() {", "    return load().catch(() => {});", "}")],
	["a .catch wrapped in a new block", "a.ts", CHAIN_PLAIN, src("if (ready) {", "\texport const done = load().then(use).catch(() => {});", "}")],
	["a .catch moved into a class", "a.ts", CHAIN_PLAIN, src("export class Loader {", "\tdone = load().then(use).catch(() => {});", "}")],
	["a .catch reformatted across lines", "a.ts", src("load().catch(() => {});"), src("load()", "\t.catch(() => {", "\t});")],
	["a .catch given a comment inside", "a.ts", src("load().catch(() => {});"), src("load().catch(() => {", "\t// why(platform): the load may be cancelled, see man pthread_cancel(3)", "});")],
	["a .catch(() => undefined) with its argument list reflowed", "a.ts", src("load(a).catch(() => undefined);"), src("load(a, b).catch(() => undefined);")],
	["an except split by a formatter", "a.py", src("try:", "    step()", "except OSError: pass"), src("try:", "    step()", "except OSError:", "    pass")],
	["an except wrapped in a function", "a.py", src("try:", "    step()", "except OSError:", "    pass"), EXCEPT_PLAIN],
	["an except given a comment", "a.py", EXCEPT_PLAIN, src("def run():", "    try:", "        step()", "    except OSError:", "        # why(platform): the file may be gone already, see man unlink(2)", "        pass")],
	["an except moved into a class", "a.py", EXCEPT_PLAIN, src("class Runner:", "    def run(self):", "        try:", "            step()", "        except OSError:", "            pass")],
	["an except with continue re-indented", "a.py", src("for item in items:", "  try:", "    step(item)", "  except OSError:", "    continue"), src("for item in items:", "    try:", "        step(item)", "    except OSError:", "        continue")],
];

const EMPTIED_BY_DELETION: readonly Case[] = [
	["a catch emptied by deleting its statement", src("try {", "\tstep();", "} catch (error) {", "}"), 3],
	["a .catch callback emptied by deleting its statement", src("load().catch(error => {", "});"), 1],
	["a catch given an empty body instead of a call", src("try {", "\tstep();", "} catch (error) {}"), 3],
];

const EMPTIED_BEFORE: readonly string[] = [
	src("try {", "\tstep();", "} catch (error) {", "\treport(error);", "}"),
	src("load().catch(error => {", "\treport(error);", "});"),
	src("try {", "\tstep();", "} catch (error) {", "\treport(error);", "}"),
];

const ANY_FORMS: readonly Named[] = [
	["x as any", "a.ts", src("export const cast = value as any;")],
	["<any>x", "a.ts", src("export const asserted = <any>value;")],
	[": any", "a.ts", src("export const typed: any = load();")],
	["a parameter typed any", "a.ts", src("export function read(input: any): void {}")],
	["any[]", "a.ts", src("export const list: any[] = [];")],
	["Array<any>", "a.ts", src("export const generic: Array<any> = [];")],
	["Record<string, any>", "a.ts", src("export type Bag = Record<string, any>;")],
	["Promise<any>", "a.ts", src("export type Pending = Promise<any>;")],
	["=> any", "a.ts", src("export type Handler = (event: Event) => any;")],
	["<T = any>", "a.ts", src("export interface Box<T = any> {", "\tvalue: T;", "}")],
	["Map<Set<string>, any>", "a.ts", src("export type Index = Map<Set<string>, any>;")],
	["string | any", "a.ts", src("export const either: string | any = load();")],
	["[any, string]", "a.ts", src("export type Pair = [any, string];")],
	["value is any", "a.ts", src("export function isThing(value: unknown): value is any {", "\treturn true;", "}")],
	["x as any as T", "a.ts", src("export const cast = value as any as Config;")],
	["a catch parameter typed any", "a.ts", src("try {", "\trun();", "} catch (error: any) {", "\treport(error);", "}")],
	["a generic call argument", "a.ts", src("export const state = useState<any>(null);")],
	["a constraint extends any", "a.ts", src("export function wrap<T extends any>(value: T): T {", "\treturn value;", "}")],
	["a class field typed any", "a.ts", src("export class Holder {", "\tvalue: any;", "}")],
	["an ambient declaration typed any", "a.ts", src("declare const handle: any;")],
	["an arrow function parameter typed any", "a.ts", src("export const identity = (value: any) => value;")],
	["any in a tsx file", "a.tsx", src("export const typed: any = load();")],
	["any in an mts file", "a.mts", src("export const typed: any = load();")],
	["any in a cts file", "a.cts", src("export const typed: any = load();")],
];

const NO_ESCAPE: readonly Named[] = [
	["x as unknown as T", "a.ts", src("export const cast = value as unknown as Config;")],
	["unknown", "a.ts", src("export const value: unknown = load();")],
	["Array<unknown>", "a.ts", src("export const list: Array<unknown> = [];")],
	["any as a variable name", "a.ts", src("const any = list.some(Boolean);", "export const flags = { all: true, some: any };")],
	["any as an object key", "a.ts", src("export const options = { any: true };")],
	["any as a property access", "a.ts", src("export const found = flags.any;")],
	["any as an enum member", "a.ts", src("export enum Match {", "\tany,", "\tall,", "}")],
	["anyOf as an identifier", "a.ts", src("export const anyOf = [1, 2];")],
	["anyOf as a type name", "a.ts", src("export type Rule = { anyOf: string[] };")],
	["AnyShape as a type name", "a.ts", src("export type AnyShape = { kind: string };")],
	["any in a string", "a.ts", src("export const label = \"value: any\";")],
	["any in a template string", "a.ts", src("export const label = `x as any`;")],
	["any in a line comment", "a.ts", src("// export const value: any = 1;", "export const value = 1;")],
	["any in a block comment", "a.ts", src("/* x as any */", "export const value = 1;")],
	["any in a doc comment", "a.ts", src("/** @param {any} input the raw value */", "export function read(input: unknown): void {}")],
	["any in JSX text", "a.tsx", src("export const view = <p>any</p>;")],
	["any in a JSX attribute string", "a.tsx", src("export const view = <p title=\"any\">text</p>;")],
	["any in a JavaScript file", "a.js", src("/** @type {any} */", "export const value = load();")],
	["any in a Python file", "a.py", src("VALUE = any([1, 2])")],
];

const TEST_AND_DECLARATION_FILES: readonly string[] = ["a.test.ts", "a.spec.ts", "a.test.tsx", "src/__tests__/a.ts", "tests/a.ts", "test/a.ts", "spec/a.ts", "src/a.d.ts", "a.d.ts", "types/a.d.ts", "a.d.mts", "a.d.cts"];

const GENERATED_DIRECTORIES: readonly string[] = ["node_modules/pkg/a.ts", "vendor/a.ts", "third_party/a.ts", "dist/a.ts", "build/a.ts", "target/a.ts", "generated/a.ts", "__generated__/a.ts", "src/vendor/a.ts", "packages/ui/dist/a.ts"];

const BANNERS: readonly (readonly [string, string])[] = [
	["an @generated line", "// @generated"],
	["a Code generated line", "// Code generated by protoc-gen-ts. DO NOT EDIT."],
	["a do not edit line", "/* DO NOT EDIT: written by the build */"],
	["an auto-generated line", "// auto-generated from schema.json"],
];

const BOTH_FORMS = src("try { run(); } catch {}", "export const value: any = load();");

describe("a finding", () => {
	test("carries the stage, class, file, line, the trimmed line and the message", async () => {
		const repo = makeRepo();
		repo.write("src/a.ts", src("export function run(): void {", "\ttry {", "\t\tstep();", "\t} catch (error) {}", "}"));
		expect(await scan(repo, ["src/a.ts"])).toEqual([{ stage: "defaults", class: "swallowed-error", file: "src/a.ts", line: 4, text: "} catch (error) {}", message: SWALLOWED_MESSAGE }]);
	});

	test("a type-escape finding has the same shape", async () => {
		const repo = makeRepo();
		repo.write("src/a.ts", src("export function run(): void {}", "\texport const typed: any = load();"));
		expect(await scan(repo, ["src/a.ts"])).toEqual([{ stage: "defaults", class: "type-escape", file: "src/a.ts", line: 2, text: "export const typed: any = load();", message: ESCAPE_MESSAGE }]);
	});

	test("a line longer than a finding row keeps is cut", async () => {
		const repo = makeRepo();
		const line = `export const typed: any = ${"1 + ".repeat(80)}1;`;
		repo.write("a.ts", src(line));
		const [only] = await scan(repo, ["a.ts"]);
		expect(only.text).toBe(`${line.slice(0, 157)}...`);
	});

	test("findings come ordered by file, then line, then class", async () => {
		const repo = makeRepo();
		repo.write("b.ts", src("try { run(); } catch {}"));
		repo.write("a.ts", src("export const first: any = 1;", "export const second = 2;", "try { run(); } catch (error: any) {}"));
		const rows = (await scan(repo, ["b.ts", "a.ts"])).map(item => `${item.file}:${item.line} ${item.class}`);
		expect(rows).toEqual(["a.ts:1 type-escape", "a.ts:3 swallowed-error", "a.ts:3 type-escape", "b.ts:1 swallowed-error"]);
	});

	test("an empty file list finds nothing", async () => {
		const repo = makeRepo();
		expect(await scan(repo, [])).toEqual([]);
	});
});

describe("table row: a new swallowed error is 1 swallowed-error", () => {
	for (const [name, source, line] of SWALLOWING) {
		test(name, async () => {
			expect(await fresh("a.ts", source)).toEqual([`swallowed-error ${line}`]);
		});
	}

	for (const extension of ["ts", "tsx", "js"]) {
		test(`catch {} in a .${extension} file`, async () => {
			expect(await fresh(`a.${extension}`, src("try {", "\trun();", "} catch {}"))).toEqual(["swallowed-error 3"]);
		});

		test(`.catch(() => {}) in a .${extension} file`, async () => {
			expect(await fresh(`a.${extension}`, src("load().catch(() => {});"))).toEqual(["swallowed-error 1"]);
		});

		test(`.catch(function () {}) in a .${extension} file`, async () => {
			expect(await fresh(`a.${extension}`, src("load().catch(function () {});"))).toEqual(["swallowed-error 1"]);
		});
	}

	test("two new swallowed errors in one file are two findings", async () => {
		expect(await fresh("a.ts", src("try { one(); } catch {}", "load().catch(() => null);"))).toEqual(["swallowed-error 1", "swallowed-error 2"]);
	});

	test("a swallowed error in a test file counts", async () => {
		expect(await fresh("tests/a.test.ts", src("try {", "\trun();", "} catch {}"))).toEqual(["swallowed-error 3"]);
	});

	test("a swallowed error in a vendor-named file counts when no tool edited set is given", async () => {
		expect(await fresh("vendor/a.ts", src("try {", "\trun();", "} catch {}"))).toEqual(["swallowed-error 3"]);
	});
});

describe("table row: Python except holding only pass, ... or continue is 1 swallowed-error", () => {
	for (const [name, source, line] of PYTHON_SWALLOWING) {
		test(name, async () => {
			expect(await fresh("a.py", source)).toEqual([`swallowed-error ${line}`]);
		});
	}

	test("two new excepts are two findings", async () => {
		expect(await fresh("a.py", src("try:", "    one()", "except:", "    pass", "try:", "    two()", "except ValueError:", "    ..."))).toEqual(["swallowed-error 3", "swallowed-error 7"]);
	});
});

describe("table row: forms that are not swallowing are none", () => {
	for (const [name, file, source] of NOT_SWALLOWING) {
		test(name, async () => {
			expect(await fresh(file, source)).toEqual([]);
		});
	}
});

describe("table row: an existing swallowing form that is re-indented, wrapped, moved, reformatted or commented is none", () => {
	for (const [name, file, before, after] of UNCHANGED_SWALLOWING) {
		test(name, async () => {
			expect(await afterEdit({ [file]: before }, { [file]: after })).toEqual([]);
		});
	}
});

describe("table row: a catch whose only statement the session deleted is 1 swallowed-error", () => {
	EMPTIED_BY_DELETION.forEach(([name, after, line], index) => {
		test(name, async () => {
			expect(await afterEdit({ "a.ts": EMPTIED_BEFORE[index] }, { "a.ts": after })).toEqual([`a.ts swallowed-error ${line}`]);
		});
	});

	test("an except emptied to pass", async () => {
		expect(await afterEdit({ "a.py": src("try:", "    step()", "except OSError:", "    log()") }, { "a.py": src("try:", "    step()", "except OSError:", "    pass") })).toEqual(["a.py swallowed-error 3"]);
	});

	test("a handler replaced by an empty one", async () => {
		expect(await afterEdit({ "a.ts": src("load().catch(handle);") }, { "a.ts": src("load().catch(() => undefined);") })).toEqual(["a.ts swallowed-error 1"]);
	});
});

describe("table row: an empty catch moved between changed files is none", () => {
	test("from a.ts to b.ts", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export function a(): void {", "\ttry { step(); } catch {}", "}"), "b.ts": src("export const b = 1;") },
			{ "a.ts": src("export function a(): void {", "\tstep();", "}"), "b.ts": src("export const b = 1;", "export function c(): void {", "\ttry { step(); } catch {}", "}") },
		);
		expect(rows).toEqual([]);
	});

	test("a .catch from a.ts to b.ts", async () => {
		const rows = await afterEdit({ "a.ts": src("load().catch(() => {});"), "b.ts": src("export const b = 1;") }, { "a.ts": src("load();"), "b.ts": src("export const b = 1;", "load().catch(() => {});") });
		expect(rows).toEqual([]);
	});

	test("an except from a.py to b.py", async () => {
		const rows = await afterEdit(
			{ "a.py": src("try:", "    step()", "except OSError:", "    pass"), "b.py": src("VALUE = 1") },
			{ "a.py": src("step()"), "b.py": src("VALUE = 1", "try:", "    step()", "except OSError:", "    pass") },
		);
		expect(rows).toEqual([]);
	});

	test("an any from a.ts to b.ts", async () => {
		const rows = await afterEdit({ "a.ts": src("export const a: any = 1;"), "b.ts": src("export const b = 1;") }, { "a.ts": src("export const a = 1;"), "b.ts": src("export const b: any = 1;") });
		expect(rows).toEqual([]);
	});

	test("the class total spans the languages of the changed files", async () => {
		const rows = await afterEdit({ "a.py": src("try:", "    step()", "except OSError:", "    pass"), "b.ts": src("export const b = 1;") }, { "a.py": src("step()"), "b.ts": src("try { step(); } catch {}") });
		expect(rows).toEqual([]);
	});

	test("a form lost in one class does not pay for a form gained in the other", async () => {
		const rows = await afterEdit({ "a.ts": src("export const a: any = 1;"), "b.ts": src("export const b = 1;") }, { "a.ts": src("export const a = 1;"), "b.ts": src("try { step(); } catch {}") });
		expect(rows).toEqual(["b.ts swallowed-error 1"]);
	});
});

describe("table row: one empty catch removed and another added in the same file is none", () => {
	test("a catch", async () => {
		const rows = await afterEdit({ "a.ts": src("try { one(); } catch {}") }, { "a.ts": src("try { two(); } catch (error) {}") });
		expect(rows).toEqual([]);
	});

	test("a .catch swapped for a catch", async () => {
		const rows = await afterEdit({ "a.ts": src("load().catch(() => {});") }, { "a.ts": src("try { load(); } catch {}") });
		expect(rows).toEqual([]);
	});

	test("an except", async () => {
		const rows = await afterEdit({ "a.py": src("try:", "    one()", "except OSError:", "    pass") }, { "a.py": src("try:", "    two()", "except ValueError:", "    ...") });
		expect(rows).toEqual([]);
	});

	test("an any", async () => {
		const rows = await afterEdit({ "a.ts": src("export const one: any = 1;") }, { "a.ts": src("export const two: Array<any> = [];") });
		expect(rows).toEqual([]);
	});
});

describe("table row: a new type escape is 1 type-escape, except x as unknown as T", () => {
	for (const [name, file, source] of ANY_FORMS) {
		test(name, async () => {
			const line = source.split("\n").findIndex(text => /\bany\b/.test(text)) + 1;
			expect(await fresh(file, source)).toEqual([`type-escape ${line}`]);
		});
	}

	test("x as unknown as T has no any node", async () => {
		expect(await fresh("a.ts", src("export const cast = value as unknown as Config;"))).toEqual([]);
	});

	test("every any in a signature is its own finding", async () => {
		expect(await fresh("a.ts", src("export function merge(left: any, right: any): any {", "\treturn left;", "}"))).toEqual(["type-escape 1", "type-escape 1", "type-escape 1"]);
	});

	test("the forms together are one finding each", async () => {
		const source = src(...ANY_FORMS.filter(([, file]) => file === "a.ts").flatMap(([, , text]) => text.trimEnd().split("\n")));
		const found = await fresh("a.ts", source);
		expect(found).toHaveLength(ANY_FORMS.filter(([, file]) => file === "a.ts").length);
		expect(new Set(found.map(row => row.split(" ")[0]))).toEqual(new Set(["type-escape"]));
	});
});

describe("table row: any that is not a type node is none", () => {
	for (const [name, file, source] of NO_ESCAPE) {
		test(name, async () => {
			expect(await fresh(file, source)).toEqual([]);
		});
	}
});

describe("table row: a line with an existing any whose other tokens the session changed is none", () => {
	const edits: readonly Edit[] = [
		["a function renamed", "a.ts", src("export function f(x: any) {", "\treturn x;", "}"), src("export function g(x: any) {", "\treturn x;", "}")],
		["a variable renamed", "a.ts", src("const v = JSON.parse(s) as any;"), src("const parsed = JSON.parse(s) as any;")],
		["a type alias renamed", "a.ts", src("type Rows = any[];"), src("type Table = any[];")],
		["a key type edited", "a.ts", src("export type Handlers = Record<string | symbol, any>;"), src("export type Handlers = Record<string | number | symbol, any>;")],
		["a parameter added next to an any parameter", "a.ts", src("export function f(x: any): void {}"), src("export function f(x: any, y: string): void {}")],
		["an any line re-indented", "a.ts", src("export class A {", "  value: any;", "}"), src("export class A {", "    value: any;", "}")],
		["an any moved into a class", "a.ts", src("export const v: any = load();"), src("export class A {", "\tstatic v: any = load();", "}")],
		["an any wrapped in a namespace", "a.ts", src("export type Bag = Record<string, any>;"), src("export namespace Types {", "\texport type Bag = Record<string, any>;", "}")],
		["a multi-line Record reflowed to one line", "a.ts", src("export type Handlers = Record<", "\tstring,", "\tany", ">;"), src("export type Handlers = Record<string, any>;")],
	];
	for (const [name, file, before, after] of edits) {
		test(name, async () => {
			expect(await afterEdit({ [file]: before }, { [file]: after })).toEqual([]);
		});
	}
});

describe("table row: type-escape never counts in test files or .d.ts files", () => {
	for (const file of TEST_AND_DECLARATION_FILES) {
		test(`${file} holds every form of the table`, async () => {
			const source = src(...ANY_FORMS.filter(([, name]) => name === "a.ts").flatMap(([, , text]) => text.trimEnd().split("\n")));
			expect(await fresh(file, source)).toEqual([]);
		});
	}

	test("the same forms in a product file are findings", async () => {
		const source = src(...ANY_FORMS.filter(([, name]) => name === "a.ts").flatMap(([, , text]) => text.trimEnd().split("\n")));
		expect((await fresh("src/a.ts", source)).length).toBeGreaterThan(10);
	});

	test("an any removed from a test file does not pay for an any added elsewhere", async () => {
		const rows = await afterEdit({ "a.test.ts": src("export const a: any = 1;"), "b.ts": src("export const b = 1;") }, { "a.test.ts": src("export const a = 1;"), "b.ts": src("export const b: any = 1;") });
		expect(rows).toEqual(["b.ts type-escape 1"]);
	});

	test("a declaration file never offsets either", async () => {
		const rows = await afterEdit({ "types/a.d.ts": src("export declare const a: any;"), "b.ts": src("export const b = 1;") }, { "types/a.d.ts": src("export declare const a: string;"), "b.ts": src("export const b: any = 1;") });
		expect(rows).toEqual(["b.ts type-escape 1"]);
	});

	test("a test file still counts swallowed errors, a declaration file cannot hold one", async () => {
		const rows = await afterEdit({}, { "a.test.ts": BOTH_FORMS, "types/a.d.ts": src("export declare const a: any;") });
		expect(rows).toEqual(["a.test.ts swallowed-error 1"]);
	});
});

describe("table row: a generated or vendored file rewritten through bash is none", () => {
	for (const file of GENERATED_DIRECTORIES) {
		test(`${file} outside the tool edited set`, async () => {
			expect(await fresh(file, BOTH_FORMS, { toolEdited: new Set() })).toEqual([]);
		});

		test(`${file} inside the tool edited set`, async () => {
			expect(await fresh(file, BOTH_FORMS, { toolEdited: new Set([file]) })).toEqual(["swallowed-error 1", "type-escape 2"]);
		});
	}

	for (const [name, banner] of BANNERS) {
		test(`${name} on the first line, outside the tool edited set`, async () => {
			expect(await fresh("src/a.ts", `${banner}\n${BOTH_FORMS}`, { toolEdited: new Set() })).toEqual([]);
		});

		test(`${name} on the fifth line, outside the tool edited set`, async () => {
			expect(await fresh("src/a.ts", src("", "", "", "", banner).slice(0, -1) + `\n${BOTH_FORMS}`, { toolEdited: new Set() })).toEqual([]);
		});

		test(`${name} on the sixth line is not a banner`, async () => {
			expect(await fresh("src/a.ts", `${"\n".repeat(5)}${banner}\n${BOTH_FORMS}`, { toolEdited: new Set() })).toHaveLength(2);
		});

		test(`${name} in the tool edited set`, async () => {
			expect(await fresh("src/a.ts", `${banner}\n${BOTH_FORMS}`, { toolEdited: new Set(["src/a.ts"]) })).toHaveLength(2);
		});
	}

	test("a Python file with an @generated line is skipped outside the tool edited set", async () => {
		expect(await fresh("a.py", src("# @generated", "try:", "    run()", "except:", "    pass"), { toolEdited: new Set() })).toEqual([]);
	});

	test("without a tool edited set every file counts as tool edited", async () => {
		expect(await fresh("dist/a.ts", BOTH_FORMS)).toEqual(["swallowed-error 1", "type-escape 2"]);
		expect(await fresh("src/a.ts", `// @generated\n${BOTH_FORMS}`)).toEqual(["swallowed-error 2", "type-escape 3"]);
	});

	test("the tool edited set is matched after normalising its paths", async () => {
		expect(await fresh("dist/a.ts", BOTH_FORMS, { toolEdited: new Set(["./dist/a.ts"]) })).toHaveLength(2);
		expect(await fresh("dist/a.ts", BOTH_FORMS, { toolEdited: new Set(["dist\\a.ts"]) })).toHaveLength(2);
	});

	test("a tool edited ordinary file beside a skipped one is the only one judged", async () => {
		const rows = await afterEdit({}, { "dist/a.ts": BOTH_FORMS, "src/b.ts": BOTH_FORMS }, { toolEdited: new Set(["src/b.ts"]) });
		expect(rows).toEqual(["src/b.ts swallowed-error 1", "src/b.ts type-escape 2"]);
	});

	test("a skipped file that lost forms does not pay for forms added elsewhere", async () => {
		const rows = await afterEdit({ "dist/a.ts": BOTH_FORMS, "src/b.ts": src("export const b = 1;") }, { "dist/a.ts": null, "src/b.ts": BOTH_FORMS }, { toolEdited: new Set(["src/b.ts"]) });
		expect(rows).toEqual(["src/b.ts swallowed-error 1", "src/b.ts type-escape 2"]);
	});

	test("a skipped file the tool edited offsets like any other", async () => {
		const rows = await afterEdit({ "dist/a.ts": BOTH_FORMS, "src/b.ts": src("export const b = 1;") }, { "dist/a.ts": null, "src/b.ts": BOTH_FORMS }, { toolEdited: new Set(["src/b.ts", "dist/a.ts"]) });
		expect(rows).toEqual([]);
	});
});

describe("R1: re-indenting an existing multi-line swallowing handler adds nothing", () => {
	const WHY = "\t\t\t// why(platform): a stale-lock sweep by another process may already have removed it (POSIX unlink ENOENT)";
	const before = src(
		"import { unlinkSync } from \"node:fs\";",
		"",
		"export function withLock<T>(lock: string, action: () => T): T {",
		"\ttry {",
		"\t\treturn action();",
		"\t} finally {",
		"\t\ttry {",
		"\t\t\tunlinkSync(lock);",
		"\t\t} catch {",
		WHY,
		"\t\t}",
		"\t}",
		"}",
	);

	test("wrapping the try/finally in an if block", async () => {
		const after = src(
			"import { unlinkSync } from \"node:fs\";",
			"",
			"export function withLock<T>(lock: string, action: () => T): T {",
			"\tif (action.length === 0) {",
			"\t\ttry {",
			"\t\t\treturn action();",
			"\t\t} finally {",
			"\t\t\ttry {",
			"\t\t\t\tunlinkSync(lock);",
			"\t\t\t} catch {",
			`\t${WHY}`,
			"\t\t\t}",
			"\t\t}",
			"\t}",
			"\tthrow new Error(\"action takes no arguments\");",
			"}",
		);
		expect(await afterEdit({ "a.ts": before }, { "a.ts": after })).toEqual([]);
	});

	test("moving the function into a class as a static method", async () => {
		const after = src(
			"import { unlinkSync } from \"node:fs\";",
			"",
			"export class Locks {",
			"\tstatic withLock<T>(lock: string, action: () => T): T {",
			"\t\ttry {",
			"\t\t\treturn action();",
			"\t\t} finally {",
			"\t\t\ttry {",
			"\t\t\t\tunlinkSync(lock);",
			"\t\t\t} catch {",
			`\t${WHY}`,
			"\t\t\t}",
			"\t\t}",
			"\t}",
			"}",
		);
		expect(await afterEdit({ "a.ts": before }, { "a.ts": after })).toEqual([]);
	});

	test("black splitting an existing one-line except/pass (formatter run through bash)", async () => {
		expect(await afterEdit({ "a.py": src("try:", "    x()", "except Exception: pass") }, { "a.py": src("try:", "    x()", "except Exception:", "    pass") })).toEqual([]);
	});

	test("prettier joining an existing multi-line empty catch", async () => {
		expect(await afterEdit({ "a.ts": src("try {", "  x();", "} catch (e) {", "}") }, { "a.ts": src("try {", "  x();", "} catch (e) {}") })).toEqual([]);
	});

	test("control: the same edit on the single-line form `} catch {}` passes", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export function run(): void {", "\ttry {", "\t\trisky();", "\t} catch {}", "}") },
			{ "a.ts": src("export function run(ready: boolean): void {", "\tif (ready) {", "\t\ttry {", "\t\t\trisky();", "\t\t} catch {}", "\t}", "}") },
		);
		expect(rows).toEqual([]);
	});
});

describe("R2: editing another line inside the span of a pre-existing match adds nothing", () => {
	test("changing the key type of an existing multi-line Record<..., any>", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export type Handlers = Record<", "\t\"create\" | \"update\",", "\tany", ">;") },
			{ "a.ts": src("export type Handlers = Record<", "\t\"create\" | \"update\" | \"archive\",", "\tany", ">;") },
		);
		expect(rows).toEqual([]);
	});

	test("renaming the key type of an existing multi-line new Map<..., any>()", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export const cache = new Map<", "\tCacheKey,", "\tany", ">();") },
			{ "a.ts": src("export const cache = new Map<", "\tStoreKey,", "\tany", ">();") },
		);
		expect(rows).toEqual([]);
	});

	test("adding an accepted why comment inside an existing empty catch", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export function cleanup(path: string): void {", "\ttry {", "\t\tunlink(path);", "\t} catch {", "\t}", "}") },
			{ "a.ts": src("export function cleanup(path: string): void {", "\ttry {", "\t\tunlink(path);", "\t} catch {", "\t\t// why(platform): unlink fails with ENOENT when the file is gone, see man unlink(2)", "\t}", "}") },
		);
		expect(rows).toEqual([]);
	});

	test("adding an accepted why comment inside an existing python except/pass", async () => {
		const rows = await afterEdit(
			{ "a.py": src("def cleanup(path):", "    try:", "        os.remove(path)", "    except FileNotFoundError:", "        pass") },
			{ "a.py": src("def cleanup(path):", "    try:", "        os.remove(path)", "    except FileNotFoundError:", "        # why(platform): the file may be gone already, see man unlink(2)", "        pass") },
		);
		expect(rows).toEqual([]);
	});
});

describe("R3: type-escape in common type positions (new TypeScript product file)", () => {
	const forms: readonly Case[] = [
		["function-type return (e: Event) => any", "export type Handler = (event: Event) => any;", 1],
		["callback property returning any", "export interface Api {\n\tonChange: (value: string) => any;\n}", 2],
		["generic parameter default <T = any>", "export interface Box<T = any> {\n\tvalue: T;\n}", 1],
		["Map whose key type is generic, Map<Set<string>, any>", "export type Index = Map<Set<string>, any>;", 1],
		["Record<Lowercase<string>, any>", "export type Bag = Record<Lowercase<string>, any>;", 1],
		["union annotation string | any", "export const value: string | any = load();", 1],
		["tuple [any, string]", "export type Pair = [any, string];", 1],
		["type predicate value is any", "export function isThing(value: unknown): value is any {\n\treturn true;\n}", 1],
	];
	for (const [name, source, line] of forms) {
		test(name, async () => {
			expect(await fresh("a.ts", src(source))).toEqual([`type-escape ${line}`]);
		});
	}
});

describe("R4: a new multi-line swallowing handler is found whatever was removed elsewhere", () => {
	test("new empty multi-line catch in b.ts while a handled catch is deleted from a.ts", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export function old() {", "\ttry {", "\t\tstep();", "\t} catch (error) {", "\t\treport(error);", "\t}", "}"), "b.ts": src("export const b = 1;") },
			{ "a.ts": src("export const a = 1;"), "b.ts": src("export const b = 1;", "export function load() {", "\ttry {", "\t\tread();", "\t} catch (error) {", "\t}", "}") },
		);
		expect(rows).toEqual(["b.ts swallowed-error 5"]);
	});
});

describe("R5: a handler emptied by deleting its statement is a finding", () => {
	test("a handled multi-line .catch callback rewritten into an empty one (the diff keeps both of its lines)", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export const one = load()", "\t.catch(() => {", "\t\treport();", "\t});") },
			{ "a.ts": src("export const one = load().catch(report);", "export const two = save()", "\t.catch(() => {", "\t});") },
		);
		expect(rows).toEqual(["a.ts swallowed-error 3"]);
	});

	test("} catch (e) { report(e); } -> } catch (e) { }", async () => {
		const rows = await afterEdit({ "a.ts": src("try {", "\trisky();", "} catch (e) {", "\treport(e);", "}") }, { "a.ts": src("try {", "\trisky();", "} catch (e) {", "}") });
		expect(rows).toEqual(["a.ts swallowed-error 3"]);
	});
});

describe("R6: a class method named catch is not a swallowed error", () => {
	test("thenable stub class (.js)", async () => {
		expect(await fresh("a.js", src("export class NoopThenable {", "\tthen(resolve) {}", "\tcatch(reject) {}", "}"))).toEqual([]);
	});
});

describe("R7: a value identifier named any is not a type escape", () => {
	const forms: readonly (readonly [string, string])[] = [
		["object property value", "const any = list.some(Boolean);\nexport const flags = { all: true, some: any };"],
		["ternary branch", "const any = list.some(Boolean);\nexport const pick = ready ? all : any;"],
		["comparison", "const any = 3;\nexport const small = count < any;"],
		["import alias", "import { something as any } from \"./x\";\nexport const y = any;"],
	];
	for (const [name, source] of forms) {
		test(name, async () => {
			expect(await fresh("a.ts", src(source))).toEqual([]);
		});
	}
});

describe("F10: a modified line that already carried the form in the base text", () => {
	const cases: readonly Edit[] = [
		["rename the function; its parameter was already `: any`", "a.ts", "export function f(x: any) {\n\treturn x;\n}\n", "export function g(x: any) {\n\treturn x;\n}\n"],
		["rename the variable; the cast was already `as any`", "a.ts", "const v = JSON.parse(s) as any;\n", "const parsed = JSON.parse(s) as any;\n"],
		["rename a type alias that was already `any[]`", "a.ts", "type Rows = any[];\n", "type Table = any[];\n"],
		["a formatter reflows `try { f(); } catch (e) {}` that was already in the base text", "a.ts", "try { f(); } catch (e) {}\n", "try {\n\tf();\n} catch (e) {}\n"],
		["add an argument to the call in front of an existing `.catch(() => {})`", "a.ts", "p.then(a).catch(() => {});\n", "p.then(a, b).catch(() => {});\n"],
	];
	for (const [name, file, before, after] of cases) {
		test(name, async () => {
			expect(await afterEdit({ [file]: before }, { [file]: after })).toEqual([]);
		});
	}
});

describe("the ratchet over the changed files", () => {
	test("two files gain a form and a third loses one: one finding, from the first path that rose", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export const a = 1;"), "b.ts": src("export const b = 1;"), "c.ts": src("try { run(); } catch {}") },
			{ "a.ts": src("export const a = 1;", "try { run(); } catch {}"), "b.ts": src("export const b = 1;", "try { run(); } catch {}"), "c.ts": src("export const c = 1;") },
		);
		expect(rows).toEqual(["a.ts swallowed-error 2"]);
	});

	test("every file that gained a form is blamed when nothing was lost", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export const a = 1;"), "b.ts": src("export const b = 1;") },
			{ "a.ts": src("try { one(); } catch {}", "try { two(); } catch {}"), "b.ts": src("export const b = 1;", "try { three(); } catch {}") },
		);
		expect(rows).toEqual(["a.ts swallowed-error 1", "a.ts swallowed-error 2", "b.ts swallowed-error 2"]);
	});

	test("a file that gained two while another lost one: one finding, the first new line", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("export const a = 1;"), "b.ts": src("try { run(); } catch {}") },
			{ "a.ts": src("try { one(); } catch {}", "try { two(); } catch {}"), "b.ts": src("export const b = 1;") },
		);
		expect(rows).toEqual(["a.ts swallowed-error 1"]);
	});

	test("the count never exceeds what the files gained in total", async () => {
		const rows = await afterEdit({ "a.ts": src("try { run(); } catch {}", "try { two(); } catch {}"), "b.ts": src("export const b = 1;") }, { "a.ts": src("export const a = 1;"), "b.ts": src("try { one(); } catch {}", "try { two(); } catch {}", "try { three(); } catch {}") });
		expect(rows).toEqual(["b.ts swallowed-error 1"]);
	});

	test("a rise of one among three kinds of form is one finding of that class", async () => {
		const rows = await afterEdit({ "a.ts": src("try { run(); } catch {}", "export const a: any = 1;") }, { "a.ts": src("try { run(); } catch {}", "export const a: any = 1;", "export const b: any = 2;") });
		expect(rows).toEqual(["a.ts type-escape 3"]);
	});

	test("a match whose line is not in the base text is blamed before one whose line is", async () => {
		const rows = await afterEdit({ "a.ts": src("try { old(); } catch {}") }, { "a.ts": src("try { fresh(); } catch {}", "try { old(); } catch {}") });
		expect(rows).toEqual(["a.ts swallowed-error 1"]);
	});

	test("when every matching line was in the base text the last match is blamed", async () => {
		const rows = await afterEdit({ "a.ts": src("try { same(); } catch {}") }, { "a.ts": src("try { same(); } catch {}", "step();", "try { same(); } catch {}") });
		expect(rows).toEqual(["a.ts swallowed-error 3"]);
	});

	test("a rise of two takes both new lines and leaves the carried one", async () => {
		const rows = await afterEdit(
			{ "a.ts": src("try { old(); } catch {}") },
			{ "a.ts": src("try { one(); } catch {}", "step();", "try { old(); } catch {}", "step();", "try { two(); } catch {}") },
		);
		expect(rows).toEqual(["a.ts swallowed-error 1", "a.ts swallowed-error 5"]);
	});

	test("a rise of one among two new lines takes the first of them", async () => {
		const rows = await afterEdit({ "a.ts": src("try { old(); } catch {}", "step();") }, { "a.ts": src("try { one(); } catch {}", "step();", "try { two(); } catch {}") });
		expect(rows).toEqual(["a.ts swallowed-error 1"]);
	});

	test("an indented copy of a base line counts as carried", async () => {
		const rows = await afterEdit({ "a.ts": src("try { same(); } catch {}") }, { "a.ts": src("if (ready) {", "\ttry { same(); } catch {}", "}", "try { same(); } catch {}") });
		expect(rows).toEqual(["a.ts swallowed-error 4"]);
	});

	test("a deleted file offsets what another file gained", async () => {
		const rows = await afterEdit({ "a.ts": src("try { one(); } catch {}", "try { two(); } catch {}"), "b.ts": src("export const b = 1;") }, { "a.ts": null, "b.ts": src("try { one(); } catch {}") });
		expect(rows).toEqual([]);
	});

	test("a deleted file offsets only as much as it held", async () => {
		const rows = await afterEdit({ "a.ts": src("try { one(); } catch {}"), "b.ts": src("export const b = 1;") }, { "a.ts": null, "b.ts": src("try { one(); } catch {}", "try { two(); } catch {}") });
		expect(rows).toEqual(["b.ts swallowed-error 1"]);
	});

	test("deleting a file with forms finds nothing", async () => {
		expect(await afterEdit({ "a.ts": BOTH_FORMS }, { "a.ts": null })).toEqual([]);
	});

	test("a changed file that no longer holds a form offsets another file's new form", async () => {
		const rows = await afterEdit({ "a.ts": BOTH_FORMS, "b.ts": src("export const b = 1;") }, { "a.ts": src("export const a = 1;"), "b.ts": src("export const b: any = 1;") });
		expect(rows).toEqual([]);
	});

	test("a listed file that exists nowhere adds nothing", async () => {
		const repo = makeRepo();
		expect(await scan(repo, ["src/missing.ts", "gone.py"])).toEqual([]);
	});

	test("a file identical to its base text adds nothing however many forms it holds", async () => {
		const repo = makeRepo({ "a.ts": BOTH_FORMS });
		expect(await scan(repo, ["a.ts"])).toEqual([]);
	});

	test("thirty files with one new form each are thirty findings in path order", async () => {
		const repo = makeRepo();
		const files = Array.from({ length: 30 }, (_, index) => `src/m${String(index).padStart(2, "0")}.ts`);
		for (const file of files) repo.write(file, src("try { run(); } catch {}"));
		const found = await scan(repo, [...files].reverse());
		expect(found.map(item => item.file)).toEqual(files);
	});

	test("a file renamed with git mv carries its forms and adds nothing", async () => {
		const repo = makeRepo({ "src/old.ts": BOTH_FORMS });
		git(repo.dir, "mv", "src/old.ts", "src/new.ts");
		expect(await scan(repo, ["src/old.ts", "src/new.ts"])).toEqual([]);
	});

	test("a renamed file that also gained a form is blamed for exactly that one form", async () => {
		const repo = makeRepo({ "src/old.ts": BOTH_FORMS });
		git(repo.dir, "mv", "src/old.ts", "src/new.ts");
		repo.write("src/new.ts", `${BOTH_FORMS}try { two(); } catch {}\n`);
		const found = await scan(repo, ["src/old.ts", "src/new.ts"]);
		expect(found.map(item => `${item.file} ${item.class}`)).toEqual(["src/new.ts swallowed-error"]);
	});

	test("file names with spaces and non-ASCII letters are read", async () => {
		const repo = makeRepo({ "src/with space.ts": src("export const a = 1;") });
		repo.write("src/with space.ts", src("try { run(); } catch {}"));
		repo.write("src/ünï cödé.ts", src("try { run(); } catch {}"));
		const found = await scan(repo, ["src/with space.ts", "src/ünï cödé.ts"]);
		expect(found.map(item => item.file).sort()).toEqual(["src/with space.ts", "src/ünï cödé.ts"]);
	});
});

describe("which files are scanned", () => {
	test("files with other extensions are not read", async () => {
		const repo = makeRepo();
		for (const file of ["a.md", "a.go", "a.rs", "a.json", "a.sh", "a.vue", "Makefile", "a"]) repo.write(file, BOTH_FORMS);
		expect(await scan(repo, ["a.md", "a.go", "a.rs", "a.json", "a.sh", "a.vue", "Makefile", "a"])).toEqual([]);
	});

	test("upper-case extensions are scanned", async () => {
		const repo = makeRepo();
		repo.write("A.TS", src("try { run(); } catch {}"));
		expect((await scan(repo, ["A.TS"])).map(item => item.file)).toEqual(["A.TS"]);
	});

	test("type-escape is for TypeScript only: an any annotation in .js, .jsx, .mjs and .cjs files is not read", async () => {
		for (const file of ["a.js", "a.jsx", "a.mjs", "a.cjs"]) expect(await fresh(file, src("export const value: any = load();"))).toEqual([]);
	});

	test("paths are normalised: ./, backslashes and repeats", async () => {
		const repo = makeRepo();
		repo.write("src/a.ts", src("try { run(); } catch {}"));
		const found = await scan(repo, ["./src/a.ts", "src\\a.ts", "src/a.ts"]);
		expect(found.map(item => item.file)).toEqual(["src/a.ts"]);
	});

	test("paths outside the repo are ignored", async () => {
		const repo = makeRepo();
		const outside = join(dirname(repo.dir), `${repo.dir.split("/").pop()}-outside.ts`);
		writeFileSync(outside, src("try { run(); } catch {}"));
		tempDirs.push(outside);
		expect(await scan(repo, [outside, `../${outside.split("/").pop()}`, "src/../a.ts", ""])).toEqual([]);
	});

	test("a directory with a source name adds nothing", async () => {
		const repo = makeRepo();
		mkdirSync(join(repo.dir, "weird.ts"));
		writeFileSync(join(repo.dir, "weird.ts", "inner.ts"), src("try { run(); } catch {}"));
		expect(await scan(repo, ["weird.ts"])).toEqual([]);
	});

	test("a symlink is not followed", async () => {
		const repo = makeRepo();
		repo.write("real.ts", src("try { run(); } catch {}"));
		symlinkSync(join(repo.dir, "real.ts"), join(repo.dir, "link.ts"));
		expect(await scan(repo, ["link.ts"])).toEqual([]);
		expect((await scan(repo, ["real.ts", "link.ts"])).map(item => item.file)).toEqual(["real.ts"]);
	});

	test("a source file over 10 MiB is not read", async () => {
		const repo = makeRepo();
		repo.write("big.ts", `${"x".repeat(10 * 1024 * 1024)}\ntry { run(); } catch {}\n`);
		repo.write("small.ts", src("try { run(); } catch {}"));
		expect((await scan(repo, ["big.ts", "small.ts"])).map(item => item.file)).toEqual(["small.ts"]);
	});

	test("a base text over 10 MiB leaves its file out", async () => {
		const repo = makeRepo({ "big.ts": `${"x".repeat(10 * 1024 * 1024)}\ntry { run(); } catch {}\n` });
		repo.write("big.ts", src("try { one(); } catch {}", "try { two(); } catch {}"));
		expect(await scan(repo, ["big.ts"])).toEqual([]);
	});
});

describe("the base text of a file", () => {
	test("is the text in the base commit by default", async () => {
		const repo = makeRepo({ "a.ts": src("try { old(); } catch {}") });
		repo.write("a.ts", src("// header", "try { old(); } catch {}"));
		expect(await scan(repo, ["a.ts"])).toEqual([]);
	});

	test("a file that is not in the base commit has no base text", async () => {
		const repo = makeRepo();
		repo.write("a.ts", src("try { old(); } catch {}"));
		expect((await scan(repo, ["a.ts"])).length).toBe(1);
	});

	test("is what baseText returns, which replaces the commit's text", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		repo.write("a.ts", src("try { one(); } catch {}"));
		expect(await scan(repo, ["a.ts"], { baseText: async () => src("try { before(); } catch {}") })).toEqual([]);
	});

	test("a null from baseText means the file did not exist, whatever the commit holds", async () => {
		const repo = makeRepo({ "a.ts": src("try { old(); } catch {}") });
		const found = await scan(repo, ["a.ts"], { baseText: async () => null });
		expect(found.map(item => `${item.file}:${item.line}`)).toEqual(["a.ts:1"]);
	});

	test("an undefined from baseText falls back to the commit's text", async () => {
		const repo = makeRepo({ "a.ts": src("try { old(); } catch {}") });
		repo.write("a.ts", src("// header", "try { old(); } catch {}"));
		expect(await scan(repo, ["a.ts"], { baseText: async () => undefined })).toEqual([]);
	});

	test("baseText is asked per file with the normalised repo-relative path", async () => {
		const repo = makeRepo();
		repo.write("src/a.ts", src("export const a = 1;"));
		repo.write("src/b.py", src("VALUE = 1"));
		const asked: string[] = [];
		await scan(repo, ["./src/a.ts", "src/b.py"], {
			baseText: async file => {
				asked.push(file);
				return null;
			},
		});
		expect(asked.sort()).toEqual(["src/a.ts", "src/b.py"]);
	});

	test("baseText may serve some files and leave others to the commit", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;"), "b.ts": src("try { b(); } catch {}") });
		repo.write("a.ts", src("try { a(); } catch {}"));
		repo.write("b.ts", src("// header", "try { b(); } catch {}"));
		const found = await scan(repo, ["a.ts", "b.ts"], { baseText: async file => (file === "a.ts" ? src("try { a(); } catch {}") : undefined) });
		expect(found).toEqual([]);
	});

	test("a base text with a byte order mark and CRLF line ends equals the same text without", async () => {
		const repo = makeRepo({ "a.ts": "\uFEFFtry {\r\n\trun();\r\n} catch {}\r\n" });
		repo.write("a.ts", src("try {", "\trun();", "} catch {}"));
		expect(await scan(repo, ["a.ts"])).toEqual([]);
	});

	test("a file with CRLF line ends and a byte order mark is read with the right lines", async () => {
		const repo = makeRepo();
		repo.write("a.ts", "\uFEFFexport const a = 1;\r\ntry {\r\n\trun();\r\n} catch (error) {}\r\n");
		const [only] = await scan(repo, ["a.ts"]);
		expect([only.line, only.text]).toEqual([4, "} catch (error) {}"]);
	});
});

describe("what the parser decides", () => {
	test("an ast-grep suppression comment does not hide a form", async () => {
		expect(await fresh("a.ts", src("// ast-grep-ignore", "try { run(); } catch {}"))).toEqual(["swallowed-error 2"]);
		expect(await fresh("a.ts", src("try { run(); } catch {} // ast-grep-ignore"))).toEqual(["swallowed-error 1"]);
		expect(await fresh("a.ts", src("// ast-grep-ignore: swallowed-catch-clause", "try { run(); } catch {}"))).toEqual(["swallowed-error 2"]);
		expect(await fresh("a.ts", src("// ast-grep-ignore", "export const value: any = 1;"))).toEqual(["type-escape 2"]);
		expect(await fresh("a.py", src("# ast-grep-ignore", "try:", "    run()", "except:", "    pass"))).toEqual(["swallowed-error 4"]);
	});

	test("a suppression comment in the base text does not change the count", async () => {
		const rows = await afterEdit({ "a.ts": src("// ast-grep-ignore", "try { run(); } catch {}") }, { "a.ts": src("// ast-grep-ignore", "try { run(); } catch {}", "try { two(); } catch {}") });
		expect(rows).toEqual(["a.ts swallowed-error 3"]);
	});

	test("a file with a syntax error is still read", async () => {
		expect(await fresh("a.ts", src("export const = ;", "try { run(); } catch {}"))).toEqual(["swallowed-error 2"]);
	});

	test("tsx reads JSX: a catch inside a component and any in JSX text", async () => {
		const source = src("export function View() {", "\ttry {", "\t\trun();", "\t} catch {}", "\treturn <p>any catch {}</p>;", "}");
		expect(await fresh("a.tsx", source)).toEqual(["swallowed-error 4"]);
	});

	test("a JSX file is read with the JavaScript grammar", async () => {
		const source = src("export function View() {", "\tload().catch(() => {});", "\treturn <p>catch {}</p>;", "}");
		expect(await fresh("a.jsx", source)).toEqual(["swallowed-error 2"]);
	});

	test("the <any>x assertion is a type escape in a .ts file", async () => {
		expect(await fresh("a.ts", src("export const asserted = <any>value;"))).toEqual(["type-escape 1"]);
	});

	test("a catch in a nested function and in a class method are each found", async () => {
		const source = src("export class A {", "\tgo(): void {", "\t\tconst inner = () => {", "\t\t\ttry { step(); } catch {}", "\t\t};", "\t\tinner();", "\t}", "}");
		expect(await fresh("a.ts", source)).toEqual(["swallowed-error 4"]);
	});

	test("chained catches each count", async () => {
		expect(await fresh("a.ts", src("load().catch(() => {}).catch(() => null);"))).toEqual(["swallowed-error 1", "swallowed-error 1"]);
	});

	test("two forms on one line are two findings on that line", async () => {
		expect(await fresh("a.ts", src("first().catch(() => {}); second().catch(() => {});"))).toEqual(["swallowed-error 1", "swallowed-error 1"]);
	});
});

function astGrepChildren(): string {
	return Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "swallowed-catch-clause"]).stdout.toString().trim();
}

function afterMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("a base text that does not parse cleanly is left out on both sides", () => {
	const conflict = (head: string[], ours: string[], theirs: string[], tail: string[]) => ({
		conflicted: src(...head, "<<<<<<< HEAD", ...ours, "=======", ...theirs, ">>>>>>> feature", ...tail),
		ours: src(...head, ...ours, ...tail),
		theirs: src(...head, ...theirs, ...tail),
	});
	const CONFLICTS: readonly (readonly [name: string, file: string, shape: ReturnType<typeof conflict>])[] = [
		["Python: both sides changed the call in the try body", "a.py", conflict(["def run():", "    try:"], ["        step(1)"], ["        step(2)"], ["    except OSError:", "        pass"])],
		["Python: both sides changed the except line", "a.py", conflict(["def run():", "    try:", "        step()"], ["    except OSError:"], ["    except (OSError, ValueError):"], ["        pass"])],
		["TypeScript: both sides changed the catch line", "a.ts", conflict(["export function run(): void {", "\ttry {", "\t\tstep();"], ["\t} catch {}"], ["\t} catch (error) {}"], ["}"])],
		["TypeScript: both sides changed the call that carries .catch", "a.ts", conflict(["export async function run(): Promise<void> {"], ["\tawait load(1).catch(() => {});"], ["\tawait load(2).catch(() => {});"], ["}"])],
		["TypeScript: both sides changed a line with an any", "a.ts", conflict(["export interface Options {"], ["\tdata: any;"], ["\tdata: any; // raw"], ["}"])],
	];

	for (const [name, file, shape] of CONFLICTS) {
		test(`${name}: keeping our side adds nothing`, async () => {
			expect(await afterEdit({ [file]: shape.conflicted }, { [file]: shape.ours })).toEqual([]);
		});

		test(`${name}: keeping their side adds nothing`, async () => {
			expect(await afterEdit({ [file]: shape.conflicted }, { [file]: shape.theirs })).toEqual([]);
		});
	}

	test("a conflicted file neither adds nor offsets: another file's new form is still found", async () => {
		const shape = CONFLICTS[0][2];
		const rows = await afterEdit({ "a.py": shape.conflicted, "b.ts": src("export const b = 1;") }, { "a.py": shape.ours, "b.ts": src("try { run(); } catch {}") });
		expect(rows).toEqual(["b.ts swallowed-error 1"]);
	});

	test("a form removed from a conflicted file does not pay for a form added elsewhere", async () => {
		const shape = CONFLICTS[1][2];
		const rows = await afterEdit({ "a.py": shape.conflicted, "b.ts": src("export const b = 1;") }, { "a.py": src("def run():", "    step()"), "b.ts": src("try { run(); } catch {}") });
		expect(rows).toEqual(["b.ts swallowed-error 1"]);
	});

	test("a valid file the grammar gives a missing semicolon (an import() type in a declaration) is still counted", async () => {
		const base = src('let entries: import("node:fs").Dirent[] = [];', "export const b = 1;");
		const rows = await afterEdit({ "b.ts": base }, { "b.ts": `${base}try { run(); } catch {}\n` });
		expect(rows).toEqual(["b.ts swallowed-error 3"]);
	});

	test("a missing paren in the base text still leaves the file out", async () => {
		const base = src("const x = f(1;", "export const b = 1;");
		expect(await afterEdit({ "b.ts": base }, { "b.ts": src("const x = f(1);", "export const b = 1;", "try { run(); } catch {}") })).toEqual([]);
	});

	test("marker lines the parser accepts, inside a string, still leave the file out", async () => {
		const held = src("NOTE = \"\"\"", "<<<<<<< HEAD", "=======", ">>>>>>> feature", "\"\"\"", "try:", "    run()", "except OSError:", "    pass");
		expect(await afterEdit({ "a.py": held }, { "a.py": `${held}try:\n    two()\nexcept OSError:\n    pass\n` })).toEqual([]);
	});

	test("marker look-alikes do not leave the file out", async () => {
		for (const line of ["  <<<<<<< HEAD", "<<<<<<<HEAD", "======== rule", "  =======", ">>>>>>>feature"]) {
			const held = src("NOTE = \"\"\"", line, "\"\"\"", "try:", "    run()", "except OSError:", "    pass");
			expect(await afterEdit({ "a.py": held }, { "a.py": `${held}try:\n    two()\nexcept OSError:\n    pass\n` })).toEqual(["a.py swallowed-error 10"]);
		}
	});

	test("Python: an unclosed parenthesis repaired above a try adds nothing", async () => {
		const broken = src("def run():", "    value = compute(1,", "    try:", "        step()", "    except OSError:", "        pass");
		const repaired = src("def run():", "    value = compute(1)", "    try:", "        step()", "    except OSError:", "        pass");
		expect(await afterEdit({ "a.py": broken }, { "a.py": repaired })).toEqual([]);
	});

	test("TypeScript: a missing parenthesis repaired in the receiver of a .catch adds nothing", async () => {
		const broken = src("export const done = load(1.catch(() => {});");
		const repaired = src("export const done = load(1).catch(() => {});");
		expect(await afterEdit({ "a.ts": broken }, { "a.ts": repaired })).toEqual([]);
	});

	test("TypeScript: a missing closing brace, which the parser only reports as a missing node, is repaired for nothing", async () => {
		const broken = src("export function run(): void {", "\ttry { go(); } catch {}");
		const repaired = src("export function run(): void {", "\ttry { go(); } catch {}", "}");
		expect(await afterEdit({ "a.ts": broken }, { "a.ts": repaired })).toEqual([]);
	});

	test("a clean base text still counts: the same repair of a file that parsed adds only the new form", async () => {
		const clean = src("export function run(): void {", "\ttry { go(); } catch {}", "}");
		expect(await afterEdit({ "a.ts": clean }, { "a.ts": src("export function run(): void {", "\ttry { go(); } catch {}", "\ttry { two(); } catch {}", "}") })).toEqual(["a.ts swallowed-error 3"]);
	});
});

describe("a case-only rename is a move", () => {
	const UTILS = src(
		"export function parse(raw: string): any {",
		"\ttry {",
		"\t\treturn JSON.parse(raw);",
		"\t} catch {}",
		"}",
	);

	test("git mv src/Utils.ts src/utils.ts keeps its any and its empty catch without adding them", async () => {
		const repo = makeRepo({ "src/Utils.ts": UTILS });
		git(repo.dir, "mv", "src/Utils.ts", "src/utils.ts");
		expect(await scan(repo, ["src/Utils.ts", "src/utils.ts"])).toEqual([]);
	});

	test("a case-only rename that gained a form is blamed for exactly that form", async () => {
		const repo = makeRepo({ "src/Utils.ts": UTILS });
		git(repo.dir, "mv", "src/Utils.ts", "src/utils.ts");
		repo.write("src/utils.ts", `${UTILS}try { two(); } catch {}\n`);
		const found = await scan(repo, ["src/Utils.ts", "src/utils.ts"]);
		expect(found.map(item => `${item.file} ${item.class}`)).toEqual(["src/utils.ts swallowed-error"]);
	});

	test("a file deleted and recreated under another spelling of its name adds nothing", async () => {
		const repo = makeRepo({ "src/Utils.ts": UTILS });
		repo.remove("src/Utils.ts");
		repo.write("src/utils.ts", UTILS);
		expect(await scan(repo, ["src/Utils.ts", "src/utils.ts"])).toEqual([]);
	});
});

describe("a parenthesised callback counts as the bare one", () => {
	const SPELLINGS: readonly (readonly [name: string, parenthesised: string, bare: string])[] = [
		["(function(){}) -> function () {}", "load().catch((function(){}));", "load().catch(function () {});"],
		["(() => {}) -> () => {}", "load().catch((() => {}));", "load().catch(() => {});"],
		["() => (undefined) -> () => undefined", "load().catch(() => (undefined));", "load().catch(() => undefined);"],
		["() => (null) -> () => null", "load().catch(() => (null));", "load().catch(() => null);"],
		["(e => {}) -> (e) => {}", "load().catch((e => {}));", "load().catch((e) => {});"],
		["() => (void 0) -> () => void 0", "load().catch(() => (void 0));", "load().catch(() => void 0);"],
		["three levels around the callback", "load().catch((((() => {}))));", "load().catch(() => {});"],
		["three levels around the body", "load().catch(() => (((null))));", "load().catch(() => null);"],
		["parentheses around both", "load().catch(((() => ((undefined)))));", "load().catch(() => undefined);"],
	];

	for (const [name, parenthesised, bare] of SPELLINGS) {
		test(`${name}: each spelling counts once`, async () => {
			expect(await fresh("a.js", src(parenthesised))).toEqual(["swallowed-error 1"]);
			expect(await fresh("a.js", src(bare))).toEqual(["swallowed-error 1"]);
		});

		test(`${name}: reformatting one into the other adds nothing`, async () => {
			expect(await afterEdit({ "a.js": src(parenthesised) }, { "a.js": src(bare) })).toEqual([]);
			expect(await afterEdit({ "a.js": src(bare) }, { "a.js": src(parenthesised) })).toEqual([]);
		});
	}

	test("a parenthesised callback with a statement, a parenthesised value, a second argument or a sequence is not a swallow", async () => {
		for (const call of ["load().catch((() => { run(); }));", "load().catch(() => (value));", "load().catch(((() => {})), 1);", "load().catch((() => {}, 1));", "load().catch((handler));"]) {
			expect(await fresh("a.js", src(call))).toEqual([]);
		}
	});
});

describe("a generated base text is skipped like a generated current text", () => {
	const GENERATED = src("// Code generated by protoc-gen-ts. DO NOT EDIT.", "export function a(x: any): any { return x; }", "export function b(x: any): any { return x; }", "try { run(); } catch {}");
	const HAND = src("export function c(x: any): any { return x; }", "try { go(); } catch {}");
	const HAND_ROWS = ["src/b.ts type-escape 1", "src/b.ts type-escape 1", "src/b.ts swallowed-error 2"];
	const edited = { toolEdited: new Set(["src/b.ts"]) };

	test("a banner file deleted while another file gains forms does not offset them", async () => {
		const rows = await afterEdit({ "src/gen/api_pb.ts": GENERATED, "src/b.ts": src("export const b = 1;") }, { "src/gen/api_pb.ts": null, "src/b.ts": HAND }, edited);
		expect(rows).toEqual(HAND_ROWS);
	});

	test("a banner file renamed to another banner file while another file gains forms does not offset them", async () => {
		const rows = await afterEdit({ "src/gen/api_pb.ts": GENERATED, "src/b.ts": src("export const b = 1;") }, { "src/gen/api_pb.ts": null, "src/gen/api.pb.ts": GENERATED, "src/b.ts": HAND }, edited);
		expect(rows).toEqual(HAND_ROWS);
	});

	test("a banner file regenerated in place does not offset them either", async () => {
		const rows = await afterEdit({ "src/gen/api_pb.ts": GENERATED, "src/b.ts": src("export const b = 1;") }, { "src/gen/api_pb.ts": GENERATED.replace("a(x", "a2(x"), "src/b.ts": HAND }, edited);
		expect(rows).toEqual(HAND_ROWS);
	});

	test("a banner file whose base text had the banner and whose current text lost it is skipped", async () => {
		const rows = await afterEdit({ "src/gen/api_pb.ts": GENERATED, "src/b.ts": src("export const b = 1;") }, { "src/gen/api_pb.ts": src("export const a = 1;"), "src/b.ts": HAND }, edited);
		expect(rows).toEqual(HAND_ROWS);
	});

	test("a deleted banner file the tool edited offsets like any other", async () => {
		const rows = await afterEdit({ "src/gen/api_pb.ts": GENERATED, "src/b.ts": src("export const b = 1;") }, { "src/gen/api_pb.ts": null, "src/b.ts": HAND }, { toolEdited: new Set(["src/b.ts", "src/gen/api_pb.ts"]) });
		expect(rows).toEqual([]);
	});
});

describe("a caller that gives up", () => {
	test("aborting while ast-grep parses kills it and rejects with the reason", async () => {
		const repo = makeRepo();
		repo.write("src/big.ts", `${"export const a = 1; export const b = 2; export const c = 3;\n".repeat(150_000)}try { run(); } catch {}\n`);
		const controller = new AbortController();
		const asked = Promise.withResolvers<void>();
		const running = scan(repo, ["src/big.ts"], {
			baseText: async () => {
				asked.resolve();
				return null;
			},
			signal: controller.signal,
		}).catch(reason => reason);
		await asked.promise;
		await afterMicrotasks();
		expect(astGrepChildren()).not.toBe("");
		controller.abort(new Error("caller gave up"));
		expect(await running).toBe(controller.signal.reason);
		expect(astGrepChildren()).toBe("");
	});

	test("an abort that arrives after the last child ended still rejects", async () => {
		const repo = makeRepo();
		repo.write("a.ts", src("export const a = 1;"));
		const controller = new AbortController();
		const reason = new Error("caller gave up");
		const running = scan(repo, ["a.ts"], {
			baseText: async () => {
				controller.abort(reason);
				return src("export const a = 1;");
			},
			signal: controller.signal,
		}).catch(error => error);
		expect(await running).toBe(reason);
	});
});

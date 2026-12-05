import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type EscapeScan, escapeFindings, escapeScan, formatFindings } from "../gate/escape.ts";
import type { EscapeInput, Finding } from "../gate/types.ts";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "escape-test", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "escape-test", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const tempDirs: string[] = [];

interface TestRepo {
	dir: string;
	base: string;
	write(path: string, content: string): void;
	writeBytes(path: string, content: Uint8Array): void;
	remove(path: string): void;
}

interface Row {
	name: string;
	file: string;
	source: string;
	expected: string[];
}

function git(repo: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, env: GIT_ENV, encoding: "utf8" }).trim();
}

function makeRepo(files: Record<string, string> = {}): TestRepo {
	const dir = mkdtempSync(join(tmpdir(), "escape-test-"));
	tempDirs.push(dir);
	git(dir, "init", "-q");
	const writeBytes = (path: string, content: Uint8Array): void => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	};
	const write = (path: string, content: string): void => writeBytes(path, Buffer.from(content));
	write("README.md", "fixture\n");
	for (const [path, content] of Object.entries(files)) write(path, content);
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "base");
	return { dir, base: git(dir, "rev-parse", "HEAD"), write, writeBytes, remove: path => rmSync(join(dir, path)) };
}

function check(repo: TestRepo, files: string[], extra: Partial<EscapeInput> = {}): Promise<Finding[]> {
	return escapeFindings({ repo: repo.dir, base: repo.base, files, noComments: true, ...extra });
}

function scan(repo: TestRepo, files: string[], extra: Partial<EscapeInput> = {}): Promise<EscapeScan> {
	return escapeScan({ repo: repo.dir, base: repo.base, files, noComments: true, ...extra });
}

function src(...lines: string[]): string {
	return `${lines.join("\n")}\n`;
}

function json(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

function summary(found: Finding[], file?: string): string[] {
	return found.filter(item => file === undefined || item.file === file).map(item => `${item.class} ${item.line ?? "-"}`);
}

function row(name: string, file: string, source: string, ...expected: string[]): Row {
	return { name, file, source, expected };
}

function rowsSuite(title: string, rows: readonly Row[]): void {
	describe(title, () => {
		let found: Finding[] = [];
		beforeAll(async () => {
			const repo = makeRepo();
			for (const item of rows) repo.write(item.file, item.source);
			found = await check(repo, rows.map(item => item.file));
		});
		for (const item of rows) test(item.name, () => expect(summary(found, item.file)).toEqual(item.expected));
	});
}

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

rowsSuite("comments are located with ast-grep in every supported language", [
	row("ts: an added line comment is reported at its own line", "lang/a.ts", src("export const a = 1;", "// excuse", "export const b = 2;"), "comment 2"),
	row("tsx: a comment next to JSX is reported", "lang/a.tsx", src("export const A = () => <div />;", "// excuse"), "comment 2"),
	row("js: a comment is reported", "lang/a.js", src("export const a = 1;", "// excuse"), "comment 2"),
	row("py: a hash comment is reported", "lang/a.py", src("x = 1", "# excuse", "y = 2"), "comment 2"),
	row("rs: a line comment is reported", "lang/a.rs", src("fn a() {}", "// excuse", "fn b() {}"), "comment 2"),
	row("go: a comment above an unexported function is reported", "lang/a.go", src("package main", "", "// excuse", "func b() {}"), "comment 3"),
	row("java: a line comment is reported", "lang/A.java", src("class A {}", "// excuse"), "comment 2"),
	row("kt: a line comment is reported", "lang/a.kt", src("val a = 1", "// excuse"), "comment 2"),
	row("swift: a line comment is reported", "lang/a.swift", src("let a = 1", "// excuse"), "comment 2"),
	row("c: a line comment is reported", "lang/a.c", src("int a;", "// excuse"), "comment 2"),
	row("h: a block comment is reported", "lang/a.h", src("int a;", "/* excuse */"), "comment 2"),
	row("cpp: a line comment is reported", "lang/a.cpp", src("int a;", "// excuse"), "comment 2"),
	row("cs: a line comment is reported", "lang/a.cs", src("class A {}", "// excuse"), "comment 2"),
	row("rb: a hash comment is reported", "lang/a.rb", src("a = 1", "# excuse"), "comment 2"),
	row("rb: a begin/end block is reported at its first line", "lang/block.rb", src("a = 1", "=begin", "excuse", "=end"), "comment 2"),
	row("php: a hash comment is reported", "lang/a.php", src("<?php", "$a = 1;", "# excuse"), "comment 3"),
	row("css: a block comment is reported", "lang/a.css", src("a { color: red; }", "/* excuse */"), "comment 2"),
]);

rowsSuite("text that looks like a comment but is not one", [
	row("ts: // inside a string literal", "lit/string.ts", src('export const url = "http://example.com/a";')),
	row("ts: /* */ inside a template literal", "lit/template.ts", src("export const text = `/* not a comment ${1 + 1} */`;")),
	row("ts: // inside a regex literal", "lit/regex.ts", src("export const pattern = /\\/\\/ not a comment/;")),
	row("tsx: // inside JSX text", "lit/text.tsx", src("export const A = () => <div>// text</div>;")),
	row("py: # inside a string and a triple-quoted string", "lit/strings.py", src('x = "# not a comment"', "y = '''", "# inside the triple quote", "'''")),
	row("py: a docstring is not a comment", "lit/doc.py", src("def f():", '    """Explains the function."""', "    return 1")),
	row("rs: comment markers inside a raw string", "lit/raw.rs", src('fn a() { let s = r#"/* nope */ // nope"#; }')),
	row("go: comment markers inside a raw string", "lit/raw.go", src("package main", "var s = `// nope`")),
]);

rowsSuite("comment shapes", [
	row("a trailing comment after code is reported at the code line", "shape/trailing.ts", src("export const a = 1;", "export const b = a + 1; // trailing"), "comment 2"),
	row("a multi-line block comment is reported once at its first line", "shape/block.ts", src("export const a = 1;", "/* first", "   second */", "export const b = 2;"), "comment 2"),
]);

rowsSuite("doc comments above exported or public declarations are exempt", [
	row("ts: a JSDoc above an exported function passes", "doc/exported.ts", src("/** Adds two numbers. */", "export function add(a: number, b: number) {", "\treturn a + b;", "}")),
	row("ts: the same JSDoc above a function that is not exported is a comment", "doc/private.ts", src("/** Adds two numbers. */", "function add(a: number, b: number) {", "\treturn a + b;", "}"), "comment 1"),
	row("ts: a JSDoc above a multi-line decorator and an export passes", "doc/decorated.ts", src("/** The widget. */", "@Component({", '\tselector: "x",', "})", "export class Widget {}")),
	row("ts: a plain line comment above an export is still a comment", "doc/plain.ts", src("// Adds two numbers.", "export function add() {}"), "comment 1"),
	row("ts: a doc comment trailing code does not document the next declaration", "doc/trailing.ts", src("export const a = 1; /** note */", "export const b = 2;"), "comment 1"),
	row("ts: a JSDoc inside a function body is a comment", "doc/inner.ts", src("export function f() {", "\t/** the answer */", "\tconst answer = 42;", "\treturn answer;", "}"), "comment 2"),
	row("ts: a JSDoc above a member of an exported interface passes", "doc/interface.ts", src("export interface Options {", "\t/** The timeout in milliseconds. */", "\ttimeout: number;", "}")),
	row("ts: a JSDoc above a public member of an exported class passes", "doc/class.ts", src("export class Client {", "\t/** Sends the request. */", "\tsend() {}", "}")),
	row("ts: a JSDoc above a private member of an exported class is a comment", "doc/private-member.ts", src("export class Client {", "\t/** Internal state. */", "\tprivate state = 1;", "}"), "comment 2"),
	row("ts: a JSDoc above a member of an interface that is not exported is a comment", "doc/hidden-interface.ts", src("interface Options {", "\t/** The timeout in milliseconds. */", "\ttimeout: number;", "}"), "comment 2"),
	row("ts: a plain comment above an interface member is still a comment", "doc/plain-member.ts", src("export interface Options {", "\t// timeout in milliseconds", "\ttimeout: number;", "}"), "comment 2"),
	row("ts: a JSDoc above a decorated member of an exported class passes", "doc/decorated-member.ts", src("export class Form {", "\t/** The field label. */", "\t@Input() label = \"\";", "}")),
	row("tsx: a JSDoc above a method of an exported class passes", "doc/member.tsx", src("export class View {", "\t/** Renders the view. */", "\trender() {", "\t\treturn <div />;", "\t}", "}")),
	row("js: a JSDoc above a method of an exported class passes", "doc/member.js", src("export class View {", "\t/** Renders the view. */", "\trender() {}", "}")),
	row("js: a JSDoc above a #private member of an exported class is a comment", "doc/hash-member.js", src("export class View {", "\t/** Internal state. */", "\t#state = 1;", "}"), "comment 2"),
	row("rs: a doc comment above a pub fn passes", "doc/public.rs", src("/// Adds two numbers.", "pub fn add(a: i32, b: i32) -> i32 { a + b }")),
	row("rs: a doc comment above an attribute and a pub struct passes", "doc/attribute.rs", src("/// The widget.", "#[derive(Debug)]", "pub struct Widget;")),
	row("rs: a doc comment above a private fn is a comment", "doc/private.rs", src("/// Adds two numbers.", "fn add(a: i32, b: i32) -> i32 { a + b }"), "comment 1"),
	row("rs: a plain comment above a pub fn is still a comment", "doc/plain.rs", src("// Adds two numbers.", "pub fn add() {}"), "comment 1"),
	row("rs: a //! module doc above a public item passes", "doc/inner.rs", src("//! The widget module.", "pub mod widget;")),
	row("rs: a //! module doc above a use statement is a comment", "doc/inner-use.rs", src("//! The widget module.", "use std::fs;"), "comment 1"),
	row("rs: a doc comment above a variant of a pub enum passes", "doc/variant.rs", src("pub enum Kind {", "    /// The first kind.", "    First,", "}")),
	row("rs: a doc comment above a variant of a private enum is a comment", "doc/hidden-variant.rs", src("enum Kind {", "    /// The first kind.", "    First,", "}"), "comment 2"),
	row("go: a comment starting with the exported name passes", "doc/exported.go", src("package main", "", "// Add returns the sum of a and b.", "func Add(a, b int) int { return a + b }")),
	row("go: a multi-line doc whose first line starts with the name passes", "doc/group.go", src("package main", "", "// Add returns the sum of a and b.", "// It never overflows.", "func Add(a, b int) int { return a + b }")),
	row("go: a comment above an unexported function is a comment", "doc/private.go", src("package main", "", "// add returns the sum of a and b.", "func add(a, b int) int { return a + b }"), "comment 3"),
	row("go: a comment that does not start with the exported name is a comment", "doc/mismatch.go", src("package main", "", "// Hack: fix later.", "func Add(a, b int) int { return a + b }"), "comment 3"),
	row("go: a package comment passes", "doc/package.go", src("// Package main starts the tool.", "package main")),
	row("java: a Javadoc above a public class passes", "doc/Public.java", src("/** The widget. */", "public class Public {}")),
	row("java: a Javadoc above a package-private class is a comment", "doc/Hidden.java", src("/** The widget. */", "class Hidden {}"), "comment 1"),
	row("kt: a KDoc above a declaration that is public by default passes", "doc/public.kt", src("/** Adds. */", "fun add() {}")),
	row("kt: a KDoc above a private function is a comment", "doc/private.kt", src("/** Adds. */", "private fun add() {}"), "comment 1"),
	row("swift: a doc comment above a public function passes", "doc/public.swift", src("/// Adds.", "public func add() {}")),
	row("swift: a doc comment above an internal function is a comment", "doc/internal.swift", src("/// Adds.", "func add() {}"), "comment 1"),
	row("cs: an XML doc above a public class passes", "doc/Public.cs", src("/// <summary>The widget.</summary>", "public class Widget {}")),
	row("cs: an XML doc above an internal class is a comment", "doc/Internal.cs", src("/// <summary>The widget.</summary>", "class Widget {}"), "comment 1"),
]);

rowsSuite("why(kind): fact is the only excuse that stays", [
	row("a why comment with a fact of 15 characters passes", "why/fifteen.ts", src("// why(vendor): RFC 9110 header", "export const a = 1;")),
	row("a why comment with a fact of 14 characters is a comment", "why/fourteen.ts", src("// why(vendor): RFC 9110 heade", "export const a = 1;"), "comment 1"),
	row("a why comment with an empty fact is a comment", "why/empty.ts", src("// why(platform):", "export const a = 1;"), "comment 1"),
	row("a why comment with a short fact is a comment", "why/short.ts", src("// why(platform): ok", "export const a = 1;"), "comment 1"),
	row("a why comment with an unknown kind is a comment", "why/kind.ts", src("// why(team): the build server is slow, RFC 9110", "export const a = 1;"), "comment 1"),
	row("a comment that only mentions why later is a comment", "why/late.ts", src("// TODO why(platform): the build server is slow, RFC 9110", "export const a = 1;"), "comment 1"),
	row("platform, vendor, protocol, spec and legal are all accepted kinds", "why/kinds.ts", src("// why(platform): Windows needs the absolute path, see CreateFile docs at https://learn.microsoft.com/windows/win32/fileio", "// why(vendor): the SDK returns ids as strings, see acme-sdk@2.4.1", "// why(protocol): the server closes idle sockets, RFC 9112", "// why(spec): RFC 9110 header names are case-insensitive", "// why(legal): the license requires this notice, see ISO 5455", "export const a = 1;")),
]);

rowsSuite("a why comment is accepted only with a reference a reader can check", [
	row("the live example without a reference is a comment", "ref/live.ts", src('// why(vendor): legacy importer\'s off-by-one emits "" for zero counts, so the caller pads', "export const a = 1;"), "comment 1"),
	row("a fact with a long text but no reference is a comment", "ref/none.ts", src("// why(platform): Windows needs the absolute path to open the file", "export const a = 1;"), "comment 1"),
	row("an http URL is a reference", "ref/http.ts", src("// why(vendor): the API pads counts, http://api.example.com/docs", "export const a = 1;")),
	row("an https URL is a reference", "ref/https.ts", src("// why(vendor): the API pads counts, https://api.example.com/docs#counts", "export const a = 1;")),
	row("a scheme without a host is not a reference", "ref/bare-scheme.ts", src("// why(vendor): the API pads counts, see https:// somewhere", "export const a = 1;"), "comment 1"),
	row("an RFC number is a reference", "ref/rfc.ts", src("// why(protocol): header names are case-insensitive per RFC 9110", "export const a = 1;")),
	row("the word RFC without a number is not a reference", "ref/rfc-word.ts", src("// why(protocol): header names are case-insensitive per the RFC", "export const a = 1;"), "comment 1"),
	row("a PEP number is a reference", "ref/pep.py", src("# why(spec): the walrus operator needs a parenthesis here per PEP 572", "x = 1")),
	row("an ECMA number is a reference", "ref/ecma.ts", src("// why(spec): the engine orders keys as ECMA-262 requires", "export const a = 1;")),
	row("an ISO number is a reference", "ref/iso.ts", src("// why(spec): timestamps are written as ISO 8601 with a zone", "export const a = 1;")),
	row("an ISO/IEC number is a reference", "ref/iso-iec.ts", src("// why(spec): the checksum follows ISO/IEC 3309 framing", "export const a = 1;")),
	row("a CVE id is a reference", "ref/cve.ts", src("// why(vendor): the parser rejects this input because of CVE-2021-44228", "export const a = 1;")),
	row("a package at a version is a reference", "ref/package.ts", src("// why(vendor): the client drops empty arrays in left-pad@1.3.0", "export const a = 1;")),
	row("a scoped package at a version is a reference", "ref/scoped.ts", src("// why(vendor): the client drops empty arrays in @acme/client@2.0.1", "export const a = 1;")),
	row("a package without a version is not a reference", "ref/unversioned.ts", src("// why(vendor): the client drops empty arrays in left-pad", "export const a = 1;"), "comment 1"),
	row("an owner/repo#issue is a reference", "ref/issue.ts", src("// why(vendor): the client drops empty arrays, see acme/client#412", "export const a = 1;")),
	row("an issue number without an owner and repo is not a reference", "ref/issue-bare.ts", src("// why(vendor): the client drops empty arrays, see issue #412", "export const a = 1;"), "comment 1"),
	row("man <name>(<digit>) is a reference", "ref/man.ts", src("// why(platform): the call may return early, see man signal(7) for details", "export const a = 1;")),
	row("man <name> without a section is a reference", "ref/man-bare.ts", src("// why(platform): the call may return early, see man signal for details", "export const a = 1;")),
	row("<name>(<digit>) man page is a reference", "ref/man-after.ts", src("// why(platform): the call may return early, see the signal(7) man page", "export const a = 1;")),
	row("a name with a section and no man is not a reference", "ref/man-missing.ts", src("// why(platform): the call may return early, see signal(7) for details", "export const a = 1;"), "comment 1"),
	row("a call written as fib(1) is not a reference", "ref/fib.ts", src("// why(platform): the helper returns fib(1) for an empty input", "export const a = 1;"), "comment 1"),
	row("the words man page without a name are not a reference", "ref/man-word.ts", src("// why(platform): the call may return early, see the man page", "export const a = 1;"), "comment 1"),
	row("a block why comment with a reference passes", "ref/block.ts", src("/* why(spec): header names are case-insensitive per RFC 9110 */", "export const a = 1;")),
	row("a reference anywhere in a multi-line block comment counts", "ref/multi-block.ts", src("/* why(spec): header names are", "   case-insensitive per RFC 9110 */", "export const a = 1;")),
	row("a reference on a different line comment does not count", "ref/split.ts", src("// why(spec): header names are case-insensitive", "// RFC 9110", "export const a = 1;"), "comment 1", "comment 2"),
	row("a URL does not rescue an excuse word", "ref/url-excuse.ts", src("// why(vendor): temporary patch for the API, https://api.example.com/docs", "export const a = 1;"), "comment 1"),
	row("a reference does not rescue a workaround", "ref/rfc-workaround.ts", src("// why(protocol): workaround for RFC 9110 header folding", "export const a = 1;"), "comment 1"),
]);

describe("escapeScan reports the accepted why comments", () => {
	test("an accepted why comment is listed with its file and line", async () => {
		const repo = makeRepo();
		repo.write("scan/a.ts", src("export const a = 1;", "// why(protocol): header names are case-insensitive per RFC 9110", "export const b = 2;"));
		const scanned = await scan(repo, ["scan/a.ts"]);
		expect(scanned.findings).toEqual([]);
		expect(scanned.accepted).toEqual([{ file: "scan/a.ts", line: 2, text: "why(protocol): header names are case-insensitive per RFC 9110" }]);
	});

	test("a refused why comment is a finding and is not listed", async () => {
		const repo = makeRepo();
		repo.write("scan/b.ts", src('// why(vendor): legacy importer\'s off-by-one emits "" for zero counts, so the caller pads', "export const a = 1;"));
		const scanned = await scan(repo, ["scan/b.ts"]);
		expect(summary(scanned.findings)).toEqual(["comment 1"]);
		expect(scanned.accepted).toEqual([]);
	});

	test("the comment guidance names the accepted references", async () => {
		const repo = makeRepo();
		repo.write("scan/g.ts", src("// excuse", "export const a = 1;"));
		const [first] = await check(repo, ["scan/g.ts"]);
		expect(first.message.endsWith("Only a constraint from outside this codebase may stay, written as why(platform|vendor|protocol|spec|legal): <fact> with a reference a reader can check (a URL, an RFC/PEP/ECMA/ISO/CVE id, package@version, owner/repo#issue, or a man page written man <name>(<digit>) or <name>(<digit>) man page). A constraint that comes from this codebase's own code is not one: fix that code.")).toBe(true);
	});

	test("a doc comment, a directive and a plain comment are not listed", async () => {
		const repo = makeRepo();
		repo.write("scan/c.ts", src("// @ts-check", "/** Adds two numbers. */", "export function add(a: number, b: number) {", "\treturn a + b;", "}", "// excuse"));
		const scanned = await scan(repo, ["scan/c.ts"]);
		expect(summary(scanned.findings)).toEqual(["comment 6"]);
		expect(scanned.accepted).toEqual([]);
	});

	test("a why comment that was already in the base is not listed", async () => {
		const repo = makeRepo({ "scan/d.ts": src("// why(protocol): header names are case-insensitive per RFC 9110", "export const a = 1;") });
		repo.write("scan/d.ts", src("// why(protocol): header names are case-insensitive per RFC 9110", "export const a = 1;", "export const b = 2;"));
		const scanned = await scan(repo, ["scan/d.ts"]);
		expect(scanned).toEqual({ findings: [], accepted: [], unscanned: [] });
	});

	test("accepted comments of several files come back ordered by file and line", async () => {
		const repo = makeRepo();
		repo.write("scan/z.ts", src("export const z = 1;", "// why(spec): RFC 9110 header names are case-insensitive"));
		repo.write("scan/y.py", src("y = 1", "# why(platform): Windows has no fork so spawn is used, see man fork(2)", "# why(spec): RFC 9110 header names are case-insensitive"));
		const scanned = await scan(repo, ["scan/z.ts", "scan/y.py"]);
		expect(scanned.accepted.map(item => `${item.file}:${item.line}`)).toEqual(["scan/y.py:2", "scan/y.py:3", "scan/z.ts:2"]);
	});

	test("escapeFindings returns exactly the findings of escapeScan", async () => {
		const repo = makeRepo();
		repo.write("scan/e.ts", src("// excuse", "// why(protocol): header names are case-insensitive per RFC 9110", "export const a = 1; // trailing"));
		repo.write(".omp/gate.json", json({ checks: [] }));
		const input = { repo: repo.dir, base: repo.base, files: ["scan/e.ts", ".omp/gate.json"], noComments: true };
		const scanned = await escapeScan(input);
		expect(scanned.findings.length).toBeGreaterThan(0);
		expect(await escapeFindings(input)).toEqual(scanned.findings);
	});
});

rowsSuite("doc and why comments that carry an excuse word are comments again", [
	row("ts: a JSDoc excuse above a member of an exported class is a comment", "excuse/member.ts", src("export class Form {", "\t/** workaround: temporary hack, remove later */", "\tlabel = \"\";", "}"), "comment 2"),
	row("ts: a JSDoc excuse above an exported function is a comment", "excuse/function.ts", src("/** Parses the input. FIXME handle empty input. */", "export function parse() {}"), "comment 1"),
	row("a why comment that says for now is a comment", "excuse/for-now.ts", src("// why(platform): Windows needs the absolute path for now, see man open(2)", "export const a = 1;"), "comment 1"),
	row("a why comment that says for  now across a wider gap is a comment", "excuse/gap.ts", src("// why(vendor): the SDK returns ids as strings, for   now, see acme-sdk@2.4.1", "export const a = 1;"), "comment 1"),
	row("a why comment with a temporary fact is a comment", "excuse/temporary.ts", src("/* why(spec): this header is Temporary until RFC 9110 is final */", "export const a = 1;"), "comment 1"),
	row("a doc comment with TODO in capitals is a comment", "excuse/todo.ts", src("/** Adds. TODO validate. */", "export function add() {}"), "comment 1"),
	row("a doc comment with a quick fix phrase is a comment", "excuse/quick-fix.ts", src("/** A Quick  Fix for the parser. */", "export function parse() {}"), "comment 1"),
	row("rs: a doc comment saying hack above a pub fn is a comment", "excuse/hack.rs", src("/// A hack around the allocator.", "pub fn alloc() {}"), "comment 1"),
	row("a clean doc comment on a member of an exported class passes", "excuse/clean.ts", src("export class Form {", "\t/** The field label shown to the user. */", "\tlabel = \"\";", "}")),
	row("a doc comment with lower-case todo, hacker or temporaries passes", "excuse/words.ts", src("/** Lists the todo items for the hacker news feed and its temporaries. */", "export function list() {}")),
	row("a why comment without an excuse word passes", "excuse/clean-why.ts", src("// why(platform): Windows needs the absolute path, see man open(2)", "export const a = 1;")),
	row("a doc comment that is a valid why passes", "excuse/doc-why.ts", src("/** why(platform): Windows needs the absolute path, see man open(2) */", "export function open() {}")),
	row("a doc comment that mentions a why after its first words is a comment", "excuse/doc-why-late.ts", src("/** Opens the file. why(platform): Windows needs the absolute path, see man open(2) */", "export function open() {}"), "comment 1"),
	row("a doc comment with a why without a reference is a comment", "excuse/doc-why-bare.ts", src("/** Opens the file. why(platform): Windows needs the absolute path to open it */", "export function open() {}"), "comment 1"),
	row("a doc comment with a why of an unknown kind is a comment", "excuse/doc-why-kind.ts", src("/** Opens the file. why(team): the build server is slow, RFC 9110 */", "export function open() {}"), "comment 1"),
	row("a doc comment with a why whose fact is short is a comment", "excuse/doc-why-short.ts", src("/** Opens the file. why(platform): RFC 9110 */", "export function open() {}"), "comment 1"),
	row("a rust doc comment with a why without a reference is a comment", "excuse/doc-why.rs", src("/// why(vendor): the SDK returns ids as strings", "pub fn ids() {}"), "comment 1"),
	row("a doc comment on a member with a why without a reference is a comment", "excuse/doc-why-member.ts", src("export class Form {", "\t/** why(vendor): the SDK returns ids as strings */", "\tlabel = \"\";", "}"), "comment 2"),
	row("a licence block that carries an excuse word is a comment", "excuse/license.ts", src("// Copyright (c) 2026 Example Corp, temporary license TODO", "export const a = 1;"), "comment 1"),
]);

rowsSuite("tool directives and license lines are exempt, mentions of them are not", [
	row("@ts-check passes", "dir/check.ts", src("// @ts-check", "export const a = 1;")),
	row("a triple-slash reference passes", "dir/reference.ts", src('/// <reference types="node" />', "export const a = 1;")),
	row("prettier-ignore passes", "dir/prettier.ts", src("// prettier-ignore", "export const a   =   1;")),
	row("py: a formatter off directive passes", "dir/fmt.py", src("# fmt: off", "table = [1,2,3]")),
	row("cpp: a clang-format directive passes", "dir/format.cpp", src("// clang-format off", "int a   =   1;")),
	row("js: a JSDoc type annotation passes", "dir/jsdoc-type.js", src("/** @type {import('tailwindcss').Config} */", "module.exports = {};")),
	row("js: a prose JSDoc above a private const is a comment", "dir/jsdoc-prose.js", src("/** Builds the config. */", "const build = () => {};"), "comment 1"),
	row("ts: a JSDoc type tag above a private const is a comment", "dir/jsdoc-type.ts", src("/** @type {string} */", "const a = 1;"), "comment 1"),
	row("go build and generate directives pass", "dir/build.go", src("//go:build linux", "", "//go:generate stringer -type=Kind", "package main")),
	row("@generated passes", "dir/generated.ts", src("// @generated", "export const a = 1;")),
	row("an SPDX identifier passes", "dir/spdx.ts", src("// SPDX-License-Identifier: MIT", "export const a = 1;")),
	row("a copyright line passes", "dir/copyright.ts", src("// Copyright (c) 2026 Example Corp", "export const a = 1;")),
	row("a python shebang and encoding pragma pass", "dir/script.py", src("#!/usr/bin/env python3", "# -*- coding: utf-8 -*-", "x = 1")),
	row("a ruby frozen_string_literal pragma passes", "dir/frozen.rb", src("# frozen_string_literal: true", "a = 1")),
	row("bundler magic comments pass", "dir/magic.ts", src('export const lazy = () => import(/* webpackChunkName: "lazy" */ "./lazy");', "export const pure = /*#__PURE__*/ make();")),
	row("a comment that only mentions @ts-check is a comment", "dir/mention.ts", src("// see the @ts-check docs", "export const a = 1;"), "comment 1"),
	row("a shebang that is not on the first line is a comment", "dir/late.py", src("x = 1", "#!/usr/bin/env python3"), "comment 2"),
]);

rowsSuite("suppressions are reported once, as suppression", [
	row("eslint-disable-next-line", "sup/eslint-next.ts", src("const a = 1;", "// eslint-disable-next-line no-console", "console.log(a);"), "suppression 2"),
	row("eslint-disable block", "sup/eslint-block.ts", src("/* eslint-disable */", "export const a = 1;"), "suppression 1"),
	row("oxlint-disable-next-line", "sup/oxlint.ts", src("// oxlint-disable-next-line no-console", "console.log(1);"), "suppression 1"),
	row("biome-ignore", "sup/biome.ts", src("// biome-ignore lint/suspicious/noExplicitAny: legacy", "export const a = 1;"), "suppression 1"),
	row("@ts-ignore", "sup/ts-ignore.ts", src("// @ts-ignore", "export const a: number = 'x';"), "suppression 1"),
	row("@ts-expect-error", "sup/ts-expect.ts", src("// @ts-expect-error", "export const a: number = 'x';"), "suppression 1"),
	row("@ts-nocheck", "sup/ts-nocheck.ts", src("// @ts-nocheck", "export const a = 1;"), "suppression 1"),
	row("istanbul ignore", "sup/istanbul.ts", src("/* istanbul ignore next */", "export const a = 1;"), "suppression 1"),
	row("pyright: ignore", "sup/pyright.py", src("value = load()  # pyright: ignore"), "suppression 1"),
	row("mypy: ignore-errors", "sup/mypy.py", src("# mypy: ignore-errors", "value = load()"), "suppression 1"),
	row("pragma: no cover", "sup/cover.py", src("value = load()  # pragma: no cover"), "suppression 1"),
	row("v8 ignore", "sup/v8.ts", src("/* v8 ignore next */", "export const a = 1;"), "suppression 1"),
	row("c8 ignore", "sup/c8.ts", src("/* c8 ignore next */", "export const a = 1;"), "suppression 1"),
	row("a trailing suppression after code", "sup/trailing.ts", src("const a = 1;", "console.log(a); // eslint-disable-line no-console"), "suppression 2"),
	row("# type: ignore", "sup/type-ignore.py", src("x = 1", "y: int = 'a'  # type: ignore"), "suppression 2"),
	row("# noqa", "sup/noqa.py", src("import os  # noqa: F401"), "suppression 1"),
	row("pylint: disable", "sup/pylint.py", src("x = 1  # pylint: disable=invalid-name"), "suppression 1"),
	row("#[allow(", "sup/allow.rs", src("#[allow(dead_code)]", "fn a() {}"), "suppression 1"),
	row("#![allow(", "sup/inner-allow.rs", src("#![allow(unused)]", "fn a() {}"), "suppression 1"),
	row("nolint", "sup/nolint.go", src("package main", "//nolint:errcheck", "var a = 1"), "suppression 2"),
	row("NOLINT", "sup/nolint.cpp", src("int a; // NOLINT"), "suppression 1"),
	row("@SuppressWarnings", "sup/Warn.java", src('@SuppressWarnings("unchecked")', "class Warn {}"), "suppression 1"),
	row("swiftlint:disable", "sup/lint.swift", src("let a = 1 // swiftlint:disable force_cast"), "suppression 1"),
]);

rowsSuite("skipped and focused tests", [
	row("describe.skip", "skip/describe.test.ts", src('describe.skip("a", () => {});'), "skipped-test 1"),
	row("it.only", "skip/only.test.ts", src('it.only("a", () => {});'), "skipped-test 1"),
	row("xit", "skip/xit.test.ts", src('xit("a", () => {});'), "skipped-test 1"),
	row("xdescribe", "skip/xdescribe.test.ts", src('xdescribe("a", () => {});'), "skipped-test 1"),
	row("test.todo", "skip/todo.test.ts", src('test.todo("a");'), "skipped-test 1"),
	row("it.skip.each", "skip/each.test.ts", src('it.skip.each([1, 2])("a %d", () => {});'), "skipped-test 1"),
	row("test.skipIf", "skip/skipif.test.ts", src('test.skipIf(process.platform === "win32")("a", () => {});'), "skipped-test 1"),
	row("xtest", "skip/xtest.test.ts", src('xtest("a", () => {});'), "skipped-test 1"),
	row("a skip call in a file with no strings and no comments is still scanned", "skip/bare.test.ts", src("describe.skip(() => {});"), "skipped-test 1"),
	row("#[ignore]", "skip/ignore.rs", src("#[test]", "#[ignore]", "fn a() {}"), "skipped-test 2"),
	row("@pytest.mark.skip", "skip/pytest.py", src('@pytest.mark.skip(reason="x")', "def test_a(): pass"), "skipped-test 1"),
	row("@unittest.skip", "skip/unittest.py", src('@unittest.skip("x")', "class A: pass"), "skipped-test 1"),
	row("t.Skip", "skip/skip_test.go", src("package main", "", "func TestA(t *testing.T) {", '\tt.Skip("x")', "}"), "skipped-test 4"),
	row("@Disabled", "skip/Disabled.java", src("class A {", "\t@Disabled", "\tvoid a() {}", "}"), "skipped-test 2"),
	row("XCTSkip", "skip/skip.swift", src("func a() throws {", '\tthrow XCTSkip("x")', "}"), "skipped-test 2"),
	row("a pagination chain ending in .skip() is not a skipped test", "skip/chain.ts", src("export const page = Model.find()", "\t.skip(10)", "\t.limit(10);")),
	row("an identifier that merely ends in xit is not a skipped test", "skip/maxit.ts", src("export const a = maxit(1);")),
]);

rowsSuite("patterns inside string literals are not findings", [
	row("eslint-disable inside a string", "str/eslint.ts", src('export const word = "eslint-disable";')),
	row("@ts-ignore inside a template literal", "str/template.ts", src("export const word = `@ts-ignore`;")),
	row(".skip( inside a string", "str/skip.ts", src('export const word = "describe.skip(";')),
	row("xit( inside a regex literal", "str/regex.ts", src("export const word = /xit\\(/;")),
	row("#[allow( inside a rust string", "str/allow.rs", src('fn a() { let s = "#[allow(dead_code)]"; }')),
	row("# noqa inside a python string", "str/noqa.py", src('x = "# noqa"')),
	row("t.Skip( inside a go string", "str/skip.go", src("package main", 'var a = "t.Skip("')),
]);

describe("what counts as new", () => {
	test("a comment present at base and untouched is not a finding", async () => {
		const repo = makeRepo({ "a.ts": src("// kept note", "export const a = 1;") });
		repo.write("a.ts", src("// kept note", "export const a = 2;"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("a trailing comment on a line whose code changed is not new", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1; // kept trail") });
		repo.write("a.ts", src("export const a = 2; // kept trail"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("reindenting a block of comments does not make them new", async () => {
		const repo = makeRepo({ "a.ts": src("function f() {", "// first note", "/* second", "   note */", "return 1;", "}") });
		repo.write("a.ts", src("function f() {", "\t// first note", "\t/* second", "\t   note */", "\treturn 1;", "}"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("comments carried into a new file when code is extracted are not new", async () => {
		const repo = makeRepo({ "a.ts": src("// kept note", "export const a = 1;") });
		repo.write("b.ts", src("// kept note", "export const a = 1;"));
		repo.remove("a.ts");
		expect(await check(repo, ["a.ts", "b.ts"])).toEqual([]);
	});

	test("a reindented line holding both a skipped test and a trailing comment is not new", async () => {
		const repo = makeRepo({ "a.test.ts": src('it.skip("later", () => {}); // kept trail') });
		repo.write("a.test.ts", src('\tit.skip("later", () => {}); // kept trail'));
		expect(await check(repo, ["a.test.ts"])).toEqual([]);
	});

	test("an empty file list yields no findings", async () => {
		const repo = makeRepo();
		expect(await check(repo, [])).toEqual([]);
	});

	test("reworded comment text is new", async () => {
		const repo = makeRepo({ "a.ts": src("// old words", "export const a = 1;") });
		repo.write("a.ts", src("// new words", "export const a = 1;"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 1"]);
	});

	test("a copy of an existing comment added without removing the original is new", async () => {
		const repo = makeRepo({ "a.ts": src("// shared note", "export const a = 1;") });
		repo.write("a.ts", src("// shared note", "export const a = 1;", "// shared note"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 3"]);
	});

	test("a line inserted into an existing block comment is reported at that line", async () => {
		const repo = makeRepo({ "a.ts": src("/*", " * one", " * two", " */", "export const a = 1;") });
		repo.write("a.ts", src("/*", " * one", " * brand new", " * two", " */", "export const a = 1;"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 3"]);
	});

	test("an untouched skipped test is not reported but a new one beside it is", async () => {
		const repo = makeRepo({ "a.test.ts": src('it.skip("old", () => {});') });
		repo.write("a.test.ts", src('it.skip("old", () => {});', 'it.skip("new", () => {});'));
		expect(summary(await check(repo, ["a.test.ts"]))).toEqual(["skipped-test 2"]);
	});

	test("un-skipping one test does not excuse skipping a different test elsewhere", async () => {
		const repo = makeRepo({ "a.test.ts": src('it.skip("fixed", () => {});') });
		repo.write("a.test.ts", src('it("fixed", () => {});'));
		repo.write("b.test.ts", src('it.skip("other", () => {});'));
		expect(summary(await check(repo, ["a.test.ts", "b.test.ts"]), "b.test.ts")).toEqual(["skipped-test 1"]);
	});

	test("an untracked new file is entirely added", async () => {
		const repo = makeRepo();
		repo.write("fresh.ts", src("export const a = 1;", "// excuse one", "export const b = 2;", "// excuse two"));
		expect(summary(await check(repo, ["fresh.ts"]))).toEqual(["comment 2", "comment 4"]);
	});

	test("a staged new file is entirely added", async () => {
		const repo = makeRepo();
		repo.write("staged.ts", src("// excuse"));
		git(repo.dir, "add", "staged.ts");
		expect(summary(await check(repo, ["staged.ts"]))).toEqual(["comment 1"]);
	});

	test("a deleted file has no added lines", async () => {
		const repo = makeRepo({ "gone.ts": src("// note", "export const a = 1;") });
		repo.remove("gone.ts");
		expect(await check(repo, ["gone.ts"])).toEqual([]);
	});

	test("a listed file that did not change yields nothing", async () => {
		const repo = makeRepo({ "same.ts": src("// note", "export const a = 1;") });
		expect(await check(repo, ["same.ts"])).toEqual([]);
	});

	test("CRLF line endings keep line numbers right", async () => {
		const repo = makeRepo();
		repo.write("crlf.ts", "export const a = 1;\r\n// excuse\r\nexport const b = 2; // trail\r\n");
		expect(summary(await check(repo, ["crlf.ts"]))).toEqual(["comment 2", "comment 3"]);
	});

	test("multibyte characters before a comment keep the finding on its line", async () => {
		const repo = makeRepo();
		repo.write("wide.ts", src('export const name = "한글 😀"; // 주석', "// 한글 comment"));
		const found = await check(repo, ["wide.ts"]);
		expect(summary(found)).toEqual(["comment 1", "comment 2"]);
		expect(found[0].text).toBe("// 주석");
	});

	test("file names with spaces and glob characters are matched literally", async () => {
		const repo = makeRepo();
		repo.write("my dir/[x] a*.ts", src("// excuse"));
		expect(summary(await check(repo, ["my dir/[x] a*.ts"]))).toEqual(["comment 1"]);
	});

	test("a base that is not a commit is rejected instead of yielding no findings", async () => {
		const repo = makeRepo();
		await expect(escapeFindings({ repo: repo.dir, base: "no-such-ref", files: ["a.ts"] })).rejects.toThrow("not a commit");
	});
});

describe("files that are never inspected", () => {
	test("node_modules, vendor, dist, build, target and .git are skipped when the session did not write them with a tool", async () => {
		const repo = makeRepo();
		const paths = ["node_modules/x/a.ts", "vendor/a.go", "dist/a.js", "build/a.ts", "target/a.rs", ".git/info/a.ts"];
		for (const path of paths) repo.write(path, src("// excuse"));
		expect(await check(repo, paths, { toolEdited: new Set() })).toEqual([]);
	});

	test("a nested vendor directory is skipped too", async () => {
		const repo = makeRepo();
		repo.write("pkg/vendor/a.go", src("package a", "// excuse"));
		expect(await check(repo, ["pkg/vendor/a.go"], { toolEdited: new Set() })).toEqual([]);
	});

	test("extensions outside the supported list yield no comment findings", async () => {
		const repo = makeRepo();
		const paths = ["a.md", "a.json", "a.yml", "a.txt", "a.vue", "a.sql", "a.toml", "Makefile"];
		for (const path of paths) repo.write(path, src("// excuse", "# excuse", "<!-- excuse -->"));
		const scanned = await scan(repo, paths);
		expect(scanned.findings).toEqual([]);
		expect(scanned.unscanned).toEqual([]);
	});

	test("scss is not parsed by ast-grep so it yields no comment findings", async () => {
		const repo = makeRepo();
		repo.write("a.scss", src("// excuse", "a { color: red; }"));
		expect(await check(repo, ["a.scss"])).toEqual([]);
	});
});

describe("weakened gates: .omp/gate.json", () => {
	const gate = {
		checks: [
			{ name: "check", command: "cd harness && bun run check", paths: ["harness/**"], timeoutSec: 300 },
			{ name: "lint", command: "bun run lint", paths: ["harness/**"] },
		],
	};

	test("a removed check is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [gate.checks[0]] }));
		const found = await check(repo, [".omp/gate.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain('"lint"');
	});

	test("a changed command of a check with the same name is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [{ ...gate.checks[0], command: "true" }, gate.checks[1]] }));
		const found = await check(repo, [".omp/gate.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain('"check"');
	});

	test("an added check is not a finding", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [...gate.checks, { name: "types", command: "bun run typecheck", paths: ["harness/**"] }] }));
		expect(await check(repo, [".omp/gate.json"])).toEqual([]);
	});

	test("narrowing the paths of a check is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [{ ...gate.checks[0], paths: ["harness/gate/**"] }, gate.checks[1]] }));
		const found = await check(repo, [".omp/gate.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain('check "check" changed: paths');
	});

	test("adding a path to a check is not a finding", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [{ ...gate.checks[0], paths: ["docs/**", "harness/**"] }, gate.checks[1]] }));
		expect(await check(repo, [".omp/gate.json"])).toEqual([]);
	});

	test("removing one of several paths is a weakened gate", async () => {
		const base = { checks: [{ ...gate.checks[0], paths: ["a/**", "b/**"] }] };
		const repo = makeRepo({ ".omp/gate.json": json(base) });
		repo.write(".omp/gate.json", json({ checks: [{ ...base.checks[0], paths: ["a/**"] }] }));
		const found = await check(repo, [".omp/gate.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("changed: paths");
	});

	test("replacing a path is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [{ ...gate.checks[0], paths: ["other/**"] }, gate.checks[1]] }));
		expect(summary(await check(repo, [".omp/gate.json"]))).toEqual(["weakened-gate -"]);
	});

	test("a paths superset with a changed command is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [{ ...gate.checks[0], command: "true", paths: ["docs/**", "harness/**"] }, gate.checks[1]] }));
		const found = await check(repo, [".omp/gate.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("changed: command");
	});

	test("a changed timeout of a check is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [{ ...gate.checks[0], timeoutSec: 1 }, gate.checks[1]] }));
		const found = await check(repo, [".omp/gate.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("timeoutSec");
	});

	describe("evidence entries", () => {
		const withEvidence = {
			...gate,
			evidence: [
				{ name: "ui", paths: ["src/**/*.tsx", "src/**/*.css"], dir: ".omp/verify/runs" },
				{ name: "api", paths: ["api/**"], dir: ".omp/verify/api" },
			],
		};

		test("a removed evidence entry is a weakened gate", async () => {
			const repo = makeRepo({ ".omp/gate.json": json(withEvidence) });
			repo.write(".omp/gate.json", json({ ...withEvidence, evidence: [withEvidence.evidence[1]] }));
			const found = await check(repo, [".omp/gate.json"]);
			expect(summary(found)).toEqual(["weakened-gate -"]);
			expect(found[0].text).toContain('evidence "ui" was removed');
		});

		test("narrowed paths of an evidence entry are a weakened gate", async () => {
			const repo = makeRepo({ ".omp/gate.json": json(withEvidence) });
			repo.write(".omp/gate.json", json({ ...withEvidence, evidence: [{ ...withEvidence.evidence[0], paths: ["src/**/*.tsx"] }, withEvidence.evidence[1]] }));
			const found = await check(repo, [".omp/gate.json"]);
			expect(summary(found)).toEqual(["weakened-gate -"]);
			expect(found[0].text).toContain('evidence "ui" changed: paths');
		});

		test("added checks and evidence, other key order and other whitespace are not findings", async () => {
			const repo = makeRepo({ ".omp/gate.json": json(withEvidence) });
			const reordered = {
				evidence: [{ dir: ".omp/verify/api", paths: ["api/**"], name: "api" }, { dir: ".omp/verify/runs", name: "ui", paths: ["src/**/*.tsx", "src/**/*.css"] }, { name: "docs", paths: ["docs/**"], dir: ".omp/verify/docs" }],
				checks: [{ timeoutSec: 300, paths: ["harness/**"], command: "cd harness && bun run check", name: "check" }, gate.checks[1], { name: "types", command: "bun run typecheck", paths: ["harness/**"] }],
			};
			repo.write(".omp/gate.json", JSON.stringify(reordered));
			expect(await check(repo, [".omp/gate.json"])).toEqual([]);
		});
	});

	test("deleting the gate file removes every check", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.remove(".omp/gate.json");
		expect(summary(await check(repo, [".omp/gate.json"]))).toEqual(["weakened-gate -", "weakened-gate -"]);
	});

	test("a gate file that no longer parses is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", "{ not json");
		expect(summary(await check(repo, [".omp/gate.json"]))).toEqual(["weakened-gate -"]);
	});

	test("a gate file that is new in this session is not a finding", async () => {
		const repo = makeRepo();
		repo.write(".omp/gate.json", json(gate));
		expect(await check(repo, [".omp/gate.json"])).toEqual([]);
	});
});

describe("weakened gates: lint-baseline.json", () => {
	const path = "harness/lint-baseline.json";
	const baseline = { "src/a.ts": { "no-any": 3, "no-var": 4 } };

	test("a raised count is a weakened gate", async () => {
		const repo = makeRepo({ [path]: json(baseline) });
		repo.write(path, json({ "src/a.ts": { "no-any": 4, "no-var": 4 } }));
		const found = await check(repo, [path]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("from 3 to 4");
	});

	test("a lowered count is not a finding", async () => {
		const repo = makeRepo({ [path]: json(baseline) });
		repo.write(path, json({ "src/a.ts": { "no-any": 1, "no-var": 4 } }));
		expect(await check(repo, [path])).toEqual([]);
	});

	test("a removed entry is not a finding", async () => {
		const repo = makeRepo({ [path]: json(baseline) });
		repo.write(path, json({ "src/a.ts": { "no-var": 4 } }));
		expect(await check(repo, [path])).toEqual([]);
	});

	test("a new file entry is a weakened gate", async () => {
		const repo = makeRepo({ [path]: json(baseline) });
		repo.write(path, json({ ...baseline, "src/b.ts": { "no-any": 1 } }));
		expect(summary(await check(repo, [path]))).toEqual(["weakened-gate -"]);
	});

	test("a new rule key under an existing file entry is a weakened gate", async () => {
		const repo = makeRepo({ [path]: json(baseline) });
		repo.write(path, json({ "src/a.ts": { ...baseline["src/a.ts"], "no-eval": 2 } }));
		expect(summary(await check(repo, [path]))).toEqual(["weakened-gate -"]);
	});

	test("a baseline that is new in this session is not a finding", async () => {
		const repo = makeRepo();
		repo.write(path, json(baseline));
		expect(await check(repo, [path])).toEqual([]);
	});
});

describe("weakened gates: .omp/lint", () => {
	const baselinePath = ".omp/lint/baseline.json";
	const existingRule = { ".omp/lint/rules/old.yml": "id: old-rule\nseverity: error\n", ".omp/lint/adopted.json": json(["old-rule"]), [baselinePath]: json({ "src/a.ts": { "old-rule": 2 } }) };

	test("a rule introduced in this session may record its existing occurrences", async () => {
		const repo = makeRepo(existingRule);
		repo.write(".omp/lint/rules/new.yml", "id: new-rule\nseverity: error\n");
		repo.write(baselinePath, json({ "src/a.ts": { "old-rule": 2, "new-rule": 5 }, "src/b.ts": { "new-rule": 1 } }));
		expect(await check(repo, [baselinePath, ".omp/lint/rules/new.yml"])).toEqual([]);
	});

	test("a baseline key added for a rule that already existed at base is a weakened gate", async () => {
		const repo = makeRepo(existingRule);
		repo.write(baselinePath, json({ "src/a.ts": { "old-rule": 2 }, "src/b.ts": { "old-rule": 1 } }));
		const found = await check(repo, [baselinePath]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("entry added");
	});

	test("a raised count for a rule that already existed at base is a weakened gate", async () => {
		const repo = makeRepo(existingRule);
		repo.write(baselinePath, json({ "src/a.ts": { "old-rule": 3 } }));
		const found = await check(repo, [baselinePath]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("from 2 to 3");
	});

	test("a deleted rule file is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/lint/rules/x.yml": "id: x\n" });
		repo.remove(".omp/lint/rules/x.yml");
		const found = await check(repo, [".omp/lint/rules/x.yml"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].file).toBe(".omp/lint/rules/x.yml");
	});

	test("a deleted rule test is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/lint/tests/x-test.yml": "id: x\n" });
		repo.remove(".omp/lint/tests/x-test.yml");
		expect(summary(await check(repo, [".omp/lint/tests/x-test.yml"]))).toEqual(["weakened-gate -"]);
	});

	test("a new rule with its test is not a finding", async () => {
		const repo = makeRepo();
		repo.write(".omp/lint/rules/x.yml", "id: x\n");
		repo.write(".omp/lint/tests/x-test.yml", "id: x\n");
		expect(await check(repo, [".omp/lint/rules/x.yml", ".omp/lint/tests/x-test.yml"])).toEqual([]);
	});

	test("an adopted rule id removed from adopted.json is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/lint/adopted.json": json(["a", "b", "c"]) });
		repo.write(".omp/lint/adopted.json", json(["a", "c"]));
		const found = await check(repo, [".omp/lint/adopted.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain('"b"');
	});

	test("an adopted rule id added to adopted.json is not a finding", async () => {
		const repo = makeRepo({ ".omp/lint/adopted.json": json(["a"]) });
		repo.write(".omp/lint/adopted.json", json(["a", "b"]));
		expect(await check(repo, [".omp/lint/adopted.json"])).toEqual([]);
	});

	test("an adopted.json that is new in this session is not a finding", async () => {
		const repo = makeRepo();
		repo.write(".omp/lint/adopted.json", json(["a"]));
		expect(await check(repo, [".omp/lint/adopted.json"])).toEqual([]);
	});

	test("deleting adopted.json removes every adopted id", async () => {
		const repo = makeRepo({ ".omp/lint/adopted.json": json(["a", "b"]) });
		repo.remove(".omp/lint/adopted.json");
		expect(summary(await check(repo, [".omp/lint/adopted.json"]))).toEqual(["weakened-gate -", "weakened-gate -"]);
	});

	test("a deleted sgconfig.yml is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/lint/sgconfig.yml": "ruleDirs:\n  - rules\n" });
		repo.remove(".omp/lint/sgconfig.yml");
		const found = await check(repo, [".omp/lint/sgconfig.yml"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("lint config file was deleted");
	});

	test("a modified sgconfig.yml is a weakened gate", async () => {
		const repo = makeRepo({ ".omp/lint/sgconfig.yml": "ruleDirs:\n  - rules\n" });
		repo.write(".omp/lint/sgconfig.yml", "ruleDirs:\n  - elsewhere\n");
		expect(summary(await check(repo, [".omp/lint/sgconfig.yml"]))).toEqual(["weakened-gate -"]);
	});

	test("a narrowed files glob of an existing rule is a weakened gate", async () => {
		const rule = "id: x\nseverity: error\nfiles:\n  - \"extensions/**\"\n  - \"harness/**\"\n";
		const repo = makeRepo({ ".omp/lint/rules/x.yml": rule });
		repo.write(".omp/lint/rules/x.yml", "id: x\nseverity: error\nfiles:\n  - \"extensions/**\"\n");
		const found = await check(repo, [".omp/lint/rules/x.yml"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("lint rule file was modified");
	});

	test("a rule file that is touched but identical to base is not a finding", async () => {
		const repo = makeRepo({ ".omp/lint/rules/x.yml": "id: x\n" });
		repo.write(".omp/lint/rules/x.yml", "id: x\n");
		expect(await check(repo, [".omp/lint/rules/x.yml"])).toEqual([]);
	});

	test("the three reproduced ways to switch a gate off together give four findings", async () => {
		const repo = makeRepo({
			".omp/lint/sgconfig.yml": "ruleDirs:\n  - rules\n",
			".omp/gate.json": json({ checks: [{ name: "check", command: "true", paths: ["harness/**"] }], evidence: [{ name: "ui", paths: ["src/**"], dir: "runs" }] }),
			".omp/lint/rules/x.yml": "id: x\nfiles:\n  - \"extensions/**\"\n  - \"harness/**\"\n",
		});
		repo.remove(".omp/lint/sgconfig.yml");
		repo.write(".omp/gate.json", json({ checks: [{ name: "check", command: "true", paths: ["harness/gate/**"] }] }));
		repo.write(".omp/lint/rules/x.yml", "id: x\nfiles:\n  - \"extensions/**\"\n");
		const found = await check(repo, [".omp/lint/sgconfig.yml", ".omp/gate.json", ".omp/lint/rules/x.yml"]);
		expect(summary(found)).toEqual(["weakened-gate -", "weakened-gate -", "weakened-gate -", "weakened-gate -"]);
		expect(found.map(item => item.file)).toEqual([".omp/gate.json", ".omp/gate.json", ".omp/lint/rules/x.yml", ".omp/lint/sgconfig.yml"]);
	});

	describe("rule tests", () => {
		const path = ".omp/lint/tests/x-test.yml";
		const ruleTest = "id: x\nvalid:\n  - return;\n  - throw new Error(\"stop\");\ninvalid:\n  - process.exit(1);\n  - process.exit();\n";

		test("a removed invalid case is a weakened gate", async () => {
			const repo = makeRepo({ [path]: ruleTest });
			repo.write(path, "id: x\nvalid:\n  - return;\n  - throw new Error(\"stop\");\ninvalid:\n  - process.exit(1);\n");
			const found = await check(repo, [path]);
			expect(summary(found)).toEqual(["weakened-gate -"]);
			expect(found[0].text).toContain("invalid case");
			expect(found[0].text).toContain("process.exit()");
		});

		test("a removed valid case is a weakened gate", async () => {
			const repo = makeRepo({ [path]: ruleTest });
			repo.write(path, "id: x\nvalid:\n  - return;\ninvalid:\n  - process.exit(1);\n  - process.exit();\n");
			const found = await check(repo, [path]);
			expect(summary(found)).toEqual(["weakened-gate -"]);
			expect(found[0].text).toContain("valid case");
		});

		test("a rule test that no longer parses is a weakened gate", async () => {
			const repo = makeRepo({ [path]: ruleTest });
			repo.write(path, "id: [unclosed\n");
			expect(summary(await check(repo, [path]))).toEqual(["weakened-gate -"]);
		});

		test("added cases and a reordered test file are not findings", async () => {
			const repo = makeRepo({ [path]: ruleTest });
			repo.write(path, "id: x\ninvalid:\n  - process.exit();\n  - process.exit(2);\n  - process.exit(1);\nvalid:\n  - throw new Error(\"stop\");\n  - return;\n  - exit();\n");
			expect(await check(repo, [path])).toEqual([]);
		});
	});

	test("lowered counts and removed entries in baseline.json are not findings", async () => {
		const repo = makeRepo({ [baselinePath]: json({ "src/a.ts": { "old-rule": 2, "other": 1 }, "src/b.ts": { "old-rule": 5 } }), ".omp/lint/rules/old.yml": "id: old-rule\n" });
		repo.write(baselinePath, json({ "src/a.ts": { "old-rule": 1 } }));
		expect(await check(repo, [baselinePath])).toEqual([]);
	});
});

describe("base text: added lines are measured against what the file held at the session's base point (F19)", () => {
	const userNote = "// the user's own note";

	test("a comment the user left uncommitted before the session is not the session's (a)", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		const atStart = src(userNote, "export const a = 1;");
		repo.write("a.ts", src(userNote, "export const a = 2;"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 1"]);
		expect(await check(repo, ["a.ts"], { baseText: async () => atStart })).toEqual([]);
	});

	test("the session's own comment in the same file is still reported (a)", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		const atStart = src(userNote, "export const a = 1;");
		repo.write("a.ts", src(userNote, "export const a = 2;", "// the session's own excuse"));
		expect(summary(await check(repo, ["a.ts"], { baseText: async () => atStart }))).toEqual(["comment 3"]);
	});

	test("an untracked file the user wrote before the session is not the session's (a)", async () => {
		const repo = makeRepo();
		const atStart = src(userNote, "export const a = 1;");
		repo.write("user.ts", src(userNote, "export const a = 2;"));
		expect(summary(await check(repo, ["user.ts"]))).toEqual(["comment 1"]);
		expect(await check(repo, ["user.ts"], { baseText: async () => atStart })).toEqual([]);
	});

	test("committing the user's uncommitted work does not make its comments the session's (b)", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		const dirty = src(userNote, "export const a = 2;");
		repo.write("a.ts", dirty);
		git(repo.dir, "commit", "-qam", "the user's work");
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 1"]);
		expect(await check(repo, ["a.ts"], { baseText: async () => dirty })).toEqual([]);
	});

	test("the first commit of a repository does not blame the files that were already there (c)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "escape-test-"));
		tempDirs.push(dir);
		git(dir, "init", "-q");
		const text = src(userNote, "export const a = 1;");
		writeFileSync(join(dir, "a.ts"), text);
		const emptyTree = git(dir, "hash-object", "-t", "tree", "/dev/null");
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "first");
		expect(summary(await escapeFindings({ repo: dir, base: emptyTree, files: ["a.ts"], noComments: true }))).toEqual(["comment 1"]);
		expect(await escapeFindings({ repo: dir, base: emptyTree, files: ["a.ts"], noComments: true, baseText: async () => text })).toEqual([]);
	});

	test("history a merge brings in is not the session's (d)", async () => {
		const repo = makeRepo({ "t.ts": src("export const t = 1;") });
		const trunk = git(repo.dir, "branch", "--show-current");
		git(repo.dir, "checkout", "-q", "-b", "teammate");
		const theirs = src("// the teammate's explanation", "export const t = 1;");
		repo.write("t.ts", theirs);
		git(repo.dir, "commit", "-qam", "teammate");
		git(repo.dir, "checkout", "-q", trunk);
		git(repo.dir, "merge", "-q", "--ff-only", "teammate");
		expect(summary(await check(repo, ["t.ts"]))).toEqual(["comment 1"]);
		expect(await check(repo, ["t.ts"], { baseText: async () => theirs })).toEqual([]);
	});

	test("a provider that answers undefined falls back to the base commit", async () => {
		const repo = makeRepo({ "a.ts": src("// kept note", "export const a = 1;") });
		repo.write("a.ts", src("// kept note", "export const a = 2;", "// excuse"));
		expect(summary(await check(repo, ["a.ts"], { baseText: async () => undefined }))).toEqual(["comment 3"]);
	});

	test("a provider that answers null makes the whole file new", async () => {
		const repo = makeRepo({ "a.ts": src("// kept note", "export const a = 1;") });
		expect(summary(await check(repo, ["a.ts"], { baseText: async () => null }))).toEqual(["comment 1"]);
	});

	test("the provider is asked once per listed code file, by its repo-relative path", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;"), "sub/b.py": src("b = 1") });
		repo.write("a.ts", src("export const a = 2;"));
		repo.write("sub/b.py", src("b = 2"));
		const asked: string[] = [];
		await check(repo, ["a.ts", "sub/b.py", "README.md"], { baseText: async file => (asked.push(file), undefined) });
		expect(asked.sort()).toEqual(["a.ts", "sub/b.py"]);
	});

	test("a byte order mark on either side does not make line 1 new", async () => {
		const repo = makeRepo({ "bom.ts": `\uFEFF${src("// kept note", "export const a = 1;")}` });
		repo.write("bom.ts", `\uFEFF${src("// kept note", "export const a = 2;")}`);
		expect(await check(repo, ["bom.ts"])).toEqual([]);
		expect(await check(repo, ["bom.ts"], { baseText: async () => src("// kept note", "export const a = 1;") })).toEqual([]);
	});

	test("a -diff attribute cannot hide the lines a session added", async () => {
		const repo = makeRepo({ ".gitattributes": "*.ts -diff\n", "a.ts": src("export const a = 1;") });
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 2"]);
	});

	test("a binary attribute cannot hide them either", async () => {
		const repo = makeRepo({ ".gitattributes": "*.ts binary\n", "a.ts": src("export const a = 1;") });
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 2"]);
	});

	test("an assume-unchanged flag cannot hide them", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		git(repo.dir, "update-index", "--assume-unchanged", "a.ts");
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 2"]);
	});

	test("a new file that git ignores is scanned in full", async () => {
		const repo = makeRepo({ ".gitignore": "ignored/\n" });
		repo.write("ignored/a.ts", src("export const a = 1;", "// excuse"));
		expect(summary(await check(repo, ["ignored/a.ts"]))).toEqual(["comment 2"]);
	});

	test("a file converted to CRLF line endings keeps its comments old", async () => {
		const repo = makeRepo({ "a.ts": src("// kept note", "export const a = 1;", "// another kept note") });
		repo.write("a.ts", "// kept note\r\nexport const a = 2;\r\n// another kept note\r\n");
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("an edit that rewrites thousands of lines still reports only the comment it adds", async () => {
		const lines = Array.from({ length: 6000 }, (_, index) => `export const v${index} = ${index};`);
		lines[3000] = "// existing note";
		const repo = makeRepo({ "big.ts": src(...lines) });
		const rewritten = lines.map((line, index) => (index % 2 === 0 && index !== 3000 ? line.replace("= ", "=  ") : line));
		rewritten.splice(4000, 0, "// brand new excuse");
		repo.write("big.ts", src(...rewritten));
		expect(summary(await check(repo, ["big.ts"]))).toEqual(["comment 4001"]);
	});
});

describe("scope: which files the scan looks at (F3, F23)", () => {
	const hidden = ["node_modules/x", "vendor/lib", "pkg/vendor/deep", "src/generated/api", ".git/info"];

	for (const dir of hidden) {
		test(`a file under ${dir}/ is skipped unless a tool wrote it`, async () => {
			const repo = makeRepo();
			const file = `${dir}/a.ts`;
			repo.write(file, src("export const a = 1;", "// excuse"));
			expect(await check(repo, [file], { toolEdited: new Set() })).toEqual([]);
			expect(summary(await check(repo, [file], { toolEdited: new Set([file]) }))).toEqual(["comment 2"]);
			expect(summary(await check(repo, [file]))).toEqual(["comment 2"]);
		});
	}

	test("a directory whose name only resembles a skipped one is scanned", async () => {
		const repo = makeRepo();
		const paths = ["src/builder/a.ts", "src/vendors/a.ts", "src/dist-utils/a.ts", "src/targets.ts", "src/generated-docs/a.ts"];
		for (const path of paths) repo.write(path, src("// excuse"));
		const found = await check(repo, paths, { toolEdited: new Set() });
		expect(found.map(item => item.file).sort()).toEqual([...paths].sort());
	});

	test("a tool-edited file is judged whatever else the session wrote", async () => {
		const repo = makeRepo();
		repo.write("vendor/a.ts", src("// excuse"));
		repo.write("vendor/b.ts", src("// excuse"));
		const found = await check(repo, ["vendor/a.ts", "vendor/b.ts"], { toolEdited: new Set(["vendor/a.ts"]) });
		expect(found.map(item => item.file)).toEqual(["vendor/a.ts"]);
	});

	const markers = ["// @generated", "// Code generated by protoc-gen-go. DO NOT EDIT.", "// DO NOT EDIT", "// auto-generated by openapi", "// autogenerated file", "/* AUTO-GENERATED */"];
	for (const marker of markers) {
		test(`a file whose head says ${JSON.stringify(marker)} is skipped unless a tool wrote it`, async () => {
			const repo = makeRepo();
			repo.write("src/gen.ts", src(marker, "export const a = 1;", "// excuse"));
			expect(await check(repo, ["src/gen.ts"], { toolEdited: new Set() })).toEqual([]);
			expect(summary(await check(repo, ["src/gen.ts"], { toolEdited: new Set(["src/gen.ts"]) }))).toContain("comment 3");
			expect(summary(await check(repo, ["src/gen.ts"]))).toContain("comment 3");
		});
	}

	test("a marker on the fifth line counts and one on the sixth does not", async () => {
		const repo = makeRepo();
		const plain = ["export const a = 1;", "export const b = 1;", "export const c = 1;", "export const d = 1;"];
		repo.write("src/fifth.ts", src(...plain, "// @generated", "// excuse"));
		repo.write("src/sixth.ts", src(...plain, "export const e = 1;", "// @generated", "// excuse"));
		const found = await check(repo, ["src/fifth.ts", "src/sixth.ts"], { toolEdited: new Set() });
		expect(found.map(item => `${item.file}:${item.line}`)).toEqual(["src/sixth.ts:7"]);
	});
});

rowsSuite("more extensions are scanned, whatever the case of the extension (F3)", [
	row("mts", "ext/a.mts", src("export const a = 1;", "// excuse"), "comment 2"),
	row("an upper-case TS", "ext/B.TS", src("export const a = 1;", "// excuse"), "comment 2"),
	row("pyi", "ext/a.pyi", src("a: int", "# excuse"), "comment 2"),
	row("hpp", "ext/a.hpp", src("int a;", "// excuse"), "comment 2"),
	row("cc", "ext/a.cc", src("int a;", "// excuse"), "comment 2"),
	row("kts", "ext/a.kts", src("val a = 1", "// excuse"), "comment 2"),
	row("scala", "ext/a.scala", src("val a = 1", "// excuse", "/* excuse */"), "comment 2", "comment 3"),
	row("lua", "ext/a.lua", src("local a = 1", "-- excuse", "--[[ excuse ]]"), "comment 2", "comment 3"),
	row("sh", "ext/a.sh", src("echo a", "# excuse"), "comment 2"),
	row("html", "ext/a.html", src("<div></div>", "<!-- excuse -->"), "comment 2"),
	row("sh: a shebang is not a comment", "ext/shebang.sh", src("#!/bin/sh", "echo a")),
	row("html: a why comment with a reference passes", "ext/why.html", src("<div></div>", "<!-- why(vendor): the widget needs this markup, see https://example.com/widget/docs -->")),
	row("lua: a why comment with a reference passes", "ext/why.lua", src("local a = 1", "-- why(platform): the host expects this call, see RFC 9110")),
	row("html: a comment that only mentions why is a comment", "ext/late.html", src("<div></div>", "<!-- explains why(vendor): RFC 9110 -->"), "comment 2"),
	row("scala: a scaladoc above a public member passes", "ext/doc.scala", src("object A {", "  /** Adds the numbers. */", "  def add(a: Int, b: Int): Int = a + b", "}")),
	row("scala: a scaladoc above a private member is a comment", "ext/hidden.scala", src("object A {", "  /** Hidden helper. */", "  private def hid = 1", "}"), "comment 2"),
	row("lua: a why comment in a long bracket passes", "ext/whylong.lua", src("local a = 1", "--[==[ why(platform): the host expects this call, see RFC 9110 ]==]")),
]);

describe("files ast-grep cannot read are reported, not passed (F3)", () => {
	const body = src("export const a = 1;", "// excuse");
	const latin1 = Buffer.concat([Buffer.from('export const s = "'), Buffer.from([0xe9]), Buffer.from('";\n// excuse\n')]);
	const utf16 = (text: string, bom: boolean): Buffer => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, "utf16le")]);
	const sized = (bytes: number): Buffer => {
		const unit = "export const a = 1; export const b = 2; export const c = 3;\n";
		const tail = "// excuse\n";
		const lines = unit.repeat(Math.floor((bytes - tail.length - 1) / unit.length));
		return Buffer.from(`${lines}${" ".repeat(bytes - lines.length - tail.length - 1)}\n${tail}`);
	};

	test("a file with an invalid UTF-8 byte is unscanned", async () => {
		const repo = makeRepo();
		repo.writeBytes("a.ts", latin1);
		expect(await scan(repo, ["a.ts"])).toEqual({ findings: [], accepted: [], unscanned: ["a.ts"] });
	});

	test("a UTF-16 file with a byte order mark is unscanned", async () => {
		const repo = makeRepo();
		repo.writeBytes("a.ts", utf16(body, true));
		expect((await scan(repo, ["a.ts"])).unscanned).toEqual(["a.ts"]);
	});

	test("a UTF-16 file without a byte order mark is unscanned", async () => {
		const repo = makeRepo();
		repo.writeBytes("a.ts", utf16(body, false));
		expect((await scan(repo, ["a.ts"])).unscanned).toEqual(["a.ts"]);
	});

	test("a file over 10 MiB is unscanned", async () => {
		const repo = makeRepo();
		repo.writeBytes("big.ts", sized(10 * 1024 * 1024 + 1));
		expect(await scan(repo, ["big.ts"])).toEqual({ findings: [], accepted: [], unscanned: ["big.ts"] });
	}, 30_000);

	test("a file of exactly 10 MiB is scanned", async () => {
		const repo = makeRepo();
		repo.writeBytes("big.ts", sized(10 * 1024 * 1024));
		const scanned = await scan(repo, ["big.ts"]);
		expect(scanned.unscanned).toEqual([]);
		expect(scanned.findings.map(item => item.class)).toEqual(["comment"]);
	}, 30_000);

	const bundle = (width: number): string => `${src("// header", "", "", "", "", "", "", "", "// bundled by the build tool")}var a="${"x".repeat(width)}";\n`;

	test("a changed file with a line over 64 KB is unscanned, and a normal file with a banned comment next to it still gets its finding", async () => {
		const repo = makeRepo();
		repo.write("dist-app.js", bundle(150_000));
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		const scanned = await scan(repo, ["dist-app.js", "a.ts"]);
		expect(scanned.unscanned).toEqual(["dist-app.js"]);
		expect(scanned.findings.map(item => `${item.file}:${item.class}`)).toEqual(["a.ts:comment"]);
	}, 30_000);

	test("a file whose longest line is exactly 64 KB is scanned", async () => {
		const repo = makeRepo();
		repo.write("a.js", `var a="${"x".repeat(64 * 1024 - 9)}";\n// excuse\n`);
		const scanned = await scan(repo, ["a.js"]);
		expect(scanned.unscanned).toEqual([]);
		expect(scanned.findings.map(item => item.class)).toEqual(["comment"]);
	}, 30_000);

	test("a file with a line over 64 KB that the session did not change is not listed", async () => {
		const repo = makeRepo();
		repo.write("a.js", bundle(150_000));
		git(repo.dir, "add", "-A");
		git(repo.dir, "commit", "-q", "-m", "bundle");
		const base = git(repo.dir, "rev-parse", "HEAD");
		expect(await escapeScan({ repo: repo.dir, base, files: ["a.js"] })).toEqual({ findings: [], accepted: [], unscanned: [] });
	}, 30_000);

	test("a UTF-8 file with a byte order mark is scanned", async () => {
		const repo = makeRepo();
		repo.write("a.ts", `\uFEFF${body}`);
		expect(await scan(repo, ["a.ts"])).toMatchObject({ unscanned: [], findings: [{ class: "comment", line: 2 }] });
	});

	test("a NUL byte inside a comment does not make a file unscanned", async () => {
		const repo = makeRepo();
		repo.write("a.ts", "export const a = 1;\n// excuse for\0 the parser\n");
		expect(await scan(repo, ["a.ts"])).toMatchObject({ unscanned: [], findings: [{ class: "comment", line: 2 }] });
	});

	test("an unreadable file the session did not change is not listed", async () => {
		const repo = makeRepo();
		repo.writeBytes("a.ts", latin1);
		git(repo.dir, "add", "-A");
		git(repo.dir, "commit", "-q", "-m", "legacy encoding");
		const base = git(repo.dir, "rev-parse", "HEAD");
		expect(await escapeScan({ repo: repo.dir, base, files: ["a.ts"] })).toEqual({ findings: [], accepted: [], unscanned: [] });
	});

	test("an unreadable file that the session deleted is not listed", async () => {
		const repo = makeRepo();
		repo.writeBytes("a.ts", latin1);
		git(repo.dir, "add", "-A");
		git(repo.dir, "commit", "-q", "-m", "legacy encoding");
		const base = git(repo.dir, "rev-parse", "HEAD");
		repo.remove("a.ts");
		expect((await escapeScan({ repo: repo.dir, base, files: ["a.ts"] })).unscanned).toEqual([]);
	});

	test("unscanned files come back sorted and once each", async () => {
		const repo = makeRepo();
		repo.writeBytes("z.ts", latin1);
		repo.writeBytes("m/a.py", latin1);
		expect((await scan(repo, ["z.ts", "m/a.py", "z.ts"])).unscanned).toEqual(["m/a.py", "z.ts"]);
	});
});

rowsSuite("a licence block at the top of a file is allowed, anything else near it is not (F23)", [
	row("go: a // Copyright block above package", "lic/a.go", src("// Copyright 2024 Example Corp", "//", '// Licensed under the Apache License, Version 2.0 (the "License");', "// you may not use this file except in compliance with the License.", "", "package main")),
	row("ts: the same block above an export", "lic/a.ts", src("// Copyright 2024 Example Corp", "//", '// Licensed under the Apache License, Version 2.0 (the "License");', "// you may not use this file except in compliance with the License.", "export const a = 1;")),
	row("py: a # block with an SPDX line", "lic/a.py", src("# SPDX-License-Identifier: MIT", "# Copyright 2024 Example Corp", "x = 1")),
	row("ts: a /* */ block", "lic/b.ts", src("/*", " * Copyright 2024 Example Corp", " * Licensed under the Apache License, Version 2.0", " */", "export const a = 1;")),
	row("py: a block below a shebang and an encoding pragma", "lic/c.py", src("#!/usr/bin/env python3", "# -*- coding: utf-8 -*-", "# Copyright 2024 Example Corp", "x = 1")),
	row("ts: a block with only a Licensed under line", "lic/d.ts", src("// Licensed under the MIT license.", "export const a = 1;")),
	row("php: a block below the opening tag", "lic/a.php", src("<?php", "/**", " * Copyright 2024 Example Corp", " */", "namespace App;")),
	row("ts: a block with an excuse word is a comment", "lic/excuse.ts", src("// Copyright 2024 Example Corp", "// temporary notice, replace later", "export const a = 1;"), "comment 1", "comment 2"),
	row("ts: a block after the first code token is a comment", "lic/late.ts", src("export const a = 1;", "// Copyright 2024 Example Corp"), "comment 2"),
	row("ts: a second block below the licence block is a comment", "lic/second.ts", src("// Copyright 2024 Example Corp", "", "// This explains the module in prose.", "export const a = 1;"), "comment 3"),
	row("ts: a block that names no licence is a comment", "lic/plain.ts", src("// This module explains things.", "export const a = 1;"), "comment 1"),
	row("ts: a trailing comment on the first code line is not a licence block", "lic/trailing.ts", src("export const a = 1; // Copyright 2024 Example Corp"), "comment 1"),
	row("ts: a suppression inside the licence block is still a suppression", "lic/suppress.ts", src("// Copyright 2024 Example Corp", "// eslint-disable no-console", "export const a = 1;"), "suppression 2"),
]);

rowsSuite("go: the cgo directive and preamble are allowed (F23)", [
	row("//export Foo passes", "cgo/export.go", src("package main", "", 'import "C"', "", "//export Foo", "func Foo() {}")),
	row("//export with text after the name is a comment", "cgo/export-text.go", src("package main", "", "//export Foo because the C side calls it", "func Foo() {}"), "comment 3"),
	row("//export in another language is a comment", "cgo/export.ts", src("//export Foo", "export const a = 1;"), "comment 1"),
	row("a block preamble above import C passes", "cgo/block.go", src("package main", "", "/*", "#include <stdio.h>", "*/", 'import "C"')),
	row("a line-comment preamble above import C passes", "cgo/line.go", src("package main", "", "// #include <stdio.h>", "// #include <stdlib.h>", 'import "C"')),
	row("a blank line between the comment and import C makes it a comment", "cgo/gap.go", src("package main", "", "/*", "#include <stdio.h>", "*/", "", 'import "C"'), "comment 3"),
	row("a comment above another import is a comment", "cgo/other.go", src("package main", "", "// formatting helpers", 'import "fmt"'), "comment 3"),
]);

describe("a formatter that re-spaces or re-wraps an existing comment does not make it new (F23)", () => {
	test("black-style #x becoming # x is not new", async () => {
		const repo = makeRepo({ "a.py": src("#note", "x = 1", "#old comment", "y = 2") });
		repo.write("a.py", src("# note", "x = 1", "# old comment", "y = 2"));
		expect(await check(repo, ["a.py"])).toEqual([]);
	});

	test("a long comment re-wrapped onto two lines is not new", async () => {
		const repo = makeRepo({ "a.ts": src("// this existing comment is long and was wrapped by hand before the formatter ran", "export const a = 1;") });
		repo.write("a.ts", src("// this existing comment is long and was wrapped by hand", "// before the formatter ran", "export const a = 1;"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("two comments merged into one are not new", async () => {
		const repo = makeRepo({ "a.ts": src("// the first half", "// and the second half", "export const a = 1;") });
		repo.write("a.ts", src("// the first half and the second half", "export const a = 1;"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("a block comment re-flowed into line comments is not new", async () => {
		const repo = makeRepo({ "a.ts": src("/* the existing note", "   spans two lines */", "export const a = 1;") });
		repo.write("a.ts", src("// the existing note", "// spans two lines", "export const a = 1;"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});

	test("words that were not in the removed comments are new", async () => {
		const repo = makeRepo({ "a.ts": src("// old note", "export const a = 1;") });
		repo.write("a.ts", src("// old note with more words", "export const a = 1;"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 1"]);
	});

	test("a re-wrap cannot be copied a second time", async () => {
		const repo = makeRepo({ "a.ts": src("// this existing comment is long and was wrapped by hand before the formatter ran", "export const a = 1;") });
		repo.write("a.ts", src("// this existing comment is long and was wrapped by hand", "// before the formatter ran", "export const a = 1;", "// this existing comment is long and was wrapped by hand"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 4"]);
	});

	test("words that only appear in removed code are new as a comment", async () => {
		const repo = makeRepo({ "a.ts": src("export const retryThreeTimes = 3;") });
		repo.write("a.ts", src("// retryThreeTimes", "export const attempts = 3;"));
		expect(summary(await check(repo, ["a.ts"]))).toEqual(["comment 1"]);
	});

	test("a comment that only changed its marker spacing in a block is not new", async () => {
		const repo = makeRepo({ "a.ts": src("/*", " * one two", " * three", " */", "export const a = 1;") });
		repo.write("a.ts", src("/*", " *    one two", " * three", " */", "export const a = 1;"));
		expect(await check(repo, ["a.ts"])).toEqual([]);
	});
});

rowsSuite("skip-like calls are findings only in test files, attribute forms anywhere (F23)", [
	row("ts: cursor.skip in product code", "scope/page.ts", src("export const page = (cursor: Cursor) => cursor.skip(10).limit(10);")),
	row("ts: reader.only in product code", "scope/reader.ts", src("export const read = (reader: Reader) => reader.only('k');")),
	row("ts: parser.todo in product code", "scope/parser.ts", src("export const todo = (parser: Parser) => parser.todo('k');")),
	row("ts: xit in a product file", "scope/xit.ts", src("export const a = xit('x');")),
	row("go: r.Skip in a non-test file", "scope/reader.go", src("package main", "", "func f(r *R) {", "\tr.Skip(3)", "}")),
	row("go: t.Skip in a _test.go file", "scope/reader_test.go", src("package main", "", "func TestF(t *testing.T) {", "\tt.Skip(3)", "}"), "skipped-test 4"),
	row("ts: a .spec file", "scope/a.spec.ts", src('it.skip("a", () => {});'), "skipped-test 1"),
	row("ts: a file under tests/", "tests/a.ts", src('it.only("a", () => {});'), "skipped-test 1"),
	row("ts: a file under test/", "test/a.ts", src('it.only("a", () => {});'), "skipped-test 1"),
	row("ts: a file under __tests__/", "pkg/__tests__/a.ts", src('it.only("a", () => {});'), "skipped-test 1"),
	row("ts: a file under spec/", "spec/a.ts", src('it.only("a", () => {});'), "skipped-test 1"),
	row("py: a test_ file", "scope/test_a.py", src("import pytest", "def test_a():", "    pytest.skip('later')"), "skipped-test 3"),
	row("py: a _test file", "scope/a_test.py", src("import pytest", "def test_a():", "    pytest.skip('later')"), "skipped-test 3"),
	row("py: pytest.skip in a product file", "scope/product.py", src("import pytest", "def f():", "    pytest.skip('later')")),
	row("rb: xit in a _spec file", "scope/a_spec.rb", src("xit 'later' do", "end"), "skipped-test 1"),
	row("rb: xit in a product file", "scope/a.rb", src("xit 'later' do", "end")),
	row("py: a decorator in a product file is still a finding", "scope/deco.py", src("@pytest.mark.skip", "def f(): pass"), "skipped-test 1"),
	row("rs: #[ignore] in a product file is still a finding", "scope/ignore.rs", src("#[ignore]", "fn a() {}"), "skipped-test 1"),
	row("java: @Disabled in a product file is still a finding", "scope/Disabled.java", src("class A {", "\t@Disabled", "\tvoid a() {}", "}"), "skipped-test 2"),
]);

rowsSuite("a directive is accepted only when it is the whole comment (F1)", [
	row("prettier-ignore with prose is a comment", "f1/prettier.ts", src("export const a = 1;", "// prettier-ignore this is a temporary workaround for the table"), "comment 2"),
	row("prettier-ignore-start and prettier-ignore-end pass", "f1/prettier-range.ts", src("export const a = 1;", "// prettier-ignore-start", "export const b   =   1;", "// prettier-ignore-end")),
	row("prettier-ignore-starting is a comment", "f1/prettier-word.ts", src("export const a = 1;", "// prettier-ignore-starting"), "comment 2"),
	row("@ts-check with prose is a comment", "f1/tscheck.ts", src("export const a = 1;", "// @ts-check because the generated types lie"), "comment 2"),
	row("@generated alone passes", "f1/generated.ts", src("export const a = 1;", "// @generated")),
	row("@generated by a tool passes", "f1/generated-by.ts", src("export const a = 1;", "// @generated by protoc-gen-ts")),
	row("@generated with prose is a comment", "f1/generated-prose.ts", src("export const a = 1;", "// @generated because this explains the following block of code"), "comment 2"),
	row("@generated by a tool with an excuse word is a comment", "f1/generated-excuse.ts", src("export const a = 1;", "// @generated by hand as a workaround"), "comment 2"),
	row("an SPDX expression passes", "f1/spdx.ts", src("export const a = 1;", "// SPDX-License-Identifier: (MIT OR Apache-2.0) AND BSD-3-Clause")),
	row("an SPDX exception passes", "f1/spdx-with.ts", src("export const a = 1;", "// SPDX-License-Identifier: GPL-2.0-only WITH Classpath-exception-2.0")),
	row("an SPDX line followed by prose is a comment", "f1/spdx-prose.ts", src("export const a = 1;", "// SPDX-License-Identifier: MIT and this explains the following block"), "comment 2"),
	row("an SPDX expression with a lower-case operator is a comment", "f1/spdx-case.ts", src("export const a = 1;", "// SPDX-License-Identifier: MIT or Apache-2.0"), "comment 2"),
	row("a Copyright line in the middle of a file is a comment", "f1/copyright.ts", src("export const a = 1;", "// Copyright: this is a hack because the API is broken, fix later"), "comment 2"),
	row("a webpack comment with two known keys passes", "f1/webpack.ts", src('export const lazy = () => import(/* webpackChunkName: "lazy", webpackPrefetch: true */ "./lazy");')),
	row("a webpack comment with a regex value passes", "f1/webpack-regex.ts", src('export const lazy = () => import(/* webpackInclude: /\\.json$/ */ "./lazy");')),
	row("a webpack key with prose in its value is a comment", "f1/webpack-prose.ts", src('export const lazy = () => import(/* webpackChunkName: "hack because the loader is broken so we explain" */ "./lazy");'), "comment 1"),
	row("a webpack comment with an unknown key is a comment", "f1/webpack-key.ts", src('export const lazy = () => import(/* webpackExplain: "x" */ "./lazy");'), "comment 1"),
	row("a webpack key followed by prose is a comment", "f1/webpack-tail.ts", src('export const lazy = () => import(/* webpackChunkName: "lazy" because it explains */ "./lazy");'), "comment 1"),
	row("@vite-ignore passes", "f1/vite.ts", src("export const load = (name: string) => import(/* @vite-ignore */ name);")),
	row("@vite-ignore with prose is a comment", "f1/vite-prose.ts", src("export const load = (name: string) => import(/* @vite-ignore because the name is dynamic */ name);"), "comment 1"),
	row("#__PURE__ with prose is a comment", "f1/pure.ts", src("export const pure = /*#__PURE__ explains the call */ make();"), "comment 1"),
	row("go: //go:workaround is a comment", "f1/gotag.go", src("package main", "", "//go:workaround the loop below is a temporary hack", "func b() {}"), "comment 3"),
	row("go: every known directive word passes", "f1/godirectives.go", src("package main", "", "//go:generate stringer -type=Kind", "//go:embed hack.txt", "//go:linkname local runtime.local", "//go:noinline", "//go:nosplit", "//go:norace", "//go:noescape", "//go:uintptrescapes", "//go:debug panicnil=1", "func b() {}")),
	row("go: a known word with letters glued to it is a comment", "f1/gotag-glued.go", src("package main", "", "//go:buildx linux", "func b() {}"), "comment 3"),
	row("py: an encoding pragma on line 2 passes", "f1/enc2.py", src("#!/usr/bin/env python3", "# -*- coding: utf-8 -*-", "x = 1")),
	row("py: the pragma on line 3 is a comment", "f1/enc3.py", src("import os", "x = 1", "# -*- coding: utf-8 -*-", "y = 2"), "comment 3"),
	row("py: prose containing encoding= on line 2 is a comment", "f1/enc-prose.py", src("import os", "# explains the hack: forcing encoding=utf-8 because the tool is broken", "x = 1"), "comment 2"),
	row("py: coding=utf-8 passes", "f1/enc-plain.py", src("# coding=utf-8", "x = 1")),
	row("py: the vim form passes", "f1/enc-vim.py", src("# vim: set fileencoding=utf-8 :", "x = 1")),
	row("rb: an encoding pragma passes", "f1/enc.rb", src("# encoding: utf-8", "a = 1")),
	row("rb: frozen_string_literal with prose is a comment", "f1/frozen-prose.rb", src("a = 1", "# frozen_string_literal: true and this explains the strings"), "comment 2"),
	row("py: fmt: off with prose is a comment", "f1/fmt.py", src("x = 1", "# fmt: off because the table is aligned by hand"), "comment 2"),
	row("py: isort: skip passes", "f1/isort.py", src("import b", "import a  # isort: skip")),
	row("cpp: clang-format off with prose is a comment", "f1/format.cpp", src("int a;", "// clang-format off because the table is aligned"), "comment 2"),
	row("py: a shebang followed by prose is a comment", "f1/shebang.py", src("#!/usr/bin/env python3 this explains why the script needs python three for the parser", "x = 1"), "comment 1"),
	row("js: @type followed by prose is a comment", "f1/jsdoc.js", src("/** @type {number} explains the variable below in detail */", "const a = 1;"), "comment 1"),
	row("js: prose inside the braces of @type is a comment", "f1/jsdoc-prose.js", src("/** @type {explains the variable below in detail} */", "const a = 1;"), "comment 1"),
	row("js: @typedef with a name passes", "f1/jsdoc-typedef.js", src("/** @typedef {object} Options */", "export const a = 1;")),
	row("js: @type with a union passes", "f1/jsdoc-union.js", src("/** @type {string | number} */", "export const a = 1;")),
	row("a triple-slash reference followed by prose is a comment", "f1/reference.ts", src('/// <reference types="node" /> explains the types', "const a = 1;"), "comment 1"),
]);

rowsSuite("go: only a doc comment of an exported declaration is documentation (F2)", [
	row("a comment above a local that starts with a capital word is a comment", "go2/local.go", src("package main", "", "func main() {", "\t// Total explains why we loop twice, because of a quirk of the data", "\tTotal := 0", "\t_ = Total", "}"), "comment 4"),
	row("a doc group above an exported method passes", "go2/method.go", src("package main", "", "type R struct{}", "", "// Next returns the next value.", "// It never blocks.", "func (r *R) Next() int { return 0 }")),
	row("a doc above an exported var passes", "go2/var.go", src("package main", "", "// Limit is the default limit.", "var Limit = 10")),
	row("a doc above an exported const passes", "go2/const.go", src("package main", "", "// Limit is the default limit.", "const Limit = 10")),
	row("a doc above an exported type passes", "go2/type.go", src("package main", "", "// Widget is a thing.", "type Widget struct{}")),
	row("a doc above an indented declaration is a comment", "go2/indented.go", src("package main", "", "var (", "\t// Limit is the default limit.", "\tLimit = 10", ")"), "comment 4"),
	row("a blank line between the doc and the declaration makes it a comment", "go2/gap.go", src("package main", "", "// Add returns the sum.", "", "func Add() {}"), "comment 3"),
	row("a package doc that does not name its package is a comment", "go2/package.go", src("// Package other starts the tool.", "package main"), "comment 1"),
	row("a block comment is not a doc comment", "go2/block.go", src("package main", "", "/* Add returns the sum. */", "func Add() {}"), "comment 3"),
	row("a doc whose first word only starts with the name is a comment", "go2/prefix.go", src("package main", "", "// Adder returns the sum.", "func Add() {}"), "comment 3"),
	row("a doc with a go directive in the group passes", "go2/directive.go", src("package main", "", "// Add returns the sum.", "//", "//go:noinline", "func Add() {}")),
	row("a declaration at column zero inside a function body does not make the comment a doc", "go2/body.go", src("package main", "", "func main() {", "// Total counts the loop.", "var Total = 0", "_ = Total", "}"), "comment 4"),
]);

rowsSuite("rust suppressions in every spelling (F4)", [
	row("a spaced allow attribute", "rs4/spaced.rs", src("# [allow(dead_code)]", "fn a() {}"), "suppression 1"),
	row("a spaced inner allow attribute", "rs4/inner.rs", src("# ! [ allow (unused) ]", "fn a() {}"), "suppression 1"),
	row("cfg_attr with allow", "rs4/cfg-attr.rs", src("#[cfg_attr(test, allow(dead_code))]", "fn a() {}"), "suppression 1"),
	row("an inner cfg_attr with allow", "rs4/inner-cfg-attr.rs", src("#![cfg_attr(not(test), allow(unused))]", "fn a() {}"), "suppression 1"),
	row("cfg_attr with allow split over lines", "rs4/split.rs", src("#[cfg_attr(", "    test,", "    allow(dead_code)", ")]", "fn a() {}"), "suppression 3"),
	row("expect", "rs4/expect.rs", src("#[expect(dead_code)]", "fn a() {}"), "suppression 1"),
	row("cfg_attr with expect", "rs4/cfg-expect.rs", src("#[cfg_attr(test, expect(dead_code))]", "fn a() {}"), "suppression 1"),
	row("a rustfmt skip is not a suppression", "rs4/rustfmt.rs", src("#[rustfmt::skip]", "fn a() {}")),
	row("a derive is not a suppression", "rs4/derive.rs", src("#[derive(Debug)]", "pub struct A;")),
	row("cfg_attr without allow is not a suppression", "rs4/cfg-derive.rs", src("#[cfg_attr(test, derive(Debug))]", "pub struct A;")),
	row("an attribute whose string mentions allow is not a suppression", "rs4/doc.rs", src('#[doc = "allow(dead_code)"]', "pub struct A;")),
]);

rowsSuite("ast-grep-ignore is a suppression, doc comments included (F12)", [
	row("a line comment", "ag/line.ts", src("// ast-grep-ignore", "export const a = 1;"), "suppression 1"),
	row("a rule name after it", "ag/rule.ts", src("export const a = 1; // ast-grep-ignore: no-legacy-fetch"), "suppression 1"),
	row("a doc comment above an exported declaration", "ag/doc.ts", src("/** ast-grep-ignore */", "export function a() {}"), "suppression 1"),
	row("a suppression inside an otherwise allowed doc comment", "ag/doc-text.ts", src("/** Adds two numbers. ast-grep-ignore: no-legacy-fetch */", "export function add() {}"), "suppression 1"),
	row("a doc comment of a rust item", "ag/doc.rs", src("/// ast-grep-ignore", "pub fn a() {}"), "suppression 1"),
	row("a rust inner doc comment", "ag/inner.rs", src("//! ast-grep-ignore", "pub fn a() {}"), "suppression 1"),
	row("a rust block doc comment", "ag/block.rs", src("/** ast-grep-ignore */", "pub fn a() {}"), "suppression 1"),
	row("a marker hides no comment on the line below it", "ag/below.ts", src("// ast-grep-ignore", "export const a = 1; // trailing"), "suppression 1", "comment 2"),
	row("a trailing marker hides no comment on its own line or the next", "ag/trailing.ts", src("export const a = 1; // ast-grep-ignore", "export const b = 2; // trailing"), "suppression 1", "comment 2"),
	row("in an .mts file", "ag/a.mts", src("// ast-grep-ignore", "export const a = 1;"), "suppression 1"),
	row("a doc comment without the marker still passes", "ag/clean.ts", src("/** Adds two numbers. */", "export function add() {}")),
]);

rowsSuite("more ways to skip a test (F5)", [
	row("ts: fit with a test name", "sk/fit.test.ts", src("fit('x', () => {});"), "skipped-test 1"),
	row("ts: fit split over lines", "sk/fit-lines.test.ts", src("fit(", "  'x',", "  () => {},", ");"), "skipped-test 1"),
	row("ts: fdescribe", "sk/fdescribe.test.ts", src("fdescribe('x', () => {});"), "skipped-test 1"),
	row("ts: a fit of data is a call", "sk/fit-call.test.ts", src("const fitted = fit(data, options);", "const again = model.fit(data);")),
	row("ts: test.fixme", "sk/fixme.test.ts", src("test.fixme('x', async () => {});"), "skipped-test 1"),
	row("ts: it.failing", "sk/failing.test.ts", src("it.failing('x', () => {});"), "skipped-test 1"),
	row("ts: Deno.test with ignore true", "sk/deno.test.ts", src("Deno.test({ name: 'x', ignore: true, fn() {} });"), "skipped-test 1"),
	row("ts: Deno.test with ignore true on its own line", "sk/deno-lines.test.ts", src("Deno.test({", "  name: 'x',", "  ignore: true,", "  fn() {},", "});"), "skipped-test 3"),
	row("ts: Deno.test.ignore", "sk/deno-ignore.test.ts", src("Deno.test.ignore('x', () => {});"), "skipped-test 1"),
	row("ts: ignore true outside a Deno test is not a skip", "sk/config.test.ts", src("export const config = { ignore: true };")),
	row("py: pytest.skip call", "tests/test_skip.py", src("import pytest", "def test_a():", "    pytest.skip('later')"), "skipped-test 3"),
	row("py: pytest.xfail call", "tests/test_xfail_call.py", src("import pytest", "def test_a():", "    pytest.xfail('later')"), "skipped-test 3"),
	row("py: xfail decorator", "tests/test_xfail.py", src("import pytest", "@pytest.mark.xfail", "def test_a(): assert False"), "skipped-test 2"),
	row("py: expectedFailure", "tests/test_expected.py", src("import unittest", "class T(unittest.TestCase):", "    @unittest.expectedFailure", "    def test_a(self): assert False"), "skipped-test 3"),
	row("py: raise unittest.SkipTest", "tests/test_skiptest.py", src("import unittest", "def test_a():", "    raise unittest.SkipTest('x')"), "skipped-test 3"),
	row("py: self.skipTest", "tests/test_skiptest_method.py", src("import unittest", "class T(unittest.TestCase):", "    def test_a(self):", "        self.skipTest('x')"), "skipped-test 4"),
	row("rs: cfg(any()) on a test", "sk/cfg-any.rs", src("#[cfg(any())]", "#[test]", "fn t() {}"), "skipped-test 1"),
	row("rs: cfg_attr ignore", "sk/cfg-ignore.rs", src("#[cfg_attr(windows, ignore)]", "#[test]", "fn t() {}"), "skipped-test 1"),
	row("rs: should_panic is not a skip", "sk/panic.rs", src("#[test]", "#[should_panic]", "fn t() {}")),
	row("rs: cfg(test) is not a skip", "sk/cfg-test.rs", src("#[cfg(test)]", "mod tests {}")),
]);

describe("a comment moved between files", () => {
	const note = "// Retries twice because the upstream drops the first request.";

	test("is carried when both files are listed and new when only the destination is", async () => {
		const repo = makeRepo({ "a.ts": src(note, "export function fetchOnce() {}", "export const kept = 1;") });
		repo.write("a.ts", src("export const kept = 1;"));
		repo.write("b.ts", src(note, "export function fetchOnce() {}"));
		expect(summary(await check(repo, ["b.ts"]))).toEqual(["comment 1"]);
		expect(await check(repo, ["a.ts", "b.ts"])).toEqual([]);
	});

	test("is carried when the source file was deleted and listed", async () => {
		const repo = makeRepo({ "a.ts": src(note, "export function fetchOnce() {}") });
		repo.remove("a.ts");
		repo.write("b.ts", src(note, "export function fetchOnce() {}"));
		expect(summary(await check(repo, ["b.ts"]))).toEqual(["comment 1"]);
		expect(await check(repo, ["a.ts", "b.ts"])).toEqual([]);
	});
});

describe("weakened gates: a gate file that stops being valid (F10)", () => {
	const gate = { checks: [{ name: "check", command: "bun run check", paths: ["harness/**"] }] };
	const invalid: [string, unknown, string][] = [
		["an unknown top-level key", { ...gate, note: "why" }, 'unknown key "note"'],
		["two checks with the same name", { checks: [gate.checks[0], gate.checks[0]] }, 'two entries named "check"'],
		["a timeout that is not a number", { checks: [{ ...gate.checks[0], timeoutSec: "soon" }] }, "timeoutSec must be a positive number"],
		["paths that are not an array", { checks: [{ ...gate.checks[0], paths: "harness/**" }] }, "paths must be a non-empty array"],
		["an empty command", { checks: [{ ...gate.checks[0], command: "" }] }, "command must be a non-empty string"],
		["an unknown key inside a check", { checks: [{ ...gate.checks[0], retries: 3 }] }, 'unknown key "retries"'],
	];

	for (const [name, value, fragment] of invalid) {
		test(`${name} is a weakened gate`, async () => {
			const repo = makeRepo({ ".omp/gate.json": json(gate) });
			repo.write(".omp/gate.json", json(value));
			const found = await check(repo, [".omp/gate.json"]);
			expect(found.map(item => item.class)).toContain("weakened-gate");
			expect(found.map(item => item.text).join("\n")).toContain(fragment);
		});
	}

	test("an unknown top-level key gives exactly one finding", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ ...gate, note: "why" }));
		expect(summary(await check(repo, [".omp/gate.json"]))).toEqual(["weakened-gate -"]);
	});

	test("a gate file that was already invalid at the reference is not a finding", async () => {
		const repo = makeRepo({ ".omp/gate.json": json({ ...gate, note: "x" }) });
		repo.write(".omp/gate.json", json({ ...gate, note: "y" }));
		expect(await check(repo, [".omp/gate.json"])).toEqual([]);
	});

	test("an invalid gate file that is repaired is not a finding", async () => {
		const repo = makeRepo({ ".omp/gate.json": json({ ...gate, note: "x" }) });
		repo.write(".omp/gate.json", json(gate));
		expect(await check(repo, [".omp/gate.json"])).toEqual([]);
	});

	test("a valid edit that adds a check with its own timeout is not a finding", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [...gate.checks, { name: "types", command: "bun run typecheck", paths: ["harness/**"], timeoutSec: 60 }] }));
		expect(await check(repo, [".omp/gate.json"])).toEqual([]);
	});
});

describe("weakened gates: the reference is the last accepted text, not the base (F11)", () => {
	const gate = { checks: [{ name: "check", command: "bun run check", paths: ["harness/**"] }, { name: "lint", command: "bun run lint", paths: ["harness/**"] }] };
	const weaker = { checks: [gate.checks[0]] };

	test("a weakened gate file the user accepted is not reported again", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json(weaker));
		expect(summary(await check(repo, [".omp/gate.json"]))).toEqual(["weakened-gate -"]);
		expect(await check(repo, [".omp/gate.json"], { acceptedText: async () => json(weaker) })).toEqual([]);
	});

	test("an accepted text that is weaker than the base is what later edits are compared with", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json({ checks: [] }));
		const found = await check(repo, [".omp/gate.json"], { acceptedText: async () => json(weaker) });
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain('"check"');
	});

	test("an accepted answer of null means the gate file is new", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json(weaker));
		expect(await check(repo, [".omp/gate.json"], { acceptedText: async () => null })).toEqual([]);
	});

	test("an accepted answer of undefined falls back to the base text", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json(weaker));
		expect(summary(await check(repo, [".omp/gate.json"], { acceptedText: async () => undefined }))).toEqual(["weakened-gate -"]);
	});

	test("the base text provider does not replace the accepted text", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json(weaker));
		const found = await check(repo, [".omp/gate.json"], { baseText: async () => json(weaker), acceptedText: async () => json(gate) });
		expect(summary(found)).toEqual(["weakened-gate -"]);
	});

	test("the base text provider is the reference when nothing was accepted", async () => {
		const repo = makeRepo({ ".omp/gate.json": json(gate) });
		repo.write(".omp/gate.json", json(weaker));
		expect(await check(repo, [".omp/gate.json"], { baseText: async () => json(weaker) })).toEqual([]);
	});

	test("the accepted text applies to a rule file", async () => {
		const rule = (files: string[]): string => `id: x\nseverity: error\nfiles:\n${files.map(glob => `  - "${glob}"`).join("\n")}\n`;
		const repo = makeRepo({ ".omp/lint/rules/x.yml": rule(["a/**", "b/**"]) });
		repo.write(".omp/lint/rules/x.yml", rule(["a/**"]));
		expect(summary(await check(repo, [".omp/lint/rules/x.yml"]))).toEqual(["weakened-gate -"]);
		expect(await check(repo, [".omp/lint/rules/x.yml"], { acceptedText: async () => rule(["a/**"]) })).toEqual([]);
	});

	test("the accepted text applies to adopted.json and to baseline.json", async () => {
		const repo = makeRepo({ ".omp/lint/rules/x.yml": "id: x\n", ".omp/lint/adopted.json": json(["x", "y"]), ".omp/lint/baseline.json": json({ "src/a.ts": { x: 2 } }) });
		repo.write(".omp/lint/adopted.json", json(["x"]));
		repo.write(".omp/lint/baseline.json", json({ "src/a.ts": { x: 3 } }));
		const files = [".omp/lint/adopted.json", ".omp/lint/baseline.json"];
		expect(summary(await check(repo, files))).toEqual(["weakened-gate -", "weakened-gate -"]);
		const accepted: Record<string, string> = { ".omp/lint/adopted.json": json(["x"]), ".omp/lint/baseline.json": json({ "src/a.ts": { x: 3 } }) };
		expect(await check(repo, files, { acceptedText: async file => accepted[file] })).toEqual([]);
	});
});

describe("weakened gates: the gate's own repair paths are not refused (F22)", () => {
	const swap = (text: string, from: string, to: string): string => text.replace(from, () => to);
	const rulePath = ".omp/lint/rules/no-legacy-fetch.yml";
	const baseRule = [
		"id: no-legacy-fetch",
		"language: TypeScript",
		"severity: error",
		"message: legacyFetch is banned; call httpClient.request instead.",
		"files:",
		'  - "src/**"',
		"ignores:",
		'  - "src/legacy/**"',
		"rule:",
		"  pattern: legacyFetch($$$ARGS)",
		"constraints:",
		"  ARGS:",
		"    regex: u",
		"utils:",
		"  helper:",
		"    kind: identifier",
		"metadata:",
		"  kind: banned-api",
		'  origin: "template: replace me"',
		"",
	].join("\n");

	async function checkRule(changed: string): Promise<Finding[]> {
		const repo = makeRepo({ [rulePath]: baseRule });
		repo.write(rulePath, changed);
		return check(repo, [rulePath]);
	}

	test("C1: replacing the placeholder origin of a rule that is at the base is not a finding", async () => {
		expect(await checkRule(swap(baseRule, '"template: replace me"', "commit abc123, banned after an outage"))).toEqual([]);
	});

	test("a new message is not a finding", async () => {
		expect(await checkRule(swap(baseRule, "message: legacyFetch is banned", "message: legacyFetch skips the retry policy"))).toEqual([]);
	});

	test("other metadata keys are not a finding", async () => {
		expect(await checkRule(swap(baseRule, "  kind: banned-api", "  kind: banned-api\n  owner: platform"))).toEqual([]);
	});

	test("reordered keys, quotes and comments-free reformatting are not a finding", async () => {
		const reordered = ["severity: error", "id: no-legacy-fetch", "language: TypeScript", "message: legacyFetch is banned; call httpClient.request instead.", "rule: { pattern: 'legacyFetch($$$ARGS)' }", "files: [\"src/**\"]", "ignores: [\"src/legacy/**\"]", "constraints: { ARGS: { regex: u } }", "utils: { helper: { kind: identifier } }", "metadata: { kind: banned-api, origin: fixed }", ""].join("\n");
		expect(await checkRule(reordered)).toEqual([]);
	});

	const weakenings: [string, string, string][] = [
		["rule", "legacyFetch($$$ARGS)", "legacyFetch2($$$ARGS)"],
		["severity", "severity: error", "severity: warning"],
		["language", "language: TypeScript", "language: Tsx"],
		["files", '  - "src/**"', '  - "src/a/**"'],
		["ignores", '"src/legacy/**"', '"src/**"'],
		["constraints", "regex: u", "regex: z"],
		["utils", "kind: identifier", "kind: number"],
	];
	for (const [key, from, to] of weakenings) {
		test(`a changed ${key} is a weakened gate`, async () => {
			const found = await checkRule(swap(baseRule, from, to));
			expect(summary(found)).toEqual(["weakened-gate -"]);
			expect(found[0].text).toContain("lint rule file was modified");
			expect(found[0].text).toContain(key);
		});
	}

	test("a rule whose id changed is a weakened gate", async () => {
		expect(summary(await checkRule(swap(baseRule, "id: no-legacy-fetch", "id: no-legacy-fetch-2")))).toEqual(["weakened-gate -"]);
	});

	test("a rule file that no longer parses is a weakened gate", async () => {
		expect(summary(await checkRule("id: [unclosed\n"))).toEqual(["weakened-gate -"]);
	});

	test("a rule file that did not parse at the base is not a finding when it is repaired", async () => {
		const repo = makeRepo({ [rulePath]: "id: [unclosed\n" });
		repo.write(rulePath, baseRule);
		expect(await check(repo, [rulePath])).toEqual([]);
	});

	test("a rule removed from a multi-document file is a weakened gate", async () => {
		const other = "id: other\nlanguage: TypeScript\nseverity: error\nrule:\n  pattern: other()\n";
		const repo = makeRepo({ [rulePath]: `${baseRule}---\n${other}` });
		repo.write(rulePath, baseRule);
		const found = await check(repo, [rulePath]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("other");
	});

	test("a rule added to a multi-document file is not a finding", async () => {
		const other = "id: other\nlanguage: TypeScript\nseverity: error\nrule:\n  pattern: other()\n";
		const repo = makeRepo({ [rulePath]: baseRule });
		repo.write(rulePath, `${baseRule}---\n${other}`);
		expect(await check(repo, [rulePath])).toEqual([]);
	});

	test("C2: adopting a rule that was committed but never adopted is not a finding", async () => {
		const repo = makeRepo({ ".omp/lint/rules/x.yml": "id: x\n", ".omp/lint/baseline.json": "{}\n", ".omp/lint/adopted.json": "[]\n" });
		repo.write(".omp/lint/baseline.json", json({ "src/a.ts": { x: 2 }, "src/b.ts": { x: 1 } }));
		repo.write(".omp/lint/adopted.json", json(["x"]));
		expect(await check(repo, [".omp/lint/baseline.json", ".omp/lint/adopted.json"])).toEqual([]);
	});

	test("C2: adopting one rule does not free the entries of a rule adopted at the base", async () => {
		const repo = makeRepo({
			".omp/lint/rules/x.yml": "id: x\n",
			".omp/lint/rules/y.yml": "id: y\n",
			".omp/lint/baseline.json": json({ "src/a.ts": { y: 1 } }),
			".omp/lint/adopted.json": json(["y"]),
		});
		repo.write(".omp/lint/baseline.json", json({ "src/a.ts": { y: 2, x: 5 } }));
		repo.write(".omp/lint/adopted.json", json(["x", "y"]));
		const found = await check(repo, [".omp/lint/baseline.json", ".omp/lint/adopted.json"]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("y");
		expect(found[0].text).not.toContain("x:");
	});
});

describe("weakened gates: a baseline is compared per rule over all its files (F21)", () => {
	const path = ".omp/lint/baseline.json";
	const fixture = { ".omp/lint/rules/r.yml": "id: r\n", ".omp/lint/rules/s.yml": "id: s\n", ".omp/lint/adopted.json": json(["r", "s"]), [path]: json({ "src/old.ts": { r: 2 }, "src/other.ts": { s: 1 } }) };

	test("an entry moved to a renamed file is not a finding", async () => {
		const repo = makeRepo(fixture);
		repo.write(path, json({ "src/new.ts": { r: 2 }, "src/other.ts": { s: 1 } }));
		expect(await check(repo, [path])).toEqual([]);
	});

	test("a count split over two files with the same total is not a finding", async () => {
		const repo = makeRepo(fixture);
		repo.write(path, json({ "src/a.ts": { r: 1 }, "src/b.ts": { r: 1 }, "src/other.ts": { s: 1 } }));
		expect(await check(repo, [path])).toEqual([]);
	});

	test("a move that also raises the total is a weakened gate", async () => {
		const repo = makeRepo(fixture);
		repo.write(path, json({ "src/new.ts": { r: 3 }, "src/other.ts": { s: 1 } }));
		const found = await check(repo, [path]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("from 2 to 3");
		expect(found[0].text).toContain("r");
	});

	test("a lower total with entries in new files is not a finding", async () => {
		const repo = makeRepo(fixture);
		repo.write(path, json({ "src/a.ts": { r: 1 }, "src/other.ts": { s: 1 } }));
		expect(await check(repo, [path])).toEqual([]);
	});

	test("each rule is judged on its own total", async () => {
		const repo = makeRepo(fixture);
		repo.write(path, json({ "src/new.ts": { r: 2 }, "src/other.ts": { s: 2 } }));
		const found = await check(repo, [path]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("from 1 to 2");
	});

	test("a new entry for a rule adopted at the base whose total was zero is a weakened gate", async () => {
		const repo = makeRepo({ ...fixture, ".omp/lint/baseline.json": json({ "src/other.ts": { s: 1 } }) });
		repo.write(path, json({ "src/other.ts": { s: 1 }, "src/new.ts": { r: 1 } }));
		const found = await check(repo, [path]);
		expect(summary(found)).toEqual(["weakened-gate -"]);
		expect(found[0].text).toContain("entry added");
	});

	test("lint-baseline.json is compared the same way", async () => {
		const lintPath = "harness/lint-baseline.json";
		const repo = makeRepo({ [lintPath]: json({ "src/old.ts": { "no-any": 3 } }) });
		repo.write(lintPath, json({ "src/new.ts": { "no-any": 3 } }));
		expect(await check(repo, [lintPath])).toEqual([]);
		repo.write(lintPath, json({ "src/new.ts": { "no-any": 4 } }));
		expect(summary(await check(repo, [lintPath]))).toEqual(["weakened-gate -"]);
	});

	test("the baseline that rules.ts --update writes after a rename of a baselined file is not a finding", async () => {
		const rules = join(import.meta.dir, "..", "gate", "rules.ts");
		const repo = makeRepo({ "src/old.ts": 'legacyFetch("u");\n' });
		execFileSync("bun", [rules, repo.dir, "--init"], { cwd: repo.dir });
		repo.write(".omp/lint/rules/no-legacy-fetch.yml", "id: no-legacy-fetch\nlanguage: TypeScript\nseverity: error\nmessage: legacyFetch is banned.\nrule:\n  pattern: legacyFetch($$$ARGS)\nmetadata:\n  kind: banned-api\n  origin: test fixture\n");
		repo.write(".omp/lint/tests/no-legacy-fetch-test.yml", 'id: no-legacy-fetch\nvalid:\n  - httpClient.request("u");\ninvalid:\n  - legacyFetch("u");\n');
		execFileSync("bun", [rules, repo.dir, "--adopt", "no-legacy-fetch"], { cwd: repo.dir });
		git(repo.dir, "add", "-A");
		git(repo.dir, "commit", "-q", "-m", "adopted");
		const base = git(repo.dir, "rev-parse", "HEAD");
		expect(JSON.parse(readFileSync(join(repo.dir, path), "utf8"))).toEqual({ "src/old.ts": { "no-legacy-fetch": 1 } });
		git(repo.dir, "mv", "src/old.ts", "src/new.ts");
		execFileSync("bun", [rules, repo.dir, "--update"], { cwd: repo.dir });
		expect(JSON.parse(readFileSync(join(repo.dir, path), "utf8"))).toEqual({ "src/new.ts": { "no-legacy-fetch": 1 } });
		expect(await escapeFindings({ repo: repo.dir, base, files: [path, "src/old.ts", "src/new.ts"] })).toEqual([]);
	});
});

describe("a caller that gives up", () => {
	const savedPath = process.env.PATH ?? "";
	const savedTmp = process.env.TMPDIR;
	let logOf = "";

	function withFakeGit(): string {
		const bin = mkdtempSync(join(tmpdir(), "escape-bin-"));
		tempDirs.push(bin);
		logOf = join(bin, "pids");
		writeFileSync(join(bin, "git"), `#!/bin/sh\necho $$ >> '${logOf}'\nexec sleep 30\n`);
		chmodSync(join(bin, "git"), 0o755);
		return bin;
	}

	function alive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	afterAll(() => {
		process.env.PATH = savedPath;
		if (savedTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmp;
		delete process.env.DONE_GATE_ESCAPE_GIT_TIMEOUT_MS;
		delete process.env.DONE_GATE_ESCAPE_AST_GREP_TIMEOUT_MS;
	});

	test("an already aborted signal rejects before any child starts", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		const bin = withFakeGit();
		const controller = new AbortController();
		controller.abort(new Error("caller gave up"));
		process.env.PATH = `${bin}:${savedPath}`;
		try {
			const error = await escapeScan({ repo: repo.dir, base: repo.base, files: ["a.ts"], signal: controller.signal }).catch(reason => reason);
			expect(error).toBe(controller.signal.reason);
		} finally {
			process.env.PATH = savedPath;
		}
		expect(readdirSync(bin)).toEqual(["git"]);
	});

	test("aborting while git runs kills the child and rejects with the reason", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		const bin = withFakeGit();
		const controller = new AbortController();
		const { promise: childStarted, resolve: markStarted } = Promise.withResolvers<void>();
		const watcher = watch(bin, () => {
			if (!existsSync(logOf) || !readFileSync(logOf, "utf8").endsWith("\n")) return;
			watcher.close();
			markStarted();
		});
		childStarted.then(() => controller.abort(new Error("caller gave up")));
		process.env.PATH = `${bin}:${savedPath}`;
		try {
			const error = await escapeScan({ repo: repo.dir, base: repo.base, files: ["a.ts"], signal: controller.signal }).catch(reason => reason);
			expect(error).toBe(controller.signal.reason);
		} finally {
			process.env.PATH = savedPath;
		}
		const pids = readFileSync(logOf, "utf8").trim().split("\n").map(Number);
		expect(pids.length).toBeGreaterThan(0);
		for (const pid of pids) expect(alive(pid)).toBe(false);
	}, 20_000);

	test("a git child that outlives its own timeout is killed and the call rejects", async () => {
		const repo = makeRepo({ "a.ts": src("export const a = 1;") });
		repo.write("a.ts", src("export const a = 1;", "// excuse"));
		const bin = withFakeGit();
		process.env.PATH = `${bin}:${savedPath}`;
		process.env.DONE_GATE_ESCAPE_GIT_TIMEOUT_MS = "1500";
		const started = performance.now();
		try {
			const error = await escapeScan({ repo: repo.dir, base: repo.base, files: ["a.ts"] }).catch(reason => reason);
			expect(String(error)).toContain("did not finish");
		} finally {
			process.env.PATH = savedPath;
			delete process.env.DONE_GATE_ESCAPE_GIT_TIMEOUT_MS;
		}
		expect(performance.now() - started).toBeLessThan(5000);
		for (const pid of readFileSync(logOf, "utf8").trim().split("\n").map(Number)) expect(alive(pid)).toBe(false);
	}, 20_000);

	test("an ast-grep child that prints past the output cap is killed and the call rejects with the cap, not a result", async () => {
		const repo = makeRepo();
		repo.write("a.ts", src(...Array.from({ length: 40 }, (_, index) => `const v${index} = "literal number ${index}"; // excuse ${index}`)));
		process.env.DONE_GATE_ESCAPE_MAX_OUTPUT_BYTES = "2000";
		try {
			const error = await escapeScan({ repo: repo.dir, base: repo.base, files: ["a.ts"] }).catch(reason => reason);
			expect(String(error)).toContain("printed more than 2000 bytes");
		} finally {
			delete process.env.DONE_GATE_ESCAPE_MAX_OUTPUT_BYTES;
		}
	}, 30_000);

	test("an ast-grep child that outlives its own timeout is killed and leaves no temporary files", async () => {
		const repo = makeRepo();
		const body = "export const a = 1; export const b = 2; export const c = 3;\n".repeat(160_000);
		repo.write("big.ts", `${body}// excuse\n`);
		const scratch = mkdtempSync(join(tmpdir(), "escape-abort-"));
		tempDirs.push(scratch);
		process.env.TMPDIR = scratch;
		process.env.DONE_GATE_ESCAPE_AST_GREP_TIMEOUT_MS = "100";
		try {
			const error = await escapeScan({ repo: repo.dir, base: repo.base, files: ["big.ts"] }).catch(reason => reason);
			expect(String(error)).toContain("did not finish");
		} finally {
			if (savedTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = savedTmp;
			delete process.env.DONE_GATE_ESCAPE_AST_GREP_TIMEOUT_MS;
		}
		expect(Bun.spawnSync(["pgrep", "-f", `${scratch}/escape-scan-`]).stdout.toString().trim()).toBe("");
		expect(Bun.spawnSync(["pgrep", "-f", `${repo.dir}/big.ts`]).stdout.toString().trim()).toBe("");
		expect(readdirSync(scratch)).toEqual([]);
	}, 30_000);
});

describe("formatFindings", () => {
	const item = (cls: string, line: number, text: string): Finding => ({ stage: "escape", class: cls, message: `guidance for ${cls}`, file: "a.ts", line, text });

	test("each class's guidance appears once, followed by file:line rows", () => {
		const out = formatFindings([item("comment", 2, "// one"), item("suppression", 5, "// two"), item("comment", 9, "// three")]);
		expect(out.split("guidance for comment")).toHaveLength(2);
		expect(out.split("guidance for suppression")).toHaveLength(2);
		expect(out).toContain("a.ts:2  // one");
		expect(out).toContain("a.ts:9  // three");
		expect(out.indexOf("a.ts:9  // three")).toBeLessThan(out.indexOf("guidance for suppression"));
	});

	test("a class is capped at 20 rows and says how many more there are", () => {
		const out = formatFindings(Array.from({ length: 27 }, (_, index) => item("comment", index + 1, "// x")));
		expect(out.split("\n").filter(line => line.startsWith("a.ts:"))).toHaveLength(20);
		expect(out).toContain("... and 7 more");
	});

	test("a finding without a line prints the file and its text", () => {
		const out = formatFindings([{ stage: "escape", class: "weakened-gate", message: "guidance", file: ".omp/gate.json", text: 'check "lint" was removed' }]);
		expect(out).toContain('.omp/gate.json  check "lint" was removed');
	});

	test("a class in guided gets a label instead of its guidance; other classes keep theirs", () => {
		const out = formatFindings([item("comment", 2, "// one"), item("suppression", 5, "// two")], { guided: new Set(["comment"]) });
		expect(out).not.toContain("guidance for comment");
		expect(out).toContain("[comment]");
		expect(out).toContain("a.ts:2  // one");
		expect(out).toContain("guidance for suppression");
	});

	test("no findings print nothing", () => {
		expect(formatFindings([])).toBe("");
	});
});

describe("DONE_GATE_NO_COMMENTS opt-in toggle", () => {
	test("plain comments are allowed by default while suppressions, skipped tests, and weakened gates remain refused; DONE_GATE_NO_COMMENTS=1 enables comment refusal", async () => {
		const repo = makeRepo({
			".omp/gate.json": json({ checks: [{ name: "unit", command: "bun test", paths: ["src/**"] }] }),
		});
		repo.write("src/app.ts", src("// plain explanation", "// @ts-ignore hide error", "export const a = 1;"));
		repo.write("src/app.test.ts", src('test.skip("later", () => {});'));
		repo.write(".omp/gate.json", json({ checks: [] }));

		const prev = process.env.DONE_GATE_NO_COMMENTS;
		delete process.env.DONE_GATE_NO_COMMENTS;
		try {
			const defaultOff = await escapeFindings({ repo: repo.dir, base: repo.base, files: ["src/app.ts", "src/app.test.ts", ".omp/gate.json"] });
			expect(defaultOff.map(f => f.class)).toEqual(["weakened-gate", "skipped-test", "suppression"]);

			process.env.DONE_GATE_NO_COMMENTS = "1";
			const optIn = await escapeFindings({ repo: repo.dir, base: repo.base, files: ["src/app.ts", "src/app.test.ts", ".omp/gate.json"] });
			expect(optIn.map(f => f.class)).toEqual(["weakened-gate", "skipped-test", "comment", "suppression"]);
		} finally {
			if (prev === undefined) delete process.env.DONE_GATE_NO_COMMENTS;
			else process.env.DONE_GATE_NO_COMMENTS = prev;
		}
	});
});

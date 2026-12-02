import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { escapeFindings } from "../gate/escape.ts";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "escape-test", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "escape-test", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const NUM_RUNS = 20;
const TEST_TIMEOUT_MS = 180_000;

const COMMENT_FREE_STATEMENTS: readonly (readonly string[])[] = [
	["export const answer = 42;"],
	['const home = "http://example.com/a";'],
	['const open = "/* not a comment */";'],
	["const hash = '# not a comment';"],
	['const word = "eslint-disable-next-line";'],
	["const ignore = '@ts-ignore';"],
	['const skip = "describe.skip(";'],
	['const nolint = "NOLINT";'],
	["const coverage = 'istanbul ignore next';"],
	["const pattern = /\\/\\/ not a comment/;"],
	["const template = `// ${1 + 1} /* x */`;"],
	['const mixed = { a: 1, b: "xit(" };'],
	["export function add(a: number, b: number) {", "\treturn a + b;", "}"],
	["function hidden() {", '\tconst inner = "// nested";', "\treturn inner;", "}"],
	["if (answer > 1) {", '\tconsole.log("# done");', "}"],
];

const sourceLines = fc.array(fc.constantFrom(...COMMENT_FREE_STATEMENTS), { minLength: 1, maxLength: 10 }).map(statements => statements.flat());

let dir = "";

function git(...args: string[]): string {
	return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
}

function writeSource(file: string, lines: readonly string[]): void {
	writeFileSync(join(dir, file), `${lines.join("\n")}\n`);
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "escape-properties-"));
	git("init", "-q");
	writeFileSync(join(dir, "README.md"), "fixture\n");
	git("add", "-A");
	git("commit", "-q", "-m", "base");
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("escapeFindings properties", () => {
	test(
		"a new source made only of comment-free statements has no findings, even with strings full of comment and directive words",
		async () => {
			const base = git("rev-parse", "HEAD");
			await fc.assert(
				fc.asyncProperty(sourceLines, async lines => {
					writeSource("fresh.ts", lines);
					expect(await escapeFindings({ repo: dir, base, files: ["fresh.ts"] })).toEqual([]);
				}),
				{ numRuns: NUM_RUNS },
			);
		},
		TEST_TIMEOUT_MS,
	);
});

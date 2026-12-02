import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostImportProblems } from "../checks/hosts.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(hookSource: (repo: string) => string) {
	const root = mkdtempSync(join(tmpdir(), "host-imports-"));
	dirs.push(root);
	const repo = join(root, "repo");
	const hooks = join(root, "hooks/lib");
	mkdirSync(join(repo, "agent/harness/gate"), { recursive: true });
	mkdirSync(hooks, { recursive: true });
	writeFileSync(join(repo, "agent/harness/gate/ask.ts"), "export function askFindings() {}\nexport type Finding = string;\n");
	writeFileSync(join(hooks, "stop.ts"), hookSource(repo));
	return hostImportProblems({ tree: repo, importRoot: repo, hostDirs: [join(root, "hooks"), join(root, "absent")] });
}

test("a host hook importing a removed harness file is reported with its line (incident 11.26: guard/search.ts)", () => {
	const problems = fixture(repo => `import { askFindings } from "${repo}/agent/harness/gate/ask.ts";\nimport { broadSearchProblem } from "${repo}/agent/harness/guard/search.ts";\n`);
	expect(problems).toHaveLength(1);
	expect(problems[0]).toMatch(/hooks\/lib\/stop\.ts:2 imports agent\/harness\/guard\/search\.ts/);
});

test("a relative type import into the repo counts, as Claude's harness.ts writes them", () => {
	const problems = fixture(() => `import type * as citations from "../../repo/agent/harness/gate/citations.ts";\n`);
	expect(problems).toEqual([expect.stringContaining("imports agent/harness/gate/citations.ts")]);
});

test("a named value import the file stopped exporting is reported; type imports and aliases are not", () => {
	const problems = fixture(
		repo =>
			`import { askFindings as find, askRefusal, type Finding } from "${repo}/agent/harness/gate/ask.ts";\nimport type { Gone } from "${repo}/agent/harness/gate/ask.ts";\n`,
	);
	expect(problems).toEqual([expect.stringContaining("imports askRefusal from agent/harness/gate/ask.ts")]);
});

test("imports outside the repo and of present files pass", () => {
	expect(fixture(repo => `import { join } from "node:path";\nimport { x } from "./io.ts";\nimport { askFindings } from "${repo}/agent/harness/gate/ask.ts";\n`)).toEqual([]);
});

test("a type imported without the type keyword is found among the file's exports", () => {
	expect(fixture(repo => `import { askFindings, Finding } from "${repo}/agent/harness/gate/ask.ts";\n`)).toEqual([]);
});

test("a checkout or staged snapshot is checked against hooks that name the main folder", () => {
	const root = mkdtempSync(join(tmpdir(), "host-imports-"));
	dirs.push(root);
	const main = join(root, "Code/harness-foundation");
	const checkout = join(root, "checkouts/main-1");
	mkdirSync(join(main, "agent/harness/gate"), { recursive: true });
	mkdirSync(join(checkout, "agent/harness/gate"), { recursive: true });
	mkdirSync(join(root, "hooks"));
	writeFileSync(join(main, "agent/harness/gate/ask.ts"), "export function askFindings() {}\n");
	writeFileSync(join(root, "hooks/stop.ts"), `import { askFindings } from "${main}/agent/harness/gate/ask.ts";\n`);
	expect(hostImportProblems({ tree: checkout, importRoot: main, hostDirs: [join(root, "hooks")] })).toEqual([
		expect.stringContaining("imports agent/harness/gate/ask.ts, which this tree does not have"),
	]);
});

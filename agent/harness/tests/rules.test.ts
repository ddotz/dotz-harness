import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adoptRule, rulesFindings, rulesScan, runBounded } from "../gate/rules.ts";

const CLI = join(import.meta.dir, "..", "gate", "rules.ts");
const TEMPLATES = join(import.meta.dir, "..", "gate", "templates");
const made: string[] = [];

afterAll(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "rules-kit-"));
	made.push(dir);
	return dir;
}

function put(repo: string, relative: string, content: string): void {
	const file = join(repo, relative);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

async function cli(repo: string, ...flags: string[]): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(["bun", CLI, repo, ...flags], { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out: out + err };
}

async function initialisedRepo(): Promise<string> {
	const repo = tempRepo();
	expect((await cli(repo, "--init")).code).toBe(0);
	return repo;
}

async function exampleRepo(adopted = true): Promise<string> {
	const repo = await initialisedRepo();
	const ids: string[] = [];
	for (const [rule, test] of [
		["banned-api.yml", "banned-api-test.yml"],
		["boundary.yml", "boundary-test.yml"],
	]) {
		const ruleText = readFileSync(join(TEMPLATES, rule), "utf8").replace(/^(\s*origin:).*$/m, '$1 "commit 0000000 (test fixture)"');
		const id = /^id: (.+)$/m.exec(ruleText)?.[1];
		expect(id).toBeDefined();
		put(repo, `.omp/lint/rules/${id}.yml`, ruleText);
		put(repo, `.omp/lint/tests/${id}-test.yml`, readFileSync(join(TEMPLATES, test), "utf8"));
		ids.push(id ?? "");
	}
	if (adopted) put(repo, ".omp/lint/adopted.json", JSON.stringify(ids.sort()));
	return repo;
}

function readAdopted(repo: string): unknown {
	return JSON.parse(readFileSync(join(repo, ".omp/lint/adopted.json"), "utf8"));
}

function setBaseline(repo: string, baseline: Record<string, Record<string, number>>): void {
	put(repo, ".omp/lint/baseline.json", JSON.stringify(baseline));
}

function readBaseline(repo: string): unknown {
	return JSON.parse(readFileSync(join(repo, ".omp/lint/baseline.json"), "utf8"));
}

function git(repo: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
	expect(result.exitCode).toBe(0);
}

async function gitExampleRepo(): Promise<string> {
	const repo = await exampleRepo();
	git(repo, "init", "-q");
	put(repo, "README.md", "readme\n");
	return repo;
}

const DB_IMPORT = 'import { query } from "../db/client";\n';

describe("opt-in and --init", () => {
	test("a repo without .omp/lint is never blocked by the rule kit", async () => {
		expect(await rulesFindings({ repo: tempRepo() })).toEqual([]);
	});

	test("--init creates an empty kit with zero findings, no rule files, and points at the templates directory", async () => {
		const repo = tempRepo();
		const init = await cli(repo, "--init");
		expect(init.code).toBe(0);
		expect(init.out).toContain(TEMPLATES);
		expect(readdirSync(join(repo, ".omp/lint/rules"))).toEqual([".gitkeep"]);
		expect(readdirSync(join(repo, ".omp/lint/tests"))).toEqual([".gitkeep"]);
		expect(readBaseline(repo)).toEqual({});
		expect(readAdopted(repo)).toEqual([]);
		expect(existsSync(join(repo, ".omp/lint/sgconfig.yml"))).toBe(true);
		expect(await rulesFindings({ repo })).toEqual([]);
		expect((await cli(repo)).code).toBe(0);
	});

	test("the shipped templates, with a real origin, pass ast-grep test and scan clean once adopted", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/ok.ts", 'import { listUsers } from "../services/users";\nhttpClient.request(url);\n');
		expect((await rulesFindings({ repo })).map(f => f.class)).toEqual(["rule-unadopted", "rule-unadopted"]);
		expect((await cli(repo, "--adopt", "example-banned-api")).code).toBe(0);
		expect((await cli(repo, "--adopt", "example-boundary")).code).toBe(0);
		expect(await rulesFindings({ repo })).toEqual([]);
		expect((await cli(repo)).code).toBe(0);
	});

	test("--init refuses to overwrite an existing .omp/lint and leaves its files untouched", async () => {
		const repo = await initialisedRepo();
		put(repo, ".omp/lint/baseline.json", '{"keep":{"me":1}}');
		const second = await cli(repo, "--init");
		expect(second.code).toBe(1);
		expect(readFileSync(join(repo, ".omp/lint/baseline.json"), "utf8")).toBe('{"keep":{"me":1}}');
	});
});

describe("scan", () => {
	test("a boundary violation is a finding carrying the rule's message, file and line", async () => {
		const repo = await exampleRepo();
		put(repo, "src/ui/a.ts", `const x = 1;\n${DB_IMPORT}`);
		const findings = await rulesFindings({ repo });
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ stage: "rules", class: "example-boundary", file: "src/ui/a.ts", line: 2 });
		expect(findings[0].message).toContain("Files under src/ui may not import from src/db");
		expect((await cli(repo)).code).toBe(1);
	});

	test("node_modules and symlinked directories are not scanned even when a rule has no files glob", async () => {
		const repo = await exampleRepo();
		const rule = join(repo, ".omp/lint/rules/example-boundary.yml");
		writeFileSync(rule, readFileSync(rule, "utf8").replace(/^files:\n(  - .*\n)+/m, ""));
		const elsewhere = tempRepo();
		put(elsewhere, "b.ts", DB_IMPORT);
		put(repo, "node_modules/pkg/c.ts", DB_IMPORT);
		Bun.spawnSync(["ln", "-s", elsewhere, join(repo, "linked")]);
		expect(await rulesFindings({ repo })).toEqual([]);
		put(repo, "real.ts", DB_IMPORT);
		expect((await rulesFindings({ repo })).map(f => f.file)).toEqual(["real.ts"]);
	});
});

describe("meta-check of rule files", () => {
	test("a rule with no test file is rule-untested", async () => {
		const repo = await exampleRepo();
		rmSync(join(repo, ".omp/lint/tests/example-boundary-test.yml"));
		const findings = await rulesFindings({ repo });
		expect(findings.map(f => f.class)).toContain("rule-untested");
		expect(findings.find(f => f.class === "rule-untested")?.file).toBe(".omp/lint/rules/example-boundary.yml");
	});

	test("a test without an invalid case is rule-untested, so a rule cannot pass by never proving it fires", async () => {
		const repo = await exampleRepo();
		put(repo, ".omp/lint/tests/example-banned-api-test.yml", 'id: example-banned-api\nvalid:\n  - httpClient.request(url);\n');
		const findings = await rulesFindings({ repo });
		expect(findings.some(f => f.class === "rule-untested" && f.message.includes("`invalid`"))).toBe(true);
	});

	test("a test without a valid case is rule-untested", async () => {
		const repo = await exampleRepo();
		put(repo, ".omp/lint/tests/example-banned-api-test.yml", 'id: example-banned-api\ninvalid:\n  - legacyFetch(url);\n');
		const findings = await rulesFindings({ repo });
		expect(findings.some(f => f.class === "rule-untested" && f.message.includes("`valid`"))).toBe(true);
	});

	test("an empty message, or one that repeats the id, is rule-incomplete", async () => {
		const repo = await exampleRepo();
		const file = join(repo, ".omp/lint/rules/example-banned-api.yml");
		const original = readFileSync(file, "utf8");
		const messageLine = original.split("\n").find(line => line.startsWith("message:")) ?? "";
		writeFileSync(file, original.replace(messageLine, 'message: ""'));
		expect((await rulesFindings({ repo })).some(f => f.class === "rule-incomplete" && f.message.includes("`message`"))).toBe(true);
		writeFileSync(file, original.replace(messageLine, "message: example-banned-api"));
		expect((await rulesFindings({ repo })).some(f => f.class === "rule-incomplete" && f.message.includes("repeats the id"))).toBe(true);
	});

	test("a rule whose metadata.origin is still the template placeholder is rule-incomplete", async () => {
		const repo = await exampleRepo();
		const file = join(repo, ".omp/lint/rules/example-banned-api.yml");
		writeFileSync(file, readFileSync(file, "utf8").replace(/^(\s*origin:).*$/m, '$1 "template: replace with the commit, session or date of the mistake this rule encodes"'));
		const findings = (await rulesFindings({ repo })).filter(f => f.class === "rule-incomplete");
		expect(findings).toHaveLength(1);
		expect(findings[0].message).toContain("replace it with the commit, session or date of the real mistake");
	});

	test("a rule without metadata.origin or with an unknown kind is rule-incomplete", async () => {
		const repo = await exampleRepo();
		const file = join(repo, ".omp/lint/rules/example-banned-api.yml");
		writeFileSync(file, readFileSync(file, "utf8").replace(/^metadata:[\s\S]*$/m, "metadata:\n  kind: whim\n"));
		const messages = (await rulesFindings({ repo })).filter(f => f.class === "rule-incomplete").map(f => f.message);
		expect(messages.some(m => m.includes("metadata.kind"))).toBe(true);
		expect(messages.some(m => m.includes("metadata.origin"))).toBe(true);
	});
});

describe("ast-grep test", () => {
	test("a rule whose invalid case does not match fails as rule-test-failed with the output tail", async () => {
		const repo = await exampleRepo();
		put(repo, ".omp/lint/tests/example-banned-api-test.yml", 'id: example-banned-api\nvalid:\n  - httpClient.request(url);\ninvalid:\n  - somethingElse(url);\n');
		const findings = await rulesFindings({ repo });
		const failed = findings.find(f => f.class === "rule-test-failed");
		expect(failed).toBeDefined();
		expect(failed?.text).toContain("example-banned-api");
	});
});

describe("baseline", () => {
	test("an occurrence recorded in the baseline passes; one more occurrence fails with the file's lines", async () => {
		const repo = await exampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		expect(await rulesFindings({ repo })).toEqual([]);
		put(repo, "src/ui/a.ts", `${DB_IMPORT}import { other } from "../db/other";\n`);
		const findings = await rulesFindings({ repo });
		expect(findings.map(f => [f.class, f.file, f.line])).toEqual([
			["example-boundary", "src/ui/a.ts", 1],
			["example-boundary", "src/ui/a.ts", 2],
		]);
		expect(findings[0].message).toContain("baseline allows 1");
	});

	test("an occurrence in a file with no baseline entry fails even when other files are baselined", async () => {
		const repo = await exampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		put(repo, "src/ui/b.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		const findings = await rulesFindings({ repo });
		expect(findings.map(f => [f.class, f.file])).toEqual([["example-boundary", "src/ui/b.ts"]]);
	});

	test("one fewer occurrence demands --update, which lowers the count and drops zeroed entries", async () => {
		const repo = await exampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		put(repo, "src/ui/b.ts", "export {};\n");
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 2 }, "src/ui/b.ts": { "example-boundary": 1 } });
		const stale = await rulesFindings({ repo });
		expect(stale.map(f => f.class)).toEqual(["baseline-stale", "baseline-stale"]);
		expect(stale[0].message).toContain(`${CLI} ${repo} --update`);
		const updated = await cli(repo, "--update");
		expect(updated.code).toBe(0);
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 1 } });
		expect(await rulesFindings({ repo })).toEqual([]);
	});

	test("--update refuses to raise a count or add an entry and writes nothing", async () => {
		const repo = await exampleRepo();
		put(repo, "src/ui/a.ts", `${DB_IMPORT}${DB_IMPORT}`);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		const refused = await cli(repo, "--update");
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("refuses to raise");
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 1 } });
		put(repo, "src/ui/new.ts", DB_IMPORT);
		expect((await cli(repo, "--update")).code).toBe(1);
		expect(existsSync(join(repo, ".omp/lint/baseline.json"))).toBe(true);
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 1 } });
	});
});

describe("--adopt", () => {
	const TWO_IMPORTS = `${DB_IMPORT}import { other } from "../db/other";\n`;

	test("records a new rule's counts per file, leaves other rules' entries alone, and a third violation then fails", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/a.ts", TWO_IMPORTS);
		put(repo, "src/x.ts", "legacyFetch(url);\n");
		put(repo, ".omp/lint/adopted.json", '["example-banned-api"]');
		setBaseline(repo, { "src/x.ts": { "example-banned-api": 1 } });
		expect((await rulesFindings({ repo })).map(f => f.class)).toEqual(["rule-unadopted", "example-boundary", "example-boundary"]);
		const adopted = await adoptRule({ repo, rule: "example-boundary" });
		expect(adopted.ok).toBe(true);
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 2 }, "src/x.ts": { "example-banned-api": 1 } });
		expect(readAdopted(repo)).toEqual(["example-banned-api", "example-boundary"]);
		expect(await rulesFindings({ repo })).toEqual([]);
		expect((await cli(repo)).code).toBe(0);
		put(repo, "src/ui/a.ts", `${TWO_IMPORTS}import { third } from "../db/third";\n`);
		const findings = await rulesFindings({ repo });
		expect(findings.map(f => [f.class, f.line])).toEqual([
			["example-boundary", 1],
			["example-boundary", 2],
			["example-boundary", 3],
		]);
		expect(findings[0].message).toContain("baseline allows 2");
	});

	test("the CLI form adopts, and only an unadopted rule's findings name --adopt", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/a.ts", TWO_IMPORTS);
		const before = await rulesFindings({ repo });
		expect(before.map(f => f.class)).toEqual(["rule-unadopted", "rule-unadopted", "example-boundary", "example-boundary"]);
		expect(before[0].message).toContain(`${CLI} ${repo} --adopt example-banned-api`);
		expect(before[1].message).toContain(`${CLI} ${repo} --adopt example-boundary`);
		expect(before[2].message).toContain(`${CLI} ${repo} --adopt example-boundary`);
		expect((await cli(repo, "--adopt", "example-boundary")).code).toBe(0);
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 2 } });
		expect(readAdopted(repo)).toEqual(["example-boundary"]);
		put(repo, "src/ui/b.ts", DB_IMPORT);
		const after = (await rulesFindings({ repo })).filter(f => f.class === "example-boundary");
		expect(after[0].message).not.toContain("--adopt");
		expect(after[0].message).toContain("replace the use");
	});

	test("a rule adopted with zero violations cannot absorb a later one: the run fails and --adopt is refused", async () => {
		const repo = await exampleRepo(false);
		expect((await cli(repo, "--adopt", "example-boundary")).code).toBe(0);
		expect((await cli(repo, "--adopt", "example-banned-api")).code).toBe(0);
		expect(readBaseline(repo)).toEqual({});
		expect(readAdopted(repo)).toEqual(["example-banned-api", "example-boundary"]);
		expect((await cli(repo)).code).toBe(0);
		put(repo, "src/ui/a.ts", DB_IMPORT);
		const run = await cli(repo);
		expect(run.code).toBe(1);
		expect(run.out).toContain("example-boundary");
		const baselineBefore = readFileSync(join(repo, ".omp/lint/baseline.json"), "utf8");
		const adoptedBefore = readFileSync(join(repo, ".omp/lint/adopted.json"), "utf8");
		const refused = await cli(repo, "--adopt", "example-boundary");
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("a rule is adopted once");
		expect(readFileSync(join(repo, ".omp/lint/baseline.json"), "utf8")).toBe(baselineBefore);
		expect(readFileSync(join(repo, ".omp/lint/adopted.json"), "utf8")).toBe(adoptedBefore);
	});

	test("adopting the same rule twice is refused the second time and writes nothing", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/a.ts", TWO_IMPORTS);
		expect((await cli(repo, "--adopt", "example-boundary")).code).toBe(0);
		const baselineBefore = readFileSync(join(repo, ".omp/lint/baseline.json"), "utf8");
		const adoptedBefore = readFileSync(join(repo, ".omp/lint/adopted.json"), "utf8");
		put(repo, "src/ui/b.ts", DB_IMPORT);
		const refused = await adoptRule({ repo, rule: "example-boundary" });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("a rule is adopted once");
		expect((await cli(repo, "--adopt", "example-boundary")).code).toBe(1);
		expect(readFileSync(join(repo, ".omp/lint/baseline.json"), "utf8")).toBe(baselineBefore);
		expect(readFileSync(join(repo, ".omp/lint/adopted.json"), "utf8")).toBe(adoptedBefore);
	});

	test("a rule that already has hand-written baseline entries but is not adopted is adopted with the current counts", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/a.ts", TWO_IMPORTS);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 }, "src/gone.ts": { "example-boundary": 5 } });
		expect((await adoptRule({ repo, rule: "example-boundary" })).ok).toBe(true);
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 2 } });
	});

	test("refuses an unknown rule id and writes nothing", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/a.ts", DB_IMPORT);
		const file = join(repo, ".omp/lint/baseline.json");
		const before = readFileSync(file, "utf8");
		const refused = await adoptRule({ repo, rule: "no-such-rule" });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("no rule with id no-such-rule");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(readAdopted(repo)).toEqual([]);
	});

	test("refuses while the meta-check fails, so an unexplained rule cannot be adopted", async () => {
		const repo = await exampleRepo(false);
		put(repo, "src/ui/a.ts", DB_IMPORT);
		rmSync(join(repo, ".omp/lint/tests/example-boundary-test.yml"));
		const refused = await adoptRule({ repo, rule: "example-boundary" });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("rule-untested");
		expect(refused.message).not.toContain("rule-unadopted");
		expect(readBaseline(repo)).toEqual({});
		expect(readAdopted(repo)).toEqual([]);
	});

	test("refuses while adopted.json does not parse", async () => {
		const repo = await exampleRepo(false);
		put(repo, ".omp/lint/adopted.json", "{not json");
		const refused = await adoptRule({ repo, rule: "example-boundary" });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("adopted.json does not parse");
		expect(readFileSync(join(repo, ".omp/lint/adopted.json"), "utf8")).toBe("{not json");
	});
});

describe("adopted.json", () => {
	test("a rule file not listed in adopted.json is rule-unadopted and names the --adopt command", async () => {
		const repo = await exampleRepo(false);
		const findings = await rulesFindings({ repo });
		expect(findings.map(f => [f.class, f.file])).toEqual([
			["rule-unadopted", ".omp/lint/rules/example-banned-api.yml"],
			["rule-unadopted", ".omp/lint/rules/example-boundary.yml"],
		]);
		expect(findings[1].message).toContain(`${CLI} ${repo} --adopt example-boundary`);
		expect((await cli(repo)).code).toBe(1);
	});

	test("a missing adopted.json counts as empty, so every rule is rule-unadopted", async () => {
		const repo = await exampleRepo();
		rmSync(join(repo, ".omp/lint/adopted.json"));
		expect((await rulesFindings({ repo })).map(f => f.class)).toEqual(["rule-unadopted", "rule-unadopted"]);
	});

	test("an id listed in adopted.json without a rule file is a finding: the rule was deleted", async () => {
		const repo = await exampleRepo();
		rmSync(join(repo, ".omp/lint/rules/example-boundary.yml"));
		rmSync(join(repo, ".omp/lint/tests/example-boundary-test.yml"));
		const findings = await rulesFindings({ repo });
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ stage: "rules", class: "rule-incomplete", file: ".omp/lint/adopted.json" });
		expect(findings[0].message).toContain("example-boundary");
		expect(findings[0].message).toContain("accept the removal");
	});

	test("an adopted.json that does not parse or is not an array of ids is rule-incomplete", async () => {
		const repo = await exampleRepo();
		for (const text of ["{not json", '{"a":1}', "[1]"]) {
			put(repo, ".omp/lint/adopted.json", text);
			const findings = (await rulesFindings({ repo })).filter(f => f.file === ".omp/lint/adopted.json");
			expect(findings.map(f => f.class)).toEqual(["rule-incomplete"]);
		}
	});
});

describe("session scope", () => {
	test("a teammate's committed violation and the user's uncommitted one are preexisting when the session changed only README.md", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/mate.ts", DB_IMPORT);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "init");
		put(repo, "src/ui/user.ts", `${DB_IMPORT}${DB_IMPORT}`);
		put(repo, "README.md", "changed\n");
		const scanned = await rulesScan({ repo, files: ["README.md"] });
		expect(scanned.findings).toEqual([]);
		expect(scanned.preexisting).toEqual([
			{ rule: "example-boundary", file: "src/ui/mate.ts", count: 1 },
			{ rule: "example-boundary", file: "src/ui/user.ts", count: 2 },
		]);
		expect(await rulesFindings({ repo, files: ["README.md"] })).toEqual([]);
		expect((await rulesFindings({ repo })).map(f => f.file)).toEqual(["src/ui/mate.ts", "src/ui/user.ts", "src/ui/user.ts"]);
		expect((await rulesScan({ repo })).preexisting).toEqual([]);
	});

	test("the same violation in a file the session changed is a finding that says to replace the use", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/mate.ts", DB_IMPORT);
		put(repo, "src/ui/mine.ts", DB_IMPORT);
		const scanned = await rulesScan({ repo, files: ["src/ui/mine.ts"] });
		expect(scanned.findings.map(f => [f.class, f.file])).toEqual([["example-boundary", "src/ui/mine.ts"]]);
		expect(scanned.findings[0].message).toContain("replace the use");
		expect(scanned.findings[0].message).not.toContain("--adopt");
		expect(scanned.preexisting).toEqual([{ rule: "example-boundary", file: "src/ui/mate.ts", count: 1 }]);
	});

	test("kit soundness findings are findings only when the session touched the kit; otherwise preexisting rows named by class", async () => {
		const repo = await gitExampleRepo();
		rmSync(join(repo, ".omp/lint/tests/example-boundary-test.yml"));
		const untouched = await rulesScan({ repo, files: ["README.md"] });
		expect(untouched.findings).toEqual([]);
		expect(untouched.preexisting).toEqual([{ rule: "rule-untested", file: ".omp/lint/rules/example-boundary.yml", count: 1 }]);
		const touched = await rulesScan({ repo, files: ["README.md", ".omp/lint/rules/example-boundary.yml"] });
		expect(touched.findings.map(f => f.class)).toEqual(["rule-untested"]);
		expect(touched.preexisting).toEqual([]);
		expect((await rulesScan({ repo })).findings.map(f => f.class)).toEqual(["rule-untested"]);
	});

	test("an unparsable sgconfig.yml at HEAD does not block a session that changed only src/a.ts", async () => {
		const repo = await gitExampleRepo();
		put(repo, ".omp/lint/sgconfig.yml", "ruleDirs: [\n");
		put(repo, "src/ui/a.ts", DB_IMPORT);
		const scanned = await rulesScan({ repo, files: ["src/a.ts"] });
		expect(scanned.findings).toEqual([]);
		expect(scanned.preexisting).toEqual([
			{ rule: "rule-scan-failed", file: ".omp/lint", count: 1 },
			{ rule: "rule-test-failed", file: ".omp/lint", count: 1 },
		]);
		expect((await rulesScan({ repo })).findings.map(f => f.class)).toEqual(["rule-test-failed"]);
		expect((await rulesScan({ repo, files: [".omp/lint/sgconfig.yml"] })).findings.map(f => f.class)).toEqual(["rule-test-failed"]);
	});

	test("session-changed files hidden by .gitignore, .ignore, .git/info/exclude or a dot-directory are still judged", async () => {
		const repo = await gitExampleRepo();
		put(repo, ".gitignore", "ignored/\n");
		put(repo, ".ignore", "dotignored/\n");
		put(repo, ".git/info/exclude", "excluded/\n");
		const hidden = ["src/ui/ignored/a.ts", "src/ui/dotignored/b.ts", "src/ui/excluded/c.ts", "src/ui/.hack/d.ts"];
		for (const file of hidden) put(repo, file, DB_IMPORT);
		put(repo, "src/ui/seen.ts", DB_IMPORT);
		expect((await rulesFindings({ repo })).map(f => f.file)).toEqual(["src/ui/seen.ts"]);
		const scanned = await rulesScan({ repo, files: [...hidden, "src/ui/seen.ts", "gone.ts"] });
		expect(scanned.findings.map(f => f.file)).toEqual(["src/ui/.hack/d.ts", "src/ui/dotignored/b.ts", "src/ui/excluded/c.ts", "src/ui/ignored/a.ts", "src/ui/seen.ts"]);
		expect(scanned.findings.map(f => f.line)).toEqual([1, 1, 1, 1, 1]);
		expect(scanned.preexisting).toEqual([]);
	});

	test("a file listed and also found by the repo scan is counted once", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		const scanned = await rulesScan({ repo, files: ["src/ui/a.ts", "./src/ui/a.ts"] });
		expect(scanned.findings).toHaveLength(1);
	});

	test("a listed file with a recorded count and nothing above it is not a finding", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		expect(await rulesScan({ repo, files: ["src/ui/a.ts"] })).toEqual({ findings: [], preexisting: [] });
	});
});

describe("ratchet over per-rule totals", () => {
	test("a pure rename of a baselined file: baseline-stale, then --update succeeds, then ok", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "init");
		git(repo, "mv", "src/ui/a.ts", "src/ui/b.ts");
		const stale = await rulesFindings({ repo, files: ["src/ui/a.ts", "src/ui/b.ts"] });
		expect(stale.map(f => [f.class, f.file])).toEqual([
			["baseline-stale", "src/ui/a.ts"],
			["baseline-stale", "src/ui/b.ts"],
		]);
		expect(stale[0].message).toContain(`${CLI} ${repo} --update`);
		expect((await rulesFindings({ repo })).map(f => f.class)).toEqual(["baseline-stale", "baseline-stale"]);
		expect((await cli(repo, "--update")).code).toBe(0);
		expect(readBaseline(repo)).toEqual({ "src/ui/b.ts": { "example-boundary": 1 } });
		expect(await rulesFindings({ repo, files: ["src/ui/a.ts", "src/ui/b.ts"] })).toEqual([]);
		expect(await rulesFindings({ repo })).toEqual([]);
	});

	test("moving one occurrence from a.ts to b.ts is stale, not a violation, and ok after --update", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", `${DB_IMPORT}${DB_IMPORT}`);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 2 } });
		put(repo, "src/ui/a.ts", DB_IMPORT);
		put(repo, "src/ui/b.ts", DB_IMPORT);
		const findings = await rulesFindings({ repo });
		expect(findings.map(f => [f.class, f.file])).toEqual([
			["baseline-stale", "src/ui/a.ts"],
			["baseline-stale", "src/ui/b.ts"],
		]);
		expect((await cli(repo, "--update")).code).toBe(0);
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 1 }, "src/ui/b.ts": { "example-boundary": 1 } });
		expect(await rulesFindings({ repo })).toEqual([]);
	});

	test("one occurrence added anywhere is a finding in the file whose count rose, and --update is refused", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", DB_IMPORT);
		put(repo, "src/ui/b.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 }, "src/ui/b.ts": { "example-boundary": 1 } });
		put(repo, "src/ui/b.ts", `${DB_IMPORT}${DB_IMPORT}`);
		expect((await rulesFindings({ repo })).map(f => [f.class, f.file, f.line])).toEqual([
			["example-boundary", "src/ui/b.ts", 1],
			["example-boundary", "src/ui/b.ts", 2],
		]);
		const refused = await cli(repo, "--update");
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("refuses to raise");
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 1 }, "src/ui/b.ts": { "example-boundary": 1 } });
	});

	test("a rise offset by a fall elsewhere keeps the total and is only stale", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", "export {};\n");
		put(repo, "src/ui/b.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		expect((await rulesFindings({ repo })).map(f => f.class)).toEqual(["baseline-stale", "baseline-stale"]);
	});

	test("a stale baseline in files the session did not touch is not the session's to fix", async () => {
		const repo = await gitExampleRepo();
		put(repo, "src/ui/a.ts", "export {};\n");
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		expect(await rulesScan({ repo, files: ["README.md"] })).toEqual({ findings: [], preexisting: [] });
		expect((await rulesScan({ repo, files: ["src/ui/a.ts"] })).findings.map(f => f.class)).toEqual(["baseline-stale"]);
	});

	test("--update refuses to add entries of a never-adopted rule even when its total does not rise", async () => {
		const repo = await exampleRepo(false);
		put(repo, ".omp/lint/adopted.json", '["example-banned-api"]');
		put(repo, "src/ui/b.ts", DB_IMPORT);
		setBaseline(repo, { "src/ui/a.ts": { "example-boundary": 1 } });
		const refused = await cli(repo, "--update");
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("example-boundary");
		expect(readBaseline(repo)).toEqual({ "src/ui/a.ts": { "example-boundary": 1 } });
	});
});

describe("abort and timeout", () => {
	test("aborting the signal kills the child and rejects; a pre-aborted signal never spawns", async () => {
		const controller = new AbortController();
		const marker = `30.${process.pid}${Date.now() % 1000}`;
		const running = runBounded(["sleep", marker], tempRepo(), { signal: controller.signal });
		await Bun.sleep(100);
		expect(Bun.spawnSync(["pgrep", "-f", `sleep ${marker}`]).stdout.toString().trim()).not.toBe("");
		controller.abort(new Error("gave up"));
		await expect(running).rejects.toThrow("gave up");
		await Bun.sleep(100);
		expect(Bun.spawnSync(["pgrep", "-f", `sleep ${marker}`]).stdout.toString().trim()).toBe("");
		const repo = await gitExampleRepo();
		await expect(rulesScan({ repo, signal: AbortSignal.abort(new Error("already")) })).rejects.toThrow("already");
	});

	test("a child that outlives its timeout is killed and reported as timed out", async () => {
		const started = Date.now();
		const result = await runBounded(["sleep", "30"], tempRepo(), { timeoutMs: 200 });
		expect(result.timedOut).toBe(true);
		expect(Date.now() - started).toBeLessThan(5000);
	});
});

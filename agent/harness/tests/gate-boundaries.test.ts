import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { acceptDraft, listDrafts, planDrafts, rejectDraft, runBoundaries } from "../gate/boundaries.ts";
import type { BoundaryDraft, DraftPlan } from "../gate/boundaries.ts";
import { rulesFindings, runBounded } from "../gate/rules.ts";
import { AST_GREP } from "../gate/types.ts";
import { isRecord } from "../gate/util.ts";
import { fixture, git, lintKit, put, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture } from "./done-gate-fixture";

useGateFixtures();
setDefaultTimeout(60_000);

const CLI = join(import.meta.dir, "..", "gate", "boundaries.ts");
const DATE = "2026-11-17";
const UI_NOT_DB = "boundary-src-ui-not-src-db";
const DB_NOT_SERVICES = "boundary-src-db-not-src-services";
const VIOLATION = 'import { value0 } from "../db/f0";\nexport const value1 = 1;\n';

function group(dir: string, imports: string[] = [], options: { count?: number; ext?: string } = {}): Record<string, string> {
	const { count = 5, ext = ".ts" } = options;
	const files: Record<string, string> = {};
	for (let i = 0; i < count; i++) {
		const own = i === 0 ? imports.map(target => `import { value0 } from "${posix.relative(dir, target)}/f0";\n`).join("") : "";
		files[`${dir}/f${i}${ext}`] = `${own}export const value${i} = ${i};\n`;
	}
	return files;
}

const LAYERED = { ...group("src/ui", ["src/services"]), ...group("src/services", ["src/db"]), ...group("src/db") };
const MIXED = { ...group("src/pages", ["src/state"], { ext: ".tsx" }), ...group("src/state", ["src/store"]), ...group("src/store", [], { ext: ".js" }) };

function ranked(): Record<string, string> {
	const files: Record<string, string> = { ...group("z") };
	for (let j = 1; j <= 5; j++) Object.assign(files, group(`y${j}`));
	for (let i = 1; i <= 6; i++) Object.assign(files, group(`x${i}`, Array.from({ length: 6 - i }, (_, k) => `y${i + k}`)));
	return files;
}

const plan = (fx: Fixture): Promise<DraftPlan> => planDrafts({ repo: fx.root, date: DATE });
const ids = (found: DraftPlan): string[] => found.drafts.map(entry => entry.id);
const writeDrafts = (fx: Fixture, date = DATE) => runBoundaries({ repo: fx.root, action: { kind: "draft", dryRun: false }, date });

function draftOf(found: DraftPlan, id: string): BoundaryDraft {
	const entry = found.drafts.find(candidate => candidate.id === id);
	if (entry === undefined) throw new Error(`no draft ${id} among ${ids(found).join(", ")}`);
	return entry;
}

function yamlOf(text: string): Record<string, unknown> {
	const value: unknown = Bun.YAML.parse(text);
	if (!isRecord(value)) throw new Error("not a YAML mapping");
	return value;
}

async function committedDrafts(fx: Fixture): Promise<string[]> {
	await lintKit(fx.root);
	expect((await writeDrafts(fx)).ok).toBe(true);
	git(fx.root, "add", "-A");
	git(fx.root, "commit", "-qm", "drafts");
	return listDrafts({ repo: fx.root });
}

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(["bun", CLI, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out: out + err };
}

async function astGrepTest(fx: Fixture): Promise<{ code: number; out: string }> {
	const kit = join(fx.base, "alone");
	mkdirSync(join(kit, "rules"), { recursive: true });
	mkdirSync(join(kit, "tests"), { recursive: true });
	writeFileSync(join(kit, "sgconfig.yml"), "ruleDirs:\n  - rules\ntestConfigs:\n  - testDir: tests\n");
	for (const id of listDrafts({ repo: fx.root })) {
		copyFileSync(join(fx.root, ".omp/lint/drafts", `${id}.yml`), join(kit, "rules", `${id}.yml`));
		copyFileSync(join(fx.root, ".omp/lint/drafts", `${id}-test.yml`), join(kit, "tests", `${id}-test.yml`));
	}
	const result = await runBounded([AST_GREP, "test", "-c", join(kit, "sgconfig.yml"), "--skip-snapshot-tests", "--color", "never"], kit);
	return { code: result.code, out: result.out + result.err };
}

describe("drafting from the import graph", () => {
	test("a layered layout (ui -> services -> db) drafts ui-not-db and db-not-services, each rule naming both directories and its origin", async () => {
		const fx = fixture(undefined, LAYERED);
		const found = await plan(fx);
		expect(ids(found)).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
		const ui = draftOf(found, UI_NOT_DB);
		expect([ui.from, ui.to, ui.importedBy]).toEqual(["src/ui", "src/db", ["src/services"]]);
		expect(yamlOf(ui.rule)).toMatchObject({ id: UI_NOT_DB, language: "TypeScript", severity: "error", files: ["src/ui/**"], metadata: { kind: "boundary", origin: `drafted ${DATE} from the import graph` } });
		expect(ui.message).toContain("src/ui");
		expect(ui.message).toContain("src/db");
		expect(ui.message).toContain("Drafted from the import graph");
		expect(ui.message).toContain("Go through src/services");
		const cases = yamlOf(ui.test);
		expect(cases.valid).toEqual(['import { value } from "../services/f0";', 'import { value } from "./local";', 'import { value } from "../db-other/f0";']);
		expect(cases.invalid).toContain('import { value } from "../db/f0";');
		expect(yamlOf(draftOf(found, DB_NOT_SERVICES).rule).files).toEqual(["src/db/**"]);
	});

	test("no draft for a pair A already imports: one ui file importing db removes ui-not-db and leaves db-not-services", async () => {
		const fx = fixture(undefined, { ...LAYERED, "src/ui/direct.ts": 'import { value1 } from "../db/f1";\nexport const direct = value1;\n' });
		expect(ids(await plan(fx))).toEqual([DB_NOT_SERVICES]);
	});

	test("no draft when a directory has fewer than 5 files: db with 4 qualifies for nothing, with 5 it does", async () => {
		const small = fixture(undefined, { ...group("src/ui", ["src/services"]), ...group("src/services", ["src/db"]), ...group("src/db", [], { count: 4 }) });
		expect(ids(await plan(small))).toEqual([]);
		expect(ids(await plan(fixture(undefined, LAYERED)))).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
	});

	test("a directory that imports nothing gets a draft whose only sibling-free valid cases are a local import and a near miss", async () => {
		const fx = fixture(undefined, { ...group("a"), ...group("b"), ...group("c", ["b"]) });
		const found = await plan(fx);
		expect(ids(found)).toEqual(["boundary-a-not-b"]);
		expect(yamlOf(draftOf(found, "boundary-a-not-b").test).valid).toEqual(['import { value } from "./local";', 'import { value } from "../b-other/f0";']);
	});

	test("the cap is 20, ranked by how many other directories import the target, ties by id", async () => {
		const fx = fixture(undefined, ranked());
		const found = await plan(fx);
		expect(found.drafts).toHaveLength(20);
		expect(found.drafts.map(entry => entry.to)).toEqual([...Array(6).fill("y5"), ...Array(7).fill("y4"), ...Array(7).fill("y3")]);
		expect(found.drafts.map(entry => entry.importedBy.length)).toEqual([...Array(6).fill(5), ...Array(7).fill(4), ...Array(7).fill(3)]);
		expect(found.drafts.slice(0, 6).map(entry => entry.from)).toEqual(["x6", "y1", "y2", "y3", "y4", "z"]);
		expect(ids(found)).not.toContain("boundary-z-not-y3");
	});

	test("a rejected id is never drafted again and its slot goes to the next candidate; a draft already written is left as the user has it", async () => {
		const fx = fixture(undefined, ranked());
		await lintKit(fx.root);
		expect((await writeDrafts(fx)).ok).toBe(true);
		expect(listDrafts({ repo: fx.root })).toHaveLength(20);
		const first = "boundary-x6-not-y5";
		const draftFile = join(fx.root, ".omp/lint/drafts", `${first}.yml`);
		writeFileSync(draftFile, `${readFileSync(draftFile, "utf8")}# edited by the user\n`);
		const edited = readFileSync(draftFile, "utf8");
		const second = "boundary-y1-not-y5";
		expect(rejectDraft({ repo: fx.root, id: second }).ok).toBe(true);
		expect(JSON.parse(readFileSync(join(fx.root, ".omp/lint/drafts/rejected.json"), "utf8"))).toEqual([second]);
		const next = await plan(fx);
		expect(ids(next)).toEqual(["boundary-z-not-y3"]);
		expect((await writeDrafts(fx, "2030-01-01")).ok).toBe(true);
		expect(listDrafts({ repo: fx.root })).toHaveLength(20);
		expect(listDrafts({ repo: fx.root })).not.toContain(second);
		expect(readFileSync(draftFile, "utf8")).toBe(edited);
		expect(readFileSync(join(fx.root, ".omp/lint/drafts/boundary-z-not-y3.yml"), "utf8")).toContain("drafted 2030-01-01");
	});

	test("a pair is left out when its rule would also match an import A makes today: pages has its own components directory", async () => {
		const files = { ...group("src/pages"), ...group("src/components"), ...group("src/app", ["src/components"]) };
		const control = fixture(undefined, files);
		expect(ids(await plan(control))).toContain("boundary-src-pages-not-src-components");
		const nested = fixture(undefined, { ...files, "src/pages/components/c0.ts": "export const c0 = 0;\n", "src/pages/home/page.ts": 'import { c0 } from "../components/c0";\nexport const page = c0;\n' });
		expect(ids(await plan(nested))).not.toContain("boundary-src-pages-not-src-components");
	});
});

describe("how files are grouped", () => {
	test("directories at the repo root are the groups when there is no src: cli -> adapters -> core", async () => {
		const fx = fixture(undefined, { ...group("cli", ["adapters"]), ...group("adapters", ["core"]), ...group("core") });
		const found = await plan(fx);
		expect(ids(found)).toEqual(["boundary-cli-not-core", "boundary-core-not-adapters"]);
		expect(yamlOf(draftOf(found, "boundary-cli-not-core").rule).files).toEqual(["cli/**"]);
	});

	test("each package of a monorepo is its own source root: drafts stay inside a package", async () => {
		const files: Record<string, string> = {};
		for (const pkg of ["packages/a", "packages/b"]) {
			Object.assign(files, { [`${pkg}/package.json`]: "{}\n" }, group(`${pkg}/src/ui`, [`${pkg}/src/services`]), group(`${pkg}/src/services`, [`${pkg}/src/db`]), group(`${pkg}/src/db`));
		}
		const found = await plan(fixture(undefined, files));
		expect(found.roots).toBe(2);
		expect(ids(found)).toEqual([
			"boundary-packages-a-src-db-not-packages-a-src-services",
			"boundary-packages-a-src-ui-not-packages-a-src-db",
			"boundary-packages-b-src-db-not-packages-b-src-services",
			"boundary-packages-b-src-ui-not-packages-b-src-db",
		]);
	});

	test("a directory that holds a nested source root is descended into, so its groups never contain one another", async () => {
		const files = { "agent/harness/package.json": "{}\n", ...group("agent/extensions", ["agent/harness/gate", "agent/harness/guard"]), ...group("agent/harness/gate"), ...group("agent/harness/guard") };
		const found = await plan(fixture(undefined, files));
		expect([found.groups, found.roots]).toEqual([3, 2]);
		expect(ids(found)).toEqual(["boundary-agent-harness-gate-not-agent-harness-guard", "boundary-agent-harness-guard-not-agent-harness-gate"]);
	});

	test("the dominant language of A decides the rule's language, and every drafted rule passes its own ast-grep test", async () => {
		for (const files of [LAYERED, MIXED, ranked()]) {
			const fx = fixture(undefined, files);
			await lintKit(fx.root);
			const written = await writeDrafts(fx);
			expect(written.ok).toBe(true);
			const count = listDrafts({ repo: fx.root }).length;
			expect(count).toBeGreaterThan(0);
			const checked = await astGrepTest(fx);
			expect(checked.out).toContain(`${count} passed; 0 failed`);
			expect(checked.code).toBe(0);
		}
		const mixed = fixture(undefined, MIXED);
		const found = await plan(mixed);
		expect(ids(found)).toEqual(["boundary-src-pages-not-src-store", "boundary-src-store-not-src-state"]);
		expect(yamlOf(draftOf(found, "boundary-src-pages-not-src-store").rule).language).toBe("Tsx");
		expect(yamlOf(draftOf(found, "boundary-src-store-not-src-state").rule).language).toBe("JavaScript");
	});

	test("a rule says how many files of A it cannot see when A mixes languages", async () => {
		const found = await plan(fixture(undefined, { ...MIXED, "src/pages/helper.ts": "export const helper = 1;\n" }));
		expect(draftOf(found, "boundary-src-pages-not-src-store").message).toContain("It checks the Tsx files of src/pages only; 1 file in another language is not covered.");
		expect(draftOf(found, "boundary-src-store-not-src-state").message).not.toContain("not covered");
	});
});

describe("writing, dry runs and the rule kit", () => {
	test("--dry-run prints the drafts and writes nothing", async () => {
		const fx = fixture(undefined, LAYERED);
		await lintKit(fx.root);
		const before = git(fx.root, "status", "--porcelain", "--untracked-files=all");
		const run = await cli(fx.root, "--dry-run");
		expect(run.code).toBe(0);
		expect(run.out).toContain("nothing was written");
		expect(run.out).toContain(UI_NOT_DB);
		expect(run.out).toContain(DB_NOT_SERVICES);
		expect(git(fx.root, "status", "--porcelain", "--untracked-files=all")).toBe(before);
		expect(existsSync(join(fx.root, ".omp/lint/drafts"))).toBe(false);
	});

	test("drafts land in .omp/lint/drafts, rule and test side by side, and the kit's scans read only .omp/lint/rules so they refuse nothing", async () => {
		const fx = fixture(undefined, { ...LAYERED, "src/ui/late.ts": 'export const late = 1;\n' });
		await lintKit(fx.root);
		expect((await writeDrafts(fx)).ok).toBe(true);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
		for (const id of [DB_NOT_SERVICES, UI_NOT_DB]) {
			expect(existsSync(join(fx.root, `.omp/lint/drafts/${id}.yml`))).toBe(true);
			expect(existsSync(join(fx.root, `.omp/lint/drafts/${id}-test.yml`))).toBe(true);
		}
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(false);
		put(fx.root, { "src/ui/late.ts": VIOLATION, "src/db/late.ts": 'import { value0 } from "../services/f0";\n' });
		expect(await rulesFindings({ repo: fx.root })).toEqual([]);
	});

	test("without a rule kit nothing is written, because a bare .omp/lint would keep bootstrap from creating the kit", async () => {
		const fx = fixture(undefined, LAYERED);
		const run = await writeDrafts(fx);
		expect(run.ok).toBe(false);
		expect(run.message).toContain("bootstrap.ts");
		expect(run.message).toContain(UI_NOT_DB);
		expect(existsSync(join(fx.root, ".omp"))).toBe(false);
		const dry = await runBoundaries({ repo: fx.root, action: { kind: "draft", dryRun: true } });
		expect(dry.ok).toBe(true);
		expect(existsSync(join(fx.root, ".omp"))).toBe(false);
	});

	test("list shows the drafts that exist and drafts first only when there are none", async () => {
		const fx = fixture(undefined, LAYERED);
		await lintKit(fx.root);
		const first = await runBoundaries({ repo: fx.root, action: { kind: "list" } });
		expect(first.ok).toBe(true);
		expect(first.message).toContain(UI_NOT_DB);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
		rmSync(join(fx.root, `.omp/lint/drafts/${DB_NOT_SERVICES}.yml`));
		rmSync(join(fx.root, `.omp/lint/drafts/${DB_NOT_SERVICES}-test.yml`));
		const second = await runBoundaries({ repo: fx.root, action: { kind: "list" } });
		expect(second.message).toContain("1 boundary draft in");
		expect(second.message).not.toContain(DB_NOT_SERVICES);
		expect(listDrafts({ repo: fx.root })).toEqual([UI_NOT_DB]);
	});

	test("a rejected.json that does not parse stops drafting instead of drafting rejected ids again", async () => {
		const fx = fixture(undefined, LAYERED);
		await lintKit(fx.root);
		put(fx.root, { ".omp/lint/drafts/rejected.json": "{not json" });
		const run = await writeDrafts(fx);
		expect(run.ok).toBe(false);
		expect(run.message).toContain("rejected.json does not parse");
		expect(listDrafts({ repo: fx.root })).toEqual([]);
	});
});

describe("accept and reject", () => {
	test("accept moves the rule and its test into the kit, adopts the rule, and a new violating import is then refused in every form of import", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		const accepted = await acceptDraft({ repo: fx.root, id: UI_NOT_DB });
		expect(accepted.ok).toBe(true);
		expect(accepted.message).toContain("0 occurrences");
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(true);
		expect(existsSync(join(fx.root, `.omp/lint/tests/${UI_NOT_DB}-test.yml`))).toBe(true);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES]);
		expect(JSON.parse(readFileSync(join(fx.root, ".omp/lint/adopted.json"), "utf8"))).toEqual([UI_NOT_DB, "example-banned-api"]);
		expect(await rulesFindings({ repo: fx.root })).toEqual([]);
		expect(ids(await plan(fx))).toEqual([]);
		put(fx.root, {
			"src/ui/forms/deep.ts": 'import { value0 } from "../../db/f0";\n',
			"src/ui/forms/ok.ts": 'import { value0 } from "../../services/f0";\nimport { other } from "../dbx/f0";\nimport { local } from "./local";\n',
			"src/ui/reexport.ts": 'export * from "../db/f0";\n',
			"src/ui/dynamic.ts": 'export const load = () => import("../db/f0");\n',
			"src/ui/cjs.ts": 'const loaded = require("../db/f0");\nexport default loaded;\n',
			"src/services/okay.ts": 'import { value0 } from "../db/f0";\n',
		});
		const findings = await rulesFindings({ repo: fx.root });
		expect(findings.map(finding => [finding.class, finding.file, finding.line]).sort()).toEqual([
			[UI_NOT_DB, "src/ui/cjs.ts", 1],
			[UI_NOT_DB, "src/ui/dynamic.ts", 1],
			[UI_NOT_DB, "src/ui/forms/deep.ts", 1],
			[UI_NOT_DB, "src/ui/reexport.ts", 1],
		]);
		expect(findings[0].message).toContain("Files under src/ui may not import from src/db");
	});

	test("accepting a Tsx draft and a JavaScript draft gives rules that scan files of their own language", async () => {
		const fx = fixture(undefined, MIXED);
		await committedDrafts(fx);
		expect((await acceptDraft({ repo: fx.root, id: "boundary-src-pages-not-src-store" })).ok).toBe(true);
		expect((await acceptDraft({ repo: fx.root, id: "boundary-src-store-not-src-state" })).ok).toBe(true);
		put(fx.root, {
			"src/pages/late.tsx": 'import { value0 } from "../store/f0";\nexport const Late = () => <div>{value0}</div>;\n',
			"src/pages/fine.tsx": 'import { value0 } from "../state/f0";\nexport const Fine = () => <div>{value0}</div>;\n',
			"src/store/late.js": 'const state = require("../state/f0");\nmodule.exports = state;\n',
		});
		const findings = await rulesFindings({ repo: fx.root });
		expect(findings.map(finding => [finding.class, finding.file]).sort()).toEqual([
			["boundary-src-pages-not-src-store", "src/pages/late.tsx"],
			["boundary-src-store-not-src-state", "src/store/late.js"],
		]);
	});

	test("an import added after drafting is recorded when the rule is adopted, and one more is refused", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		put(fx.root, { "src/ui/late.ts": 'import { value0 } from "../db/f0";\nexport const late = value0;\n' });
		const accepted = await acceptDraft({ repo: fx.root, id: UI_NOT_DB });
		expect(accepted.message).toContain("1 occurrences in 1 files");
		expect(JSON.parse(readFileSync(join(fx.root, ".omp/lint/baseline.json"), "utf8"))).toEqual({ "src/ui/late.ts": { [UI_NOT_DB]: 1 } });
		expect(await rulesFindings({ repo: fx.root })).toEqual([]);
		put(fx.root, { "src/ui/later.ts": 'import { value0 } from "../db/f0";\nexport const later = value0;\n' });
		expect((await rulesFindings({ repo: fx.root })).map(finding => finding.file)).toEqual(["src/ui/later.ts"]);
	});

	test("accept refuses without a rule kit, names bootstrap.ts, and moves nothing", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		rmSync(join(fx.root, ".omp/lint/sgconfig.yml"));
		const refused = await acceptDraft({ repo: fx.root, id: UI_NOT_DB });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("bootstrap.ts");
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(false);
		expect(existsSync(join(fx.root, `.omp/lint/tests/${UI_NOT_DB}-test.yml`))).toBe(false);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
	});

	test("accept refuses when adoption fails and moves nothing: an untested rule already in the kit makes it unsound", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		put(fx.root, { ".omp/lint/rules/untested.yml": 'id: untested\nlanguage: TypeScript\nseverity: error\nmessage: use other() instead of legacy()\nrule:\n  pattern: legacy()\nmetadata:\n  kind: pattern\n  origin: "test fixture"\n' });
		const adoptedBefore = readFileSync(join(fx.root, ".omp/lint/adopted.json"), "utf8");
		const refused = await acceptDraft({ repo: fx.root, id: UI_NOT_DB });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("rule-untested");
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(false);
		expect(existsSync(join(fx.root, `.omp/lint/tests/${UI_NOT_DB}-test.yml`))).toBe(false);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
		expect(readFileSync(join(fx.root, ".omp/lint/adopted.json"), "utf8")).toBe(adoptedBefore);
	});

	test("accept refuses an unknown id, an id that is not a rule id, an accepted draft a second time, and a kit that has the rule already", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		expect((await acceptDraft({ repo: fx.root, id: "boundary-nope" })).message).toContain("No draft boundary-nope");
		expect((await acceptDraft({ repo: fx.root, id: "../escape" })).message).toContain("is not a rule id");
		expect((await acceptDraft({ repo: fx.root, id: UI_NOT_DB })).ok).toBe(true);
		expect((await acceptDraft({ repo: fx.root, id: UI_NOT_DB })).message).toContain(`No draft ${UI_NOT_DB}`);
		put(fx.root, { [`.omp/lint/drafts/${UI_NOT_DB}.yml`]: readFileSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`), "utf8"), [`.omp/lint/drafts/${UI_NOT_DB}-test.yml`]: "id: x\n" });
		expect((await acceptDraft({ repo: fx.root, id: UI_NOT_DB })).message).toContain("already has");
	});

	test("reject deletes the draft and records its id; an unknown id is refused and writes nothing", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		const unknown = rejectDraft({ repo: fx.root, id: "boundary-nope" });
		expect(unknown.ok).toBe(false);
		expect(existsSync(join(fx.root, ".omp/lint/drafts/rejected.json"))).toBe(false);
		const rejected = rejectDraft({ repo: fx.root, id: UI_NOT_DB });
		expect(rejected.ok).toBe(true);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES]);
		expect(existsSync(join(fx.root, `.omp/lint/drafts/${UI_NOT_DB}-test.yml`))).toBe(false);
		expect(JSON.parse(readFileSync(join(fx.root, ".omp/lint/drafts/rejected.json"), "utf8"))).toEqual([UI_NOT_DB]);
		expect(ids(await plan(fx))).toEqual([]);
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(false);
	});
});

describe("through the done gate", () => {
	test("a draft refuses nothing: a stop with an import the draft would forbid is allowed", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/ui/f1.ts", VIOLATION);
		expect(await s.stop()).toBeUndefined();
	});

	test("a session that runs the script itself is not refused for the draft files it wrote", async () => {
		const fx = fixture(undefined, LAYERED);
		await lintKit(fx.root);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/ui/f1.ts", "export const value1 = 2;\n");
		await s.bash(`bun ${CLI} ${fx.root}`);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
		expect(await s.stop()).toBeUndefined();
	});

	test("an accepted rule refuses a new violating import at the stop with the rule's message, and the fix lets the stop through", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		expect((await acceptDraft({ repo: fx.root, id: UI_NOT_DB })).ok).toBe(true);
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "accepted");
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/ui/f1.ts", VIOLATION);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(`src/ui/f1.ts:1 [${UI_NOT_DB}]`);
		expect(refused?.reason).toContain("Files under src/ui may not import from src/db");
		await s.editFile("src/ui/f1.ts", "export const value1 = 1;\n");
		expect(await s.stop()).toBeUndefined();
	});

	test("the user's accept or reject between two runs is not a weakened gate, though it deletes the drafts the first run saw", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/ui/f1.ts", "export const value1 = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rejectDraft({ repo: fx.root, id: DB_NOT_SERVICES }).ok).toBe(true);
		expect((await acceptDraft({ repo: fx.root, id: UI_NOT_DB })).ok).toBe(true);
		await s.prompt();
		await s.editFile("src/ui/f2.ts", "export const value2 = 2;\n");
		expect(await s.stop()).toBeUndefined();
	});
});

describe("/gate-boundaries", () => {
	test("is registered next to /gate-decline", () => {
		const fx = fixture(undefined, LAYERED);
		const commands = [...session(fx).registered.commands.keys()];
		expect(commands).toContain("gate-decline");
		expect(commands).toContain("gate-boundaries");
	});

	test("lists the drafts of the working directory's repo, drafting first when there are none and not again after", async () => {
		const fx = fixture(undefined, LAYERED);
		await lintKit(fx.root);
		const s = session(fx);
		await s.command("gate-boundaries");
		expect(s.notices).toHaveLength(1);
		expect(s.notices[0]).toContain(UI_NOT_DB);
		expect(s.notices[0]).toContain(DB_NOT_SERVICES);
		expect(s.notices[0]).toContain("inactive until accepted");
		const written = readFileSync(join(fx.root, `.omp/lint/drafts/${UI_NOT_DB}.yml`), "utf8");
		await s.command("gate-boundaries", "");
		expect(s.notices).toHaveLength(2);
		expect(s.notices[1]).toContain(UI_NOT_DB);
		expect(readFileSync(join(fx.root, `.omp/lint/drafts/${UI_NOT_DB}.yml`), "utf8")).toBe(written);
	});

	test("accept <id> and reject <id> act on the draft and say so; bad arguments change nothing", async () => {
		const fx = fixture(undefined, LAYERED);
		await committedDrafts(fx);
		const s = session(fx);
		await s.command("gate-boundaries", `accept ${UI_NOT_DB}`);
		expect(s.notices.at(-1)).toContain(`Accepted ${UI_NOT_DB}`);
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(true);
		await s.command("gate-boundaries", `reject ${DB_NOT_SERVICES}`);
		expect(s.notices.at(-1)).toContain(`Rejected ${DB_NOT_SERVICES}`);
		expect(listDrafts({ repo: fx.root })).toEqual([]);
		for (const args of ["accept", "reject", "frobnicate", `accept ${UI_NOT_DB} extra`]) {
			await s.command("gate-boundaries", args);
			expect(s.notices.at(-1)).toContain("usage: /gate-boundaries");
		}
		await s.command("gate-boundaries", "accept boundary-nope");
		expect(s.notices.at(-1)).toContain("No draft boundary-nope");
	});

	test("outside a git repo it changes nothing and says so", async () => {
		const fx = fixture(undefined, LAYERED);
		const s = session(fx, { cwd: fx.base });
		await s.command("gate-boundaries");
		expect(s.notices.at(-1)).toContain("is not inside a git repo");
	});
});

describe("the command line", () => {
	test("a repo without arguments drafts into .omp/lint/drafts and prints them; accept and reject work from the shell", async () => {
		const fx = fixture(undefined, LAYERED);
		await lintKit(fx.root);
		const drafted = await cli(fx.root);
		expect(drafted.code).toBe(0);
		expect(drafted.out).toContain(UI_NOT_DB);
		expect(listDrafts({ repo: fx.root })).toEqual([DB_NOT_SERVICES, UI_NOT_DB]);
		expect((await cli(fx.root, "--reject", DB_NOT_SERVICES)).code).toBe(0);
		expect((await cli(fx.root, "--accept", UI_NOT_DB)).code).toBe(0);
		expect(existsSync(join(fx.root, `.omp/lint/rules/${UI_NOT_DB}.yml`))).toBe(true);
		const refused = await cli(fx.root, "--accept", "boundary-nope");
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("No draft boundary-nope");
	});

	test("a usage error exits 2 and does nothing", async () => {
		const fx = fixture(undefined, LAYERED);
		for (const args of [[], ["--dry-run"], [fx.root, "--accept"], [fx.root, "--bogus"], [fx.root, "--dry-run", "--accept", "x"]]) {
			const run = await cli(...args);
			expect(run.code).toBe(2);
			expect(run.out).toContain("usage: bun harness/gate/boundaries.ts");
		}
		expect(existsSync(join(fx.root, ".omp"))).toBe(false);
	});
});

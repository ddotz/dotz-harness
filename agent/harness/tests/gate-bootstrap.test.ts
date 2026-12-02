import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { bootstrap, type BootstrapReport, type Candidate, candidates, declineBootstrap, needsBootstrap, undoDeclineBootstrap } from "../gate/bootstrap.ts";
import { matchesAny, readGateFile } from "../gate/gate-file.ts";

setDefaultTimeout(60_000);

const CLI = join(import.meta.dir, "..", "gate", "bootstrap.ts");
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const NODE_PATHS = ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts", "**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs", "package.json", "tsconfig*.json"];
const PYTHON_PATHS = ["**/*.py", "pyproject.toml"];
const RUST_PATHS = ["**/*.rs", "Cargo.toml"];
const GO_PATHS = ["**/*.go", "go.mod"];
const MAKE_PATHS = ["**/*"];
const STUB_TEST = 'echo "Error: no test specified" && exit 1';
const FIXER = "printf 'export const a = 1; // fixed\\n' > src/a.ts\nprintf 'export const g = 1;\\n' > src/generated.ts\n";
const made: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
let state = "";

beforeAll(() => {
	for (const key of [...Object.keys(GIT_ENV), "DONE_GATE_STATE_DIR", "PATH"]) savedEnv[key] = process.env[key];
	Object.assign(process.env, GIT_ENV);
	process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
});

beforeEach(() => {
	state = tempDir("bootstrap-state-");
	process.env.DONE_GATE_STATE_DIR = state;
});

afterAll(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	made.push(dir);
	return dir;
}

function put(root: string, files: Record<string, string>): void {
	for (const [file, content] of Object.entries(files)) {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(files: Record<string, string>): string {
	const repo = tempDir("bootstrap-repo-");
	git(repo, "init", "-q", "-b", "main");
	put(repo, files);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "init");
	return repo;
}

function worktree(repo: string): string {
	const dir = join(tempDir("bootstrap-worktree-"), "checkout");
	git(repo, "worktree", "add", "-q", "-b", `checkout-${made.length}`, dir);
	return dir;
}

const pkg = (scripts: Record<string, string>): string => JSON.stringify({ name: "fixture", scripts });

const bunRepo = (scripts: Record<string, string>): Record<string, string> => ({ "package.json": pkg(scripts), "bun.lock": "" });

const sleeper = (marker: string): string => `sh -c 'sleep 60 & echo $! > ${marker}; wait'`;

const counterIn = (): string => join(tempDir("bootstrap-count-"), "runs");

const runs = (counter: string): number => (existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0);

const gateOf = (repo: string): string => readFileSync(join(repo, ".omp", "gate.json"), "utf8");

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const stateText = (): string => readFileSync(join(state, "bootstrap.json"), "utf8");

function entries(): Record<string, Record<string, unknown>> {
	return existsSync(join(state, "bootstrap.json")) ? JSON.parse(stateText()) : {};
}

const entryOf = (repo: string): Record<string, unknown> | undefined => entries()[realpathSync(repo)];

const declineOf = (repo: string): Record<string, unknown> | undefined => entries()[realpathSync(join(repo, ".git"))];

async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, CLI, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")) return false;
		throw error;
	}
}

async function dies(pid: number, withinMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + withinMs;
	while (alive(pid) && Date.now() < deadline) await Bun.sleep(25);
	return !alive(pid);
}

async function pidFrom(file: string): Promise<number> {
	const deadline = Date.now() + 15_000;
	while (!existsSync(file) || readFileSync(file, "utf8").trim() === "") {
		if (Date.now() > deadline) throw new Error(`${file} never appeared`);
		await Bun.sleep(25);
	}
	return Number(readFileSync(file, "utf8").trim());
}

function snapshot(root: string): Record<string, string> {
	const found: Record<string, string> = {};
	const visit = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const rel = path.slice(root.length + 1);
			if (rel === ".git") continue;
			if (entry.isDirectory()) {
				found[rel] = "dir";
				visit(path);
			} else if (entry.isSymbolicLink()) found[rel] = `link ${readlinkSync(path)}`;
			else found[rel] = createHash("sha256").update(readFileSync(path)).digest("hex");
		}
	};
	visit(root);
	return found;
}

const worktrees = (repo: string): string[] => git(repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));

function detect(files: Record<string, string>): Candidate[] {
	const dir = tempDir("bootstrap-detect-");
	put(dir, files);
	return candidates(dir);
}

function fixerRepo(extra: Record<string, string> = {}): string {
	return makeRepo({ ...bunRepo({ lint: "sh scripts/fix.sh" }), "scripts/fix.sh": FIXER, "src/a.ts": "export const a = 1;\n", ...extra });
}

const node = (name: string, command: string): Candidate => ({ name, command, paths: NODE_PATHS });
const python = (name: string, command: string): Candidate => ({ name, command, paths: PYTHON_PATHS });
const rust = (name: string, command: string): Candidate => ({ name, command, paths: RUST_PATHS });
const golang = (name: string, command: string): Candidate => ({ name, command, paths: GO_PATHS });
const make = (name: string, command: string): Candidate => ({ name, command, paths: MAKE_PATHS });

describe("D5 case table", () => {
	test("a bun repo with a passing typecheck and a failing test gets a gate file with typecheck only and the rule kit", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "sleep 0.2 && echo checked", test: "echo boom; exit 1" }));
		const report = await bootstrap({ repo });
		expect(report.repo).toBe(repo);
		expect(report.result).toBe("created");
		expect(report.verdicts.map(verdict => [verdict.candidate.name, verdict.included])).toEqual([
			["typecheck", true],
			["test", false],
		]);
		const failed = report.verdicts[1].reason?.split("\n") ?? [];
		expect(failed[0]).toBe("fails now");
		expect(failed.slice(1).join("\n")).toContain("boom");
		expect(failed.length).toBeLessThanOrEqual(6);
		const expected = [{ name: "typecheck", command: "bun run typecheck", paths: NODE_PATHS, timeoutSec: 30 }];
		expect(gateOf(repo)).toBe(`${JSON.stringify({ checks: expected }, null, 2)}\n`);
		expect(readGateFile(repo).checks).toEqual(expected);
		expect(report.created[0]).toBe(".omp/gate.json");
		expect(report.created).toContain(".omp/lint/sgconfig.yml");
		for (const file of report.created) expect(existsSync(join(repo, file))).toBe(true);
		const entry = entryOf(repo);
		expect(entry).toMatchObject({ result: "created", included: ["typecheck"], gateSha256: sha256(gateOf(repo)) });
		expect(entry).not.toHaveProperty("gateFile");
		expect(entry?.excluded).toEqual([{ name: "test", reason: report.verdicts[1].reason }]);
		expect(typeof entry?.manifests).toBe("string");
		expect(Number.isNaN(Date.parse(String(entry?.at)))).toBe(false);
		expect(Object.keys(entries())).toEqual([realpathSync(repo)]);
	});

	test("the written paths match source files and manifests of the ecosystem and nothing else", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		await bootstrap({ repo });
		const paths = readGateFile(repo).checks[0].paths;
		for (const file of ["a.ts", "src/deep/b.mjs", "lib/c.cjs", "package.json", "tsconfig.build.json"]) expect(matchesAny(paths, file)).toBe(true);
		for (const file of ["README.md", "src/a.py", "Cargo.toml"]) expect(matchesAny(paths, file)).toBe(false);
	});

	test("the same repo again: exists, nothing rewritten and no candidate runs", async () => {
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: `echo run >> ${counter}` }));
		await bootstrap({ repo });
		const gate = gateOf(repo);
		const recorded = stateText();
		const again = await bootstrap({ repo });
		expect(again).toEqual({ repo, result: "exists", verdicts: [], created: [] });
		expect(gateOf(repo)).toBe(gate);
		expect(stateText()).toBe(recorded);
		expect(runs(counter)).toBe(1);
	});

	test("a gate file the repo already has is left alone and nothing is recorded", async () => {
		const counter = counterIn();
		const own = '{ "checks": [{ "name": "mine", "command": "true", "paths": ["**/*"] }] }\n';
		const repo = makeRepo({ ...bunRepo({ typecheck: `echo run >> ${counter}` }), ".omp/gate.json": own });
		const report = await bootstrap({ repo });
		expect(report).toEqual({ repo, result: "exists", verdicts: [], created: [] });
		expect(gateOf(repo)).toBe(own);
		expect(existsSync(join(repo, ".omp", "lint"))).toBe(false);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
		expect(runs(counter)).toBe(0);
		expect(await needsBootstrap(repo)).toBe(false);
	});

	test("a repo with no manifest: nothing-passed, no file in the repo, a state entry", async () => {
		const repo = makeRepo({ "README.md": "# fixture\n" });
		const report = await bootstrap({ repo });
		expect(report).toEqual({ repo, result: "nothing-passed", verdicts: [], created: [] });
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(git(repo, "status", "--porcelain")).toBe("");
		const entry = entryOf(repo);
		expect(entry).toMatchObject({ result: "nothing-passed", included: [], excluded: [] });
		expect(entry).not.toHaveProperty("gateSha256");
		expect(typeof entry?.manifests).toBe("string");
	});

	test("a candidate slower than the include limit is excluded with its time", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "sleep 2" }));
		const report = await bootstrap({ repo, limits: { includeSec: 1, maxSec: 20 } });
		expect(report.result).toBe("nothing-passed");
		expect(report.verdicts[0].included).toBe(false);
		expect(report.verdicts[0].seconds).toBeGreaterThanOrEqual(2);
		expect(report.verdicts[0].reason).toMatch(/^slower than 1 s \(\d+\.\d s\)$/);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
	});

	test("a candidate that is fast enough is included and its timeout never drops below 30 s", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "sleep 0.5" }));
		const report = await bootstrap({ repo, limits: { includeSec: 10, maxSec: 20 } });
		expect(report.verdicts[0]).toMatchObject({ included: true });
		expect(report.verdicts[0].seconds).toBeGreaterThanOrEqual(0.5);
		expect(report.verdicts[0].reason).toBeUndefined();
		expect(readGateFile(repo).checks[0].timeoutSec).toBe(30);
	});

	test("two worktrees of one repo each calibrate for themselves: the script in the second runs the candidates and records an entry of its own", async () => {
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: `echo run >> ${counter}`, test: "exit 1" }));
		const second = worktree(repo);
		expect((await bootstrap({ repo })).result).toBe("created");
		expect(await needsBootstrap(second)).toBe(true);
		const own = await bootstrap({ repo: second });
		expect(own.result).toBe("created");
		expect(own.verdicts.map(verdict => verdict.included)).toEqual([true, false]);
		expect(own.created[0]).toBe(".omp/gate.json");
		expect(own.created).toContain(".omp/lint/sgconfig.yml");
		expect(runs(counter)).toBe(2);
		expect(Object.keys(entries()).sort()).toEqual([realpathSync(repo), realpathSync(second)].sort());
		expect(entryOf(second)).toMatchObject({ result: "created", included: ["typecheck"], gateSha256: sha256(gateOf(second)) });
		expect(await needsBootstrap(second)).toBe(false);
		expect((await bootstrap({ repo: second })).result).toBe("exists");
	});

	test("a checkout that cannot pass what another one passes gets its own gate file, and neither entry overwrites the other", async () => {
		const repo = makeRepo({ ...bunRepo({ typecheck: "test -f ok.flag || (sleep 1; exit 1)" }), "ok.flag": "" });
		const other = worktree(repo);
		git(other, "rm", "-q", "ok.flag");
		git(other, "commit", "-qm", "drop the flag");
		const third = worktree(repo);
		const [first, second] = await Promise.all([bootstrap({ repo }), bootstrap({ repo: other })]);
		expect([first.result, second.result]).toEqual(["created", "nothing-passed"]);
		expect(entryOf(repo)).toMatchObject({ result: "created", included: ["typecheck"] });
		expect(entryOf(other)).toMatchObject({ result: "nothing-passed" });
		expect(existsSync(join(repo, ".omp", "gate.json"))).toBe(true);
		expect(existsSync(join(other, ".omp"))).toBe(false);
		expect(await needsBootstrap(other)).toBe(false);
		expect(await needsBootstrap(third)).toBe(true);
	});

	test("a checkout that has its own rule kit keeps it when the script writes the gate file", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		put(repo, { ".omp/lint/marker.txt": "mine\n" });
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(report.created).toEqual([".omp/gate.json"]);
		expect(readFileSync(join(repo, ".omp", "lint", "marker.txt"), "utf8")).toBe("mine\n");
		expect(existsSync(join(repo, ".omp", "lint", "sgconfig.yml"))).toBe(false);
	});

	test("an entry the previous version stored under the repo's git dir, with the gate file text, is not restored from: the checkout calibrates", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const old = { at: "then", result: "created", included: ["lint"], excluded: [], gateFile: '{ "checks": [{ "name": "lint", "command": "true", "paths": ["**/*"] }] }\n', manifests: "m" };
		writeFileSync(join(state, "bootstrap.json"), JSON.stringify({ [realpathSync(join(repo, ".git"))]: old }));
		expect(await needsBootstrap(repo)).toBe(true);
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(readGateFile(repo).checks.map(check => check.name)).toEqual(["typecheck"]);
		expect(entries()[realpathSync(join(repo, ".git"))]).toEqual(old);
	});

	test("nothing-passed, then package.json gains a passing test script: needsBootstrap is true again and the script gives created", async () => {
		const repo = makeRepo({ "package.json": pkg({}), "bun.lock": "" });
		expect((await bootstrap({ repo })).result).toBe("nothing-passed");
		expect(await needsBootstrap(repo)).toBe(false);
		put(repo, { "package.json": pkg({ test: "echo ok" }) });
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "add a test script");
		expect(await needsBootstrap(repo)).toBe(true);
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(readGateFile(repo).checks.map(check => check.name)).toEqual(["test"]);
		expect(entryOf(repo)).toMatchObject({ result: "created", included: ["test"] });
		expect(await needsBootstrap(repo)).toBe(false);
	});

	test("nothing-passed, nothing changed: needsBootstrap is false, also after edits that are not manifests", async () => {
		const repo = makeRepo(bunRepo({ test: "exit 1" }));
		const report = await bootstrap({ repo });
		expect(report.result).toBe("nothing-passed");
		expect(report.verdicts[0].reason).toStartWith("fails now");
		expect(await needsBootstrap(repo)).toBe(false);
		put(repo, { "src/a.ts": "export const a = 1;\n", "README.md": "# edited\n" });
		expect(await needsBootstrap(repo)).toBe(false);
	});

	test("nothing-passed is not final: running the script again recalibrates and records the new outcome", async () => {
		const marker = join(tempDir("bootstrap-ready-"), "ready");
		const repo = makeRepo(bunRepo({ typecheck: `test -f ${marker}` }));
		expect((await bootstrap({ repo })).result).toBe("nothing-passed");
		expect(await needsBootstrap(repo)).toBe(false);
		writeFileSync(marker, "");
		expect((await bootstrap({ repo })).result).toBe("created");
		expect(entryOf(repo)).toMatchObject({ result: "created", included: ["typecheck"] });
	});

	test("nothing-passed asks again when a lockfile appears or changes, a manifest it reads changes or a new manifest shows up", async () => {
		const repo = makeRepo(bunRepo({ test: "exit 1" }));
		await bootstrap({ repo });
		expect(await needsBootstrap(repo)).toBe(false);
		put(repo, { "yarn.lock": "" });
		expect(await needsBootstrap(repo)).toBe(true);
		rmSync(join(repo, "yarn.lock"));
		expect(await needsBootstrap(repo)).toBe(false);
		put(repo, { "bun.lock": "resolved\n" });
		expect(await needsBootstrap(repo)).toBe(true);
		put(repo, { "bun.lock": "" });
		expect(await needsBootstrap(repo)).toBe(false);
		put(repo, { Makefile: "test:\n\ttrue\n" });
		expect(await needsBootstrap(repo)).toBe(true);
		rmSync(join(repo, "Makefile"));
		expect(await needsBootstrap(repo)).toBe(false);
		put(repo, { "package.json": pkg({ test: "exit 2" }) });
		expect(await needsBootstrap(repo)).toBe(true);
	});

	test("nothing-passed asks again once node_modules, .venv or target appears at the root", async () => {
		const repo = makeRepo(bunRepo({ test: "exit 1" }));
		await bootstrap({ repo });
		expect(await needsBootstrap(repo)).toBe(false);
		for (const dir of ["node_modules", ".venv", "target"]) {
			mkdirSync(join(repo, dir));
			expect({ dir, asked: await needsBootstrap(repo) }).toEqual({ dir, asked: true });
			rmSync(join(repo, dir), { recursive: true });
			expect({ dir, asked: await needsBootstrap(repo) }).toEqual({ dir, asked: false });
		}
	});

	test("nothing-passed asks again once node_modules appears in a workspace root", async () => {
		const repo = makeRepo({ ...bunRepo({ test: "exit 1" }), "packages/a/package.json": pkg({}) });
		await bootstrap({ repo });
		expect(await needsBootstrap(repo)).toBe(false);
		mkdirSync(join(repo, "packages", "a", "node_modules"));
		expect(await needsBootstrap(repo)).toBe(true);
	});

	test("a directory the candidates create themselves never reaches the user's tree, so it does not bring the question back", async () => {
		const repo = makeRepo(bunRepo({ test: "mkdir -p target node_modules/.bin; exit 1" }));
		expect((await bootstrap({ repo })).result).toBe("nothing-passed");
		expect(existsSync(join(repo, "target"))).toBe(false);
		expect(existsSync(join(repo, "node_modules"))).toBe(false);
		expect(await needsBootstrap(repo)).toBe(false);
	});

	test("a repo nothing is known about needs bootstrap and the question writes nothing; a path that is not a repo does not", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		expect(await needsBootstrap(repo)).toBe(true);
		expect(readdirSync(state)).toEqual([]);
		expect(await needsBootstrap(tempDir("bootstrap-plain-"))).toBe(false);
	});

	test("a checkout that has .omp/gate.json is never asked, whatever the state says", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const second = worktree(repo);
		expect(await needsBootstrap(second)).toBe(true);
		put(second, { ".omp/gate.json": '{ "checks": [] }\n' });
		expect(await needsBootstrap(second)).toBe(false);
		await bootstrap({ repo });
		expect(await needsBootstrap(second)).toBe(false);
		await declineBootstrap(repo);
		expect(await needsBootstrap(second)).toBe(false);
	});

	test("two clones of one repo get byte-identical gate files from separate runs", async () => {
		const origin = makeRepo(bunRepo({ typecheck: "echo ok", lint: "echo ok", test: "echo ok" }));
		const base = tempDir("bootstrap-clones-");
		const clones = ["one", "two"].map(name => {
			git(base, "clone", "-q", origin, join(base, name));
			return join(base, name);
		});
		for (const clone of clones) expect((await bootstrap({ repo: clone })).result).toBe("created");
		expect(gateOf(clones[0])).toBe(gateOf(clones[1]));
		expect(readGateFile(clones[0]).checks.map(check => check.name)).toEqual(["typecheck", "lint", "test"]);
		expect(Object.keys(entries())).toHaveLength(2);
	});
});

describe("a gate file committed in some ref", () => {
	const committed = '{ "checks": [{ "name": "t", "command": "true", "paths": ["**/*"] }] }\n';

	test("a repo that has .omp/gate.json at HEAD or on its default branch is not asked; the script writes nothing in a checkout without it, and the merge goes through", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const old = worktree(repo);
		expect(await needsBootstrap(old)).toBe(true);
		put(repo, { ".omp/gate.json": committed });
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "commit the gate file");
		expect(await needsBootstrap(old)).toBe(false);
		expect(await needsBootstrap(repo)).toBe(false);
		expect(await bootstrap({ repo: old })).toEqual({ repo: old, result: "committed", verdicts: [], created: [] });
		expect(await bootstrap({ repo: old, dryRun: true })).toEqual({ repo: old, result: "committed", verdicts: [], created: [] });
		expect(existsSync(join(old, ".omp"))).toBe(false);
		expect(git(old, "status", "--porcelain")).toBe("");
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
		git(old, "merge", "--no-edit", "main");
		expect(gateOf(old)).toBe(committed);
	});

	test("a gate file that was deleted again at HEAD and on the default branch no longer counts: the question is asked and the script writes one", async () => {
		const repo = makeRepo({ ...bunRepo({ typecheck: "echo ok" }), ".omp/gate.json": committed });
		git(repo, "rm", "-q", ".omp/gate.json");
		git(repo, "commit", "-qm", "drop the gate file");
		expect(existsSync(join(repo, ".omp", "gate.json"))).toBe(false);
		expect(await needsBootstrap(repo)).toBe(true);
		expect((await bootstrap({ repo })).result).toBe("created");
	});

	test("a gate file only on a branch that is neither HEAD nor the default branch does not skip the question", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		git(repo, "checkout", "-q", "-b", "elsewhere");
		put(repo, { ".omp/gate.json": committed });
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "gate on a side branch");
		git(repo, "checkout", "-q", "main");
		expect(await needsBootstrap(repo)).toBe(true);
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(gateOf(repo)).not.toBe(committed);
	});

	test("a gate file at HEAD of a checked-out branch that is not the default branch skips the question", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		git(repo, "checkout", "-q", "-b", "elsewhere");
		put(repo, { ".omp/gate.json": committed });
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "gate on a side branch");
		rmSync(join(repo, ".omp"), { recursive: true });
		expect(await needsBootstrap(repo)).toBe(false);
		expect((await bootstrap({ repo })).result).toBe("committed");
	});

	test("the command line says where the file comes from and exits 0", async () => {
		const repo = makeRepo({ ...bunRepo({ typecheck: "echo ok" }), ".omp/gate.json": committed });
		rmSync(join(repo, ".omp"), { recursive: true });
		const result = await cli(repo);
		expect(result.code).toBe(0);
		expect(result.out).toContain(": committed");
		expect(result.out).toContain("bring that file into this checkout with git");
		expect(existsSync(join(repo, ".omp"))).toBe(false);
	});
});

describe("candidates", () => {
	test("a repo with no manifest has none", () => {
		expect(detect({ "README.md": "# x\n" })).toEqual([]);
	});

	test("the same repo gives the same list every time, in fresh arrays", () => {
		const dir = tempDir("bootstrap-twice-");
		put(dir, { ...bunRepo({ typecheck: "a", lint: "b", test: "c" }), "pyproject.toml": "[tool.ruff]\n" });
		const first = candidates(dir);
		first[0].paths.push("mutated");
		first.pop();
		expect(candidates(dir)).toEqual(candidates(dir));
		expect(candidates(dir)[0].paths).toEqual(NODE_PATHS);
	});

	for (const [lockfile, runner] of [
		["bun.lock", "bun run"],
		["bun.lockb", "bun run"],
		["pnpm-lock.yaml", "pnpm run"],
		["yarn.lock", "yarn"],
		[undefined, "npm run"],
	] as const) {
		test(`node: ${lockfile ?? "no lockfile"} runs scripts with \`${runner}\`, in the order typecheck, lint, test`, () => {
			const files = { "package.json": pkg({ test: "vitest", lint: "eslint .", typecheck: "tsc" }), ...(lockfile === undefined ? {} : { [lockfile]: "" }) };
			expect(detect(files)).toEqual([node("typecheck", `${runner} typecheck`), node("lint", `${runner} lint`), node("test", `${runner} test`)]);
		});
	}

	test("node: lockfiles are ranked bun, pnpm, yarn", () => {
		const scripts = pkg({ test: "x" });
		expect(detect({ "package.json": scripts, "yarn.lock": "", "pnpm-lock.yaml": "", "bun.lock": "" })).toEqual([node("test", "bun run test")]);
		expect(detect({ "package.json": scripts, "yarn.lock": "", "pnpm-lock.yaml": "" })).toEqual([node("test", "pnpm run test")]);
	});

	test("node: the first existing of typecheck, type-check, check-types, tsc is the typecheck script", () => {
		const all = { tsc: "a", "check-types": "b", "type-check": "c", typecheck: "d" };
		expect(detect({ "package.json": pkg(all) })).toEqual([node("typecheck", "npm run typecheck")]);
		const { typecheck: _, ...noTypecheck } = all;
		expect(detect({ "package.json": pkg(noTypecheck) })).toEqual([node("typecheck", "npm run type-check")]);
		const { "type-check": __, ...noDash } = noTypecheck;
		expect(detect({ "package.json": pkg(noDash) })).toEqual([node("typecheck", "npm run check-types")]);
		expect(detect({ "package.json": pkg({ tsc: "a" }) })).toEqual([node("typecheck", "npm run tsc")]);
	});

	test("node: without a typecheck script, the local tsc is used when tsconfig.json and the binary exist", () => {
		const bare = { "package.json": pkg({}) };
		const tsc = { "tsconfig.json": "{}", "node_modules/.bin/tsc": "" };
		expect(detect({ ...bare, ...tsc })).toEqual([node("typecheck", "node_modules/.bin/tsc --noEmit -p .")]);
		expect(detect({ ...bare, "tsconfig.json": "{}" })).toEqual([]);
		expect(detect({ ...bare, "node_modules/.bin/tsc": "" })).toEqual([]);
		expect(detect({ "package.json": pkg({ typecheck: "tsgo" }), ...tsc })).toEqual([node("typecheck", "npm run typecheck")]);
	});

	test("node: test:unit comes before test and the npm stub `no test specified` is ignored", () => {
		expect(detect({ "package.json": pkg({ test: "jest", "test:unit": "jest unit" }) })).toEqual([node("test", "npm run test:unit")]);
		expect(detect({ "package.json": pkg({ test: STUB_TEST }) })).toEqual([]);
		expect(detect({ "package.json": pkg({ test: STUB_TEST, "test:unit": "jest unit" }) })).toEqual([node("test", "npm run test:unit")]);
		expect(detect({ "package.json": pkg({ test: STUB_TEST, lint: "eslint ." }) })).toEqual([node("lint", "npm run lint")]);
	});

	test("node: a package.json that does not parse, or has no scripts, gives no script candidate", () => {
		expect(detect({ "package.json": "{ nope" })).toEqual([]);
		expect(detect({ "package.json": '{ "name": "x" }' })).toEqual([]);
		expect(detect({ "package.json": '{ "scripts": ["test"] }' })).toEqual([]);
		expect(detect({ "package.json": '{ "scripts": { "test": 1 } }' })).toEqual([]);
	});

	test("a UTF-8 BOM in front of package.json or the Makefile does not hide what they declare", () => {
		expect(detect({ "package.json": `\uFEFF${pkg({ test: "vitest" })}`, "bun.lock": "" })).toEqual([node("test", "bun run test")]);
		expect(detect({ Makefile: "\uFEFFcheck:\n\ttrue\n" })).toEqual([make("typecheck", "make check")]);
		expect(detect({ "pyproject.toml": "\uFEFF[tool.ruff]\n" })).toEqual([python("lint", "ruff check .")]);
	});

	test("python: pyproject sections give mypy, ruff and pytest in that order", () => {
		const toml = "[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n\n[tool.pytest.ini_options]\naddopts = '-q'\n";
		expect(detect({ "pyproject.toml": toml })).toEqual([python("typecheck", "mypy ."), python("lint", "ruff check ."), python("test", "pytest -q")]);
		expect(detect({ "pyproject.toml": "[tool.ruff.lint]\nselect = ['E']\n" })).toEqual([python("lint", "ruff check .")]);
		expect(detect({ "pyproject.toml": "[project]\nname = 'x'\n" })).toEqual([]);
	});

	test("python: uv.lock puts `uv run ` in front of every command", () => {
		const toml = "[tool.ruff]\n[tool.mypy]\n[tool.pytest.ini_options]\n";
		expect(detect({ "pyproject.toml": toml, "uv.lock": "" })).toEqual([python("typecheck", "uv run mypy ."), python("lint", "uv run ruff check ."), python("test", "uv run pytest -q")]);
	});

	test("python: ruff.toml, mypy.ini and pytest.ini are found without pyproject sections", () => {
		expect(detect({ "pyproject.toml": "", "ruff.toml": "", "mypy.ini": "", "pytest.ini": "" })).toEqual([python("typecheck", "mypy ."), python("lint", "ruff check ."), python("test", "pytest -q")]);
		expect(detect({ "pytest.ini": "[pytest]\n" })).toEqual([python("test", "pytest -q")]);
	});

	test("python: a tests or test directory holding a test file gives pytest; setup.cfg alone gives nothing", () => {
		expect(detect({ "setup.cfg": "[metadata]\n" })).toEqual([]);
		expect(detect({ "setup.cfg": "", "tests/test_a.py": "" })).toEqual([python("test", "pytest -q")]);
		expect(detect({ "setup.cfg": "", "test/a_test.py": "" })).toEqual([python("test", "pytest -q")]);
		expect(detect({ "setup.cfg": "", "tests/unit/test_a.py": "" })).toEqual([python("test", "pytest -q")]);
		expect(detect({ "setup.cfg": "", "tests/helpers.py": "", "tests/data.txt": "" })).toEqual([]);
		expect(detect({ "setup.cfg": "", "src/test_a.py": "" })).toEqual([]);
		expect(detect({ "tests/test_a.py": "" })).toEqual([]);
	});

	test("rust: Cargo.toml gives cargo check and cargo test", () => {
		expect(detect({ "Cargo.toml": "[package]\n" })).toEqual([rust("typecheck", "cargo check --quiet"), rust("test", "cargo test --quiet")]);
	});

	test("go: go.mod gives go vet and go test", () => {
		expect(detect({ "go.mod": "module x\n" })).toEqual([golang("typecheck", "go vet ./..."), golang("test", "go test ./...")]);
	});

	test("make: the targets the Makefile defines, with check standing for typecheck", () => {
		const makefile = ".PHONY: check lint test\n\nCHECKS := yes\ntest := nope\n\ncheck:\n\ttsc\n\nlint: deps\n\teslint .\n\n# test:\n";
		expect(detect({ Makefile: makefile })).toEqual([make("typecheck", "make check"), make("lint", "make lint")]);
		expect(detect({ Makefile: "test lint:\n\ttrue\n" })).toEqual([make("lint", "make lint"), make("test", "make test")]);
		expect(detect({ Makefile: "check::\n\ttrue\ntest : build\n\ttrue\n" })).toEqual([make("typecheck", "make check"), make("test", "make test")]);
		expect(detect({ Makefile: "build:\n\ttrue\n" })).toEqual([]);
	});

	test("make: a name another ecosystem already gave is left to that ecosystem", () => {
		const makefile = "check:\n\ttrue\nlint:\n\ttrue\ntest:\n\ttrue\n";
		expect(detect({ ...bunRepo({ test: "bun test" }), Makefile: makefile })).toEqual([node("test", "bun run test"), make("typecheck", "make check"), make("lint", "make lint")]);
		expect(detect({ "Cargo.toml": "", Makefile: makefile })).toEqual([rust("typecheck", "cargo check --quiet"), rust("test", "cargo test --quiet"), make("lint", "make lint")]);
	});

	test("names get the ecosystem as a prefix only when they would repeat: a Node and Python repo", () => {
		const found = detect({ ...bunRepo({ typecheck: "tsc", lint: "eslint .", test: "bun test" }), "pyproject.toml": "[tool.ruff]\n[tool.pytest.ini_options]\n" });
		expect(found.map(candidate => [candidate.name, candidate.command])).toEqual([
			["typecheck", "bun run typecheck"],
			["node-lint", "bun run lint"],
			["node-test", "bun run test"],
			["python-lint", "ruff check ."],
			["python-test", "pytest -q"],
		]);
		expect(found[1].paths).toEqual(NODE_PATHS);
		expect(found[3].paths).toEqual(PYTHON_PATHS);
	});

	test("names repeated by three ecosystems are prefixed in table order, the rest stay as they are", () => {
		const found = detect({ ...bunRepo({ typecheck: "tsc", test: "bun test" }), "Cargo.toml": "", "go.mod": "", "pyproject.toml": "[tool.mypy]\n" });
		expect(found.map(candidate => candidate.name)).toEqual(["node-typecheck", "node-test", "python-typecheck", "rust-typecheck", "rust-test", "go-typecheck", "go-test"]);
	});
});

describe("calibration", () => {
	test("a candidate that outlives the max limit is killed with its whole process group", async () => {
		const marker = join(tempDir("bootstrap-pid-"), "pid");
		const repo = makeRepo(bunRepo({ typecheck: sleeper(marker) }));
		const report = await bootstrap({ repo, limits: { includeSec: 1, maxSec: 3 } });
		expect(report.result).toBe("nothing-passed");
		expect(report.verdicts[0].reason).toBe("timed out after 3 s");
		expect(await dies(await pidFrom(marker))).toBe(true);
	});

	test("a candidate that ignores SIGTERM and SIGINT is killed at the limit", async () => {
		const marker = join(tempDir("bootstrap-pid-"), "pid");
		const repo = makeRepo(bunRepo({ typecheck: `sh -c 'trap "" TERM INT; echo $$ > ${marker}; sleep 60'` }));
		const report = await bootstrap({ repo, limits: { includeSec: 1, maxSec: 2 } });
		expect(report.verdicts[0].reason).toBe("timed out after 2 s");
		expect(await dies(await pidFrom(marker))).toBe(true);
	});

	test("the default limit of a candidate is 20 s: one that runs longer is cut there, not at 120 s", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "sleep 30" }));
		const started = performance.now();
		const report = await bootstrap({ repo });
		expect(report.verdicts[0].reason).toBe("timed out after 20 s");
		expect(performance.now() - started).toBeLessThan(25_000);
	});

	test("a candidate that leaves a background process behind has it killed when the candidate ends", async () => {
		const marker = join(tempDir("bootstrap-pid-"), "pid");
		const repo = makeRepo(bunRepo({ typecheck: `sh -c 'sleep 60 & echo $! > ${marker}'` }));
		const report = await bootstrap({ repo });
		expect(report.verdicts[0].included).toBe(true);
		expect(await dies(await pidFrom(marker))).toBe(true);
	});

	test("a candidate gets no standard input: one that reads it ends at once instead of waiting for the bootstrap", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "cat" }));
		const report = await bootstrap({ repo, limits: { includeSec: 5, maxSec: 8 } });
		expect(report.verdicts[0]).toMatchObject({ included: true });
		expect(report.verdicts[0].seconds).toBeLessThan(5);
	});

	test("the failure reason carries the last 5 lines of the output and nothing from before them", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "sh -c 'for i in 1 2 3 4 5 6 7 8; do echo line$i; done; exit 3'" }));
		const reason = (await bootstrap({ repo })).verdicts[0].reason?.split("\n") ?? [];
		expect(reason.slice(0, 1)).toEqual(["fails now"]);
		expect(reason.slice(1)).toContain("line8");
		expect(reason.slice(1)).not.toContain("line3");
		expect(reason).toHaveLength(6);
	});

	test("what a candidate writes to standard error is kept as well", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo out; echo oops >&2; exit 1" }));
		const reason = (await bootstrap({ repo })).verdicts[0].reason ?? "";
		expect(reason).toContain("out");
		expect(reason).toContain("oops");
	});

	test("aborting the signal kills the running candidate's process group, rejects, and writes nothing", async () => {
		const marker = join(tempDir("bootstrap-pid-"), "pid");
		const repo = makeRepo(bunRepo({ typecheck: sleeper(marker) }));
		const controller = new AbortController();
		const pending = bootstrap({ repo, signal: controller.signal });
		const pid = await pidFrom(marker);
		controller.abort(new Error("stop now"));
		await expect(pending).rejects.toThrow("stop now");
		expect(await dies(pid, 1_000)).toBe(true);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
	});

	test("a signal that is already aborted rejects before any candidate runs", async () => {
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: `echo run >> ${counter}` }));
		const controller = new AbortController();
		controller.abort(new Error("early"));
		await expect(bootstrap({ repo, signal: controller.signal })).rejects.toThrow();
		expect(runs(counter)).toBe(0);
	});

	for (const name of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		test(`${name} to the command line kills the running candidate's process group and exits 1`, async () => {
			const marker = join(tempDir("bootstrap-pid-"), "pid");
			const repo = makeRepo(bunRepo({ typecheck: sleeper(marker) }));
			const proc = Bun.spawn([process.execPath, CLI, repo], { env: { ...process.env, DONE_GATE_STATE_DIR: state }, stdout: "pipe", stderr: "pipe" });
			const pid = await pidFrom(marker);
			proc.kill(name);
			const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
			expect(code).toBe(1);
			expect(err).toContain(`interrupted by ${name}`);
			expect(await dies(pid, 1_000)).toBe(true);
			expect(existsSync(join(repo, ".omp"))).toBe(false);
		});
	}

	test("a gate file that appears while the candidates run is not overwritten", async () => {
		const marker = join(tempDir("bootstrap-pid-"), "go");
		const own = '{ "checks": [] }\n';
		const repo = makeRepo(bunRepo({ typecheck: `sh -c 'echo $$ > ${marker}; sleep 1'` }));
		const pending = bootstrap({ repo });
		await pidFrom(marker);
		put(repo, { ".omp/gate.json": own });
		const report = await pending;
		expect(report.result).toBe("exists");
		expect(report.created).toEqual([]);
		expect(gateOf(repo)).toBe(own);
		expect(existsSync(join(repo, ".omp", "lint"))).toBe(false);
	});

	test("the files under .omp are written after the candidates have run, not before", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "test ! -e .omp" }));
		const report = await bootstrap({ repo });
		expect(report.verdicts[0].included).toBe(true);
		expect(existsSync(join(repo, ".omp", "gate.json"))).toBe(true);
	});

	test("the budget of the whole calibration cuts the candidate that is running and excludes the ones left, as budget", async () => {
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: "sleep 1.2", lint: "sleep 30", test: `echo run >> ${counter}` }));
		const started = performance.now();
		const report = await bootstrap({ repo, limits: { includeSec: 5, maxSec: 20, budgetSec: 2 } });
		expect(performance.now() - started).toBeLessThan(6_000);
		expect(report.result).toBe("created");
		expect(report.verdicts.map(verdict => [verdict.candidate.name, verdict.included, verdict.reason])).toEqual([
			["typecheck", true, undefined],
			["lint", false, "budget"],
			["test", false, "budget"],
		]);
		expect(runs(counter)).toBe(0);
		expect(readGateFile(repo).checks.map(check => check.name)).toEqual(["typecheck"]);
	});
});

describe("environment failures are not answers", () => {
	const missing = (report: BootstrapReport, repo: string): void => {
		expect(report.result).toBe("environment-missing");
		expect(report.created).toEqual([]);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
	};

	test("a candidate that exits 127 next to a passing one: the gate file has the passing one, the report has a line for the missing one, the state names it", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo fine", test: "exit 127" }));
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(report.verdicts.map(verdict => [verdict.candidate.name, verdict.included])).toEqual([
			["typecheck", true],
			["test", false],
		]);
		const lines = report.verdicts[1].reason?.split("\n") ?? [];
		expect(lines[0]).toBe("environment");
		expect(lines.at(-1)).toBe("install it and run the script again to add it");
		expect(readGateFile(repo).checks.map(check => check.name)).toEqual(["typecheck"]);
		expect(entryOf(repo)).toMatchObject({ result: "created", included: ["typecheck"], missing: ["test"] });
		expect(await needsBootstrap(repo)).toBe(false);
	});

	test("running the script again once the tool is there calibrates just the missing check and adds it to the gate file", async () => {
		const marker = join(tempDir("bootstrap-ready-"), "ready");
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: `echo run >> ${counter}`, test: `test -f ${marker} || exit 127` }));
		expect((await bootstrap({ repo })).result).toBe("created");
		writeFileSync(marker, "");
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(report.verdicts.map(verdict => verdict.candidate.name)).toEqual(["test"]);
		expect(runs(counter)).toBe(1);
		expect(readGateFile(repo).checks.map(check => check.name)).toEqual(["typecheck", "test"]);
		expect(entryOf(repo)).toMatchObject({ result: "created", included: ["typecheck", "test"], missing: [] });
	});

	test("exit 126, exit 127 and a script that calls a tool that is not installed are environment-missing when nothing else passed: nothing is written or recorded, so the question stays open", async () => {
		const scripts: Record<string, string> = { "exit 126": "exit 126", "exit 127": "exit 127", "missing tool": "definitely-not-an-installed-tool --check" };
		for (const [label, script] of Object.entries(scripts)) {
			const repo = makeRepo(bunRepo({ test: script }));
			const report = await bootstrap({ repo });
			expect({ label, reason: report.verdicts[0].reason?.split("\n")[0] }).toEqual({ label, reason: "environment" });
			missing(report, repo);
			expect(await needsBootstrap(repo)).toBe(true);
		}
	});

	test("the output says which command was missing", async () => {
		const repo = makeRepo(bunRepo({ test: "echo 'sh: vitest: command not found'; exit 127" }));
		const reason = (await bootstrap({ repo })).verdicts[0].reason?.split("\n") ?? [];
		expect(reason[0]).toBe("environment");
		expect(reason).toContain("sh: vitest: command not found");
	});

	test("output that says a command was not found is a plain failure with any exit status but 126 and 127: an answer that is recorded", async () => {
		const outputs: Record<string, string> = {
			"bash style": "echo 'bash: tsc: command not found'; exit 1",
			"dash style": "echo 'sh: 1: tsc: not found'; exit 2",
			"make style": "echo 'make: *** [check] Error 127'; exit 2",
			"node style": "echo 'Error: spawn tsc ENOENT'; exit 1",
		};
		for (const [label, script] of Object.entries(outputs)) {
			const repo = makeRepo(bunRepo({ test: script }));
			const report = await bootstrap({ repo });
			expect({ label, result: report.result, reason: report.verdicts[0].reason?.split("\n")[0] }).toEqual({ label, result: "nothing-passed", reason: "fails now" });
			expect(entryOf(repo)).toMatchObject({ result: "nothing-passed" });
		}
	});

	test("a passing candidate that mentions a missing command is included, and a failing one that mentions `not found` is a plain failure", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo 'tsc: command not found' ; true", test: "echo 'expected: not found'; exit 1" }));
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(report.verdicts.map(verdict => [verdict.candidate.name, verdict.included, verdict.reason?.split("\n")[0]])).toEqual([
			["typecheck", true, undefined],
			["test", false, "fails now"],
		]);
		expect(entryOf(repo)).toMatchObject({ result: "created", included: ["typecheck"] });
	});

	test("an environment result does not touch an entry that is already recorded", async () => {
		const repo = makeRepo(bunRepo({ test: "exit 1" }));
		await bootstrap({ repo });
		const recorded = stateText();
		put(repo, { "package.json": pkg({ test: "exit 127" }) });
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "the test script needs a tool");
		const report = await bootstrap({ repo });
		expect(report.result).toBe("environment-missing");
		expect(report.created).toEqual([]);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(stateText()).toBe(recorded);
	});

	test("with the dependencies in place the same repo is calibrated through its linked node_modules: the answer is recorded and covers the install", async () => {
		const repo = makeRepo({ ...bunRepo({ test: "needs-a-local-tool" }), ".gitignore": "node_modules/\n" });
		missing(await bootstrap({ repo }), repo);
		expect(await needsBootstrap(repo)).toBe(true);
		mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
		writeFileSync(join(repo, "node_modules", ".bin", "needs-a-local-tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(report.verdicts[0].included).toBe(true);
		expect(entryOf(repo)).toMatchObject({ result: "created" });
	});

	test("the command line prints the missing check with how to add it next to the created gate file, exit 0", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo fine", test: "exit 127" }));
		const result = await cli(repo);
		expect(result.code).toBe(0);
		expect(result.out.split("\n")[0]).toBe(`bootstrap ${repo}: created`);
		expect(result.out).toContain("    environment");
		expect(result.out).toContain("install it and run the script again to add it");
		expect(result.out).toContain("  .omp/gate.json");
		expect(readGateFile(repo).checks.map(check => check.name)).toEqual(["typecheck"]);
	});

	test("the command line, when only missing checks are left, says nothing was written or recorded, exit 0", async () => {
		const repo = makeRepo(bunRepo({ test: "exit 127" }));
		const result = await cli(repo);
		expect(result.code).toBe(0);
		expect(result.out.split("\n")[0]).toBe(`bootstrap ${repo}: environment-missing`);
		expect(result.out).toContain("    environment");
		expect(result.out).toContain("nothing was written or recorded and the gate asks again");
		expect(result.out).not.toContain("created:");
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
	});
});

describe("calibration leaves the tree as it found it", () => {
	test("a lint that rewrites a tracked file and writes a new one is excluded as `changes files`, both are put back, and git status is as it was", async () => {
		const repo = fixerRepo();
		const report = await bootstrap({ repo });
		expect(report.result).toBe("nothing-passed");
		expect(report.verdicts[0].included).toBe(false);
		expect(report.verdicts[0].reason?.split("\n")[0]).toBe("changes files: src/a.ts, src/generated.ts");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(readFileSync(join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
		expect(existsSync(join(repo, "src", "generated.ts"))).toBe(false);
		expect(entryOf(repo)).toMatchObject({ result: "nothing-passed" });
	});

	test("--dry-run leaves git status unchanged as well, and still writes nothing in the repo or the state", async () => {
		const repo = fixerRepo();
		const report = await bootstrap({ repo, dryRun: true });
		expect(report.verdicts[0].reason?.split("\n")[0]).toBe("changes files: src/a.ts, src/generated.ts");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
		const result = await cli(repo, "--dry-run");
		expect(result.code).toBe(0);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	test("the user's own uncommitted work is neither run nor touched: the candidate sees HEAD, and the tree is byte for byte as it was", async () => {
		const repo = fixerRepo({ "notes.txt": "tracked notes\n", ".gitignore": "dist/\n" });
		put(repo, { "src/a.ts": "export const a = 1;\nuser edit\n", "scratch.txt": "mine\n", "scripts/fix.sh": `${FIXER}printf 'gone\\n' > scratch.txt\nrm notes.txt\n`, "dist/out.js": "built\n" });
		const status = git(repo, "status", "--porcelain");
		const before = snapshot(repo);
		expect(status).toContain("scratch.txt");
		const report = await bootstrap({ repo });
		expect(report.verdicts[0].reason?.split("\n")).toEqual(["changes files: src/a.ts, src/generated.ts"]);
		expect(git(repo, "status", "--porcelain")).toBe(status);
		expect(snapshot(repo)).toEqual(before);
	});

	test("a candidate that rewrites a file the user left dirty finds HEAD's version of it for the next candidate, and the user's file stays as it is", async () => {
		const repo = makeRepo({ ...bunRepo({ typecheck: "echo changed > data.txt", lint: "test \"$(cat data.txt)\" = original" }), "data.txt": "original\n" });
		put(repo, { "data.txt": "user" });
		const report = await bootstrap({ repo });
		expect(report.verdicts.map(verdict => [verdict.candidate.name, verdict.included])).toEqual([
			["typecheck", false],
			["lint", true],
		]);
		expect(readFileSync(join(repo, "data.txt"), "utf8")).toBe("user");
	});

	test("up to five paths are named, the rest counted", async () => {
		const files = Array.from({ length: 8 }, (_, i) => `out/f${i}.txt`);
		const repo = makeRepo(bunRepo({ lint: `mkdir -p out && touch ${files.join(" ")}` }));
		const report = await bootstrap({ repo });
		expect(report.verdicts[0].reason?.split("\n")[0]).toBe("changes files: out/f0.txt, out/f1.txt, out/f2.txt, out/f3.txt, out/f4.txt, and 3 more");
		for (const file of files) expect(existsSync(join(repo, file))).toBe(false);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	test("a candidate that fails and also changed files is put back and says both", async () => {
		const repo = makeRepo({ ...bunRepo({ lint: "echo broken > src/a.ts; exit 1" }), "src/a.ts": "export const a = 1;\n" });
		const report = await bootstrap({ repo });
		const lines = report.verdicts[0].reason?.split("\n") ?? [];
		expect(lines[0]).toBe("fails now");
		expect(lines).toContain("changes files: src/a.ts");
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	test("a candidate that changed files and also timed out is put back", async () => {
		const repo = makeRepo({ ...bunRepo({ lint: "echo broken > src/a.ts; sleep 30" }), "src/a.ts": "export const a = 1;\n" });
		const report = await bootstrap({ repo, limits: { includeSec: 1, maxSec: 2 } });
		expect(report.verdicts[0].reason?.split("\n").slice(0, 2)).toEqual(["timed out after 2 s", "changes files: src/a.ts"]);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	test("files git ignores are not looked at, so a build directory does not exclude the candidate and never reaches the user's tree", async () => {
		const repo = makeRepo({ ...bunRepo({ typecheck: "mkdir -p dist && echo built > dist/out.js" }), ".gitignore": "dist/\n" });
		const report = await bootstrap({ repo });
		expect(report.verdicts[0]).toMatchObject({ included: true });
		expect(existsSync(join(repo, "dist"))).toBe(false);
	});

	test("the user's .omp is left alone, and what a candidate writes under .omp counts as a change like any other", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "mkdir -p .omp/lint && echo x > .omp/lint/extra.txt && echo y > .omp/note.txt" }));
		put(repo, { ".omp/lint/marker.txt": "mine\n" });
		const before = snapshot(repo);
		const report = await bootstrap({ repo });
		expect(report.verdicts[0].reason?.split("\n")).toEqual(["changes files: .omp/lint/extra.txt, .omp/note.txt"]);
		expect(snapshot(repo)).toEqual(before);
	});

	test("too many changed files are named five at a time and counted, and none of them reaches the user's tree", async () => {
		const repo = makeRepo(bunRepo({ lint: "mkdir -p out && i=0 && while [ $i -lt 205 ]; do echo $i > out/f$i.txt; i=$((i+1)); done" }));
		const report = await bootstrap({ repo, dryRun: true });
		expect(report.verdicts[0].reason?.split("\n")).toEqual(["changes files: out/f0.txt, out/f1.txt, out/f10.txt, out/f100.txt, out/f101.txt, and 200 more"]);
		expect(existsSync(join(repo, "out"))).toBe(false);
	});

	test("a signal that ends the run in the middle of a candidate still puts the files back", async () => {
		const marker = join(tempDir("bootstrap-pid-"), "pid");
		const repo = makeRepo({ ...bunRepo({ lint: `sh -c 'echo broken > src/a.ts; echo new > src/new.ts; echo $$ > ${marker}; sleep 60'` }), "src/a.ts": "export const a = 1;\n" });
		const controller = new AbortController();
		const pending = bootstrap({ repo, signal: controller.signal });
		await pidFrom(marker);
		controller.abort(new Error("stop now"));
		await expect(pending).rejects.toThrow("stop now");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(worktrees(repo)).toHaveLength(1);
		expect(readFileSync(join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
	});

	test("a candidate that leaves the tree alone is included and the user's dirty file is as it was", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok", test: "echo ok" }));
		put(repo, { "dirty.txt": "user\n" });
		const report = await bootstrap({ repo });
		expect(report.verdicts.map(verdict => verdict.included)).toEqual([true, true]);
		expect(readFileSync(join(repo, "dirty.txt"), "utf8")).toBe("user\n");
	});
});

describe("calibration runs in a disposable worktree of HEAD", () => {
	test("after calibration the user's tree is byte-identical: git status, every file and directory, and no worktree or calibrate directory is left", async () => {
		const repo = makeRepo({ ...bunRepo({ lint: "sh scripts/fix.sh", typecheck: "mkdir -p dist && echo built > dist/out.js", test: "echo ok" }), "scripts/fix.sh": FIXER, "src/a.ts": "export const a = 1;\n", ".gitignore": "dist/\nnode_modules/\n" });
		put(repo, { "src/a.ts": "export const a = 1;\nuser edit\n", "scratch.txt": "mine\n", "dist/old.js": "old\n", "node_modules/pkg/index.js": "module.exports = 1;\n" });
		const status = git(repo, "status", "--porcelain");
		const before = snapshot(repo);
		const report = await bootstrap({ repo, dryRun: true });
		expect(report.verdicts.map(verdict => [verdict.candidate.name, verdict.included])).toEqual([
			["typecheck", true],
			["lint", false],
			["test", true],
		]);
		expect(git(repo, "status", "--porcelain")).toBe(status);
		expect(snapshot(repo)).toEqual(before);
		expect(worktrees(repo)).toHaveLength(1);
		expect(existsSync(join(state, "calibrate"))).toBe(false);
	});

	test("the same when the bootstrap process is SIGKILLed during a candidate: the tree is byte-identical and no candidate process survives it for 2 s", async () => {
		const pids = tempDir("bootstrap-pid-");
		const script = `sh -c 'trap "" TERM INT HUP; echo dirty > src/a.ts; echo new > src/new.ts; sleep 120 & echo $! > ${pids}/sleep; echo $$ > ${pids}/sh; wait'`;
		const repo = makeRepo({ ...bunRepo({ typecheck: script }), "src/a.ts": "export const a = 1;\n" });
		put(repo, { "src/a.ts": "export const a = 1;\nuser edit\n", "scratch.txt": "mine\n" });
		const status = git(repo, "status", "--porcelain");
		const before = snapshot(repo);
		const proc = Bun.spawn([process.execPath, CLI, repo], { env: { ...process.env, DONE_GATE_STATE_DIR: state }, stdout: "pipe", stderr: "pipe" });
		const candidates = [await pidFrom(join(pids, "sleep")), await pidFrom(join(pids, "sh"))];
		proc.kill("SIGKILL");
		await proc.exited;
		for (const pid of candidates) expect({ pid, gone: await dies(pid, 2_000) }).toEqual({ pid, gone: true });
		expect(git(repo, "status", "--porcelain")).toBe(status);
		expect(snapshot(repo)).toEqual(before);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
	});

	test("a leftover calibrate worktree older than an hour is removed by the next run and `git worktree list` no longer shows it; a younger one stays", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const root = join(state, "calibrate");
		mkdirSync(root, { recursive: true });
		const stale = join(root, "1-stale");
		const fresh = join(root, "2-fresh");
		for (const dir of [stale, fresh]) git(repo, "worktree", "add", "-q", "--detach", dir, "HEAD");
		const old = Date.now() / 1000 - 2 * 3600;
		utimesSync(stale, old, old);
		expect(worktrees(repo)).toHaveLength(3);
		expect((await bootstrap({ repo })).result).toBe("created");
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(worktrees(repo)).toHaveLength(2);
		expect(git(repo, "worktree", "list")).not.toContain("1-stale");
		expect(git(repo, "worktree", "list")).toContain("2-fresh");
	});

	test("a post-checkout hook of the repo does not run when the calibration worktree is made", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const marker = join(tempDir("bootstrap-hook-"), "ran");
		writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
		git(repo, "worktree", "add", "-q", "--detach", join(tempDir("bootstrap-control-"), "checkout"), "HEAD");
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		const report = await bootstrap({ repo });
		expect(report.result).toBe("created");
		expect(existsSync(marker)).toBe(false);
	});

	test("CARGO_TARGET_DIR of a candidate points inside the calibrate worktree, whatever the environment says", async () => {
		const out = join(tempDir("bootstrap-env-"), "target-dir");
		const repo = makeRepo(bunRepo({ typecheck: `printf %s "$CARGO_TARGET_DIR" > ${out}` }));
		const saved = process.env.CARGO_TARGET_DIR;
		process.env.CARGO_TARGET_DIR = "/somewhere/else/target";
		try {
			expect((await bootstrap({ repo })).verdicts[0].included).toBe(true);
		} finally {
			if (saved === undefined) delete process.env.CARGO_TARGET_DIR;
			else process.env.CARGO_TARGET_DIR = saved;
		}
		const prefix = `${join(state, "calibrate")}/`;
		const value = readFileSync(out, "utf8");
		expect(value.startsWith(prefix)).toBe(true);
		expect(value.slice(prefix.length).split("/")).toEqual([expect.any(String), ".calibrate-target"]);
		expect(value.startsWith(repo)).toBe(false);
	});
});

describe("--dry-run", () => {
	test("runs the candidates and writes nothing, in the repo or in the state directory", async () => {
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: `echo run >> ${counter}`, test: "exit 1" }));
		const report = await bootstrap({ repo, dryRun: true });
		expect(report.result).toBe("created");
		expect(report.created).toEqual([]);
		expect(report.verdicts.map(verdict => verdict.included)).toEqual([true, false]);
		expect(runs(counter)).toBe(1);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(readdirSync(state)).toEqual([]);
		expect(await needsBootstrap(repo)).toBe(true);
	});

	test("also writes no state entry when nothing passes", async () => {
		const repo = makeRepo({ "README.md": "x\n" });
		expect((await bootstrap({ repo, dryRun: true })).result).toBe("nothing-passed");
		expect(readdirSync(state)).toEqual([]);
	});

	test("the command line prints what a real run would do and exits 0", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok", test: "echo boom; exit 1" }));
		const result = await cli(repo, "--dry-run");
		expect(result.code).toBe(0);
		expect(result.out).toContain("dry run");
		expect(result.out).toContain("typecheck: bun run typecheck");
		expect(result.out).toContain("test: bun run test");
		expect(result.out).toContain("A real run would write .omp/gate.json");
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(readdirSync(state)).toEqual([]);
	});
});

describe("command line", () => {
	test("prints what was included, what was excluded and why, and what was created; exits 0", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok", test: "echo boom; exit 1" }));
		const result = await cli(repo);
		expect(result.code).toBe(0);
		const lines = result.out.split("\n");
		expect(lines[0]).toBe(`bootstrap ${repo}: created`);
		expect(lines).toContain("included:");
		expect(lines.some(line => line.startsWith("  typecheck: bun run typecheck ("))).toBe(true);
		expect(lines).toContain("excluded:");
		expect(lines).toContain("  test: bun run test");
		expect(lines).toContain("    fails now");
		expect(lines.some(line => line.includes("boom"))).toBe(true);
		expect(lines).toContain("created:");
		expect(lines).toContain("  .omp/gate.json");
		expect(gateOf(repo)).toContain('"typecheck"');
	});

	test("nothing-passed prints the line that says the gate asks again when manifests change", async () => {
		const result = await cli(makeRepo({ "README.md": "x\n" }));
		expect(result.code).toBe(0);
		expect(result.out.split("\n")).toContain("No check passes yet; the gate asks again when the repo's manifests change.");
		expect(result.out).toContain("nothing-passed");
		const failing = await cli(makeRepo(bunRepo({ test: "exit 1" })));
		expect(failing.code).toBe(0);
		expect(failing.out).toContain("fails now");
		expect(failing.out.split("\n")).toContain("No check passes yet; the gate asks again when the repo's manifests change.");
	});

	test("bad usage, a path that is not a repository and a subdirectory of one exit 2 and record nothing", async () => {
		const plain = tempDir("bootstrap-plain-");
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		mkdirSync(join(repo, "src"));
		const bad = [[], [plain], [join(plain, "missing")], [repo, "--unknown"], [repo, "--dry-run", "--dry-run"], [repo, plain], ["--dry-run"], [join(repo, "src")]];
		for (const args of bad) expect({ args, code: (await cli(...args)).code }).toEqual({ args, code: 2 });
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		await expect(bootstrap({ repo: plain })).rejects.toThrow("not a git repository");
		await expect(declineBootstrap(plain)).rejects.toThrow("not a git repository");
		await expect(undoDeclineBootstrap(plain)).rejects.toThrow("not a git repository");
	});
});

describe("the user's decline", () => {
	test("declineBootstrap records the user's decline: needsBootstrap is false for every worktree and the repo is untouched", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const second = worktree(repo);
		await declineBootstrap(repo);
		expect(await needsBootstrap(repo)).toBe(false);
		expect(await needsBootstrap(second)).toBe(false);
		expect(declineOf(repo)).toMatchObject({ result: "declined", included: [], excluded: [] });
		expect(typeof declineOf(repo)?.manifests).toBe("string");
		expect(Object.keys(entries())).toEqual([realpathSync(join(repo, ".git"))]);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	test("a repo reached through a symlink shares the decline of its real path", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const link = join(tempDir("bootstrap-link-"), "repo");
		symlinkSync(repo, link);
		await declineBootstrap(link);
		expect(declineOf(repo)).toMatchObject({ result: "declined" });
		expect(await needsBootstrap(repo)).toBe(false);
		expect(await needsBootstrap(link)).toBe(false);
	});

	test("the script refuses in a declined repo, in any of its checkouts: report declined, no candidate runs, the entry stays", async () => {
		const counter = counterIn();
		const repo = makeRepo(bunRepo({ typecheck: `echo run >> ${counter}` }));
		const second = worktree(repo);
		await declineBootstrap(repo);
		const recorded = stateText();
		for (const checkout of [repo, second]) {
			expect(await bootstrap({ repo: checkout })).toEqual({ repo: checkout, result: "declined", verdicts: [], created: [] });
			expect(await bootstrap({ repo: checkout, dryRun: true })).toEqual({ repo: checkout, result: "declined", verdicts: [], created: [] });
		}
		expect(runs(counter)).toBe(0);
		expect(stateText()).toBe(recorded);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		expect(await needsBootstrap(second)).toBe(false);
	});

	test("the command line exits 3 and says only the user can undo it with /gate-decline undo", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		await declineBootstrap(repo);
		const recorded = stateText();
		for (const flags of [[], ["--dry-run"]]) {
			const result = await cli(repo, ...flags);
			expect(result.code).toBe(3);
			expect(result.err).toContain("declined by the user; only the user can undo it with /gate-decline undo");
			expect(result.out).toBe("");
		}
		expect(stateText()).toBe(recorded);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
	});

	test("undoing the decline removes the entry, says whether there was one, and asks again", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const second = worktree(repo);
		expect(await undoDeclineBootstrap(repo)).toBe(false);
		expect(existsSync(join(state, "bootstrap.json"))).toBe(false);
		await declineBootstrap(repo);
		expect(await undoDeclineBootstrap(second)).toBe(true);
		expect(entries()).toEqual({});
		expect(await needsBootstrap(repo)).toBe(true);
		expect(await needsBootstrap(second)).toBe(true);
		expect((await bootstrap({ repo })).result).toBe("created");
		expect(await undoDeclineBootstrap(repo)).toBe(false);
	});

	test("undoing a decline keeps the checkouts' own entries", async () => {
		const repo = makeRepo(bunRepo({ test: "exit 1" }));
		await bootstrap({ repo });
		await declineBootstrap(repo);
		expect(Object.keys(entries())).toHaveLength(2);
		await undoDeclineBootstrap(repo);
		expect(Object.keys(entries())).toEqual([realpathSync(repo)]);
		expect(await needsBootstrap(repo)).toBe(false);
	});
});

describe("state file", () => {
	test("concurrent writers in one process keep each other's entries", async () => {
		const repos = Array.from({ length: 12 }, () => makeRepo({ "README.md": "x\n" }));
		await Promise.all(repos.map(repo => declineBootstrap(repo)));
		expect(Object.keys(entries())).toHaveLength(12);
		for (const repo of repos) expect(await needsBootstrap(repo)).toBe(false);
		expect(readdirSync(state)).toEqual(["bootstrap.json"]);
	});

	test("concurrent command lines keep each other's entries", async () => {
		const repos = Array.from({ length: 6 }, () => makeRepo({ "README.md": "x\n" }));
		const results = await Promise.all(repos.map(repo => cli(repo)));
		expect(results.map(result => result.code)).toEqual([0, 0, 0, 0, 0, 0]);
		expect(Object.keys(entries())).toHaveLength(6);
		expect(readdirSync(state)).toEqual(["bootstrap.json"]);
	});

	test("entries of other repos are kept as they are, unknown fields included", async () => {
		const foreign = { at: "then", result: "created", included: ["x"], excluded: [], manifests: "m", gateSha256: "h", future: { kept: true } };
		writeFileSync(join(state, "bootstrap.json"), JSON.stringify({ "/somewhere/else": foreign }));
		const repo = makeRepo({ "README.md": "x\n" });
		await bootstrap({ repo });
		expect(entries()["/somewhere/else"]).toEqual(foreign);
		expect(entryOf(repo)).toMatchObject({ result: "nothing-passed" });
	});

	test("a state file that does not parse counts as empty and is replaced by the next write", async () => {
		writeFileSync(join(state, "bootstrap.json"), "{ not json");
		const repo = makeRepo({ "README.md": "x\n" });
		expect(await needsBootstrap(repo)).toBe(true);
		await declineBootstrap(repo);
		expect(await needsBootstrap(repo)).toBe(false);
		expect(Object.keys(entries())).toHaveLength(1);
	});

	test("an entry of an unknown shape counts as no entry", async () => {
		const repo = makeRepo({ "README.md": "x\n" });
		writeFileSync(join(state, "bootstrap.json"), JSON.stringify({ [realpathSync(join(repo, ".git"))]: { result: "declined" }, [realpathSync(repo)]: { result: "nothing-passed" } }));
		expect(await needsBootstrap(repo)).toBe(true);
	});

	test("a lock left by a crashed writer does not block, and a lock that is held is waited for", async () => {
		const repo = makeRepo({ "README.md": "x\n" });
		const lock = join(state, "bootstrap.json.lock");
		mkdirSync(lock);
		const old = Date.now() / 1000 - 600;
		utimesSync(lock, old, old);
		await declineBootstrap(repo);
		expect(existsSync(lock)).toBe(false);
		expect(await needsBootstrap(repo)).toBe(false);
		mkdirSync(lock);
		setTimeout(() => rmSync(lock, { recursive: true, force: true }), 300);
		const other = makeRepo({ "README.md": "y\n" });
		await declineBootstrap(other);
		expect(Object.keys(entries())).toHaveLength(2);
		expect(existsSync(lock)).toBe(false);
	});

	test("a state file that is a FIFO is an error at once, never a blocking read", async () => {
		const repo = makeRepo({ "README.md": "x\n" });
		const fifo = join(state, "bootstrap.json");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		await expect(needsBootstrap(repo)).rejects.toThrow("is not a regular file");
		await expect(declineBootstrap(repo)).rejects.toThrow("is not a regular file");
		await expect(undoDeclineBootstrap(repo)).rejects.toThrow("is not a regular file");
	});

	test("a directory or a symlink in place of the state file is an error as well", async () => {
		const repo = makeRepo({ "README.md": "x\n" });
		mkdirSync(join(state, "bootstrap.json"));
		await expect(needsBootstrap(repo)).rejects.toThrow("is not a regular file");
		rmSync(join(state, "bootstrap.json"), { recursive: true });
		writeFileSync(join(state, "real.json"), "{}");
		symlinkSync("real.json", join(state, "bootstrap.json"));
		await expect(needsBootstrap(repo)).rejects.toThrow("is not a regular file");
	});

	test("aborting the question stops it: needsBootstrap rejects for a signal that has already fired", async () => {
		const repo = makeRepo({ "README.md": "x\n" });
		const controller = new AbortController();
		controller.abort(new Error("late"));
		await expect(needsBootstrap(repo, controller.signal)).rejects.toThrow();
	});

	test("when the state cannot be written the script writes no repo file, prints the report with the error and exits 1", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok", test: "exit 1" }));
		mkdirSync(join(state, "bootstrap.json"));
		const result = await cli(repo);
		expect(result.code).toBe(1);
		expect(result.err).toContain("is not a regular file");
		expect(result.out.split("\n")[0]).toBe(`bootstrap ${repo}: created (not written)`);
		expect(result.out).toContain("typecheck: bun run typecheck");
		expect(result.out).toContain("test: bun run test");
		expect(result.out).toContain("Nothing was written or recorded: the state could not be written.");
		expect(existsSync(join(repo, ".omp"))).toBe(false);
	});

	test("a state directory nobody may write to: calibration cannot start, so the script rejects and exits 1 and writes no repo file; with nothing to calibrate the report carries the error", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		const none = makeRepo({ "README.md": "x\n" });
		const frozen = join(tempDir("bootstrap-frozen-"), "state");
		mkdirSync(frozen, { mode: 0o500 });
		process.env.DONE_GATE_STATE_DIR = frozen;
		await expect(bootstrap({ repo })).rejects.toThrow("EACCES");
		expect((await cli(repo)).code).toBe(1);
		expect(existsSync(join(repo, ".omp"))).toBe(false);
		const nothing = await bootstrap({ repo: none });
		expect(nothing.result).toBe("nothing-passed");
		expect(nothing.error).toBeDefined();
		const result = await cli(none);
		expect(result.code).toBe(1);
		expect(result.out).toContain("Nothing was written or recorded");
		await expect(declineBootstrap(none)).rejects.toThrow();
	});

	test("a state that cannot be read does not stop a dry run, which never writes it", async () => {
		const repo = makeRepo(bunRepo({ typecheck: "echo ok" }));
		mkdirSync(join(state, "bootstrap.json"));
		const report = await bootstrap({ repo, dryRun: true });
		expect(report).toMatchObject({ result: "created", created: [] });
		expect(report.error).toBeUndefined();
	});
});

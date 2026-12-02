import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { slugOf } from "../checkouts/slots.ts";
import { importClosure, PERSONAL_EXCEPTIONS, personalHits, ShipError, shipPayload, STICKY_RULE, stripMachineSections, PLACEHOLDER_USERS } from "../ship.ts";

const AGENT_DIR = resolve(import.meta.dir, "../..");
const LOCAL_ONLY_NAMES: readonly string[] = ["node_modules", ".DS_Store", "__pycache__"];
const LOCAL_ONLY_PATHS: readonly string[] = ["harness/logs", "harness/last-omp-version", "harness/model-tiers-state.json"];
const SHIP = resolve(import.meta.dir, "../ship.ts");
const made: string[] = [];

afterAll(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
	const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" });
	if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
	return run.stdout.trim();
}

function commitFiles(files: Record<string, string>, options: { links?: Record<string, string>; executable?: readonly string[] } = {}): string {
	const repo = temp("ship-repo-");
	git(repo, ["init", "-q"]);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
	}
	for (const path of options.executable ?? []) chmodSync(join(repo, path), 0o755);
	for (const [path, target] of Object.entries(options.links ?? {})) {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		symlinkSync(target, join(repo, path));
	}
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", "fixture"]);
	return repo;
}

function copyAgentTree(from: string, to: string, prefix = ""): void {
	for (const entry of readdirSync(join(from, prefix), { withFileTypes: true })) {
		const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
		if (LOCAL_ONLY_NAMES.includes(entry.name) || LOCAL_ONLY_PATHS.includes(path)) continue;
		const target = join(to, path);
		if (entry.isDirectory()) {
			mkdirSync(target, { recursive: true });
			copyAgentTree(from, to, path);
		} else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(join(from, path)), target);
		else copyFileSync(join(from, path), target);
	}
}

function commitWorkingTree(): string {
	const repo = temp("ship-tree-");
	git(repo, ["init", "-q"]);
	mkdirSync(join(repo, "agent"));
	copyAgentTree(AGENT_DIR, join(repo, "agent"));
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", "working tree"]);
	return repo;
}

function filesUnder(root: string, prefix = ""): string[] {
	return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
		const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
		return entry.isDirectory() ? filesUnder(root, path) : [path];
	});
}

const source = commitWorkingTree();
const out = join(temp("ship-out-"), "payload");
const shipped = shipPayload({ repo: source, rev: "HEAD", out });

test("the shipped AGENTS.md drops the This machine section and keeps the other sections", () => {
	const text = readFileSync(join(out, "AGENTS.md"), "utf8");
	expect(text).not.toContain("# This machine");
	for (const heading of ["# Working Style", "# Environment", "# Accuracy", "# Output"]) expect(text).toContain(heading);
	expect(text).toContain("Config files, memory, and agent instructions are written in English");
	expect(text).not.toContain("Cloudflare Pages");
	expect(text).not.toContain("Kaku");
});

test("the config, the machine rules, the tests and the evals are not shipped", () => {
	for (const path of ["config.yml", "harness/machine-rules.json", "harness/tests", "harness/evals", "harness/lint-baseline.json"]) expect(existsSync(join(out, path))).toBe(false);
});

test("RULES.md ships as an always-applied rule, since omp reads RULES.md only in its own agent dir", () => {
	expect(existsSync(join(out, "RULES.md"))).toBe(false);
	const rule = readFileSync(join(out, STICKY_RULE), "utf8");
	expect(rule.startsWith("---\n")).toBe(true);
	expect(rule).toContain("\nalwaysApply: true\n---\n# Orchestrator rules");
	expect(shipped.files).toContain(STICKY_RULE);
});

test("SHIPPED_FROM is the full commit id the payload came from", () => {
	expect(readFileSync(join(out, "SHIPPED_FROM"), "utf8")).toBe(`${git(source, ["rev-parse", "HEAD"])}\n`);
	expect(shipped.commit).toBe(git(source, ["rev-parse", "HEAD"]));
});

test("the host can install the harness dependencies from the shipped lockfile", () => {
	for (const path of ["harness/package.json", "harness/bun.lock"]) expect(existsSync(join(out, path))).toBe(true);
});

test("the runtime entry files are shipped and every relative import under them resolves inside the output", () => {
	const entries = ["extensions/done-gate.ts", "extensions/orchestrator-guard.ts", "extensions/harness-tools.ts", "harness/gate/bootstrap.ts"];
	for (const entry of entries) expect(existsSync(join(out, entry))).toBe(true);
	const { reached, missing } = importClosure(out, entries);
	expect(missing).toEqual([]);
	expect(reached.length).toBeGreaterThan(entries.length);
	for (const file of reached) expect(existsSync(join(out, file))).toBe(true);
});

test("a checks file ships only when runtime code imports it", () => {
	const entries = filesUnder(out).filter(file => /^extensions\/[^/]+\.ts$/.test(file) || file === "harness/gate/bootstrap.ts");
	const { reached } = importClosure(out, entries);
	for (const file of filesUnder(out).filter(path => path.startsWith("harness/checks/"))) expect(reached).toContain(file);
});

test("the shipped payload holds no personal value outside the listed exceptions, and every exception is still needed", () => {
	const { hits, allowed } = personalHits(out);
	expect(hits).toEqual([]);
	for (const exception of PERSONAL_EXCEPTIONS) expect(allowed.some(entry => entry.exception === exception)).toBe(true);
});

test("a payload with a planted personal value is refused and no output is left", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "# Working Style\n\n- ok\n", "agent/harness/notes.md": "one\n/Users/someone/x\n" });
	const target = join(temp("ship-refused-"), "payload");
	expect(() => shipPayload({ repo, rev: "HEAD", out: target })).toThrow(/harness\/notes\.md:2: \/Users\//);
	expect(existsSync(target)).toBe(false);
	const cli = spawnSync("bun", [SHIP, target], { cwd: repo, encoding: "utf8" });
	expect(cli.status).toBe(1);
	expect(cli.stderr).toContain("harness/notes.md:2");
});

test("a payload with no personal value ships through the command line and reports the commit", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "# Working Style\n\n- ok\n\n# This machine\n\n- mine\n", "agent/config.yml": "a: 1\n" });
	const target = join(temp("ship-cli-"), "payload");
	const cli = spawnSync("bun", [SHIP, target, "--commit", "HEAD"], { cwd: repo, encoding: "utf8" });
	expect(cli.status).toBe(0);
	expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toBe("# Working Style\n\n- ok\n");
	expect(existsSync(join(target, "config.yml"))).toBe(false);
});

test("a skill's test fixtures are not shipped, so fixture numbers never reach a host's public push check", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "# A\n", "agent/skills/s/SKILL.md": "# s\n", "agent/skills/s/scripts/run.ts": "export {};\n", "agent/skills/s/scripts/test/corpus/out.txt": "seed 590789401470717458\n", "agent/skills/s/scripts/run.test.ts": "export {};\n" });
	const target = join(temp("ship-skill-tests-"), "payload");
	shipPayload({ repo, rev: "HEAD", out: target });
	expect(existsSync(join(target, "skills/s/scripts/run.ts"))).toBe(true);
	expect(existsSync(join(target, "skills/s/scripts/test"))).toBe(false);
	expect(existsSync(join(target, "skills/s/scripts/run.test.ts"))).toBe(false);
});

test("the value check refuses what dotz's push check refuses: a 17 to 20 digit number and a home path, while a placeholder user such as you passes", () => {
	const refused = commitFiles({ "agent/AGENTS.md": "# A\n", "agent/harness/a.md": "seed 590789401470717458\n", "agent/harness/b.md": "/Users/someone/Library\n" });
	expect(() => shipPayload({ repo: refused, rev: "HEAD", out: join(temp("ship-long-"), "payload") })).toThrow(/harness\/a\.md:1: long number[\s\S]*harness\/b\.md:1: \/Users\//);
	const passed = commitFiles({ "agent/AGENTS.md": "# A\n", "agent/harness/a.md": "a path splits into /Users/you/Library and Support\nversion 1234567890123456\n" });
	expect(shipPayload({ repo: passed, rev: "HEAD", out: join(temp("ship-placeholder-"), "payload") }).files).toContain("harness/a.md");
});

test("an output directory that is not empty is refused and left alone", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "x\n" });
	const target = temp("ship-full-");
	writeFileSync(join(target, "keep.txt"), "mine\n");
	expect(() => shipPayload({ repo, rev: "HEAD", out: target })).toThrow(ShipError);
	expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("mine\n");
});

test("runtime code that imports an excluded file stops the ship", () => {
	const repo = commitFiles({ "agent/harness/tests/t.ts": "export {};\n", "agent/extensions/b.ts": 'import "../harness/tests/t.ts";\n' });
	expect(() => shipPayload({ repo, rev: "HEAD", out: join(temp("ship-import-"), "payload") })).toThrow(/imports excluded files: harness\/tests\/t\.ts/);
});

test("stripMachineSections cuts the section to the next top-level heading, ignoring headings inside fences", () => {
	const text = "# A\n\n- a\n\n# This machine\n\n- m\n\n```\n# not a heading\n```\n\n# B\n\n- b\n\n# This machine\n\n- again\n";
	expect(stripMachineSections(text)).toBe("# A\n\n- a\n\n# B\n\n- b\n");
	expect(stripMachineSections("# A\n\n- a\n")).toBe("# A\n\n- a\n");
});

test("stripMachineSections cuts a top-level heading with anything after the words, in any case", () => {
	for (const heading of ["# This machine (macOS)", "# THIS MACHINE", "# this machine - mine", "# This Machine:"]) {
		expect(stripMachineSections(`# A\n\n- a\n\n${heading}\n\n- m\n\n# B\n\n- b\n`)).toBe("# A\n\n- a\n\n# B\n\n- b\n");
	}
	expect(stripMachineSections("# A\n\n# This machinery\n\n- keep\n")).toBe("# A\n\n# This machinery\n\n- keep\n");
});

test("stripMachineSections cuts a second-level machine section to the next heading of the same or a higher level", () => {
	const text = "# A\n\n## This machine\n\n- m\n\n### deeper\n\n- d\n\n## Next\n\n- n\n\n## This machine (linux)\n\n- l\n\n# B\n\n- b\n";
	expect(stripMachineSections(text)).toBe("# A\n\n## Next\n\n- n\n\n# B\n\n- b\n");
});

test("stripMachineSections closes a fence only on the same fence character run that opened it", () => {
	const tilde = "# This machine\n\n```\n~~~\n# This machine\n# Inner\n```\n\n- still cut\n\n# B\n\n- b\n";
	expect(stripMachineSections(tilde)).toBe("# B\n\n- b\n");
	const tick = "# A\n\n~~~\n```\n# This machine\n~~~\n\n- kept\n\n# This machine\n\n- m\n";
	expect(stripMachineSections(tick)).toBe("# A\n\n~~~\n```\n# This machine\n~~~\n\n- kept\n");
	const longer = "# A\n\n````\n```\n# This machine\n````\n\n- kept\n";
	expect(stripMachineSections(longer)).toBe(longer);
});

test("a symbolic link in the archive fails the ship, naming it, and no output is left", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "# A\n", "agent/config.yml": "key: /Users/someone/x\n" }, { links: { "agent/settings.yml": "config.yml" } });
	const target = join(temp("ship-link-"), "payload");
	expect(() => shipPayload({ repo, rev: "HEAD", out: target })).toThrow(ShipError);
	expect(() => shipPayload({ repo, rev: "HEAD", out: target })).toThrow(/settings\.yml/);
	expect(existsSync(target)).toBe(false);
});

test("shipped files get mode 644, or 755 when executable, whatever the umask", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "# A\n", "agent/harness/run.sh": "#!/bin/sh\n", "agent/harness/data.json": "{}\n" }, { executable: ["agent/harness/run.sh"] });
	const target = join(temp("ship-mode-"), "payload");
	const before = process.umask(0o077);
	try {
		shipPayload({ repo, rev: "HEAD", out: target });
	} finally {
		process.umask(before);
	}
	expect(statSync(join(target, "harness/run.sh")).mode & 0o777).toBe(0o755);
	for (const file of ["harness/data.json", "AGENTS.md", "SHIPPED_FROM"]) expect(statSync(join(target, file)).mode & 0o777).toBe(0o644);
});

test("a failed ship removes every directory it created, parents of the output included, and leaves an existing empty output empty", () => {
	const repo = commitFiles({ "agent/AGENTS.md": "# A\n", "agent/harness/notes.md": "/Users/someone/x\n" });
	const base = temp("ship-parents-");
	const deep = join(base, "a", "b", "payload");
	expect(() => shipPayload({ repo, rev: "HEAD", out: deep })).toThrow(ShipError);
	expect(existsSync(join(base, "a"))).toBe(false);
	expect(existsSync(base)).toBe(true);
	const existing = temp("ship-existing-");
	expect(() => shipPayload({ repo, rev: "HEAD", out: existing })).toThrow(ShipError);
	expect(readdirSync(existing)).toEqual([]);
});

test("the personal-value check flags any email address, the login name in a dashed folder name or before @, and Cloudflare account or zone ids, and lets example.com and example.org addresses through", () => {
	const hex = "0123456789abcdef0123456789ABCDEF";
	const dir = temp("ship-values-");
	writeFileSync(
		join(dir, "notes.txt"),
		[
			"mail someone@gmail.com please",
			"fine t@example.com and u@example.org",
			`account_id = "${hex}"`,
			`ZONE: ${hex}`,
			`${hex} is the Account`,
			`a 32 hex run ${hex} with no keyword`,
			`a project folder named -Users-${userInfo().username}-Code`,
			`ssh ${userInfo().username}@host`,
			"",
		].join("\n"),
	);
	const found = personalHits(dir, []).hits.map(hit => `${hit.line}:${hit.pattern}`);
	expect(found).toEqual(["1:email", "3:cloudflare id", "4:cloudflare id", "5:cloudflare id", ...(PLACEHOLDER_USERS.split("|").includes(userInfo().username) ? [] : ["7:user name", "8:user name"])]);
});

const SHIP_FILES = { "agent/AGENTS.md": "# Working Style\n\n- ok\n" };

function fakeOvnfs(rows: readonly { name: string; path: string; source: string }[]): NodeJS.ProcessEnv {
	const dir = temp("ship-fake-");
	writeFileSync(join(dir, "ovnfs"), '#!/bin/sh\ncat "$FAKE_OVNFS_ROWS"\n');
	chmodSync(join(dir, "ovnfs"), 0o755);
	writeFileSync(join(dir, "rows.json"), JSON.stringify({ checkouts: rows }));
	return { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, FAKE_OVNFS_ROWS: join(dir, "rows.json") };
}

function slotOf(folder: string): { slot: string; env: NodeJS.ProcessEnv } {
	const real = realpathSync(folder);
	const slot = join(realpathSync(temp("ship-slots-")), `main-${slugOf(real)}-1`);
	git(dirname(slot), ["clone", "-q", real, slot]);
	return { slot, env: fakeOvnfs([{ name: `main-${slugOf(real)}-1`, path: slot, source: real }]) };
}

function shapedSlotOf(folder: string): { slot: string; env: NodeJS.ProcessEnv } {
	const real = realpathSync(folder);
	const base = realpathSync(temp("ship-shaped-"));
	const name = `main-${slugOf(real)}-1`;
	const slot = join(base, name);
	mkdirSync(join(base, "ovnfs", "git"), { recursive: true });
	git(base, ["clone", "-q", "--separate-git-dir", join(base, "ovnfs", "git", name), real, slot]);
	return { slot, env: fakeOvnfs([{ name, path: slot, source: real }]) };
}

function commitIn(repo: string, file: string): string {
	writeFileSync(join(repo, file), `${file}\n`);
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", file]);
	return git(repo, ["rev-parse", "HEAD"]);
}

function runShip(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
	return spawnSync("bun", [SHIP, ...args], { cwd, env, encoding: "utf8" });
}

test("run from a slot whose HEAD is the folder's, ship ships the folder's commit and says which folder", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const target = join(temp("ship-slot-out-"), "payload");
	const cli = runShip(slot, env, target);
	expect(cli.stderr).toBe("");
	expect(cli.status).toBe(0);
	expect(cli.stdout).toContain(realpathSync(folder));
	const head = git(folder, ["rev-parse", "HEAD"]);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${head}\n`);
	expect(cli.stdout).toContain(head);
});

test("run from a slot that is behind the folder, ship ships the folder's newer HEAD, not the slot's", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const landed = commitIn(folder, "landed.txt");
	const target = join(temp("ship-behind-out-"), "payload");
	const cli = runShip(slot, env, target);
	expect(cli.status).toBe(0);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${landed}\n`);
});

test("run from a slot one commit ahead of the folder, ship refuses, names the slot and the folder, and writes nothing", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	commitIn(slot, "unlanded.txt");
	const base = temp("ship-ahead-out-");
	const target = join(base, "payload");
	const cli = runShip(slot, env, target);
	expect(cli.status).toBe(1);
	expect(cli.stderr).toContain(`main-${slugOf(realpathSync(folder))}-1`);
	expect(cli.stderr).toContain(realpathSync(folder));
	expect(cli.stderr).toContain("not landed");
	expect(cli.stderr).toContain("ovnfs land");
	expect(readdirSync(base)).toEqual([]);
});

test("run from a slot ahead of the folder, --commit with a folder commit ships that commit without the landing check", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const second = commitIn(folder, "second.txt");
	commitIn(slot, "unlanded.txt");
	const target = join(temp("ship-commit-out-"), "payload");
	const cli = runShip(slot, env, target, "--commit", second);
	expect(cli.stderr).toBe("");
	expect(cli.status).toBe(0);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${second}\n`);
});

test("run from a slot ahead of the folder, --commit HEAD is the slot's unlanded HEAD: refused, naming the commit, the slot and the folder, nothing written", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const unlanded = commitIn(slot, "unlanded.txt");
	const base = temp("ship-slot-head-out-");
	const cli = runShip(slot, env, join(base, "payload"), "--commit", "HEAD");
	expect(cli.status).toBe(1);
	expect(cli.stderr).toContain(unlanded);
	expect(cli.stderr).toContain(`main-${slugOf(realpathSync(folder))}-1`);
	expect(cli.stderr).toContain(realpathSync(folder));
	expect(cli.stderr).toContain("not landed");
	expect(cli.stderr).toContain("ovnfs land");
	expect(cli.stdout).not.toContain("shipped");
	expect(readdirSync(base)).toEqual([]);
});

test("run from a slot, --commit with a sha only the slot has is refused with the same message, not a bare git error", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const unlanded = commitIn(slot, "unlanded.txt");
	const base = temp("ship-slot-sha-out-");
	const cli = runShip(slot, env, join(base, "payload"), "--commit", unlanded);
	expect(cli.status).toBe(1);
	expect(cli.stderr).toContain(unlanded);
	expect(cli.stderr).toContain(`main-${slugOf(realpathSync(folder))}-1`);
	expect(cli.stderr).toContain(realpathSync(folder));
	expect(cli.stderr).toContain("not landed");
	expect(cli.stderr).not.toContain("rev-parse");
	expect(readdirSync(base)).toEqual([]);
});

test("run from a slot whose commit is landed, --commit HEAD and --commit HEAD~1 ship that commit from the folder", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const first = git(folder, ["rev-parse", "HEAD"]);
	const landed = commitIn(folder, "landed.txt");
	git(slot, ["pull", "-q", "--ff-only", realpathSync(folder), "HEAD"]);
	const head = join(temp("ship-slot-landed-out-"), "payload");
	expect(runShip(slot, env, head, "--commit", "HEAD").status).toBe(0);
	expect(readFileSync(join(head, "SHIPPED_FROM"), "utf8")).toBe(`${landed}\n`);
	const parent = join(temp("ship-slot-parent-out-"), "payload");
	expect(runShip(slot, env, parent, "--commit", "HEAD~1").status).toBe(0);
	expect(readFileSync(join(parent, "SHIPPED_FROM"), "utf8")).toBe(`${first}\n`);
});

test("run from a slot behind the folder, --commit HEAD resolves in the slot: it ships the slot's own HEAD, which the folder has", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = slotOf(folder);
	const slotHead = git(slot, ["rev-parse", "HEAD"]);
	commitIn(folder, "landed.txt");
	const target = join(temp("ship-slot-behind-commit-out-"), "payload");
	expect(runShip(slot, env, target, "--commit", "HEAD").status).toBe(0);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${slotHead}\n`);
});

function stopOvnfs(env: NodeJS.ProcessEnv): void {
	writeFileSync(join(dirname(env.FAKE_OVNFS_ROWS ?? ""), "ovnfs"), "#!/bin/sh\necho 'daemon is down' >&2\nexit 1\n");
}

test("when ovnfs is installed but does not answer, ship refuses from a slot-shaped checkout instead of shipping a tree that may be an unlanded slot", () => {
	const folder = commitFiles(SHIP_FILES);
	const { slot, env } = shapedSlotOf(folder);
	commitIn(slot, "unlanded.txt");
	stopOvnfs(env);
	const base = temp("ship-down-out-");
	const cli = runShip(slot, env, join(base, "payload"));
	expect(cli.status).toBe(1);
	expect(cli.stderr).toContain("ovnfs");
	expect(cli.stderr).toContain("daemon is down");
	expect(readdirSync(base)).toEqual([]);
});

test("when ovnfs is installed but does not answer, ship still ships a plain folder", () => {
	const folder = commitFiles(SHIP_FILES);
	const env = fakeOvnfs([]);
	stopOvnfs(env);
	const target = join(temp("ship-down-plain-out-"), "payload");
	const cli = runShip(folder, env, target);
	expect(cli.stderr).toBe("");
	expect(cli.status).toBe(0);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${git(folder, ["rev-parse", "HEAD"])}\n`);
});

test("when ovnfs does not answer, a repo whose git dir lives outside its work tree but not under ovnfs/git is plain and ships", () => {
	const folder = commitFiles(SHIP_FILES);
	const clone = join(realpathSync(temp("ship-sep-")), "work");
	mkdirSync(join(dirname(clone), "other", "git"), { recursive: true });
	git(dirname(clone), ["clone", "-q", "--separate-git-dir", join(dirname(clone), "other", "git", "work"), realpathSync(folder), clone]);
	const env = fakeOvnfs([]);
	stopOvnfs(env);
	const target = join(temp("ship-down-sep-out-"), "payload");
	const cli = runShip(clone, env, target);
	expect(cli.stderr).toBe("");
	expect(cli.status).toBe(0);
});

test("when ovnfs does not answer, a plain repo that sits under a directory named ovnfs/git still ships: its git dir is inside its own work tree", () => {
	const folder = commitFiles(SHIP_FILES);
	const clone = join(realpathSync(temp("ship-nested-")), "ovnfs", "git", "work");
	mkdirSync(dirname(clone), { recursive: true });
	git(dirname(clone), ["clone", "-q", realpathSync(folder), clone]);
	const env = fakeOvnfs([]);
	stopOvnfs(env);
	const target = join(temp("ship-down-nested-out-"), "payload");
	const cli = runShip(clone, env, target);
	expect(cli.stderr).toBe("");
	expect(cli.status).toBe(0);
});

test("on a machine without ovnfs there are no slots: ship ships the repo it is run in", () => {
	const folder = commitFiles(SHIP_FILES);
	const target = join(temp("ship-no-ovnfs-out-"), "payload");
	const cli = runShip(folder, { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }, target);
	expect(cli.stderr).toBe("");
	expect(cli.status).toBe(0);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${git(folder, ["rev-parse", "HEAD"])}\n`);
});

test("run from a plain repo that no slot contains, ship ships that repo's HEAD with the old line", () => {
	const repo = commitFiles(SHIP_FILES);
	const elsewhere = commitFiles(SHIP_FILES);
	const env = fakeOvnfs([{ name: `main-${slugOf(realpathSync(elsewhere))}-1`, path: join(realpathSync(temp("ship-nowhere-")), "slot"), source: realpathSync(elsewhere) }]);
	const target = join(temp("ship-plain-out-"), "payload");
	const cli = runShip(repo, env, target);
	expect(cli.status).toBe(0);
	const head = git(repo, ["rev-parse", "HEAD"]);
	expect(readFileSync(join(target, "SHIPPED_FROM"), "utf8")).toBe(`${head}\n`);
	expect(cli.stdout).toMatch(new RegExp(`^shipped 1 files from ${head} to [^ ]*payload; left out 0\\n$`));
});

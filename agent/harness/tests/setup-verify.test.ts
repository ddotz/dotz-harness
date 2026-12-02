import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { slugOf } from "../checkouts/slots.ts";
import { comparisonSource, verifySetup } from "../setup-verify.ts";

const originalPath = process.env.PATH ?? "";
const made: string[] = [];

afterEach(() => {
	process.env.PATH = originalPath;
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function fixture(): { source: string; home: string } {
	const base = mkdtempSync(join(tmpdir(), "setup-verify-"));
	made.push(base);
	const source = join(base, "repo");
	const home = join(base, "home");
	put(join(source, "agent", "extensions", "gate.ts"), "export const gate = 1;\n");
	put(join(source, "agent", "harness", "package.json"), '{"dependencies":{"alpha":"1"},"devDependencies":{"@scope/beta":"1"}}\n');
	put(join(source, "agent", "config.yml"), "modelRoles:\n  default: repo-model\ntask:\n  maxConcurrency: 8\n");
	put(join(source, "agent", "AGENTS.md"), "claude\n");
	put(join(source, "agent", "skills", "demo", "SKILL.md"), "demo\n");
	put(join(source, "agent", "skills", "deck", "package.json"), '{"dependencies":{"gamma":"1"}}\n');
	cpSync(join(source, "agent"), join(home, ".omp", "agent"), { recursive: true });
	for (const [dir, name] of [[join(home, ".omp", "agent", "harness"), "alpha"], [join(home, ".omp", "agent", "harness"), "@scope/beta"], [join(home, ".omp", "agent", "skills", "deck"), "gamma"]] as const) {
		put(join(dir, "node_modules", name, "package.json"), "{}\n");
	}
	return { source, home };
}

const kinds = (source: string, home: string) => verifySetup({ source, home, ompCheck: false }).map(difference => `${difference.kind} ${difference.path.slice(home.length + 1)}`);

test("a home that holds the payload and the dependencies has no difference", () => {
	const { source, home } = fixture();
	expect(kinds(source, home)).toEqual([]);
});

test("a missing file, a changed file and missing dependencies are each named", () => {
	const { source, home } = fixture();
	writeFileSync(join(home, ".omp", "agent", "extensions", "gate.ts"), "export const gate = 2;\n");
	rmSync(join(home, ".omp", "agent", "AGENTS.md"));
	rmSync(join(home, ".omp", "agent", "harness", "node_modules"), { recursive: true });
	rmSync(join(home, ".omp", "agent", "skills", "deck", "node_modules"), { recursive: true });
	expect(kinds(source, home).sort()).toEqual([
		"deps .omp/agent/harness/node_modules",
		"deps .omp/agent/skills/deck/node_modules",
		"different .omp/agent/extensions/gate.ts",
		"missing .omp/agent/AGENTS.md",
	]);
});

test("a managed config key with another value is a difference; a machine-only key is not", () => {
	const { source, home } = fixture();
	writeFileSync(join(home, ".omp", "agent", "config.yml"), "modelRoles:\n  default: repo-model\ntask:\n  maxConcurrency: 2\ntheme:\n  dark: mine\n");
	const found = verifySetup({ source, home, ompCheck: false });
	expect(found.map(difference => `${difference.kind} ${difference.detail}`)).toEqual(["config task differs from the repo"]);
});

test("a seed-only key may hold another value but must exist", () => {
	const { source, home } = fixture();
	const config = join(home, ".omp", "agent", "config.yml");
	writeFileSync(config, "modelRoles:\n  default: newer-model\ntask:\n  maxConcurrency: 8\n");
	expect(kinds(source, home)).toEqual([]);
	writeFileSync(config, "task:\n  maxConcurrency: 8\n");
	expect(verifySetup({ source, home, ompCheck: false }).map(difference => difference.detail)).toEqual(["modelRoles is absent"]);
});

test("a link where the instruction file belongs is a difference: writing through it would change the file it points at", () => {
	const { source, home } = fixture();
	const instructions = join(home, ".omp", "agent", "AGENTS.md");
	rmSync(instructions);
	put(join(home, ".claude", "CLAUDE.md"), "claude\n");
	symlinkSync(join(home, ".claude", "CLAUDE.md"), instructions);
	expect(kinds(source, home)).toEqual(["different .omp/agent/AGENTS.md"]);
});

test("a skill directory with a package.json needs its dependencies where omp loads the skill", () => {
	const { source, home } = fixture();
	rmSync(join(home, ".omp", "agent", "skills", "deck", "node_modules", "gamma"), { recursive: true });
	expect(kinds(source, home)).toEqual(["deps .omp/agent/skills/deck/node_modules"]);
});

test("a payload path that is a link to a directory is a defect of the repo and does not crash the check", () => {
	const { source, home } = fixture();
	symlinkSync(join(source, "agent", "skills", "demo"), join(source, "agent", "skills", "outside"));
	const found = verifySetup({ source, home, ompCheck: false }).filter(difference => difference.kind === "payload");
	expect(found.map(difference => difference.path.slice(source.length + 1)).sort()).toEqual(["agent/skills/outside"]);
});

test("a machine-only key nested under a repo-managed key is not a difference, a changed nested value or list is", () => {
	const { source, home } = fixture();
	put(join(source, "agent", "config.yml"), "modelRoles:\n  default: repo-model\ntask:\n  maxConcurrency: 8\n  nested:\n    keep: [1, 2]\n    flag: true\n");
	const config = join(home, ".omp", "agent", "config.yml");
	writeFileSync(config, "task:\n  maxConcurrency: 8\n  extraMachineKey: mine\n  nested:\n    keep: [1, 2]\n    flag: true\n    deeper:\n      mine: 1\nmodelRoles:\n  default: x\n");
	expect(kinds(source, home)).toEqual([]);
	writeFileSync(config, "task:\n  maxConcurrency: 8\n  nested:\n    keep: [1, 2, 3]\n    flag: true\nmodelRoles:\n  default: x\n");
	expect(verifySetup({ source, home, ompCheck: false }).map(difference => difference.detail)).toEqual(["task differs from the repo"]);
	writeFileSync(config, "task:\n  maxConcurrency: 8\n  nested:\n    flag: true\nmodelRoles:\n  default: x\n");
	expect(verifySetup({ source, home, ompCheck: false }).map(difference => difference.detail)).toEqual(["task differs from the repo"]);
});

test("a dependency counts as installed only when every listed package is in node_modules", () => {
	const { source, home } = fixture();
	const harness = join(home, ".omp", "agent", "harness", "node_modules");
	rmSync(join(harness, "@scope"), { recursive: true });
	expect(kinds(source, home)).toEqual(["deps .omp/agent/harness/node_modules"]);
	rmSync(harness, { recursive: true });
	mkdirSync(harness);
	expect(kinds(source, home)).toEqual(["deps .omp/agent/harness/node_modules"]);
});

function git(cwd: string, ...args: string[]): string {
	const ran = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
	expect(ran.status).toBe(0);
	return ran.stdout.trim();
}

test("a file the repo deleted or renamed since the recorded setup commit is stale while it is still installed", () => {
	const { source, home } = fixture();
	git(source, "init", "-q");
	put(join(source, "agent", "extensions", "old-guard.ts"), "export const old = 1;\n");
	put(join(source, "agent", "skills", "demo", "gone.md"), "gone\n");
	put(join(source, "agent", "harness", "machine-rules.json"), "{}\n");
	git(source, "add", "-A");
	git(source, "commit", "-qm", "c1");
	const first = git(source, "rev-parse", "HEAD");
	cpSync(join(source, "agent", "extensions", "old-guard.ts"), join(home, ".omp", "agent", "extensions", "old-guard.ts"));
	cpSync(join(source, "agent", "skills", "demo", "gone.md"), join(home, ".omp", "agent", "skills", "demo", "gone.md"));
	cpSync(join(source, "agent", "harness", "machine-rules.json"), join(home, ".omp", "agent", "harness", "machine-rules.json"));
	put(join(home, ".omp", "agent", "harness", ".setup-version"), `${first}\n`);
	expect(kinds(source, home)).toEqual([]);
	git(source, "mv", "agent/extensions/old-guard.ts", "agent/extensions/guard.ts");
	git(source, "rm", "-q", "agent/skills/demo/gone.md", "agent/harness/machine-rules.json");
	git(source, "commit", "-qm", "c2");
	cpSync(join(source, "agent", "extensions", "guard.ts"), join(home, ".omp", "agent", "extensions", "guard.ts"));
	expect(kinds(source, home).sort()).toEqual(["stale .omp/agent/extensions/old-guard.ts", "stale .omp/agent/skills/demo/gone.md"]);
	rmSync(join(home, ".omp", "agent", "extensions", "old-guard.ts"));
	rmSync(join(home, ".omp", "agent", "skills", "demo", "gone.md"));
	expect(kinds(source, home)).toEqual([]);
	put(join(home, ".omp", "agent", "harness", ".setup-version"), "not-a-commit\n");
	expect(kinds(source, home)).toEqual([]);
});

function inSlot(source: string): string {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "setup-verify-slot-")));
	made.push(base);
	const folder = realpathSync(source);
	const name = `main-${slugOf(folder)}-1`;
	const slot = join(base, name);
	cpSync(folder, slot, { recursive: true });
	writeFileSync(join(base, "ovnfs"), '#!/bin/sh\ncat "$0.json"\n');
	chmodSync(join(base, "ovnfs"), 0o755);
	writeFileSync(join(base, "ovnfs.json"), JSON.stringify({ checkouts: [{ name, path: slot, source: folder }] }));
	process.env.PATH = `${base}:${originalPath}`;
	return slot;
}

test("from a slot, the deployed files are compared against the slot's folder: a file changed only in the slot is not reported, one changed only in the folder is", () => {
	const { source, home } = fixture();
	const slot = inSlot(source);
	writeFileSync(join(slot, "agent", "extensions", "gate.ts"), "export const gate = 2;\n");
	expect(kinds(slot, home)).toEqual(["different .omp/agent/extensions/gate.ts"]);
	expect(comparisonSource(slot)).toBe(realpathSync(source));
	expect(kinds(comparisonSource(slot), home)).toEqual([]);
	writeFileSync(join(source, "agent", "extensions", "gate.ts"), "export const gate = 3;\n");
	expect(kinds(comparisonSource(slot), home)).toEqual(["different .omp/agent/extensions/gate.ts"]);
});

test("outside a slot the location is compared as it is", () => {
	const { source } = fixture();
	inSlot(source);
	expect(comparisonSource(source)).toBe(source);
});

function committedFixture(): { source: string; home: string } {
	const made = fixture();
	git(made.source, "init", "-q");
	git(made.source, "add", "-A");
	git(made.source, "commit", "-qm", "c1");
	return made;
}

test("from a slot whose HEAD is the folder's, the comparison source is the slot's own tree: another session's uncommitted edit in the folder is not a difference", () => {
	const { source, home } = committedFixture();
	const slot = inSlot(source);
	writeFileSync(join(source, "agent", "extensions", "gate.ts"), "export const gate = 99;\n");
	expect(comparisonSource(slot)).toBe(slot);
	expect(kinds(comparisonSource(slot), home)).toEqual([]);
	expect(kinds(source, home)).toEqual(["different .omp/agent/extensions/gate.ts"]);
});

test("from a slot whose HEAD is the folder's, an edit made in the slot is compared", () => {
	const { source, home } = committedFixture();
	const slot = inSlot(source);
	writeFileSync(join(slot, "agent", "extensions", "gate.ts"), "export const gate = 2;\n");
	expect(kinds(comparisonSource(slot), home)).toEqual(["different .omp/agent/extensions/gate.ts"]);
});

test("from a slot whose HEAD differs from the folder's, the comparison source stays the folder's tree", () => {
	const { source, home } = committedFixture();
	const slot = inSlot(source);
	writeFileSync(join(slot, "agent", "extensions", "gate.ts"), "export const gate = 2;\n");
	git(slot, "commit", "-qam", "slot commit");
	expect(comparisonSource(slot)).toBe(realpathSync(source));
	expect(kinds(comparisonSource(slot), home)).toEqual([]);
});

test("from a subdirectory of a slot at the folder's HEAD, the comparison source is that location", () => {
	const { source } = committedFixture();
	const slot = inSlot(source);
	expect(comparisonSource(join(slot, "agent"))).toBe(join(slot, "agent"));
});

test("a plain folder with a git history is compared as it is", () => {
	const { source } = committedFixture();
	inSlot(committedFixture().source);
	expect(comparisonSource(source)).toBe(source);
});

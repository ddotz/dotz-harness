import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { listSync } from "./checkouts/ovnfs.ts";
import { type Placement, whereis } from "./checkouts/place.ts";

/** A failure the caller should report as is: a bad argument, a git error, or a payload that is not fit to ship. */
export class ShipError extends Error {}

/** A line of the shipped payload that holds a value tied to one person or machine. */
export interface PersonalHit {
	file: string;
	line: number;
	pattern: string;
	text: string;
}

/** A hit that may stay in the payload: the file (relative to the payload root), the pattern name it is allowed for, and why. */
export interface PersonalException {
	file: string;
	pattern: string;
	reason: string;
}

/** Paths that never ship, relative to the payload root (`agent/`): a file by its exact path, a directory by a trailing slash. */
export const DROPPED: readonly string[] = [
	"config.yml",
	"harness/tests/",
	"harness/evals/",
	"harness/lint-baseline.json",
	"harness/rule-coverage.md",
	"harness/ship.ts",
	"harness/machine-rules.json",
];

/** User names a path may carry and still count as an example, not a person's home: the list dotz's public push check accepts (dotz hub/public-scrub.ts PLACEHOLDER_USER). */
export const PLACEHOLDER_USERS = "you|user|username|name|me|example|runner|Shared";

/** The directory that ships only the files runtime code imports. */
export const CHECKS_DIR = "harness/checks/";

/** Where the runtime starts, relative to the payload root: every `extensions/*.ts` and the gate bootstrap. */
export const RUNTIME_ROOTS: readonly string[] = ["harness/gate/bootstrap.ts"];

/** Markdown files whose `# This machine` section is cut. */
export const MACHINE_SECTION_FILES: readonly string[] = ["AGENTS.md", "RULES.md"];

/** Where the payload's RULES.md ships: omp reads a RULES.md only from its own agent dir or a project `.omp/`, so a host loads it as an always-applied rule. */
export const STICKY_RULE = "rules/harness-rules.md";

const STICKY_RULE_HEADER = '---\ndescription: "The harness\'s orchestrator rules (its RULES.md)"\nalwaysApply: true\n---\n';

/** Hits that stay in the payload, each with its reason. */
export const PERSONAL_EXCEPTIONS: readonly PersonalException[] = [
	{
		file: "harness/guard/machine-rules.ts",
		pattern: "Kaku",
		reason: "the guard that refuses launching Google Chrome.app names the terminal whose crash it prevents; Kaku is a public terminal emulator and the message is the guard's own text",
	},
	{
		file: "harness/guard/machine-rules.ts",
		pattern: "aside-browser",
		reason: "the same guard message points at the aside CLI skill by name",
	},
	{
		file: "skills/ulw/scripts/watch-pr/github.ts",
		pattern: "email",
		reason: "the parser of GitHub remote URLs matches the public `git@github.com:` and `ssh://git@github.com/` forms; `git@github.com` is GitHub's shared ssh user, not a person's address",
	},
	{
		file: "skills/bombadil/SKILL.md",
		pattern: "Kaku",
		reason: "the skill states the platform fact that Bombadil's default Chrome launch crashes under the Kaku terminal",
	},
];

const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const EXAMPLE_DOMAINS: readonly string[] = ["example.com", "example.org"];
const CLOUDFLARE_ID = /(?:account|zone).{0,20}?(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])|(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f]).{0,20}?(?:account|zone)/i;

const USER_NAME = userInfo().username;
const USER_SEGMENT = (login => new RegExp(`[/~\\\\]${login}(?![\\w.-])|-(?:Users|home)-${login}(?![\\w.])|(?<![\\w.-])${login}@`, "i"))(USER_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

const matching = (pattern: RegExp) => (line: string): boolean => pattern.test(line);

const PERSONAL_PATTERNS: readonly { name: string; test: (line: string) => boolean }[] = [
	{ name: "/Users/", test: matching(new RegExp(`/Users/(?!(?:${PLACEHOLDER_USERS})(?:[/\\s"'\`<>)]|$))`)) },
	{ name: "user name", test: line => !PLACEHOLDER_USERS.split("|").includes(USER_NAME) && USER_SEGMENT.test(line) },
	{ name: "Kaku", test: matching(/Kaku/) },
	{ name: "Cloudflare Pages", test: matching(/Cloudflare Pages/) },
	{ name: "ppt-style", test: matching(/ppt-style/) },
	{ name: "aside-browser", test: matching(/aside-browser/) },
	{ name: "home path", test: matching(/(?:\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\)/) },
	{ name: "email", test: line => [...line.matchAll(EMAIL)].some(match => !EXAMPLE_DOMAINS.includes((match[1] ?? "").toLowerCase())) },
	{ name: "cloudflare id", test: matching(CLOUDFLARE_ID) },
	{ name: "long number", test: matching(/(?<![\w.-])\d{17,20}(?![\w.-])/) },
];

const IMPORT_PATTERNS: readonly RegExp[] = [
	/^\s*(?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["']/gm,
	/^\s*import\s*["']([^"']+)["']/gm,
	/^[^'"`\n]*\bimport\(\s*["']([^"']+)["']\s*\)/gm,
];

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const MACHINE_TITLE = /^This machine\b/i;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

/** The relative import specifiers (`./x.ts`, `../y.ts`) a TypeScript source text names; bare package imports are not listed. */
export function relativeImports(text: string): string[] {
	const found = new Set<string>();
	for (const pattern of IMPORT_PATTERNS) {
		for (const match of text.matchAll(pattern)) {
			const spec = match[1];
			if (spec !== undefined && spec.startsWith(".")) found.add(spec);
		}
	}
	return [...found];
}

function resolveImport(root: string, from: string, spec: string): string | undefined {
	const base = join(dirname(from), spec);
	for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
		const full = join(root, candidate);
		if (existsSync(full) && lstatSync(full).isFile()) return candidate;
	}
	return undefined;
}

function walk(root: string, prefix = ""): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
		const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
		if (entry.isDirectory()) files.push(...walk(root, path));
		else files.push(path);
	}
	return files.sort();
}

/** The runtime entry files under a payload root: `extensions/*.ts` and the gate bootstrap, those that exist. */
export function runtimeEntries(root: string): string[] {
	const extensions = existsSync(join(root, "extensions")) ? readdirSync(join(root, "extensions")).filter(name => name.endsWith(".ts")).map(name => `extensions/${name}`) : [];
	return [...extensions, ...RUNTIME_ROOTS.filter(path => existsSync(join(root, path)))].sort();
}

/** Every file reachable from `entries` through relative imports under `root` (paths relative to `root`), and the imports that resolve to no file. */
export function importClosure(root: string, entries: readonly string[]): { reached: string[]; missing: { from: string; spec: string }[] } {
	const reached = new Set<string>(entries);
	const missing: { from: string; spec: string }[] = [];
	const queue = [...entries];
	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		if (!file.endsWith(".ts")) continue;
		for (const spec of relativeImports(readFileSync(join(root, file), "utf8"))) {
			const target = resolveImport(root, file, spec);
			if (target === undefined) missing.push({ from: file, spec });
			else if (!reached.has(target)) {
				reached.add(target);
				queue.push(target);
			}
		}
	}
	return { reached: [...reached].sort(), missing };
}

/** The text without its "This machine" sections: a heading whose title starts with `This machine` (any case, any heading level, anything after it) up to the next heading of the same or a higher level, or the end. Headings inside code fences are ignored; a fence closes only on a run of the same character, at least as long, with nothing after it. */
export function stripMachineSections(text: string): string {
	const kept: string[] = [];
	let skipLevel: number | undefined;
	let fence: string | undefined;
	let removed = false;
	for (const line of text.split("\n")) {
		if (fence !== undefined) {
			if (new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = undefined;
		} else {
			const open = FENCE_OPEN.exec(line);
			if (open !== null) fence = open[1];
			else {
				const heading = HEADING.exec(line);
				if (heading !== null) {
					const level = (heading[1] ?? "").length;
					if (skipLevel !== undefined && level <= skipLevel) skipLevel = undefined;
					if (skipLevel === undefined && MACHINE_TITLE.test(heading[2] ?? "")) {
						skipLevel = level;
						removed = true;
					}
				}
			}
		}
		if (skipLevel === undefined) kept.push(line);
	}
	const result = kept.join("\n");
	return removed ? result.replace(/\n{2,}$/, "\n") : result;
}

/** Every line under `dir` that holds a personal value. A hit covered by an exception moves from `hits` to `allowed`; the failures are `hits`. */
export function personalHits(dir: string, exceptions: readonly PersonalException[] = PERSONAL_EXCEPTIONS): { hits: PersonalHit[]; allowed: { hit: PersonalHit; exception: PersonalException }[] } {
	const hits: PersonalHit[] = [];
	const allowed: { hit: PersonalHit; exception: PersonalException }[] = [];
	for (const file of walk(dir)) {
		const data = readFileSync(join(dir, file));
		if (data.includes(0)) continue;
		const lines = data.toString("utf8").split("\n");
		for (const [index, text] of lines.entries()) {
			for (const { name, test } of PERSONAL_PATTERNS) {
				if (!test(text)) continue;
				const hit: PersonalHit = { file, line: index + 1, pattern: name, text: text.trim().slice(0, 160) };
				const exception = exceptions.find(entry => entry.file === file && entry.pattern === name);
				if (exception === undefined) hits.push(hit);
				else allowed.push({ hit, exception });
			}
		}
	}
	return { hits, allowed };
}

function git(repo: string, args: string[]): Buffer {
	const run = spawnSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 30 });
	if (run.error) throw run.error;
	if (run.status !== 0) throw new ShipError(`git ${args.join(" ")} failed: ${run.stderr.toString().trim()}`);
	return run.stdout;
}

function isDropped(path: string): boolean {
	return DROPPED.some(entry => (entry.endsWith("/") ? path.startsWith(entry) : path === entry)) || isSkillTest(path);
}

function isSkillTest(path: string): boolean {
	return path.startsWith("skills/") && (path.split("/").includes("test") || path.endsWith(".test.ts"));
}

function topMissing(path: string): string | undefined {
	let missing: string | undefined;
	for (let dir = path; !existsSync(dir); dir = dirname(dir)) missing = dir;
	return missing;
}

function emptyDirectory(dir: string): void {
	for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
}

function assertEmpty(out: string): void {
	if (!existsSync(out)) return;
	if (!lstatSync(out).isDirectory()) throw new ShipError(`${out} exists and is not a directory`);
	if (readdirSync(out).length > 0) throw new ShipError(`${out} is not empty`);
}

/** What `shipPayload` wrote. */
export interface Shipped {
	commit: string;
	files: string[];
	excluded: string[];
}

/**
 * Writes the public payload of `rev` in `repo` into the empty or missing `out`: the committed content of `agent/` (never the working tree) minus the files that are not runtime, with the `# This machine` sections cut, plus `SHIPPED_FROM` holding the full commit id.
 * Files get mode 644, or 755 when the archive entry is executable. A symbolic link in the archive is refused, so no link target is ever copied into the output.
 * Throws a `ShipError`, leaving no directory it created (`out` and any missing parents; an existing `out` is left empty), when runtime code imports an excluded or missing file or when the output holds a personal value.
 */
export function shipPayload(input: { repo: string; rev: string; out: string }): Shipped {
	const { repo, rev } = input;
	const out = resolve(input.out);
	if (rev.startsWith("-")) throw new ShipError(`not a revision: ${rev}`);
	assertEmpty(out);
	const commit = git(repo, ["rev-parse", "--verify", `${rev}^{commit}`]).toString().trim();
	const stage = mkdtempSync(join(tmpdir(), "ship-stage-"));
	try {
		const extract = spawnSync("tar", ["-x", "-p", "-C", stage], { input: git(repo, ["archive", "--format=tar", commit, "agent"]) });
		if (extract.status !== 0) throw new ShipError(`tar failed: ${extract.stderr.toString().trim()}`);
		const root = join(stage, "agent");
		const links = walk(root).filter(file => lstatSync(join(root, file)).isSymbolicLink());
		if (links.length > 0) throw new ShipError(`symbolic links in the payload: ${links.join(", ")}`);
		const { reached, missing } = importClosure(root, runtimeEntries(root));
		if (missing.length > 0) throw new ShipError(`runtime imports that resolve to no file: ${missing.map(entry => `${entry.from} -> ${entry.spec}`).join(", ")}`);
		const dropped = reached.filter(isDropped);
		if (dropped.length > 0) throw new ShipError(`runtime code imports excluded files: ${dropped.join(", ")}`);
		const files: string[] = [];
		const excluded: string[] = [];
		const created = topMissing(out);
		try {
			mkdirSync(out, { recursive: true });
			for (const file of walk(root)) {
				if (isDropped(file) || (file.startsWith(CHECKS_DIR) && !reached.includes(file))) {
					excluded.push(file);
					continue;
				}
				const sticky = file === "RULES.md";
				const target = join(out, sticky ? STICKY_RULE : file);
				if (sticky && existsSync(join(root, STICKY_RULE))) throw new ShipError(`${STICKY_RULE} exists in the payload; RULES.md ships there`);
				mkdirSync(dirname(target), { recursive: true });
				const mode = (lstatSync(join(root, file)).mode & 0o111) === 0 ? 0o644 : 0o755;
				if (MACHINE_SECTION_FILES.includes(basename(file))) writeFileSync(target, `${sticky ? STICKY_RULE_HEADER : ""}${stripMachineSections(readFileSync(join(root, file), "utf8"))}`);
				else copyFileSync(join(root, file), target);
				chmodSync(target, mode);
				files.push(sticky ? STICKY_RULE : file);
			}
			writeFileSync(join(out, "SHIPPED_FROM"), `${commit}\n`);
			chmodSync(join(out, "SHIPPED_FROM"), 0o644);
			const { hits } = personalHits(out);
			if (hits.length > 0) throw new ShipError(`personal values in the payload:\n${hits.map(hit => `${hit.file}:${hit.line}: ${hit.pattern}: ${hit.text}`).join("\n")}`);
		} catch (error) {
			if (created === undefined) emptyDirectory(out);
			else rmSync(created, { recursive: true, force: true });
			throw error;
		}
		return { commit, files, excluded };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

function text(buffer: Buffer): string {
	return new TextDecoder().decode(buffer).trim();
}

function commitOf(repo: string, rev: string): string | undefined {
	const run = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { encoding: "utf8" });
	if (run.error) throw run.error;
	return run.status === 0 ? run.stdout.trim() : undefined;
}

function landedCommit(slot: Placement, rev: string): string {
	if (rev.startsWith("-")) throw new ShipError(`not a revision: ${rev}`);
	const commit = commitOf(slot.path, rev) ?? commitOf(slot.folder, rev);
	if (commit === undefined) throw new ShipError(`not a revision in slot ${slot.name} or in ${slot.folder}: ${rev}`);
	const ancestor = spawnSync("git", ["-C", slot.folder, "merge-base", "--is-ancestor", commit, "HEAD"]);
	if (ancestor.error) throw ancestor.error;
	if (ancestor.status !== 0) {
		const folderHead = commitOf(slot.folder, "HEAD") ?? "unknown";
		throw new ShipError(`commit ${commit} (${rev}) of slot ${slot.name} is not landed on ${slot.folder} (folder HEAD ${folderHead}); finish the turn so the gate lands it, or run \`ovnfs land ${slot.name}\` in ${slot.folder}, then ship again`);
	}
	return commit;
}

const SLOT_LISTING_MS = 2_000;

function inSlotGitDir(cwd: string): boolean {
	const run = spawnSync("git", ["-C", cwd, "rev-parse", "--absolute-git-dir", "--show-toplevel"], { encoding: "utf8" });
	if (run.error || run.status !== 0) return false;
	const [gitDir, top] = run.stdout.trim().split("\n").map(path => realpathSync(path));
	if (gitDir === undefined || top === undefined || gitDir === top || gitDir.startsWith(top + sep)) return false;
	const segments = gitDir.split(sep);
	return segments.some((segment, index) => segment === "ovnfs" && segments[index + 1] === "git");
}

function slotOfCwd(): Placement | undefined {
	const slot = whereis(process.cwd());
	if (slot !== undefined || Bun.which("ovnfs", { PATH: process.env.PATH ?? "" }) === null) return slot;
	const listed = listSync(SLOT_LISTING_MS);
	if (!listed.ok && inSlotGitDir(process.cwd())) throw new ShipError(`ovnfs is installed but did not say whether ${process.cwd()} is a checkout slot (${listed.why}); a slot ships its folder's landed commit, so nothing is shipped until ovnfs answers`);
	return undefined;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const positional: string[] = [];
	let rev = "HEAD";
	let revGiven = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--commit") {
			rev = args[++index] ?? "";
			revGiven = true;
		} else positional.push(arg);
	}
	try {
		const [out, ...extra] = positional;
		if (out === undefined || extra.length > 0 || rev === "") throw new ShipError("usage: bun agent/harness/ship.ts <out dir> [--commit <rev>]");
		const slot = slotOfCwd();
		const landed = slot === undefined ? undefined : landedCommit(slot, rev);
		const repo = slot === undefined ? text(git(process.cwd(), ["rev-parse", "--show-toplevel"])) : slot.folder;
		const shipped = shipPayload({ repo, rev: revGiven && landed !== undefined ? landed : rev, out });
		const origin = slot === undefined ? "" : ` (folder ${slot.folder})`;
		process.stdout.write(`shipped ${shipped.files.length} files from ${shipped.commit}${origin} to ${relative(process.cwd(), resolve(out)) || "."}; left out ${shipped.excluded.length}\n`);
	} catch (error) {
		if (!(error instanceof ShipError)) throw error;
		process.stderr.write(`${error.message}\n`);
		process.exit(1);
	}
}

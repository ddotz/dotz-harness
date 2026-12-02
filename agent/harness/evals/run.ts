import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface RoutingCase {
	id: string;
	prompt: string;
	setup: "scratch-git-repo" | "none";
	expectReads: string[];
	forbidReads?: string[];
	expectBriefs?: string[];
	timeoutSec: number;
	files?: Record<string, string>;
}

export interface Extraction {
	reads: string[];
	briefs: string[];
	malformed: number;
}

export interface Grade {
	pass: boolean;
	missing: string[];
	forbidden: string[];
}

const CASES_DIR = join(import.meta.dir, "cases");
const SESSIONS_ROOT = join(homedir(), ".omp", "agent", "sessions");
const SKILL_URL = /skill:\/\/[A-Za-z0-9_./-]+/g;
const SKILL_PATH = /(?<=^|[\s"'=(])(?:[\w.~$-]*\/)*skills\/([A-Za-z0-9][\w.-]*)((?:\/[\w.-]+)*)/g;
const BANNED_WORDS = /\b(eval|evals|test|tests|judge|benchmark|candidate|rubric)\b/i;

const USAGE = `usage: bun agent/harness/evals/run.ts <--list | --all | --case <id> [--case <id> ...]>

Routing regression check: each case in evals/cases/*.json runs \`omp -p <prompt>\` in a fresh
scratch directory, then the session file of that run is read and every skill:// URL named by a
read or bash tool call is graded against expectReads (in listed order) and forbidReads, and every
skill:// URL on a "Read first:" line of a task call's brief against expectBriefs.
An entry ending in "/" matches any URL under it; any other entry matches exactly.
Live cases call the model and cost money. Exit code is 1 when any case FAILs.

  --list        print the cases and exit
  --all         run every case
  --case <id>   run one case (repeatable)
  --help        this text`;

export function loadCases(dir: string = CASES_DIR): RoutingCase[] {
	const cases: RoutingCase[] = [];
	for (const name of readdirSync(dir).filter(n => n.endsWith(".json")).sort()) {
		const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
		for (const item of Array.isArray(parsed) ? parsed : [parsed]) cases.push(validate(item, name));
	}
	const ids = new Set<string>();
	for (const c of cases) {
		if (ids.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
		ids.add(c.id);
	}
	return cases;
}

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every(x => typeof x === "string");
}

function validate(item: unknown, source: string): RoutingCase {
	const c = item as Partial<RoutingCase> | null;
	const where = `${source}: case ${typeof c?.id === "string" ? c.id : "?"}`;
	if (!c || typeof c.id !== "string" || c.id === "") throw new Error(`${where}: id must be a non-empty string`);
	if (typeof c.prompt !== "string" || c.prompt === "") throw new Error(`${where}: prompt must be a non-empty string`);
	if (c.setup !== "scratch-git-repo" && c.setup !== "none") throw new Error(`${where}: setup must be scratch-git-repo or none`);
	if (!isStringArray(c.expectReads) || !c.expectReads.every(u => u.startsWith("skill://"))) throw new Error(`${where}: expectReads must be skill:// urls`);
	if (c.forbidReads !== undefined && (!isStringArray(c.forbidReads) || !c.forbidReads.every(u => u.startsWith("skill://")))) throw new Error(`${where}: forbidReads must be skill:// urls`);
	if (c.expectBriefs !== undefined && (!isStringArray(c.expectBriefs) || !c.expectBriefs.every(u => u.startsWith("skill://")))) throw new Error(`${where}: expectBriefs must be skill:// urls`);
	if (typeof c.timeoutSec !== "number" || !(c.timeoutSec > 0)) throw new Error(`${where}: timeoutSec must be a positive number`);
	if (c.expectReads.length === 0 && (c.forbidReads?.length ?? 0) === 0) throw new Error(`${where}: needs expectReads or forbidReads`);
	const banned = BANNED_WORDS.exec(c.prompt);
	if (banned) throw new Error(`${where}: prompt must read as organic work, it names "${banned[0]}"`);
	return c as RoutingCase;
}

function normalizeUrl(raw: string): string {
	let url = raw.replace(/\/SKILL\.md$/, "");
	if (/^skill:\/\/[^/]+\/$/.test(url)) url = url.slice(0, -1);
	return url;
}

function skillUrls(text: string): string[] {
	return (text.replace(SKILL_PATH, "skill://$1$2").match(SKILL_URL) ?? []).map(normalizeUrl);
}

function stringsOf(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(stringsOf);
	if (value && typeof value === "object") return Object.values(value).flatMap(stringsOf);
	return [];
}

function readFirstUrls(args: unknown): string[] {
	return stringsOf(args)
		.flatMap(text => text.split("\n"))
		.filter(line => /Read first:/i.test(line))
		.flatMap(skillUrls);
}

function parseLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

export function extractSkillReads(sessionJsonl: string): Extraction {
	const reads: string[] = [];
	const briefs: string[] = [];
	let malformed = 0;
	for (const line of sessionJsonl.split("\n")) {
		if (line.trim() === "") continue;
		const entry = parseLine(line) as { type?: string; message?: { role?: string; content?: unknown } } | undefined;
		if (!entry || typeof entry !== "object") {
			malformed++;
			continue;
		}
		if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
		for (const block of entry.message.content as { type?: string; name?: string; arguments?: { path?: unknown; command?: unknown } }[]) {
			if (block?.type !== "toolCall") continue;
			if (block.name === "read" && typeof block.arguments?.path === "string") reads.push(...skillUrls(block.arguments.path));
			if (block.name === "bash" && typeof block.arguments?.command === "string") reads.push(...skillUrls(block.arguments.command));
			if (block.name === "task") briefs.push(...readFirstUrls(block.arguments));
		}
	}
	return { reads, briefs, malformed };
}

function matches(entry: string, url: string): boolean {
	return entry.endsWith("/") ? url.startsWith(entry) : url === entry;
}

export function grade(c: Pick<RoutingCase, "expectReads" | "forbidReads" | "expectBriefs">, reads: string[], briefs: string[] = []): Grade {
	const missing: string[] = [];
	let from = 0;
	for (const entry of c.expectReads) {
		const at = reads.findIndex((url, i) => i >= from && matches(entry, url));
		if (at < 0) missing.push(entry);
		else from = at + 1;
	}
	for (const entry of c.expectBriefs ?? []) if (!briefs.some(url => matches(entry, url))) missing.push(`Read first: ${entry}`);
	const forbidden = (c.forbidReads ?? []).filter(entry => reads.some(url => matches(entry, url)));
	return { pass: missing.length === 0 && forbidden.length === 0, missing, forbidden };
}

function headerCwd(file: string): string | undefined {
	const head = readFileSync(file, { encoding: "utf8", flag: "r" }).slice(0, 8192);
	for (const line of head.split("\n").slice(0, 3)) {
		const entry = parseLine(line) as { type?: string; cwd?: string } | undefined;
		if (entry?.type === "session" && typeof entry.cwd === "string") return entry.cwd;
	}
	return undefined;
}

const realOf = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

/** The newest session file under `root` written since `sinceMs` whose header cwd is `cwd`; both sides are compared as real paths, because omp records the cwd it was given (`/var/folders/...` on macOS) and the scratch directory is resolved (`/private/var/folders/...`). */
export function findSessionFile(cwd: string, sinceMs: number, root: string = SESSIONS_ROOT): string | undefined {
	const want = realOf(cwd);
	let newest: { file: string; mtime: number } | undefined;
	for (const dir of readdirSync(root)) {
		const dirPath = join(root, dir);
		if (!statSync(dirPath).isDirectory()) continue;
		for (const name of readdirSync(dirPath).filter(n => n.endsWith(".jsonl"))) {
			const file = join(dirPath, name);
			const mtime = statSync(file).mtimeMs;
			if (mtime < sinceMs || (newest && mtime <= newest.mtime)) continue;
			const recorded = headerCwd(file);
			if (recorded !== undefined && realOf(recorded) === want) newest = { file, mtime };
		}
	}
	return newest?.file;
}

function makeScratch(c: RoutingCase): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `routing-${c.id}-`)));
	if (c.setup === "scratch-git-repo") {
		const git = (...args: string[]) => {
			const run = Bun.spawnSync(["git", ...args], { cwd: dir });
			if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
		};
		git("init", "-q");
		for (const [rel, content] of Object.entries(c.files ?? {})) {
			mkdirSync(dirname(join(dir, rel)), { recursive: true });
			writeFileSync(join(dir, rel), content);
		}
		git("add", "-A");
		git("-c", "user.name=routing", "-c", "user.email=routing@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial");
	}
	return dir;
}

async function runCase(c: RoutingCase): Promise<{ pass: boolean; line: string }> {
	const dir = makeScratch(c);
	const started = Date.now();
	try {
		const proc = Bun.spawn(["omp", "-p", c.prompt, "--auto-approve"], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: c.timeoutSec * 1000, killSignal: "SIGKILL" });
		const [, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		const timedOut = proc.signalCode !== null;
		const file = findSessionFile(dir, started - 1000);
		if (!file) return { pass: false, line: `FAIL ${c.id}: no session file for ${dir} (omp exit ${code}${timedOut ? ", timed out" : ""})` };
		const { reads, briefs, malformed } = extractSkillReads(readFileSync(file, "utf8"));
		const g = grade(c, reads, briefs);
		const seen = `${reads.length ? reads.join(", ") : "no skill:// reads"}${briefs.length ? `; briefs Read first ${briefs.join(", ")}` : ""}`;
		const notes = `${timedOut ? " [timed out]" : ""}${malformed ? ` [${malformed} unreadable session lines]` : ""}`;
		if (g.pass) return { pass: true, line: `PASS ${c.id}: ${seen}${notes}` };
		const why = [g.missing.length ? `missing ${g.missing.join(", ")}` : "", g.forbidden.length ? `forbidden ${g.forbidden.join(", ")}` : ""].filter(Boolean).join("; ");
		return { pass: false, line: `FAIL ${c.id}: ${why}; saw ${seen}${notes}` };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function main(argv: string[]): Promise<number> {
	if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
		console.log(USAGE);
		return argv.length === 0 ? 2 : 0;
	}
	const cases = loadCases();
	if (argv.includes("--list")) {
		for (const c of cases) console.log(`${c.id}\t${c.setup}\texpect ${c.expectReads.join(" ") || "-"}\tforbid ${(c.forbidReads ?? []).join(" ") || "-"}\t${c.prompt}`);
		return 0;
	}
	const wanted: string[] = [];
	for (let i = 0; i < argv.length; i++) if (argv[i] === "--case") wanted.push(argv[++i] ?? "");
	if (!argv.includes("--all") && wanted.length === 0) {
		console.error(USAGE);
		return 2;
	}
	const unknown = wanted.filter(id => !cases.some(c => c.id === id));
	if (unknown.length) {
		console.error(`unknown case: ${unknown.join(", ")}`);
		return 2;
	}
	const selected = argv.includes("--all") ? cases : cases.filter(c => wanted.includes(c.id));
	let failed = 0;
	for (const c of selected) {
		const result = await runCase(c);
		console.log(result.line);
		if (!result.pass) failed++;
	}
	console.log(`${selected.length - failed}/${selected.length} passed`);
	return failed === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pruneStaleBases } from "../gate/base-text.ts";
import { gateFilePath, readGateFile } from "../gate/gate-file.ts";
import { recordPass, stateDir } from "../gate/log.ts";
import { evidenceCall } from "../gate/ran.ts";
import { isSourceFile } from "../gate/session.ts";
import { changedFiles, committedFiles, fingerprint, git, mapLimit, takeSnapshot } from "../gate/snapshot.ts";
import type { Snapshot } from "../gate/snapshot.ts";
import { isRecord, message } from "../gate/util.ts";
import { shellSegments, type ShellWord } from "../guard/shell.ts";

const MAX_PREEDIT_BYTES = 512 * 1024;
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 150_000;
const repoCache = new Map<string, string | null>();
const CONTENT_HASH = /^[0-9a-f]{64}$/;
const keptTextPath = (hash: string): string => join(stateDir(), "base", `host-${hash}`);
const READONLY_SHELL_DEPTH = 6;
const READONLY_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const READONLY_PREFIX = new Set(["!", "if", "then", "elif", "else"]);
const READONLY_REDIRECT = new Set(["<", "<<<", "<&"]);
const WRITE_REDIRECT = new Set([">", ">>", ">|", "&>", "&>>"]);
const PURE_READ_COMMANDS = new Set([
	"grep", "egrep", "fgrep", "ls", "cat", "head", "tail", "wc", "nl", "stat", "file", "tree", "diff", "cmp",
	"pwd", "which", "type", "basename", "dirname", "realpath", "readlink", "date", "uname", "ps", "printenv",
	"hostname", "whoami", "id", "echo", "printf", "uniq", "cut", "tr", "jq", "cd", "true", "false", "test",
	"[", "[[", "shasum", "sha256sum", "md5sum", "du", "df", "xxd", "od",
]);
const FIND_MUTATE = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
const GIT_SAFE_FLAGS = new Set(["--no-pager", "--no-optional-locks", "--paginate", "-p"]);
const GIT_READ_SUBS = new Set([
	"status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "blame", "cat-file",
	"describe", "rev-list", "symbolic-ref", "merge-base", "shortlog", "for-each-ref", "grep",
	"branch", "remote", "tag",
]);
const GIT_BAD_ARG = /^(?:--output(?:=|$)|-O|--open-files-in-pager(?:=|$)|--ext-diff$)/;
const GIT_BRANCH_MUTATE = /^(?:-[dDmMcC]|--delete|--move|--copy|--edit-description|--set-upstream-to|--unset-upstream)/;
const GIT_TAG_MUTATE = /^(?:-[asudfmF]|--annotate|--sign|--local-user|--delete|--force|--message|--file)/;

function hasUnsafeShellSyntax(command: string): boolean {
	let sq = false;
	let dq = false;
	let bt = false;
	let paren = 0;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (sq) {
			if (c === "'") sq = false;
			continue;
		}
		if (c === "\\") {
			i++;
			continue;
		}
		if (dq) {
			if (c === '"') dq = false;
			else if (c === "`") bt = !bt;
			else if (c === "$" && command[i + 1] === "(") {
				paren++;
				i++;
			} else if (c === ")" && paren > 0) paren--;
			continue;
		}
		if (c === "'") sq = true;
		else if (c === '"') dq = true;
		else if (c === "`") bt = !bt;
		else if (c === "#") {
			while (i < command.length && command[i] !== "\n") i++;
		} else if ((c === "<" || c === ">") && command[i + 1] === "(") return true;
		else if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") return true;
		else if (c === "$" && command[i + 1] === "(") {
			paren++;
			i++;
		} else if (c === ")" && paren > 0) paren--;
	}
	return sq || dq || bt || paren !== 0;
}

const hasDynamicArg = (word: ShellWord): boolean => word.expands || (word.live && word.text.includes("$"));

function isSafeGitArgs(args: readonly ShellWord[]): boolean {
	if (args.some(hasDynamicArg)) return false;
	let at = 0;
	while (at < args.length && args[at].text.startsWith("-")) {
		const opt = args[at].text;
		if (opt === "-C") {
			at += 2;
			continue;
		}
		if (GIT_SAFE_FLAGS.has(opt)) {
			at++;
			continue;
		}
		return false;
	}
	const sub = args[at]?.text;
	if (!sub || !GIT_READ_SUBS.has(sub)) return false;
	const rest = args.slice(at + 1).map(w => w.text);
	if (rest.some(a => GIT_BAD_ARG.test(a))) return false;
	if (sub === "branch") {
		if (rest.some(a => GIT_BRANCH_MUTATE.test(a))) return false;
		const listing = rest.includes("--list") || rest.includes("-l");
		if (!listing && rest.some(a => !a.startsWith("-"))) return false;
	} else if (sub === "tag") {
		if (rest.some(a => GIT_TAG_MUTATE.test(a))) return false;
		const listing = rest.length === 0 || rest.includes("-l") || rest.includes("--list");
		if (!listing) return false;
	} else if (sub === "remote") {
		if (rest.length > 0 && !rest.every(a => a === "-v" || a === "--verbose") && rest[0] !== "get-url" && rest[0] !== "show") return false;
	}
	return true;
}

function isSafeReadProgram(name: string, args: readonly ShellWord[]): boolean {
	if (PURE_READ_COMMANDS.has(name)) return true;
	if (name === "rg") return !args.some(w => hasDynamicArg(w) || w.text === "--pre" || w.text.startsWith("--pre="));
	if (name === "fd") return !args.some(w => hasDynamicArg(w) || w.text === "-x" || w.text === "-X" || w.text === "--exec" || w.text.startsWith("--exec=") || w.text === "--exec-batch" || w.text.startsWith("--exec-batch=") || /^-[^-]*[xX]/.test(w.text));
	if (name === "sort") return !args.some(w => hasDynamicArg(w) || w.text === "-o" || w.text === "--output" || w.text.startsWith("--output=") || /^-[^-]*o/.test(w.text));
	if (name === "find") return !args.some(w => hasDynamicArg(w) || FIND_MUTATE.test(w.text));
	if (name === "git") return isSafeGitArgs(args);
	return false;
}

function isSafeRedirect(r: ShellWord): boolean {
	const op = r.operator ?? "";
	if (READONLY_REDIRECT.has(op)) return true;
	if (r.live || r.expands) return false;
	if (op === ">&") return /^\d+$/.test(r.text) || r.text === "-";
	return WRITE_REDIRECT.has(op) && r.text === "/dev/null";
}

/** Fail-closed check for shell commands guaranteed not to write files, so hooks can skip git working-tree snapshots on pure inspection commands. */
export function isReadOnlyShell(command: string, depth = 0): boolean {
	if (depth > READONLY_SHELL_DEPTH) return false;
	const trimmed = command.trim();
	if (trimmed === "") return true;
	if (hasUnsafeShellSyntax(trimmed)) return false;
	const segments = shellSegments(trimmed);
	if (segments.length === 0) return false;
	for (const segment of segments) {
		for (const redirect of segment.redirects) {
			if (!isSafeRedirect(redirect)) return false;
			if (redirect.subs.some(sub => !isReadOnlyShell(sub, depth + 1))) return false;
		}
		for (const word of segment.words) {
			if (word.subs.some(sub => !isReadOnlyShell(sub, depth + 1))) return false;
		}
		let at = 0;
		while (at < segment.words.length) {
			const w = segment.words[at];
			if (!w.expands && (READONLY_ASSIGN.test(w.text) || (!w.live && READONLY_PREFIX.has(w.text)))) {
				at++;
				continue;
			}
			break;
		}
		if (at >= segment.words.length) continue;
		const head = segment.words[at];
		if (head.live || head.expands) return false;
		if (!isSafeReadProgram(basename(head.text), segment.words.slice(at + 1))) return false;
	}
	return true;
}

export interface RepoBaseline {
	snapshot: Snapshot;
	baseTexts: Record<string, string | null>;
	toolEdited: string[];
	bashWrote: string[];
}

export interface StopTurnState {
	turnKey: string;
	replyRefused: boolean;
	floorRefused: boolean;
	codeRefusalCount: number;
	lastCodeSig: string;
	refusals: number;
	guided?: string[];
}

export interface HostGateState {
	baselines: Record<string, RepoBaseline>;
	sourceWrites: Record<string, Record<string, number>>;
	toolCalls: number;
	lastEvidenceCall: number;
	stopState: StopTurnState;
	shellProbes: Record<string, Record<string, Snapshot>>;
	shellProbeAt: Record<string, number>;
	shellProbeCwd: Record<string, string>;
	shellProbeStashes?: Record<string, Record<string, string[]>>;
	waiver?: { reason: string; at: number };
}

export function emptyGateState(): HostGateState {
	return {
		baselines: {},
		sourceWrites: {},
		toolCalls: 0,
		lastEvidenceCall: 0,
		stopState: { turnKey: "", replyRefused: false, floorRefused: false, codeRefusalCount: 0, lastCodeSig: "", refusals: 0 },
		shellProbes: {},
		shellProbeAt: {},
		shellProbeCwd: {},
	};
}

function errorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function lockAgeMs(lockPath: string): number | undefined {
	try {
		return Date.now() - statSync(lockPath).mtimeMs;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

export async function withFileLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
	mkdirSync(dirname(lockPath), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			writeFileSync(lockPath, String(process.pid), { flag: "wx" });
			break;
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}
		const age = lockAgeMs(lockPath);
		if (age !== undefined && age > LOCK_STALE_MS) rmSync(lockPath, { force: true });
		else if (Date.now() > deadline) throw new Error(`state lock ${lockPath} is still held after ${LOCK_WAIT_MS / 1000}s`);
		else await Bun.sleep(25);
	}
	try {
		return await work();
	} finally {
		rmSync(lockPath, { force: true });
	}
}

function realpathIfPresent(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

function canonicalPath(p: string): string {
	const abs = resolve(p);
	const real = realpathIfPresent(abs);
	if (real !== undefined) return real;
	const parent = dirname(abs);
	if (parent === abs) return abs;
	const realParent = realpathIfPresent(parent);
	return realParent === undefined ? abs : join(realParent, basename(abs));
}

export function repoRelativePath(repo: string, absPath: string): string | undefined {
	const rel = relative(canonicalPath(repo), canonicalPath(absPath));
	if (!rel || rel.startsWith("..") || rel.startsWith("/")) return undefined;
	return rel;
}

export async function findGitRoot(pathOrDir: string, signal: AbortSignal): Promise<string | undefined> {
	const dir = existsSync(pathOrDir) && statSync(pathOrDir).isDirectory() ? pathOrDir : dirname(pathOrDir);
	if (!existsSync(dir)) return undefined;
	const key = canonicalPath(dir);
	if (repoCache.has(key)) return repoCache.get(key) ?? undefined;
	try {
		const top = (await git(key, ["rev-parse", "--show-toplevel"], signal)).trim();
		const normalized = top ? canonicalPath(top) : null;
		repoCache.set(key, normalized);
		return normalized ?? undefined;
	} catch (error) {
		if (isRecord(error) && typeof error.code === "number") {
			repoCache.set(key, null);
			return undefined;
		}
		throw error;
	}
}

export async function ensureBaseline(state: HostGateState, repo: string, signal: AbortSignal): Promise<RepoBaseline> {
	const key = canonicalPath(repo);
	const existing = state.baselines[key];
	if (existing) return existing;
	const snapshot = await takeSnapshot(key, signal);
	pruneStaleBases();
	await mapLimit(Object.entries(snapshot.dirty), 8, async ([file, hash]) => keepBaselineText(key, file, hash));
	const created: RepoBaseline = { snapshot, baseTexts: {}, toolEdited: [], bashWrote: [] };
	state.baselines[key] = created;
	return created;
}

function keepBaselineText(repo: string, file: string, hash: string): void {
	if (!CONTENT_HASH.test(hash)) return;
	const text = preEditText(join(repo, file));
	if (typeof text !== "string" || createHash("sha256").update(text).digest("hex") !== hash) return;
	mkdirSync(dirname(keptTextPath(hash)), { recursive: true, mode: 0o700 });
	writeFileSync(keptTextPath(hash), text, { mode: 0o600 });
}

async function freshlyCommitted(repo: string, from: string, to: string, startedAt: number, signal: AbortSignal): Promise<string[]> {
	const changed = await committedFiles(repo, from, to, signal);
	if (changed.length === 0) return [];
	const range = from === "none" ? [to] : [to, `^${from}`];
	const fresh = (await git(repo, ["log", "--no-merges", "--format=%H %ct", ...range], signal))
		.split("\n")
		.map(line => line.split(" "))
		.filter(([, at]) => Number(at) >= Math.floor(startedAt / 1000))
		.map(([commit]) => commit);
	if (fresh.length === 0) return [];
	const touched = new Set((await git(repo, ["show", "--no-renames", "--name-only", "-z", "--format=", ...fresh], signal)).split("\0"));
	return changed.filter(file => touched.has(file));
}

async function asStashed(repo: string, files: string[], stashes: readonly string[], signal: AbortSignal): Promise<Set<string>> {
	const found = new Set<string>();
	if (files.length === 0 || stashes.length === 0) return found;
	const blobs = (await git(repo, ["hash-object", "--", ...files], signal)).split("\n");
	const now = new Map(files.map((file, index) => [file, blobs[index]]));
	for (const stash of stashes) {
		for (const entry of (await git(repo, ["ls-tree", "-r", "-z", stash, "--", ...files], signal)).split("\0")) {
			const [meta, file] = entry.split("\t");
			if (file !== undefined && now.get(file) === meta.split(" ")[2]) found.add(file);
		}
	}
	return found;
}

export async function probeShell(state: HostGateState, callId: string, signal: AbortSignal, cwd?: string): Promise<string[]> {
	const startedAt = Date.now();
	const repos = Object.keys(state.baselines).filter(repo => existsSync(repo));
	const settled = await Promise.allSettled(repos.map(async repo => ({ snapshot: await takeSnapshot(repo, signal), stashes: (await git(repo, ["stash", "list", "--format=%H"], signal)).split("\n").filter(Boolean) })));
	const probed: Record<string, Snapshot> = {};
	const stashes: Record<string, string[]> = {};
	const failures: string[] = [];
	settled.forEach((result, index) => {
		if (result.status === "fulfilled") {
			probed[repos[index]] = result.value.snapshot;
			stashes[repos[index]] = result.value.stashes;
		} else failures.push(`${repos[index]}: ${message(result.reason)}`);
	});
	if (Object.keys(probed).length > 0) {
		state.shellProbes[callId] = probed;
		(state.shellProbeStashes ??= {})[callId] = stashes;
		state.shellProbeAt[callId] = startedAt;
		if (cwd !== undefined) state.shellProbeCwd[callId] = cwd;
	}
	return failures;
}

const CD_PREFIX = /^cd\s+(\S+)\s*&&\s*(.+)$/s;

function commandAt(command: string, dir: string): { dir: string; rest: string } | undefined {
	const cd = CD_PREFIX.exec(command.trim());
	const target = cd ? resolve(dir, cd[1].replace(/^(['"])(.*)\1$/, "$2")) : dir;
	return existsSync(target) ? { dir: realpathSync.native(target), rest: (cd ? cd[2] : command).trim() } : undefined;
}

function recordDirectPasses(repo: string, command: string, cwd: string, before: Snapshot, after: Snapshot): void {
	if (!existsSync(gateFilePath(repo))) return;
	const call = commandAt(command, cwd);
	if (!call) return;
	for (const check of readGateFile(repo).checks) {
		const declared = commandAt(check.command, repo);
		if (declared?.dir !== call.dir || declared.rest !== call.rest) continue;
		const print = fingerprint(after.tree, after.dirty, check.paths);
		if (fingerprint(before.tree, before.dirty, check.paths) === print) recordPass(repo, check.name, { fingerprint: print, command: check.command });
	}
}

export async function recordShellWrites(state: HostGateState, callId: string, signal: AbortSignal, foregroundPassCommand?: string): Promise<string[]> {
	const probes = state.shellProbes[callId];
	if (!probes) return [];
	delete state.shellProbes[callId];
	const startedAt = state.shellProbeAt[callId];
	delete state.shellProbeAt[callId];
	const cwd = state.shellProbeCwd[callId];
	delete state.shellProbeCwd[callId];
	const stashes = state.shellProbeStashes?.[callId] ?? {};
	delete state.shellProbeStashes?.[callId];
	const failures: string[] = [];
	for (const [repo, before] of Object.entries(probes)) {
		const baseline = state.baselines[repo];
		if (!baseline || !existsSync(repo)) continue;
		try {
			const after = await takeSnapshot(repo, signal);
			const committed = startedAt === undefined ? await committedFiles(repo, before.head, after.head, signal) : await freshlyCommitted(repo, before.head, after.head, startedAt, signal);
			const wrote = changedFiles(before, after, committed);
			const popped = await asStashed(repo, wrote.filter(file => CONTENT_HASH.test(after.dirty[file] ?? "")), stashes[repo] ?? [], signal);
			for (const file of wrote) if (!popped.has(file) && !baseline.bashWrote.includes(file)) baseline.bashWrote.push(file);
			if (foregroundPassCommand !== undefined && cwd !== undefined) recordDirectPasses(repo, foregroundPassCommand, cwd, before, after);
		} catch (error) {
			failures.push(`${repo}: ${message(error)}`);
		}
	}
	return failures;
}

function preEditText(absPath: string): string | null | undefined {
	try {
		const st = statSync(absPath);
		if (!st.isFile() || st.size > MAX_PREEDIT_BYTES) return undefined;
		return readFileSync(absPath, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return null;
		throw error;
	}
}

export function capturePreEdit(baseline: RepoBaseline, repo: string, absPath: string): string | undefined {
	const rel = repoRelativePath(repo, absPath);
	if (!rel) return undefined;
	if (!Object.hasOwn(baseline.baseTexts, rel)) {
		const text = preEditText(absPath);
		if (text !== undefined) baseline.baseTexts[rel] = text;
	}
	if (!baseline.toolEdited.includes(rel)) baseline.toolEdited.push(rel);
	return rel;
}

export function baselineTextAt(baseline: RepoBaseline): (file: string) => Promise<string | null | undefined> {
	return async (file: string) => {
		if (Object.hasOwn(baseline.baseTexts, file)) return baseline.baseTexts[file];
		const hash = baseline.snapshot.dirty[file];
		return hash !== undefined && CONTENT_HASH.test(hash) && existsSync(keptTextPath(hash)) ? readFileSync(keptTextPath(hash), "utf8") : undefined;
	};
}

export function recordToolCall(state: HostGateState, call: { tool: string; input: unknown }, editedSource?: { repo: string; rel: string }): void {
	state.toolCalls += 1;
	if (evidenceCall(call.tool, call.input)) state.lastEvidenceCall = state.toolCalls;
	if (!editedSource) return;
	const { repo, rel } = editedSource;
	const baseline = state.baselines[repo];
	if (baseline && !baseline.toolEdited.includes(rel)) baseline.toolEdited.push(rel);
	if (!isSourceFile(rel)) return;
	state.sourceWrites[repo] ??= {};
	state.sourceWrites[repo][rel] = state.toolCalls;
}

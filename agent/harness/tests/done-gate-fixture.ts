import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import doneGate, { registerDoneGate } from "../../extensions/done-gate";
import type { EscapeScan } from "../gate/escape.ts";
import type { Api, Command, Ctx, Handlers, StopResult, ToolResultContext } from "../gate/host.ts";
import { parseCheckRow } from "../gate/log.ts";
import type { GateRow } from "../gate/log.ts";
import { adoptRule, initRuleKit } from "../gate/rules.ts";
import { cancelLiveRuns } from "../gate/runs.ts";
import { realStages } from "../gate/stages.ts";
import type { Stages } from "../gate/stages.ts";
import type { RulesScan } from "../gate/types.ts";

const GIT_ENV: Record<string, string> = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const TIMING_ENV = ["DONE_GATE_STOP_BUDGET_MS", "DONE_GATE_STOP_DEADLINE_MS", "DONE_GATE_HANDLER_DEADLINE_MS", "DONE_GATE_BASELINE_BUDGET_MS", "DONE_GATE_STAGE_BUDGET_MS", "DONE_GATE_FEEDBACK_DEADLINE_MS"];
const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
const PATH = process.env.PATH;
const saved: Record<string, string | undefined> = {};
let savedDotz: string | undefined;
const bases: string[] = [];
const pidFiles: string[] = [];

export interface Fixture {
	base: string;
	root: string;
	counter: string;
}

export interface ToolReply {
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

export interface Sent {
	message: { customType: string; display: boolean; content: string };
	options: { deliverAs: "nextTurn" | "aside"; triggerTurn: boolean };
}

type Tool = Parameters<Api["registerTool"]>[0];

export interface Registered {
	handlers: Partial<Handlers>;
	commands: Map<string, Command>;
	tools: Map<string, Tool>;
	sent: Sent[];
}

export interface Session {
	notices: string[];
	ctx: Ctx;
	registered: Registered;
	prompt(text?: string): Promise<void>;
	steer(text: string): Promise<void>;
	agentStart(): Promise<void>;
	agentEnd(extra?: { willContinue?: boolean; awaitingAsyncWork?: boolean }): Promise<void>;
	resume(refusal: string): Promise<void>;
	call(toolName: string, input: Record<string, unknown>): Promise<ToolResultContext | undefined>;
	result(toolName: string, input: Record<string, unknown>, extra?: { isError?: boolean; details?: unknown }): Promise<ToolResultContext | undefined>;
	bash(command: string, options?: { cwd?: string }): Promise<string>;
	editFile(file: string, content: string): Promise<ToolResultContext | undefined>;
	stop(signal?: AbortSignal): Promise<StopResult | undefined>;
	switchSession(previousSessionFile?: string, reason?: string): Promise<void>;
	branch(previousSessionFile?: string, reason?: string): Promise<void>;
	shutdown(): Promise<void>;
	command(name: string, args?: string): Promise<void>;
	tool(name: string, params: Record<string, unknown>): Promise<ToolReply>;
	as(kind: string): Session;
	alongside(id: string, options?: { cwd?: string }): Session;
}

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

function killAll(pid: number): void {
	for (const target of [-pid, pid]) {
		try {
			process.kill(target, "SIGKILL");
		} catch {
			continue;
		}
	}
}

/** The shell snippet that waits for `file` and ends as soon as it exists or its directory is gone, so a check left behind by a failed test cannot spin forever. */
export function waitForFile(file: string): string {
	return `until [ -f "${file}" ] || [ ! -d "${dirname(file)}" ]; do sleep 0.05; done`;
}

/** Kills every live check run and every pid-file process, then removes the fixtures' directories and resets what the tests changed. */
export function teardownGateFixtures(): void {
	cancelLiveRuns();
	for (const file of pidFiles.splice(0)) if (existsSync(file)) killAll(Number(readFileSync(file, "utf8").trim()));
	for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
	for (const key of TIMING_ENV) delete process.env[key];
	delete process.env.DONE_GATE_NO_COMMENTS;
	delete process.env.DONE_GATE_STRICT_FORMS;
	delete process.env.DONE_GATE_MISTAKES;
	delete process.env.DOTZ_RUNTIME;
	process.env.PATH = PATH;
}

let signalsHooked = false;

/** A killed `bun test` ends its live check runs and exits with 128 plus the signal number. */
export function exitOnSignals(): void {
	if (signalsHooked) return;
	signalsHooked = true;
	for (const [name, number] of [["SIGINT", 2], ["SIGTERM", 15]] as const) {
		process.on(name, () => {
			cancelLiveRuns();
			process.exit(128 + number);
		});
	}
}

let isolatedHome: string | undefined;

export interface GateFixtureOptions {
	noComments?: boolean;
	strictForms?: boolean;
	mistakes?: boolean;
}

export function useGateFixtures(options: GateFixtureOptions = {}): void {
	beforeAll(() => {
		exitOnSignals();
		savedDotz = process.env.DOTZ_RUNTIME;
		delete process.env.DOTZ_RUNTIME;
		for (const [key, value] of Object.entries(GIT_ENV)) {
			saved[key] = process.env[key];
			process.env[key] = value;
		}
		saved.HARNESS_AGENT_HOME = process.env.HARNESS_AGENT_HOME;
		isolatedHome = mkdtempSync(join(tmpdir(), "gate-home-"));
		process.env.HARNESS_AGENT_HOME = isolatedHome;
	});
	beforeEach(() => {
		if (options.noComments) process.env.DONE_GATE_NO_COMMENTS = "1";
		else delete process.env.DONE_GATE_NO_COMMENTS;
		if (options.strictForms) process.env.DONE_GATE_STRICT_FORMS = "1";
		else delete process.env.DONE_GATE_STRICT_FORMS;
		if (options.mistakes) process.env.DONE_GATE_MISTAKES = "1";
		else delete process.env.DONE_GATE_MISTAKES;
	});
	afterAll(() => {
		if (savedDotz === undefined) delete process.env.DOTZ_RUNTIME;
		else process.env.DOTZ_RUNTIME = savedDotz;
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		if (isolatedHome !== undefined) rmSync(isolatedHome, { recursive: true, force: true });
		isolatedHome = undefined;
		delete process.env.DONE_GATE_LOG_DIR;
		delete process.env.DONE_GATE_STATE_DIR;
		delete process.env.DONE_GATE_HARNESS_DIR;
	});
	afterEach(teardownGateFixtures);
}

export function put(root: string, files: Record<string, string>): void {
	for (const [file, content] of Object.entries(files)) {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
}

export function repoAt(root: string, gate: unknown, files: Record<string, string>): string {
	mkdirSync(root, { recursive: true });
	git(root, "init", "-q", "-b", "main");
	put(root, gate === undefined ? files : { ...files, ".omp/gate.json": typeof gate === "string" ? gate : JSON.stringify(gate) });
	git(root, "add", "-A");
	git(root, "commit", "-qm", "init");
	return root;
}

const DEFAULT_FILES = { "src/a.ts": "export const a = 1;\n", "docs/b.md": "# b\n" };

export function fixture(gate: unknown, files: Record<string, string> = DEFAULT_FILES): Fixture {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "done-gate-")));
	bases.push(base);
	const root = repoAt(join(base, "repo"), gate, files);
	process.env.DONE_GATE_LOG_DIR = join(base, "logs");
	process.env.DONE_GATE_STATE_DIR = join(base, "state");
	process.env.DONE_GATE_HARNESS_DIR = join(base, "harness");
	return { base, root, counter: join(base, "count") };
}

export function sibling(fx: Fixture, name: string, gate: unknown, files: Record<string, string> = DEFAULT_FILES): string {
	return repoAt(join(fx.base, name), gate, files);
}

/** A stand-in for the host's extension API that records what an extension registers. */
export function fakePi(): { pi: Api; registered: Registered } {
	const registered: Registered = { handlers: {}, commands: new Map(), tools: new Map(), sent: [] };
	const node = { optional: () => node };
	const pi: Api = {
		zod: { object: () => node, enum: () => node, string: () => node, boolean: () => node },
		on(event, handler) {
			registered.handlers[event] = handler;
		},
		sendMessage: (message, options = { deliverAs: "nextTurn", triggerTurn: false }) => void registered.sent.push({ message, options }),
		registerTool: tool => void registered.tools.set(tool.name, tool),
		registerCommand: (name, command) => void registered.commands.set(name, command),
	};
	return { pi, registered };
}

function surface(registered: Registered, ctx: Ctx, notices: string[], ran: boolean): Session {
	const { handlers } = registered;
	const handler = <E extends keyof Handlers>(event: E): Handlers[E] => {
		const found = handlers[event];
		if (!found) throw new Error(`no ${event} handler registered`);
		return found;
	};
	const root = ctx.cwd ?? process.cwd();
	const pending = new Map<string, string[]>();
	let calls = 0;
	const call: Session["call"] = (toolName, input) => {
		const id = `call-${++calls}`;
		pending.set(toolName, [...(pending.get(toolName) ?? []), id]);
		return handler("tool_call")({ toolName, toolCallId: id, input }, ctx);
	};
	const result: Session["result"] = (toolName, input, extra = {}) => {
		const [id, ...later] = pending.get(toolName) ?? [];
		pending.set(toolName, later);
		return handler("tool_result")({ toolName, toolCallId: id, input, ...extra }, ctx);
	};
	return {
		notices,
		ctx,
		registered,
		prompt: async text => {
			await handler("before_agent_start")({ reason: "prompt", ...(text === undefined ? {} : { prompt: text }) }, ctx);
			await handler("agent_start")({}, ctx);
		},
		steer: text => handler("before_agent_start")({ reason: "prompt", prompt: text }, ctx),
		agentStart: () => handler("agent_start")({}, ctx),
		agentEnd: (extra = {}) => handler("agent_end")(extra, ctx),
		resume: async refusal => {
			await handler("agent_end")({ willContinue: true }, ctx);
			await handler("before_agent_start")({ reason: "prompt", prompt: refusal }, ctx);
			await handler("agent_start")({}, ctx);
		},
		call,
		result,
		bash: async (command, options = {}) => {
			const cwd = options.cwd ?? root;
			await call("bash", { command, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) });
			let output = "";
			let isError = false;
			try {
				output = execFileSync("bash", ["-c", command], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				isError = true;
				output = String(error);
			}
			await result("bash", { command }, { isError });
			return output;
		},
		editFile: async (file, content) => {
			const input = { path: join(root, file) };
			await call("edit", input);
			put(root, { [file]: content });
			return await result("edit", input);
		},
		stop: async signal => {
			if (ran && ctx.agent?.kind === "main") await handler("tool_result")({ toolName: "bash", input: { command: "bun test" } }, ctx);
			return await handler("session_stop")({ signal: signal ?? new AbortController().signal }, ctx);
		},
		switchSession: async (previousSessionFile, reason = "new") => void (await handlers.session_switch?.({ reason, previousSessionFile }, ctx)),
		branch: async (previousSessionFile, reason = "branch") => void (await handlers.session_branch?.({ reason, previousSessionFile }, ctx)),
		shutdown: () => handler("session_shutdown")({}, ctx),
		command: async (name, args = "") => {
			const command = registered.commands.get(name);
			if (!command) throw new Error(`no ${name} command registered`);
			await command.handler(args, ctx);
		},
		tool: async (name, params) => {
			const tool = registered.tools.get(name);
			if (!tool) throw new Error(`no ${name} tool registered`);
			return await tool.execute("call", params as never, undefined, undefined, ctx);
		},
		as: kind => surface(registered, { ...ctx, agent: { kind, id: kind === "main" ? "Main" : "Sub" } }, notices, ran),
		alongside: (id, options = {}) => surface(registered, { ...ctx, cwd: options.cwd ?? ctx.cwd, sessionManager: { getSessionId: () => id } }, notices, ran),
	};
}

/** A gate session over `fx`. Unless `ran` is false, a main session runs `bun test` just before each stop, as a session that checks its work does, so the stop is not refused for having run nothing after its last edit. */
export function session(fx: Fixture, options: { id?: string; kind?: string; cwd?: string; ran?: boolean; hasUI?: boolean; register?: (pi: Api) => void } = {}): Session {
	const { pi, registered } = fakePi();
	(options.register ?? doneGate)(pi);
	const notices: string[] = [];
	const ctx: Ctx = {
		cwd: options.cwd ?? fx.root,
		agent: { kind: options.kind ?? "main", id: "Main" },
		sessionManager: { getSessionId: () => options.id ?? "s1" },
		hasUI: options.hasUI ?? false,
		ui: { notify: notice => void notices.push(notice) },
	};
	return surface(registered, ctx, notices, options.ran ?? true);
}

export function rows(fx: Fixture): GateRow[] {
	const file = join(fx.base, "logs", "gate.jsonl");
	const lines = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
	return lines.filter(line => parseCheckRow(line) === undefined).map(line => JSON.parse(line) as GateRow);
}

const REFUSAL_HEADLINES = { "escape:comment": "New comment refused", "escape:weakened-gate": "Weakened gate refused" } as const;

/** The finding classes `refusedFor` knows; the one place their refusal headline wording is written, so a reword changes this table and no test. */
export type RefusalClass = keyof typeof REFUSAL_HEADLINES;

/** Asserts that `text` (a stop's refusal reason or a tool result's context) carries the refusal of `findingClass` and, when `fx` is given, that the latest gate row of that fixture recorded the class; returns where the refusal starts in `text` for ordering asserts. */
export function refusedFor(text: string | undefined, findingClass: RefusalClass, fx?: Fixture): number {
	const at = (text ?? "").indexOf(REFUSAL_HEADLINES[findingClass]);
	expect(at).toBeGreaterThanOrEqual(0);
	if (fx !== undefined) expect(Object.keys(rows(fx).at(-1)?.findings ?? {})).toContain(findingClass);
	return at;
}

export const outcomes = (fx: Fixture): string[] => rows(fx).map(row => row.outcome[fx.root]);
export const runs = (fx: Fixture) => (existsSync(fx.counter) ? readFileSync(fx.counter, "utf8").trim().split("\n").length : 0);
export const countCommand = (fx: Fixture) => `echo run >> "${fx.counter}"`;
export const edit = (fx: Fixture, file: string, content: string) => writeFileSync(join(fx.root, file), content);
export const touch = (path: string, ms: number) => utimesSync(path, ms / 1000, ms / 1000);
export const otherNotices = (s: Session): string[] => s.notices.filter(note => !note.startsWith("done-gate: refused ("));

export function commitGate(fx: Fixture, gate: unknown): void {
	edit(fx, ".omp/gate.json", JSON.stringify(gate));
	git(fx.root, "commit", "-qam", "gate");
}

export function shimGit(fx: Fixture, script: string): void {
	const dir = join(fx.base, "shim");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "git"), `#!/bin/bash\n${script}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
	process.env.PATH = `${dir}:${PATH}`;
}

export function withoutBash(fx: Fixture): void {
	const dir = join(fx.base, "only-git");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "git"), `#!/bin/sh\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
	process.env.PATH = dir;
}

export function pidFile(fx: Fixture, name: string): string {
	const file = join(fx.base, name);
	pidFiles.push(file);
	return file;
}

export const pidOf = (file: string): number => Number(readFileSync(file, "utf8").trim());

/** Lets a check that waits for `file` go on, and gives the next stop room to collect its result: a stop returns as soon as the check does, so a large budget costs nothing and no race with the check's wake-up is left. */
export function releaseCheck(file: string): void {
	writeFileSync(file, "");
	process.env.DONE_GATE_STOP_BUDGET_MS = "10000";
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export async function dies(pid: number, withinMs = 3000): Promise<boolean> {
	const end = Date.now() + withinMs;
	while (alive(pid) && Date.now() < end) await Bun.sleep(25);
	return !alive(pid);
}

export async function appears(file: string, withinMs = 5000): Promise<void> {
	const end = Date.now() + withinMs;
	while (!existsSync(file) && Date.now() < end) await Bun.sleep(10);
	if (!existsSync(file)) throw new Error(`${file} did not appear within ${withinMs} ms`);
}

/** Waits until `done` holds, for the things a detached check delivers on its own once it ends. */
export async function eventually(done: () => boolean, withinMs = 5000): Promise<void> {
	const end = Date.now() + withinMs;
	while (!done() && Date.now() < end) await Bun.sleep(10);
	if (!done()) throw new Error(`the expected state was not reached within ${withinMs} ms`);
}

/** Gives a detached check's delivery its chance to happen, for a test that asserts none did: nothing signals an event that must not occur, so the wait is a fixed margin after the check's own end. */
export const waitForSilence = (ms = 200): Promise<void> => Bun.sleep(ms);

/** Feeds `text` to the session as a finished assistant message, the last reply the gate judges. */
export async function say(s: Session, text: string): Promise<void> {
	const handler = s.registered.handlers.assistant_message;
	if (!handler) throw new Error("no assistant_message handler registered");
	await handler({ message: { content: [{ type: "text", text }] } }, s.ctx);
}

/** The decisions of `count` stops in a row: "block", or "allowed" for a stop that let the session finish. */
export async function stops(s: Session, count: number): Promise<string[]> {
	const decisions: string[] = [];
	for (let i = 0; i < count; i++) decisions.push((await s.stop())?.decision ?? "allowed");
	return decisions;
}

export const NOTHING_FOUND: EscapeScan = { findings: [], accepted: [], unscanned: [] };
export const NO_RULES: RulesScan = { findings: [], preexisting: [] };

/** A gate registration whose stages are the real ones except those in `overrides`. */
export const registerWith = (overrides: Partial<Stages>) => (pi: Api) => void registerDoneGate(pi, { ...realStages, ...overrides });

/** The path omp gives the file of session `id`: `<timestamp>_<id>.jsonl`. */
export const sessionFileOf = (id: string): string => `/sessions/2026-11-16T10-00-00-000Z_${id}.jsonl`;

const TEMPLATES = join(import.meta.dir, "..", "gate", "templates");

/** Gives `root` a rule kit with one adopted banned-API rule (example-banned-api) and commits it. */
export async function lintKit(root: string): Promise<void> {
	initRuleKit({ repo: root });
	const rule = readFileSync(join(TEMPLATES, "banned-api.yml"), "utf8").replace(/^(\s*origin:).*$/m, '$1 "commit 0000000 (test fixture)"');
	put(root, {
		".omp/lint/rules/example-banned-api.yml": rule,
		".omp/lint/tests/example-banned-api-test.yml": readFileSync(join(TEMPLATES, "banned-api-test.yml"), "utf8"),
	});
	expect((await adoptRule({ repo: root, rule: "example-banned-api" })).ok).toBe(true);
	git(root, "add", "-A");
	git(root, "commit", "-qm", "lint kit");
}
